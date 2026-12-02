import { prisma } from '../../db/client.mjs';
import { normaliseCode } from './normalise.mjs';
import { record } from './audit.mjs';
import { ValidationError, NotFoundError, ConflictError } from '../errors.mjs';

/* ============================================================
   APPLICATION CATEGORIES — WHERE A PRODUCT IS USED
   ============================================================
   Floor, Wall, Bathroom, Staircase, Swimming Pool and so on. A
   database-backed list, editable from Settings, so adding one
   later ("Terrace") is a row, not a deployment -- the brief's own
   requirement for this screen.

   A category already attached to a product is deactivated, never
   deleted: the rows under product_application_categories would
   either dangle or silently disappear from products that still
   carry it.
   ============================================================ */

export async function list({ includeInactive = false } = {}) {
  const rows = await prisma.applicationCategory.findMany({
    where: includeInactive ? {} : { isActive: true },
    orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    include: { _count: { select: { products: true } } },
  });
  return { rows: rows.map(shape) };
}

export async function create({ name, code, isActive = true }, actor) {
  if (!String(name ?? '').trim()) throw new ValidationError([{ field: 'name', message: 'Category name is required.' }]);
  const cleanName = String(name).replace(/\s+/g, ' ').trim();
  const cleanCode = normaliseCode(code) || normaliseCode(cleanName).replace(/-/g, '_') || 'CATEGORY';

  const exists = await prisma.applicationCategory.findUnique({ where: { code: cleanCode } });
  if (exists) throw new ConflictError('A category with the code "' + cleanCode + '" already exists.');

  const maxOrder = await prisma.applicationCategory.aggregate({ _max: { sortOrder: true } });

  return prisma.$transaction(async (tx) => {
    const created = await tx.applicationCategory.create({
      data: { code: cleanCode, name: cleanName, isActive, sortOrder: (maxOrder._max.sortOrder ?? -1) + 1 },
    });
    await record(tx, {
      entityType: 'ApplicationCategory',
      entityId: created.id,
      action: 'CREATE',
      actorUserId: actor?.id,
      after: { code: created.code, name: created.name },
      summary: 'Created application category ' + created.name,
    });
    return shape({ ...created, _count: { products: 0 } });
  });
}

export async function update(id, patch, actor) {
  const before = await prisma.applicationCategory.findUnique({ where: { id } });
  if (!before) throw new NotFoundError('Application category');

  const data = {};
  if (patch.name !== undefined) {
    const cleanName = String(patch.name).replace(/\s+/g, ' ').trim();
    if (!cleanName) throw new ValidationError([{ field: 'name', message: 'Category name is required.' }]);
    data.name = cleanName;
  }
  if (patch.isActive !== undefined) data.isActive = patch.isActive;
  if (patch.sortOrder !== undefined) data.sortOrder = Number(patch.sortOrder);
  // `code` is not editable: nothing in this schema stores it as a
  // free-text tag, but keeping it fixed means a saved filter or
  // report that reads the code never silently points at something
  // else.

  return prisma.$transaction(async (tx) => {
    const after = await tx.applicationCategory.update({ where: { id }, data });
    await record(tx, {
      entityType: 'ApplicationCategory',
      entityId: id,
      action: 'UPDATE',
      actorUserId: actor?.id,
      before,
      after,
      summary: 'Updated application category ' + after.name,
    });
    return shape({ ...after, _count: { products: before._count?.products ?? undefined } });
  });
}

/** Activate or deactivate. Never deleted while products still carry it. */
export async function setActive(id, isActive, actor) {
  return update(id, { isActive }, actor);
}

/**
 * Move one category up or down the display order, by swapping
 * sortOrder with its nearest active neighbour in that direction.
 */
export async function reorder(id, direction, actor) {
  const rows = await prisma.applicationCategory.findMany({ orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }] });
  const index = rows.findIndex((r) => r.id === id);
  if (index === -1) throw new NotFoundError('Application category');

  const swapWith = direction === 'up' ? index - 1 : index + 1;
  if (swapWith < 0 || swapWith >= rows.length) return { rows: rows.map(shape) };

  const a = rows[index];
  const b = rows[swapWith];
  await prisma.$transaction([
    prisma.applicationCategory.update({ where: { id: a.id }, data: { sortOrder: b.sortOrder } }),
    prisma.applicationCategory.update({ where: { id: b.id }, data: { sortOrder: a.sortOrder } }),
  ]);
  await record(prisma, {
    entityType: 'ApplicationCategory',
    entityId: a.id,
    action: 'UPDATE',
    actorUserId: actor?.id,
    summary: 'Moved application category ' + a.name + ' ' + direction,
  });

  return list({ includeInactive: true });
}

function shape(c) {
  return {
    id: c.id,
    code: c.code,
    name: c.name,
    sortOrder: c.sortOrder,
    isActive: c.isActive,
    productCount: c._count?.products ?? 0,
  };
}
