import { prisma } from '../../db/client.mjs';
import { record } from './audit.mjs';
import { candidateSku, skuReviewNotes } from './sku.mjs';
import { findBlockedProductIds } from './product.service.mjs';

/* ============================================================
   REBUILDING PRODUCT CODES ACROSS PRODUCT MASTER
   ============================================================

   New products get the approved code when they are created, and a
   person's edit rebuilds it. Neither helps a catalogue that was
   already imported under the old rules -- which is most of it, and
   is the whole reason this exists.

   It is deliberately a PERSON'S ACTION, from the Control Panel,
   never a background pass. A code is an identity; re-issuing
   several thousand of them is not something a scheduled job should
   do at three in the morning while nobody is looking.

   ALWAYS PREVIEW, THEN APPLY. preview() writes nothing and answers
   "what would this do": which products change, to what, and which
   cannot be changed with the reason. apply() does what the preview
   described, using the same planning code so the two cannot drift.

   FOUR OUTCOMES, and only the first writes anything:

     CHANGE    the product's details produce a different code, it
               is free, and nothing quotes the old one.
     ALREADY   the code is already correct. Running again over an
               unchanged catalogue is all of these -- the approved
               rules call for exactly that, and it is what makes a
               second run safe.
     IN_USE    a stock movement, order line or invoice quotes the
               current code. Those documents cannot be made to say
               something else after the fact, so the code stands.
     COLLISION the code these details produce is already another
               product's. Assigning it would put one code on two
               products; appending a number would invent a
               distinction the metadata does not contain. A person
               decides, so both products are named.

   ARCHIVED PRODUCTS ARE NOT TOUCHED, the same rule the rest of the
   Control Panel's corrections follow: the Bin sits outside every
   default list, and renumbering the catalogue is no reason to
   reach into it.
   ============================================================ */

const CHUNK = 500;

/**
 * What each product's code should be, and whether it can get it.
 *
 * Reads every active product once, with the brand and collection
 * names the code is built from, and decides in memory. Collisions
 * are resolved against BOTH what is stored and what this same plan
 * is about to assign -- two products whose details produce one
 * code collide with each other even when that code belongs to
 * nobody yet, and a plan that only checked the database would
 * cheerfully hand it to both.
 */
export async function plan({ productIds } = {}) {
  const products = await prisma.product.findMany({
    where: {
      archivedAt: null,
      ...(productIds?.length ? { id: { in: productIds } } : {}),
    },
    select: {
      id: true, sku: true, name: true, size: true, finish: true, colour: true,
      brand: { select: { name: true } },
      collection: { select: { name: true } },
    },
    orderBy: { sku: 'asc' },
  });

  /* Every code currently in the database, including archived
     products' -- the column is unique across all of them, so a
     binned product still holds its code against a new one. */
  const allSkus = new Map(
    (await prisma.product.findMany({ select: { id: true, sku: true, name: true } }))
      .map((p) => [p.sku, p]),
  );

  const specs = new Map(products.map((p) => [p.id, {
    brandName: p.brand?.name,
    productName: p.name,
    collectionName: p.collection?.name ?? null,
    size: p.size,
    finish: p.finish,
    colour: p.colour,
  }]));

  const wanted = new Map(products.map((p) => [p.id, candidateSku(specs.get(p.id))]));

  const changing = products.filter((p) => wanted.get(p.id) && wanted.get(p.id) !== p.sku);
  const quoted = await findBlockedProductIds(changing.map((p) => p.id));

  /* Codes this plan will have freed by the time it finishes: a
     product moving off SE-CRA-UN-600X600 releases it for whoever
     should have it, and refusing that would report a collision
     against a code nobody will hold. */
  const released = new Set(
    changing.filter((p) => !quoted.has(p.id)).map((p) => p.sku),
  );
  const assigned = new Map();

  const items = [];
  for (const p of products) {
    const after = wanted.get(p.id);
    const shared = {
      id: p.id,
      name: p.name,
      before: p.sku,
      after,
      notes: skuReviewNotes(specs.get(p.id)),
    };

    if (!after) {
      items.push({ ...shared, outcome: 'COLLISION', reason: 'This product has no brand, name, collection, size, finish or colour to build a code from.' });
      continue;
    }
    if (after === p.sku) {
      items.push({ ...shared, outcome: 'ALREADY' });
      continue;
    }
    if (quoted.has(p.id)) {
      items.push({ ...shared, outcome: 'IN_USE', reason: 'Its ' + quoted.get(p.id) + ' quote ' + p.sku + '.' });
      continue;
    }

    const alreadyPlanned = assigned.get(after);
    if (alreadyPlanned) {
      items.push({
        ...shared,
        outcome: 'COLLISION',
        reason: '"' + alreadyPlanned.name + '" produces the same code. Their brand, name, collection, size, finish and colour are identical.',
      });
      continue;
    }

    const held = allSkus.get(after);
    if (held && held.id !== p.id && !released.has(after)) {
      items.push({
        ...shared,
        outcome: 'COLLISION',
        reason: '"' + held.name + '" already has ' + after + '.',
      });
      continue;
    }

    assigned.set(after, { id: p.id, name: p.name });
    items.push({ ...shared, outcome: 'CHANGE' });
  }

  return items;
}

