import { randomUUID } from 'node:crypto';
import { prisma } from '../../db/client.mjs';
import { normaliseName, normaliseCode, similarity, REVIEW_THRESHOLD } from './normalise.mjs';
import { record } from './audit.mjs';
import { ValidationError, NotFoundError, ConflictError, NeedsReviewError } from '../errors.mjs';
import { KNOWN_STALE_COLLECTIONS } from './knownStaleBrands.mjs';
import { displaySize } from '../import/mapping.mjs';
import * as productService from './product.service.mjs';

/* ============================================================
   PRODUCT HEADS  (SERIES)
   ============================================================
   "Kajaria Neo Sapien" is ONE head. Grey, Brown and Blue are
   three variants under it. The rule this service exists to keep
   is that adding a colour never creates a second head -- which in
   practice means catching the duplicate at creation, because once
   two heads exist the variants are split between them and nobody
   notices until a report is wrong.

   STORED IN `collections`. The table was created in step 2 before
   the term "Product Head" was agreed; they are the same thing.
   ============================================================ */

export async function list({ search, brandId, categoryId, isActive, hideFullyArchived, includeArchived, archivedOnly, page = 1, pageSize = 50 } = {}) {
  const where = {
    ...(archivedOnly ? { archivedAt: { not: null } } : includeArchived ? {} : { archivedAt: null }),
    ...(brandId ? { brandId } : {}),
    ...(categoryId ? { categoryId } : {}),
    ...(isActive === undefined ? {} : { isActive }),
    ...(search ? { OR: [
      { name: { contains: search, mode: 'insensitive' } },
      { displayName: { contains: search, mode: 'insensitive' } },
    ] } : {}),
    ...(hideFullyArchived ? { NOT: { OR: KNOWN_STALE_COLLECTIONS.map(([brandName, collectionName]) => ({
      brand: { name: { equals: brandName, mode: 'insensitive' } },
      name: { equals: collectionName, mode: 'insensitive' },
    })) } } : {}),
  };

  const [rows, total] = await Promise.all([
    prisma.collection.findMany({
      where,
      orderBy: [{ brand: { name: 'asc' } }, { name: 'asc' }],
      skip: (page - 1) * pageSize,
      take: pageSize,
      include: {
        brand: { select: { id: true, name: true, code: true } },
        category: { select: { id: true, name: true, code: true } },
        _count: { select: { products: true, productLines: true } },
      },
    }),
    prisma.collection.count({ where }),
  ]);

  return {
    rows: rows.map(shape),
    page,
    pageSize,
    total,
    pageCount: Math.max(1, Math.ceil(total / pageSize)),
  };
}

/** One head with every variant under it. */
export async function get(id) {
  const head = await prisma.collection.findUnique({
    where: { id },
    include: {
      brand: { select: { id: true, name: true, code: true } },
      category: { select: { id: true, name: true, code: true } },
      _count: { select: { products: true, productLines: true } },
      products: {
        where: { archivedAt: null },
        orderBy: [{ colour: 'asc' }, { size: 'asc' }],
        select: {
          id: true, sku: true, name: true, colour: true, finish: true,
          size: true, thicknessMm: true, status: true, imageUrl: true,
          purchasePrice: true, sellingPrice: true, mrp: true, priceBasis: true,
          thicknessOverride: true, mrpOverride: true, sellingPriceOverride: true, sizeOverride: true,
          category: { select: { id: true, name: true } },
          inventory: { select: { quantityOnHand: true, warehouseId: true } },
          websiteMapping: { select: { syncStatus: true } },
        },
      },
    },
  });
  if (!head) throw new NotFoundError('Product head');

  const variants = head.products.map((v) => ({
    id: v.id,
    sku: v.sku,
    name: v.name,
    colour: v.colour,
    finish: v.finish,
    size: displaySize(v.size),
    thicknessMm: v.thicknessMm === null ? null : Number(v.thicknessMm),
    status: v.status,
    imageUrl: v.imageUrl,
    purchasePrice: Number(v.purchasePrice),
    sellingPrice: Number(v.sellingPrice),
    mrp: v.mrp === null ? null : Number(v.mrp),
    priceBasis: v.priceBasis,
    category: v.category ?? null,
    overrides: {
      thicknessMm: v.thicknessOverride, mrp: v.mrpOverride,
      sellingPrice: v.sellingPriceOverride, size: v.sizeOverride,
    },
    syncStatus: v.websiteMapping?.syncStatus ?? null,
    // Read-only, from the inventory the step-2 ledger maintains.
    // Product Master never writes this.
    quantityOnHand: v.inventory.reduce((s, i) => s + Number(i.quantityOnHand), 0),
  }));

  return {
    ...shape(head),
    variants,
    stats: summarise(variants),
  };
}

