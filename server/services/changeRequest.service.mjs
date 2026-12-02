import { prisma } from '../../db/client.mjs';
import { record } from './audit.mjs';
import * as products from './product.service.mjs';
import { ValidationError, NotFoundError, ConflictError, AppError } from '../errors.mjs';

/* ============================================================
   EXTERNAL CHANGE REQUESTS
   ============================================================
   CASA (or anything else behind the same shared secret) cannot
   write the Product Master directly -- the ERP is the master,
   stated throughout this schema. What it can do is ASK, and a
   person with integration:request:approve decides. approve() goes
   through product.service.mjs#update(), the exact function a
   person editing the Product Master by hand uses -- there is no
   second, weaker path from the outside to the same column.

   LOOP PREVENTION, CONCRETELY. Every outbound push this ERP makes
   carries a correlationId on its IntegrationEvent row (null for an
   ordinary edit; the ChangeRequest's own id, once approved — see
   approve() below). Before create() accepts a new external
   request, it checks whether that same correlationId already
   exists as one of THIS ERP's own outbound events. If it does, the
   "external change" is this ERP's own acknowledgement reflected
   back at it, not a new fact from outside, and it is refused
   rather than spawning a second request for a person to approve
   forever.
   ============================================================ */

export const ALLOWED_FIELDS = ['thicknessMm', 'mrp', 'sellingPrice', 'size', 'categoryId'];

function parseValue(field, raw) {
  if (field === 'size') return String(raw);
  if (field === 'categoryId') return String(raw);
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new ValidationError([{ field: 'requestedValue', message: '"' + raw + '" is not a number.' }]);
  return n;
}

export async function create({ sourceSystem, correlationId, sku, field, requestedValue, reason, requestedByExternalUser }) {
  const fields = [];
  if (!sourceSystem) fields.push({ field: 'sourceSystem', message: 'sourceSystem is required.' });
  if (!correlationId) fields.push({ field: 'correlationId', message: 'correlationId is required.' });
  if (!sku) fields.push({ field: 'sku', message: 'sku is required.' });
  if (!field) fields.push({ field: 'field', message: 'field is required.' });
  if (requestedValue === undefined || requestedValue === null || requestedValue === '') {
    fields.push({ field: 'requestedValue', message: 'requestedValue is required.' });
  }
  if (field && !ALLOWED_FIELDS.includes(field)) {
    fields.push({ field: 'field', message: '"' + field + '" is not a field that can be requested. Allowed: ' + ALLOWED_FIELDS.join(', ') + '.' });
  }
  if (fields.length) throw new ValidationError(fields);

  // ── loop prevention ──────────────────────────────────────
  const echoOfOwnEvent = await prisma.integrationEvent.findFirst({ where: { correlationId } });
  if (echoOfOwnEvent) {
    throw new AppError(
      'This correlationId belongs to an event this ERP already sent outbound. '
      + 'Refusing to treat the ERP\'s own acknowledgement as a new external change.',
      { status: 409, code: 'LOOP_DETECTED' },
    );
  }

  // ── idempotency: the same request twice is the same request ──
  const existing = await prisma.changeRequest.findUnique({
    where: { sourceSystem_correlationId: { sourceSystem, correlationId } },
  });
  if (existing) return shape(existing);

  const product = await prisma.product.findUnique({ where: { sku } });
  if (!product) throw new NotFoundError('A product with SKU ' + sku);

  parseValue(field, requestedValue); // throws if malformed; result unused here

  const created = await prisma.changeRequest.create({
    data: {
      sourceSystem, correlationId, requestedByExternalUser: requestedByExternalUser ?? null,
      productId: product.id, field, requestedValue: String(requestedValue),
      previousValue: product[field] === null || product[field] === undefined ? null : String(product[field]),
      reason: reason ?? null,
    },
  });

  await record(prisma, {
    entityType: 'ChangeRequest',
    entityId: created.id,
    action: 'CREATE',
    summary: sourceSystem + ' requested ' + field + ' = ' + requestedValue + ' on ' + sku,
  });

  return shape(created);
}