function tally(items) {
  return {
    total: items.length,
    changing: items.filter((i) => i.outcome === 'CHANGE').length,
    alreadyCorrect: items.filter((i) => i.outcome === 'ALREADY').length,
    quotedByHistory: items.filter((i) => i.outcome === 'IN_USE').length,
    collisions: items.filter((i) => i.outcome === 'COLLISION').length,
    missingColour: items.filter((i) => i.notes.some((n) => n.startsWith('Colour is missing'))).length,
  };
}

/** What a rebuild would do. Writes nothing. */
export async function preview({ productIds, sample = 50 } = {}) {
  const items = await plan({ productIds });
  return {
    ...tally(items),
    changes: items.filter((i) => i.outcome === 'CHANGE').slice(0, sample),
    blocked: items.filter((i) => i.outcome === 'IN_USE' || i.outcome === 'COLLISION').slice(0, sample),
  };
}

/**
 * Issue the codes the preview said were free.
 *
 * ONE STATEMENT PER CHUNK, not one update per product: a
 * catalogue is thousands of rows and a round trip each would make
 * a correction people can watch finish into one they abandon. The
 * old codes are written into the audit log in the same breath, so
 * "what was this product called before?" stays answerable.
 */
export async function apply({ productIds } = {}, actor) {
  const items = await plan({ productIds });
  const changes = items.filter((i) => i.outcome === 'CHANGE');
  const blocked = items.filter((i) => i.outcome === 'IN_USE' || i.outcome === 'COLLISION');

  let updated = 0;
  for (let i = 0; i < changes.length; i += CHUNK) {
    const slice = changes.slice(i, i + CHUNK);

    /* Raw SQL for the same reason the rest of the Control Panel
       uses it: one statement that sets every row from a joined
       list of (id, code) pairs. It bypasses Prisma's @updatedAt,
       so updatedAt and updatedById are set explicitly here --
       a renumbering is an edit and must look like one. */
    updated += await prisma.$executeRawUnsafe(
      'UPDATE "products" AS p SET "sku" = v.val, "updatedAt" = NOW()'
      + (actor?.id ? ', "updatedById" = $3::uuid' : '')
      + ' FROM (SELECT unnest($1::uuid[]) AS id, unnest($2::text[]) AS val) AS v'
      + ' WHERE p."id" = v.id',
      slice.map((c) => c.id), slice.map((c) => c.after),
      ...(actor?.id ? [actor.id] : []),
    );
  }

  if (changes.length > 0) {
    await record(prisma, {
      entityType: 'Product',
      entityId: changes[0].id,
      action: 'UPDATE',
      actorUserId: actor?.id,
      before: { codes: changes.slice(0, 200).map((c) => c.before) },
      after: { codes: changes.slice(0, 200).map((c) => c.after) },
      summary: 'Rebuilt ' + updated + ' product code(s) to the standard format'
        + (blocked.length > 0 ? '; ' + blocked.length + ' left alone for review' : ''),
    });
  }

  return { ...tally(items), updated, blocked: blocked.slice(0, 50) };
}