/** What the catalog detail screen needs beyond the plain list:
 *  distributions and ranges, computed from the variants already
 *  read rather than a second query. */
function summarise(variants) {
  const count = (key) => {
    const counts = {};
    for (const v of variants) {
      const k = v[key] === null || v[key] === undefined ? 'Not set' : String(v[key]);
      counts[k] = (counts[k] ?? 0) + 1;
    }
    return counts;
  };
  const numbers = (key) => variants.map((v) => v[key]).filter((n) => n !== null && Number.isFinite(n));
  const range = (key) => {
    const ns = numbers(key);
    return ns.length ? { min: Math.min(...ns), max: Math.max(...ns) } : null;
  };

  return {
    thicknessDistribution: count('thicknessMm'),
    sizeDistribution: count('size'),
    mrpRange: range('mrp'),
    sellingPriceRange: range('sellingPrice'),
    syncStatus: count('syncStatus'),
  };
}

/**
 * Heads in the same brand whose name is close to this one.
 *
 * Scoped to the brand AND, where given, the category — because
 * "Verona" under Somany and "Verona" under Morson are genuinely
 * different ranges, and flagging them as duplicates of each other
 * would train people to click past the warning.
 */
export async function findSimilar({ name, brandId, categoryId, excludeId }) {
  const wanted = normaliseName(name);
  if (!wanted || !brandId) return [];

  const siblings = await prisma.collection.findMany({
    where: {
      brandId,
      ...(categoryId ? { OR: [{ categoryId }, { categoryId: null }] } : {}),
    },
    select: { id: true, name: true, categoryId: true, _count: { select: { products: true } } },
  });

  return siblings
    .filter((c) => c.id !== excludeId)
    .map((c) => ({
      id: c.id,
      name: c.name,
      variantCount: c._count.products,
      score: Number(similarity(wanted, c.name).toFixed(3)),
    }))
    .filter((c) => c.score >= REVIEW_THRESHOLD)
    .sort((a, b) => b.score - a.score)
    .slice(0, 5);
}

export async function create({ name, displayName, brandId, categoryId, code, description, coverImageUrl, catalogueDocumentUrl, isActive = true, confirmDistinct = false }, actor) {
  const fields = [];
  if (!String(name ?? '').trim()) fields.push({ field: 'name', message: 'Product head name is required.' });
  if (!brandId) fields.push({ field: 'brandId', message: 'Brand is required.' });
  if (fields.length) throw new ValidationError(fields);

  const brand = await prisma.brand.findUnique({ where: { id: brandId } });
  if (!brand) throw new ValidationError([{ field: 'brandId', message: 'No such brand.' }]);

  if (categoryId) {
    const category = await prisma.productCategory.findUnique({ where: { id: categoryId } });
    if (!category) throw new ValidationError([{ field: 'categoryId', message: 'No such category.' }]);
  }

  const cleanName = String(name).replace(/\s+/g, ' ').trim();

  const exact = await prisma.collection.findFirst({
    where: { brandId, name: { equals: cleanName, mode: 'insensitive' } },
  });
  if (exact) {
    throw new ConflictError(
      brand.name + ' already has a product head called "' + exact.name + '".',
      { existingId: exact.id, existingName: exact.name },
    );
  }

  /* NEAR-MATCHES GO TO A PERSON. The brief is explicit: do not
     automatically merge products on similar names; an ambiguous
     match requires human review. So this refuses with the
     candidates attached rather than guessing either way. */
  if (!confirmDistinct) {
    const similar = await findSimilar({ name: cleanName, brandId, categoryId });
    if (similar.length > 0) {
      throw new NeedsReviewError(
        brand.name + ' already has a product head with a very similar name. '
        + 'If this is the same series, add a variant to it instead of creating a second head.',
        similar,
      );
    }
  }

  return prisma.$transaction(async (tx) => {
    const head = await tx.collection.create({
      data: {
        brandId,
        categoryId: categoryId ?? null,
        name: cleanName,
        displayName: displayName ? String(displayName).trim() : null,
        code: await freeCode(tx, brandId, normaliseCode(code) || normaliseCode(cleanName).slice(0, 8) || 'HEAD'),
        description: description ?? null,
        coverImageUrl: coverImageUrl ?? null,
        catalogueDocumentUrl: catalogueDocumentUrl ?? null,
        isActive,
      },
      include: {
        brand: { select: { id: true, name: true, code: true } },
        category: { select: { id: true, name: true, code: true } },
        _count: { select: { products: true } },
      },
    });

    await record(tx, {
      entityType: 'ProductHead',
      entityId: head.id,
      action: 'CREATE',
      actorUserId: actor?.id,
      after: { name: head.name, code: head.code, brandId, categoryId: categoryId ?? null },
      summary: 'Created product head ' + brand.name + ' ' + head.name,
    });

    return shape(head);
  });
}

