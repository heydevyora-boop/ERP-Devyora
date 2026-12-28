import { createHash } from 'node:crypto';
import { prisma } from '../../db/client.mjs';
import * as adapter from './integrationAdapter.mjs';

/* ============================================================
   THE TRANSACTIONAL OUTBOX — MADE TO RUN, NOT JUST MODELLED
   ============================================================
   IntegrationEvent (prisma/schema.prisma) has existed since the
   very first migration, built for exactly this pattern, and
   nothing before Part 2 ever wrote one. This file is that missing
   half: enqueue() is called from INSIDE the same transaction as a
   product change (product.service.mjs, catalogBulkUpdate.mjs), so
   an event can never exist for a change that rolled back, and a
   change can never go out without one; process() is the worker
   that reads PENDING rows afterwards and actually calls the
   adapter.

   RETRIES BACK OFF: 1 min, 5 min, 30 min, then every 2 hours,
   capped at 10 attempts, so a failing endpoint is not hammered.
   ============================================================ */

const PRODUCT_INCLUDE = {
  brand: { select: { id: true, code: true, name: true, displayName: true } },
  collection: { select: { id: true, code: true, name: true } },
  productLine: { select: { id: true, code: true, name: true } },
  category: { select: { id: true, code: true } },
};

const BACKOFF_MINUTES = [1, 5, 30, 120];
const MAX_ATTEMPTS = 10;

function nextRetryDelayMs(attempts) {
  const minutes = BACKOFF_MINUTES[Math.min(attempts, BACKOFF_MINUTES.length - 1)];
  return minutes * 60 * 1000;
}

function hashPayload(payload) {
  const stable = JSON.stringify(payload, Object.keys(payload).sort());
  return createHash('sha256').update(stable).digest('hex');
}

/**
 * Write one outbox row, inside the caller's transaction.
 *
 * Idempotent on `dedupeKey`: a retried request that re-enters the
 * same business operation (e.g. a bulk update resubmitted after a
 * client timeout) finds the row already there instead of queuing
 * the same push twice.
 */
export async function enqueue(tx, { eventType, entityType, entityId, payload, dedupeKey, correlationId }) {
  return tx.integrationEvent.upsert({
    where: { dedupeKey },
    update: {},
    create: {
      eventType, entityType, entityId, payload,
      dedupeKey,
      correlationId: correlationId ?? null,
    },
  });
}

/** Queue a product's current state for outbound sync. One event
 *  per product per call, not per field -- a bulk update touching
 *  one field on ten products still sends ten sensible records, not
 *  a flood of one-field diffs the other side has to reassemble. */
export async function enqueueProductSync(tx, product, { eventType = 'product.updated', dedupeSuffix, correlationId } = {}) {
  return enqueue(tx, {
    eventType,
    entityType: 'Product',
    entityId: product.id,
    payload: { productId: product.id, sku: product.sku },
    dedupeKey: 'product-sync:' + product.id + ':' + (dedupeSuffix ?? Date.now()),
    correlationId,
  });
}

/** The same rows enqueueProductSync() writes (same dedupeKey, same
 *  payload, and an existing row is left alone just like the upsert's
 *  empty `update`), but in bulk: one INSERT ... ON CONFLICT DO
 *  NOTHING per chunk, not one round-trip per product inside a single
 *  interactive transaction. Prisma aborts such a transaction after
 *  5 s, which a few thousand products over a remote database never
 *  fit in. Safe to re-run: a product already queued is skipped. */
async function enqueueProductSyncMany(client, products, { eventType, dedupeSuffix }) {
  const CHUNK = 500;
  for (let i = 0; i < products.length; i += CHUNK) {
    // eslint-disable-next-line no-await-in-loop
    await client.integrationEvent.createMany({
      data: products.slice(i, i + CHUNK).map((p) => ({
        eventType,
        entityType: 'Product',
        entityId: p.id,
        payload: { productId: p.id, sku: p.sku },
        dedupeKey: 'product-sync:' + p.id + ':' + dedupeSuffix,
      })),
      skipDuplicates: true,
    });
  }
}