export async function list({ status, productId } = {}) {
  const rows = await prisma.changeRequest.findMany({
    where: { ...(status ? { status } : {}), ...(productId ? { productId } : {}) },
    orderBy: { createdAt: 'desc' },
    include: { product: { select: { id: true, sku: true, name: true } }, decidedBy: { select: { id: true, name: true } } },
  });
  return { rows: rows.map(shape) };
}

export async function get(id) {
  const row = await prisma.changeRequest.findUnique({
    where: { id },
    include: { product: { select: { id: true, sku: true, name: true } }, decidedBy: { select: { id: true, name: true } } },
  });
  if (!row) throw new NotFoundError('Change request');
  return shape(row);
}

/**
 * Apply the request, through the SAME product.service.mjs#update()
 * a person editing the Product Master by hand uses.
 *
 * ORDERING, DELIBERATE: the product is updated FIRST; the request
 * is marked APPROVED only once that succeeds. The two are not one
 * atomic transaction across both tables -- if marking APPROVED
 * itself then failed, the product would already carry the new
 * value with the request still PENDING, which is safe to retry
 * (re-approving re-applies the same value) and never the reverse:
 * a request marked APPROVED whose product was never actually
 * touched.
 */
export async function approve(id, actor, note) {
  const request = await prisma.changeRequest.findUnique({ where: { id }, include: { product: true } });
  if (!request) throw new NotFoundError('Change request');
  if (request.status !== 'PENDING') {
    throw new ConflictError('This request is already ' + request.status.toLowerCase() + '.');
  }

  const value = parseValue(request.field, request.requestedValue);
  if (request.field === 'categoryId') {
    const category = await prisma.productCategory.findUnique({ where: { id: value } });
    if (!category) throw new ValidationError([{ field: 'requestedValue', message: 'No such category.' }]);
  }

  await products.update(request.productId, { [request.field]: value }, actor, { syncCorrelationId: request.correlationId });

  const after = await prisma.$transaction(async (tx) => {
    const updated = await tx.changeRequest.update({
      where: { id },
      data: { status: 'APPROVED', decidedById: actor?.id ?? null, decidedAt: new Date(), decisionNote: note ?? null },
    });
    await record(tx, {
      entityType: 'ChangeRequest',
      entityId: id,
      action: 'UPDATE',
      actorUserId: actor?.id,
      before: { status: 'PENDING' },
      after: { status: 'APPROVED' },
      summary: 'Approved: ' + request.field + ' = ' + request.requestedValue + ' on ' + request.product.sku,
    });
    return updated;
  });

  return shape(after);
}

export async function reject(id, actor, note) {
  if (!note || !String(note).trim()) {
    throw new ValidationError([{ field: 'decisionNote', message: 'A reason is required to reject a change request.' }]);
  }
  const request = await prisma.changeRequest.findUnique({ where: { id }, include: { product: true } });
  if (!request) throw new NotFoundError('Change request');
  if (request.status !== 'PENDING') {
    throw new ConflictError('This request is already ' + request.status.toLowerCase() + '.');
  }

  return prisma.$transaction(async (tx) => {
    const after = await tx.changeRequest.update({
      where: { id },
      data: { status: 'REJECTED', decidedById: actor?.id ?? null, decidedAt: new Date(), decisionNote: note },
    });
    await record(tx, {
      entityType: 'ChangeRequest',
      entityId: id,
      action: 'UPDATE',
      actorUserId: actor?.id,
      before: { status: 'PENDING' },
      after: { status: 'REJECTED' },
      summary: 'Rejected (' + note + '): ' + request.field + ' = ' + request.requestedValue + ' on ' + request.product.sku,
    });
    return shape(after);
  });
}

function shape(r) {
  return {
    id: r.id,
    sourceSystem: r.sourceSystem,
    correlationId: r.correlationId,
    requestedByExternalUser: r.requestedByExternalUser,
    product: r.product ?? { id: r.productId },
    field: r.field,
    requestedValue: r.requestedValue,
    previousValue: r.previousValue,
    reason: r.reason,
    status: r.status,
    decidedBy: r.decidedBy ?? null,
    decidedAt: r.decidedAt,
    decisionNote: r.decisionNote,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}