export async function update(id, patch, actor) {
  const before = await prisma.collection.findUnique({ where: { id } });
  if (!before) throw new NotFoundError('Product head');

  const data = {};
  if (patch.name !== undefined) {
    const cleanName = String(patch.name).replace(/\s+/g, ' ').trim();
    if (!cleanName) throw new ValidationError([{ field: 'name', message: 'Product head name is required.' }]);
    if (normaliseName(cleanName) !== normaliseName(before.name)) {
      const clash = await prisma.collection.findFirst({
        where: { brandId: before.brandId, name: { equals: cleanName, mode: 'insensitive' }, id: { not: id } },
      });
      if (clash) throw new ConflictError('This brand already has a head called "' + clash.name + '".');
    }
    data.name = cleanName;
  }
  if (patch.displayName !== undefined) data.displayName = patch.displayName ? String(patch.displayName).trim() : null;
  if (patch.description !== undefined) data.description = patch.description;
  if (patch.coverImageUrl !== undefined) data.coverImageUrl = patch.coverImageUrl;
  if (patch.catalogueDocumentUrl !== undefined) data.catalogueDocumentUrl = patch.catalogueDocumentUrl;
  if (patch.isActive !== undefined) data.isActive = patch.isActive;

  if (patch.categoryId !== undefined) {
    if (patch.categoryId) {
      const category = await prisma.productCategory.findUnique({ where: { id: patch.categoryId } });
      if (!category) throw new ValidationError([{ field: 'categoryId', message: 'No such category.' }]);
    }
    data.categoryId = patch.categoryId || null;
  }

  /* MOVING A HEAD TO ANOTHER BRAND IS REFUSED. Every SKU under it
     carries the old brand's code, and the head's variants would
     then claim a brand their own identifiers contradict. Create
     the head under the right brand and move the variants
     deliberately. */
  if (patch.brandId !== undefined && patch.brandId !== before.brandId) {
    const count = await prisma.product.count({ where: { collectionId: id } });
    if (count > 0) {
      throw new ConflictError(
        'This product head cannot be moved to another brand: its '
        + count + ' variant(s) carry SKUs built from the current brand code.',
        { variantCount: count },
      );
    }
    data.brandId = patch.brandId;
  }

  return prisma.$transaction(async (tx) => {
    const after = await tx.collection.update({
      where: { id },
      data,
      include: {
        brand: { select: { id: true, name: true, code: true } },
        category: { select: { id: true, name: true, code: true } },
        _count: { select: { products: true } },
      },
    });
    await record(tx, {
      entityType: 'ProductHead',
      entityId: id,
      action: 'UPDATE',
      actorUserId: actor?.id,
      before,
      after,
      summary: 'Updated product head ' + after.name,
    });
    return shape(after);
  });
}