/**
 * Process events that are due, oldest first.
 *
 * @param {{limit?: number, simulate?: string}} opts  `simulate`
 *        forces every push in this batch through the named adapter
 *        failure, for a test that wants a guaranteed outcome.
 */
export async function processPending({ limit = 50, simulate } = {}) {
  const due = await prisma.integrationEvent.findMany({
    where: {
      status: { in: ['PENDING', 'FAILED'] },
      attempts: { lt: MAX_ATTEMPTS },
      OR: [{ nextRetryAt: null }, { nextRetryAt: { lte: new Date() } }],
    },
    orderBy: { createdAt: 'asc' },
    take: limit,
  });

  const results = [];
  for (const event of due) {
    // eslint-disable-next-line no-await-in-loop
    results.push(await processOne(event, { simulate }));
  }
  return results;
}

async function processOne(event, { simulate } = {}) {
  if (event.entityType !== 'Product') {
    // Nothing else is wired to push yet; marked SKIPPED rather than
    // left PENDING forever, which would make it look like a stuck
    // retry instead of "this event type has no handler".
    await prisma.integrationEvent.update({ where: { id: event.id }, data: { status: 'SKIPPED' } });
    return { id: event.id, status: 'SKIPPED' };
  }

  const product = await prisma.product.findUnique({ where: { id: event.entityId }, include: PRODUCT_INCLUDE });
  if (!product || product.archivedAt) {
    await prisma.integrationEvent.update({
      where: { id: event.id },
      data: { status: 'SKIPPED', lastError: product ? 'Archived since queued.' : 'No longer exists.' },
    });
    return { id: event.id, status: 'SKIPPED' };
  }

  try {
    const result = await adapter.pushProduct(product, { simulate });
    const hash = hashPayload(result.payload);

    await prisma.$transaction([
      prisma.integrationEvent.update({
        where: { id: event.id },
        data: { status: 'SENT', sentAt: new Date(), attempts: { increment: 1 }, lastAttemptAt: new Date(), lastError: null },
      }),
      prisma.websiteProductMapping.upsert({
        where: { productId: product.id },
        update: {
          syncStatus: 'SYNCED', lastSyncedAt: new Date(), lastSyncError: null, lastSyncedHash: hash,
          externalProductId: result.externalId, externalSlug: result.externalSlug,
        },
        create: {
          productId: product.id, skuAtMapping: product.sku,
          syncStatus: 'SYNCED', lastSyncedAt: new Date(), lastSyncedHash: hash,
          externalProductId: result.externalId, externalSlug: result.externalSlug,
        },
      }),
    ]);
    return { id: event.id, status: 'SENT' };
  } catch (err) {
    const attempts = event.attempts + 1;
    await prisma.$transaction([
      prisma.integrationEvent.update({
        where: { id: event.id },
        data: {
          status: 'FAILED',
          attempts: { increment: 1 },
          lastAttemptAt: new Date(),
          lastError: String(err.message ?? err).slice(0, 1000),
          nextRetryAt: attempts < MAX_ATTEMPTS ? new Date(Date.now() + nextRetryDelayMs(attempts)) : null,
        },
      }),
      prisma.websiteProductMapping.upsert({
        where: { productId: product.id },
        update: { syncStatus: 'FAILED', lastSyncError: String(err.message ?? err).slice(0, 1000) },
        create: {
          productId: product.id, skuAtMapping: product.sku,
          syncStatus: 'FAILED', lastSyncError: String(err.message ?? err).slice(0, 1000),
        },
      }),
    ]);
    return { id: event.id, status: 'FAILED', error: err.message };
  }
}

/** Force one event to be picked up on the next process() call,
 *  regardless of its backoff schedule. */
