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

/**
 * Permanently delete every catalog in the Bin -- cascading first
 * into its OWN products still in the Bin, since a catalog's real
 * SQL DELETE is refused outright while any product (archived or
 * not) still points to it. Not all-or-nothing: each catalog is
 * attempted on its own, so one blocked by a product with real
 * history (or any product that is not itself in the Bin) does not
 * stop the rest -- it is reported back by name and reason instead,
 * still sitting safely in the Bin.
 */
export async function deleteAllPermanently(actor) {
  const rows = await prisma.collection.findMany({
    where: { archivedAt: { not: null } },
    select: { id: true, name: true, brand: { select: { name: true } } },
  });
  let deleted = 0;
  const blocked = [];
  for (const row of rows) {
    const binnedProducts = await prisma.product.findMany({
      where: { collectionId: row.id, archivedAt: { not: null } },
      select: { id: true },
    });
    for (const p of binnedProducts) {
      try {
        // eslint-disable-next-line no-await-in-loop
        await productService.deletePermanently(p.id, actor);
      } catch {
        // Left as is -- the catalog's own delete below reports
        // why, naming this product (or another like it) as the
        // reason, rather than failing silently here.
      }
    }
    try {
      // eslint-disable-next-line no-await-in-loop
      await deletePermanently(row.id, actor);
      deleted += 1;
    } catch (err) {
      if (err instanceof NotFoundError) continue; // already gone
      blocked.push({ id: row.id, label: row.brand.name + ' ' + row.name, reason: err.message });
    }
  }
  return { attempted: rows.length, deleted, blocked };
}

/**
 * Archives every not-yet-archived catalog (Control Panel "delete
 * all Catalogue Structure data"), cascading to each one's products
 * the same way a single archive() does.
 */
export async function archiveAll(actor) {
  const collections = await prisma.collection.findMany({ where: { archivedAt: null }, select: { id: true } });
  let catalogsArchived = 0;
  let productsArchived = 0;
  for (const c of collections) {
    // eslint-disable-next-line no-await-in-loop
    const result = await archive(c.id, actor, 'Bulk delete of all Catalogue Structure data.');
    catalogsArchived += 1;
    productsArchived += result.productsArchived;
  }
  return { catalogsFound: collections.length, catalogsArchived, productsArchived };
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