/**
 * Archive — Control Panel's "delete this catalog". Same pattern as
 * Product.archive(): a real DELETE is never attempted, because a
 * catalog with any variant history would orphan it. Archiving also
 * cascades to archiving every one of its own, not-yet-archived
 * products, so the catalog and its products disappear from
 * Catalogue Structure, Product Master and outbox.service.mjs's
 * eligible-product queries together -- never only one of the two.
 */
export async function archive(id, actor, reason) {
  const before = await prisma.collection.findUnique({
    where: { id },
    select: { id: true, name: true, archivedAt: true, brand: { select: { name: true } } },
  });
  if (!before) throw new NotFoundError('Product head');
  if (before.archivedAt) throw new ConflictError('This catalog is already archived.');

  const after = await prisma.$transaction(async (tx) => {
    const updated = await tx.collection.update({
      where: { id },
      data: { archivedAt: new Date(), archivedById: actor?.id ?? null },
      include: {
        brand: { select: { id: true, name: true, code: true } },
        category: { select: { id: true, name: true, code: true } },
        _count: { select: { products: true } },
      },
    });
    await record(tx, {
      entityType: 'ProductHead',
      entityId: id,
      action: 'DELETE',
      actorUserId: actor?.id,
      after: { archivedAt: updated.archivedAt },
      summary: 'Archived catalog ' + before.brand.name + ' ' + before.name
        + (reason ? '. Reason: ' + reason : ''),
    });
    return updated;
  });

  const activeProducts = await prisma.product.findMany({
    where: { collectionId: id, archivedAt: null },
    select: { id: true },
  });
  let productsArchived = 0;
  for (const p of activeProducts) {
    // eslint-disable-next-line no-await-in-loop
    await productService.archive(p.id, actor, 'Its catalog "' + before.name + '" was deleted.');
    productsArchived += 1;
  }

  return { ...shape(after), productsArchived };
}

export async function restore(id, actor) {
  const before = await prisma.collection.findUnique({ where: { id }, select: { id: true, name: true, archivedAt: true } });
  if (!before) throw new NotFoundError('Product head');
  if (!before.archivedAt) throw new ConflictError('This catalog is not archived.');

  const after = await prisma.$transaction(async (tx) => {
    const updated = await tx.collection.update({
      where: { id },
      data: { archivedAt: null, archivedById: null },
      include: {
        brand: { select: { id: true, name: true, code: true } },
        category: { select: { id: true, name: true, code: true } },
        _count: { select: { products: true } },
      },
    });
    await record(tx, {
      entityType: 'ProductHead',
      entityId: id,
      action: 'UPDATE',
      actorUserId: actor?.id,
      summary: 'Restored catalog ' + before.name + ' from the bin',
    });
    return updated;
  });
  return shape(after);
}

/**
 * Permanently delete -- a REAL SQL DELETE, unlike archive()/
 * restore() above. Only ever allowed from the Bin (the catalog
 * must already be archived). The database still refuses outright
 * if any of its own products (or product lines) still exist --
 * collectionId is onDelete: Restrict on both -- so a catalog's
 * products must be permanently deleted first; that refusal is
 * surfaced as a clear error, never worked around.
 */
export async function deletePermanently(id, actor) {
  const before = await prisma.collection.findUnique({
    where: { id },
    select: { id: true, name: true, archivedAt: true, brand: { select: { name: true } } },
  });
  if (!before) throw new NotFoundError('Product head');
  if (!before.archivedAt) throw new ConflictError('Only a catalog already in the Bin can be permanently deleted. Delete it first.');

  try {
    await prisma.$transaction(async (tx) => {
      await tx.collection.delete({ where: { id } });
      await record(tx, {
        entityType: 'ProductHead',
        entityId: id,
        action: 'DELETE',
        actorUserId: actor?.id,
        summary: 'Permanently deleted catalog ' + before.brand.name + ' ' + before.name + ' from the Bin.',
      });
    });
  } catch (err) {
    throw productService.friendlyRestrictError(err, 'catalog') ?? err;
  }
  return { id };
}