export async function retry(eventId) {
  const event = await prisma.integrationEvent.findUnique({ where: { id: eventId } });
  if (!event) return null;
  return prisma.integrationEvent.update({
    where: { id: eventId },
    data: { status: 'PENDING', nextRetryAt: new Date() },
  });
}

/**
 * The initial full-catalog sync: every active, ready product gets
 * an event; every blocked one is reported with exactly what it is
 * missing, and NOTHING is queued for it. Requires the caller to
 * have confirmed (the route enforces this), and never touches
 * stock -- this reads Product and writes IntegrationEvent/
 * WebsiteProductMapping only.
 */
export async function queueInitialFullSync(actor) {
  const products = await prisma.product.findMany({ where: { archivedAt: null }, include: PRODUCT_INCLUDE });
  const eligible = [];
  const blocked = [];
  for (const p of products) {
    const readiness = adapter.validateReadiness(p);
    if (readiness.eligible) eligible.push(p); else blocked.push({ id: p.id, sku: p.sku, name: p.name, missingFields: readiness.missingFields });
  }

  await enqueueProductSyncMany(prisma, eligible, { eventType: 'product.initial_sync', dedupeSuffix: 'initial' });

  return { queued: eligible.length, blocked };
}

/* Bump this when buildPayload()'s image handling changes again in a
   way that already-SENT products need re-pushed for -- a new
   version is a new dedupeKey, so it queues a fresh event even for a
   product the initial sync already sent under "...:initial" and
   never touches. Re-running the SAME version is still idempotent:
   createMany's skipDuplicates leaves an existing row alone. */
/* BUMPED WHENEVER THE PAYLOAD GAINS A FIELD.
   The re-sync dedupes on this, so a deployment that already ran
   it cannot run it again under the same version -- which is the
   point, right up until the payload itself changes. v2 is the
   brand: products pushed under v1 arrived with no brand field at
   all and took on whatever the CRM defaults to, so every one of
   them has to go out once more to be corrected. */
const IMAGE_SYNC_VERSION = 'v2';

/**
 * Same shape as queueInitialFullSync -- every active, ready product
 * gets re-queued, including ones already SENT under an earlier
 * dedupeKey -- so the CRM gets the image field this adapter did not
 * used to send. Still reads Product and writes IntegrationEvent/
 * WebsiteProductMapping only; never touches stock.
 */
export async function queueImageResync() {
  const products = await prisma.product.findMany({ where: { archivedAt: null }, include: PRODUCT_INCLUDE });
  const eligible = [];
  const blocked = [];
  for (const p of products) {
    const readiness = adapter.validateReadiness(p);
    if (readiness.eligible) eligible.push(p); else blocked.push({ id: p.id, sku: p.sku, name: p.name, missingFields: readiness.missingFields });
  }

  await enqueueProductSyncMany(prisma, eligible, { eventType: 'product.image_resync', dedupeSuffix: 'images-' + IMAGE_SYNC_VERSION });

  return { queued: eligible.length, blocked };
}

/**
 * Wipes this ERP's own record of what has been pushed outward --
 * every IntegrationEvent and every WebsiteProductMapping -- so the
 * next full sync starts from a clean slate and re-sends every
 * product as a brand new push (one event per product, image field
 * included by buildPayload() same as any other push; nothing here
 * makes that field conditional). Reads/writes those two tables
 * only: Product (and therefore Google Sheet/Drive-sourced catalog
 * data) is never touched, and stock is never touched. The CRM's own
 * copy of already-pushed data is left exactly as it is -- it is
 * upserted by SKU, so the next full sync simply overwrites it with
 * the fresh record (image included) rather than duplicating it.
 */
export async function resetSyncState() {
  const [events, mappings] = await prisma.$transaction([
    prisma.integrationEvent.deleteMany({}),
    prisma.websiteProductMapping.deleteMany({}),
  ]);
  return { eventsDeleted: events.count, mappingsDeleted: mappings.count };
}