/** One real SQL DELETE for the WHOLE batch of catalog ids -- see
 *  product.service.mjs's deleteProductBatch, the same idea here. */
async function deleteCollectionBatch(ids, actor) {
  return prisma.$transaction(async (tx) => {
    const result = await tx.collection.deleteMany({ where: { id: { in: ids }, archivedAt: { not: null } } });
    if (result.count > 0) {
      await record(tx, {
        entityType: 'ProductHead',
        entityId: randomUUID(),
        action: 'DELETE',
        actorUserId: actor?.id,
        summary: 'Permanently deleted ' + result.count + ' catalog(s) in bulk from the Bin.',
      });
    }
    return result.count;
  });
}

/** The two Restrict relations that can block a real SQL DELETE of
 *  a Collection -- Product.collectionId and ProductLine.collectionId
 *  in schema.prisma. Read here in bulk, same reasoning as
 *  product.service.mjs's PRODUCT_RESTRICT_RELATIONS. */
const COLLECTION_RESTRICT_RELATIONS = [
  ['product', 'products'],
  ['productLine', 'product lines'],
];

/** Which of a whole batch of catalog ids cannot be deleted, and by
 *  what -- two fixed queries regardless of how many turn out
 *  blocked, instead of a round trip per blocked catalog. */
async function findBlockedCollectionIds(ids) {
  const labelById = new Map();
  for (const [relation, label] of COLLECTION_RESTRICT_RELATIONS) {
    const rows = await prisma[relation].findMany({
      where: { collectionId: { in: ids } },
      distinct: ['collectionId'],
      select: { collectionId: true },
    });
    for (const row of rows) {
      if (!labelById.has(row.collectionId)) labelById.set(row.collectionId, label);
    }
  }
  return labelById;
}

/** Same up-front-detection as product.service.mjs's
 *  deletePermanentlyInBatches, for catalogs: the blocked ones are
 *  found with two fixed queries, then one DELETE covers every
 *  remaining clean id. */
/* Same five-second transaction ceiling the products path hits --
   see DELETE_CHUNK in product.service.mjs. Far fewer catalogs than
   products, but a Bin holding hundreds of them is deleted over a
   network all the same, so it is chunked for the same reason. */
const DELETE_CHUNK = 500;

async function deleteCollectionsPermanentlyInBatches(ids, actor) {
  if (ids.length === 0) return { deleted: 0, blocked: [] };
  const labelById = await findBlockedCollectionIds(ids);
  const deletableIds = ids.filter((id) => !labelById.has(id));
  let deleted = 0;
  for (let i = 0; i < deletableIds.length; i += DELETE_CHUNK) {
    // eslint-disable-next-line no-await-in-loop
    deleted += await deleteCollectionBatch(deletableIds.slice(i, i + DELETE_CHUNK), actor);
  }
  const blocked = [...labelById.entries()].map(([id, label]) => ({
    id,
    reason: 'This catalog cannot be permanently deleted: it still has ' + label
      + ' the database refuses to orphan. It stays safely in the Bin -- restore it, or leave it there.',
  }));
  return { deleted, blocked };
}

/**
 * Permanently delete every catalog in the Bin -- cascading first
 * into every one of THEIR OWN products still in the Bin, in one
 * pass across all of them, since a catalog's real SQL DELETE is
 * refused outright while any product (archived or not) still
 * points to it. Not all-or-nothing: a catalog blocked by a product
 * with real history (or any product that is not itself in the
 * Bin) does not stop the rest -- it is reported back by name and
 * reason instead, still sitting safely in the Bin. Each step is a
 * handful of batched SQL statements, not one round trip per row,
 * so this stays fast whether the Bin holds ten catalogs or ten
 * thousand.
 */
export async function deleteAllPermanently(actor) {
  const rows = await prisma.collection.findMany({
    where: { archivedAt: { not: null } },
    select: { id: true, name: true, brand: { select: { name: true } } },
  });
  const collectionIds = rows.map((r) => r.id);

  const binnedProducts = await prisma.product.findMany({
    where: { collectionId: { in: collectionIds }, archivedAt: { not: null } },
    select: { id: true },
  });
  await productService.deletePermanentlyInBatches(binnedProducts.map((p) => p.id), actor);

  const result = await deleteCollectionsPermanentlyInBatches(collectionIds, actor);
  const labelById = new Map(rows.map((r) => [r.id, r.brand.name + ' ' + r.name]));
  return {
    attempted: rows.length,
    deleted: result.deleted,
    blocked: result.blocked.map((b) => ({ id: b.id, label: labelById.get(b.id), reason: b.reason })),
  };
}

/**
 * Archives every not-yet-archived catalog, and every one of their
 * still-active products, in one transaction of two bulk SQL
 * statements -- not a per-catalog loop each calling archive() (its
 * own SELECT, UPDATE and audit INSERT, then its own per-product
 * loop underneath). Archiving can never be refused (no restrict
 * relation blocks setting archivedAt), so a bulk statement cannot
 * get anything wrong that the row-by-row version would have caught.
 */
export async function archiveAll(actor) {
  const collections = await prisma.collection.findMany({ where: { archivedAt: null }, select: { id: true } });
  const collectionIds = collections.map((c) => c.id);
  if (collectionIds.length === 0) return { catalogsFound: 0, catalogsArchived: 0, productsArchived: 0 };

  const [catalogsArchived, productsArchived] = await prisma.$transaction(async (tx) => {
    const products = await tx.product.updateMany({
      where: { collectionId: { in: collectionIds }, archivedAt: null },
      data: { archivedAt: new Date(), archivedById: actor?.id ?? null, updatedById: actor?.id ?? null },
    });
    const catalogs = await tx.collection.updateMany({
      where: { id: { in: collectionIds } },
      data: { archivedAt: new Date(), archivedById: actor?.id ?? null },
    });
    await record(tx, {
      entityType: 'ProductHead',
      entityId: randomUUID(),
      action: 'DELETE',
      actorUserId: actor?.id,
      summary: 'Bulk-archived ' + catalogs.count + ' catalog(s) and ' + products.count
        + ' of their product(s) (Control Panel "delete all Catalogue Structure data").',
    });
    return [catalogs.count, products.count];
  });

  return { catalogsFound: collectionIds.length, catalogsArchived, productsArchived };
}

function shape(head) {
  return {
    id: head.id,
    code: head.code,
    name: head.name,
    // What the studio calls this catalog on screen; falls back to
    // the source name when nobody has set one.
    displayName: head.displayName ?? head.name,
    description: head.description ?? null,
    coverImageUrl: head.coverImageUrl ?? null,
    catalogueDocumentUrl: head.catalogueDocumentUrl ?? null,
    isActive: head.isActive,
    isArchived: head.archivedAt !== null && head.archivedAt !== undefined,
    archivedAt: head.archivedAt ?? null,
    brand: head.brand ?? null,
    category: head.category ?? null,
    productCount: head._count?.productLines ?? 0,
    variantCount: head._count?.products ?? 0,
    // Catalog-wide defaults. Read-only here -- only the bulk-update
    // engine (catalogBulkUpdate.mjs) is allowed to change one, so
    // that a default and the variants that follow it never drift
    // out of step with each other.
    defaults: {
      thicknessMm: head.defaultThicknessMm === undefined || head.defaultThicknessMm === null ? null : Number(head.defaultThicknessMm),
      mrp: head.defaultMrp === undefined || head.defaultMrp === null ? null : Number(head.defaultMrp),
      sellingPrice: head.defaultSellingPrice === undefined || head.defaultSellingPrice === null ? null : Number(head.defaultSellingPrice),
      size: head.defaultSize ?? null,
    },
    createdAt: head.createdAt,
    updatedAt: head.updatedAt,
  };
}

async function freeCode(tx, brandId, wanted) {
  let code = wanted;
  for (let n = 2; n < 50; n += 1) {
    const taken = await tx.collection.findUnique({
      where: { brandId_code: { brandId, code } }, select: { id: true },
    });
    if (!taken) return code;
    code = wanted.slice(0, 6) + n;
  }
  throw new ConflictError('Could not allocate a product head code.');
}
