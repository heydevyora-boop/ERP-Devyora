import { prisma } from '../../db/client.mjs';
import { validateProduct } from './productRules.mjs';
import { createWithSku, candidateSku, skuReviewNotes } from './sku.mjs';
import { record } from './audit.mjs';
import { enqueueProductSync } from './outbox.service.mjs';
import { normaliseName } from './normalise.mjs';
import { displaySize } from '../import/mapping.mjs';
import { randomUUID } from 'node:crypto';
import { ValidationError, NotFoundError, ConflictError, NeedsReviewError } from '../errors.mjs';

/* ============================================================
   PRODUCT VARIANTS — THE PRODUCT MASTER
   ============================================================

   A row in `products` IS a variant: it carries the SKU, the
   colour, the finish, the size and the two prices. Three of them
   under one Product Head are Neo Sapien in Grey, Brown and Blue.

   THREE RULES THIS SERVICE KEEPS

   1. A SKU IS ISSUED ONCE. create() allocates it; update() cannot
      touch it. Renaming a product does not renumber it, because
      every order line and stock movement already quotes the old
      number.

   2. STOCK IS READ, NEVER WRITTEN. Every quantity returned here
      comes from InventoryBalance, which only the step-2 ledger
      writes. There is no path from this file to a stock figure --
      deliberately, and that stays true until the inventory phase.

   3. PRODUCTS WITH HISTORY ARE ARCHIVED, NOT DELETED. The
      database refuses to delete one anyway; archive() is the
      supported answer and keeps the movements that explain where
      the stock went.
   ============================================================ */

const LIST_SELECT = {
  id: true, sku: true, name: true, size: true, lengthMm: true, widthMm: true,
  thicknessMm: true, finish: true, colour: true, uom: true, piecesPerUnit: true,
  areaSqftPerUnit: true, purchasePrice: true, sellingPrice: true, mrp: true,
  priceBasis: true, hsnCode: true, reorderLevel: true, imageUrl: true, driveFileId: true,
  attributes: true, status: true, archivedAt: true, createdAt: true, updatedAt: true,
  collectionId: true,
  // Catalog-default vs manual-override state, read beside the
  // value itself so a screen can label it "inherited" or "set by
  // hand" without a second request.
  thicknessOverride: true, mrpOverride: true, sellingPriceOverride: true, sizeOverride: true,
  brand: { select: { id: true, name: true, code: true } },
  category: { select: { id: true, name: true, code: true } },
  collection: { select: { id: true, name: true, code: true } },
  productLine: { select: { id: true, name: true, code: true } },
  inventory: { select: { warehouseId: true, quantityOnHand: true, quantityReserved: true, reorderLevel: true } },
  applicationCategories: { select: { category: { select: { id: true, code: true, name: true } } } },
};

const SORTABLE = new Set([
  'sku', 'name', 'size', 'colour', 'finish', 'status',
  'purchasePrice', 'sellingPrice', 'createdAt', 'updatedAt',
]);

/**
 * Search, filter, sort and paginate — IN THE DATABASE.
 *
 * Not in the browser, and not by loading the catalogue into
 * memory and slicing it. At ninety products either would work; at
 * nine thousand the page stops loading, and by then the fix is a
 * rewrite of every screen that reads it.
 */
export async function list(query = {}) {
  const {
    search, brandId, categoryId, headId, productLineId, status, colour, finish, size,
    thicknessMm, includeArchived = false, archivedOnly = false,
    sortBy = 'sku', sortDir = 'asc', page = 1, pageSize = 25,
  } = query;

  const take = Math.min(Math.max(Number(pageSize) || 25, 1), 200);
  const skip = (Math.max(Number(page) || 1, 1) - 1) * take;

  const where = {
    ...(archivedOnly ? { archivedAt: { not: null } } : includeArchived ? {} : { archivedAt: null }),
    ...(brandId ? { brandId } : {}),
    ...(categoryId ? { categoryId } : {}),
    ...(headId ? { collectionId: headId } : {}),
    ...(productLineId ? { productLineId } : {}),
    ...(status ? { status: Array.isArray(status) ? { in: status } : status } : {}),
    ...(colour ? { colour: { equals: colour, mode: 'insensitive' } } : {}),
    ...(finish ? { finish: { equals: finish, mode: 'insensitive' } } : {}),
    ...(size ? { size: { equals: size, mode: 'insensitive' } } : {}),
    ...(thicknessMm ? { thicknessMm: Number(thicknessMm) } : {}),
    // One search box across the five things a person actually
    // types: the code, the product, the brand, the series and the
    // colour.
    ...(search
      ? {
        OR: [
          { sku: { contains: search, mode: 'insensitive' } },
          { name: { contains: search, mode: 'insensitive' } },
          { colour: { contains: search, mode: 'insensitive' } },
          { brand: { name: { contains: search, mode: 'insensitive' } } },
          { collection: { name: { contains: search, mode: 'insensitive' } } },
          { productLine: { name: { contains: search, mode: 'insensitive' } } },
        ],
      }
      : {}),
  };

  const orderBy = SORTABLE.has(sortBy)
    ? { [sortBy]: sortDir === 'desc' ? 'desc' : 'asc' }
    : { sku: 'asc' };

  const [rows, total] = await Promise.all([
    prisma.product.findMany({ where, orderBy, skip, take, select: LIST_SELECT }),
    prisma.product.count({ where }),
  ]);

  return {
    rows: rows.map(shape),
    page: Math.max(Number(page) || 1, 1),
    pageSize: take,
    total,
    pageCount: Math.max(1, Math.ceil(total / take)),
  };
}

/** The distinct values the filter dropdowns offer — from the data
 *  itself, so a filter can never list a colour nothing has. */
export async function filterOptions() {
  const [colours, finishes, sizes, thicknesses] = await Promise.all([
    prisma.product.findMany({ where: { colour: { not: null }, archivedAt: null }, distinct: ['colour'], select: { colour: true }, orderBy: { colour: 'asc' } }),
    prisma.product.findMany({ where: { finish: { not: null }, archivedAt: null }, distinct: ['finish'], select: { finish: true }, orderBy: { finish: 'asc' } }),
    prisma.product.findMany({ where: { archivedAt: null }, distinct: ['size'], select: { size: true }, orderBy: { size: 'asc' } }),
    prisma.product.findMany({ where: { thicknessMm: { not: null }, archivedAt: null }, distinct: ['thicknessMm'], select: { thicknessMm: true }, orderBy: { thicknessMm: 'asc' } }),
  ]);
  return {
    colours: colours.map((r) => r.colour),
    finishes: finishes.map((r) => r.finish),
    sizes: sizes.map((r) => r.size),
    thicknesses: thicknesses.map((r) => Number(r.thicknessMm)),
  };
}

/** One variant, in full, with its read-only stock summary. */
export async function get(id) {
  const product = await prisma.product.findUnique({
    where: { id },
    select: {
      ...LIST_SELECT,
      images: {
        orderBy: [{ role: 'asc' }, { sortOrder: 'asc' }],
        select: {
          id: true, url: true, role: true, source: true, isApproved: true,
          altText: true, catalogueName: true, cataloguePage: true, sortOrder: true,
        },
      },
      websiteMapping: { select: { syncStatus: true, externalProductId: true, lastSyncedAt: true } },
    },
  });
  if (!product) throw new NotFoundError('Product');

  return { ...shape(product), images: product.images, websiteSync: product.websiteMapping };
}

/**
 * The stock summary for a variant. READ ONLY.
 *
 * Inward and outward are counted from the append-only ledger, and
 * on-hand from the balance the ledger maintains. Nothing here can
 * change either: moving stock is the inventory phase's job, and
 * Product Master must never be a second way to do it.
 */
export async function stockSummary(id) {
  const product = await prisma.product.findUnique({
    where: { id },
    select: { id: true, sku: true, uom: true, reorderLevel: true },
  });
  if (!product) throw new NotFoundError('Product');

  const [balances, movements] = await Promise.all([
    prisma.inventoryBalance.findMany({
      where: { productId: id },
      select: {
        quantityOnHand: true, quantityReserved: true, reorderLevel: true, lastMovementAt: true,
        warehouse: { select: { id: true, code: true, name: true, city: true } },
      },
    }),
    prisma.stockLedgerEntry.groupBy({
      by: ['movementType'],
      where: { productId: id },
      _sum: { quantity: true },
      _count: { _all: true },
    }),
  ]);

  const INWARD = new Set(['INWARD', 'ADJUSTMENT_INCREASE', 'TRANSFER_IN']);
  let inward = 0;
  let outward = 0;
  for (const m of movements) {
    const q = Number(m._sum.quantity ?? 0);
    if (INWARD.has(m.movementType)) inward += q; else outward += q;
  }

  const totalOnHand = balances.reduce((s, b) => s + Number(b.quantityOnHand), 0);
  const totalReserved = balances.reduce((s, b) => s + Number(b.quantityReserved), 0);
  const reorderLevel = Number(product.reorderLevel);

  return {
    productId: id,
    sku: product.sku,
    uom: product.uom,
    totalStock: totalOnHand,
    reservedStock: totalReserved,
    // What can actually be promised to a customer.
    availableStock: totalOnHand - totalReserved,
    stockInward: inward,
    stockOutward: outward,
    reorderLevel,
    /* Derived, never stored. "Out of stock" is a fact about
       inventory today, not a decision anybody made about the
       product -- which is why ProductStatus has no such value. */
    isLowStock: totalOnHand > 0 && totalOnHand <= reorderLevel,
    isOutOfStock: totalOnHand <= 0,
    byWarehouse: balances.map((b) => ({
      warehouseId: b.warehouse.id,
      code: b.warehouse.code,
      name: b.warehouse.name,
      city: b.warehouse.city,
      quantityOnHand: Number(b.quantityOnHand),
      quantityReserved: Number(b.quantityReserved),
      reorderLevel: b.reorderLevel === null ? reorderLevel : Number(b.reorderLevel),
      lastMovementAt: b.lastMovementAt,
    })),
  };
}

/** Variants under a head that already match these attributes. */
export async function findDuplicateVariants({ headId, productLineId, colour, finish, size, excludeId }) {
  if (!headId && !productLineId) return [];
  // A Product (ProductLine) is the more precise scope -- "the same
  // finish and size of THIS product" -- so it wins when both are
  // given. Falling back to the head/collection keeps the check
  // working for a variant nobody has grouped into a product yet.
  const siblings = await prisma.product.findMany({
    where: {
      archivedAt: null,
      ...(excludeId ? { id: { not: excludeId } } : {}),
      ...(productLineId ? { productLineId } : { collectionId: headId }),
    },
    select: { id: true, sku: true, name: true, colour: true, finish: true, size: true },
  });
  return siblings.filter((v) =>
    normaliseName(v.colour ?? '') === normaliseName(colour ?? '')
    && normaliseName(v.finish ?? '') === normaliseName(finish ?? '')
    && normaliseName(v.size ?? '') === normaliseName(size ?? ''));
}

export async function create(input, actor) {
  const { headId, productLineId, sku: manualSku, confirmDistinct = false, skipCategoryRequirements = false, ...data } = input;

  // The category decides which fields are required, so it has to
  // be resolved before anything is validated.
  let categoryId = data.categoryId;
  let head = null;
  if (headId) {
    head = await prisma.collection.findUnique({ where: { id: headId }, include: { brand: true } });
    if (!head) throw new ValidationError([{ field: 'headId', message: 'No such product head.' }]);
    if (!categoryId) categoryId = head.categoryId ?? undefined;
    if (!data.brandId) data.brandId = head.brandId;
    if (head.brandId !== data.brandId) {
      throw new ValidationError([{
        field: 'brandId',
        message: 'This product head belongs to ' + head.brand.name + '. A variant cannot sit under a head of another brand.',
      }]);
    }
  }

  // A ProductLine ("Onery Elite Decore") is the optional grouping
  // above this variant. Same inheritance rule as headId: whatever
  // this variant does not state itself, it takes from the line it
  // joins -- and whatever it DOES state must agree with the line,
  // not quietly override it.
  let line = null;
  if (productLineId) {
    line = await prisma.productLine.findUnique({ where: { id: productLineId }, include: { brand: true } });
    if (!line) throw new ValidationError([{ field: 'productLineId', message: 'No such product.' }]);
    if (!categoryId) categoryId = line.categoryId ?? undefined;
    if (!data.brandId) data.brandId = line.brandId;
    if (line.brandId !== data.brandId) {
      throw new ValidationError([{
        field: 'brandId',
        message: 'This product belongs to ' + line.brand.name + '. A variant cannot sit under a product of another brand.',
      }]);
    }
    if (headId && line.collectionId && line.collectionId !== headId) {
      throw new ValidationError([{
        field: 'headId',
        message: 'This product belongs to a different product head than the one given.',
      }]);
    }
  }

  if (!categoryId) {
    throw new ValidationError([{ field: 'categoryId', message: 'Category is required (the head has none set).' }]);
  }
  const category = await prisma.productCategory.findUnique({ where: { id: categoryId } });
  if (!category) throw new ValidationError([{ field: 'categoryId', message: 'No such category.' }]);

  // THE CATALOG'S DEFAULTS, taken only where the person creating
  // this variant left the field blank. Anything they did type
  // stands as their own override — a catalog default is a
  // starting point, never a silent correction of what was just
  // entered. Resolved BEFORE validation, because a blank field
  // meant to inherit a default is not a missing field.
  const catalogDefaults = head ?? (line?.collectionId
    ? await prisma.collection.findUnique({ where: { id: line.collectionId } })
    : null);
  const resolvedThicknessMm = data.thicknessMm ?? catalogDefaults?.defaultThicknessMm ?? null;
  const thicknessOverride = data.thicknessMm !== undefined || !catalogDefaults?.defaultThicknessMm;
  const resolvedMrp = data.mrp ?? catalogDefaults?.defaultMrp ?? null;
  const mrpOverride = data.mrp !== undefined || catalogDefaults?.defaultMrp == null;
  const resolvedSellingPrice = data.sellingPrice ?? catalogDefaults?.defaultSellingPrice ?? 0;
  const sellingPriceOverride = data.sellingPrice !== undefined || catalogDefaults?.defaultSellingPrice == null;
  const resolvedSize = data.size ?? catalogDefaults?.defaultSize;
  const sizeOverride = data.size !== undefined || !catalogDefaults?.defaultSize;

  const { warnings } = validateProduct(
    { ...data, brandId: data.brandId, size: resolvedSize, thicknessMm: resolvedThicknessMm, sellingPrice: resolvedSellingPrice, mrp: resolvedMrp },
    category.code,
    { skipCategoryRequirements },
  );

  const brand = await prisma.brand.findUnique({ where: { id: data.brandId } });
  if (!brand) throw new ValidationError([{ field: 'brandId', message: 'No such brand.' }]);

  /* The same colour, finish and size under the same product (or,
     failing that, the same head) is almost certainly the variant
     being entered twice. Almost -- so it is raised, not refused
     outright. */
  if ((headId || productLineId) && !confirmDistinct) {
    const dupes = await findDuplicateVariants({ headId, productLineId, colour: data.colour, finish: data.finish, size: resolvedSize });
    if (dupes.length > 0) {
      throw new NeedsReviewError(
        'A variant of this product already has that colour, finish and size.',
        dupes,
      );
    }
  }

  /* The approved code is built from NAMES, not codes: the first
     two characters of the brand's name, three of the product's,
     two of the collection's. `catalogDefaults` is already the
     Collection this variant sits under -- the head when one was
     named, otherwise the one its product line belongs to -- so it
     is the collection whose name belongs in the code. */
  const skuSpec = {
    brandName: brand.name,
    productName: data.name,
    collectionName: catalogDefaults?.name ?? null,
    size: resolvedSize,
    finish: data.finish,
    colour: data.colour,
  };

  const product = await createWithSku(
    prisma,
    skuSpec,
    manualSku,
    (sku) => prisma.$transaction(async (tx) => {
      const created = await tx.product.create({
        data: {
          sku,
          name: String(data.name).trim(),
          brandId: data.brandId,
          categoryId,
          collectionId: headId ?? line?.collectionId ?? null,
          productLineId: productLineId ?? null,
          size: resolvedSize,
          sizeOverride,
          lengthMm: data.lengthMm ?? null,
          widthMm: data.widthMm ?? null,
          thicknessMm: resolvedThicknessMm,
          thicknessOverride,
          finish: data.finish ?? null,
          colour: data.colour ?? null,
          uom: data.uom ?? 'BOX',
          piecesPerUnit: data.piecesPerUnit ?? null,
          areaSqftPerUnit: data.areaSqftPerUnit ?? null,
          purchasePrice: data.purchasePrice ?? 0,
          sellingPrice: resolvedSellingPrice,
          sellingPriceOverride,
          mrp: resolvedMrp,
          mrpOverride,
          priceBasis: data.priceBasis ?? 'PER_SQFT',
          hsnCode: data.hsnCode ?? category.hsnCode ?? null,
          reorderLevel: data.reorderLevel ?? 0,
          imageUrl: data.imageUrl ?? null,
          driveFileId: data.driveFileId ?? null,
          attributes: data.attributes ?? null,
          status: data.status ?? 'ACTIVE',
          createdById: actor?.id ?? null,
          updatedById: actor?.id ?? null,
        },
        select: LIST_SELECT,
      });

      let withCategories = created;
      if (data.applicationCategoryIds?.length) {
        await tx.productApplicationCategory.createMany({
          data: data.applicationCategoryIds.map((categoryId) => ({ productId: created.id, categoryId })),
          skipDuplicates: true,
        });
        withCategories = await tx.product.findUniqueOrThrow({ where: { id: created.id }, select: LIST_SELECT });
      }

      await record(tx, {
        entityType: 'Product',
        entityId: created.id,
        action: 'CREATE',
        actorUserId: actor?.id,
        after: { sku: created.sku, name: created.name, status: created.status, colour: created.colour, size: created.size },
        summary: 'Created variant ' + created.sku + ' (' + created.name + ')',
      });

      // The SKU is an assignment in its own right, logged
      // separately so "when did this get its number, and was it
      // chosen by hand?" is answerable without reading a diff.
      await record(tx, {
        entityType: 'Product',
        entityId: created.id,
        action: 'CREATE',
        actorUserId: actor?.id,
        after: { sku: created.sku, assignment: manualSku ? 'manual' : 'generated' },
        summary: 'Assigned SKU ' + created.sku + (manualSku ? ' (entered by hand)' : ' (generated)'),
      });

      return withCategories;
    }),
  );

  /* A gap the code could not fill is reported with the product,
     not swallowed. Nothing was invented to cover it; somebody has
     to put the real value in. */
  return { ...shape(product), warnings: [...warnings, ...skuReviewNotes(skuSpec)] };
}

export async function update(id, patch, actor, { syncCorrelationId } = {}) {
  const before = await prisma.product.findUnique({
    where: { id },
    include: { category: true, brand: true, collection: true },
  });
  if (!before) throw new NotFoundError('Product');
  const syncToken = randomUUID();

  /* A SKU IS NOT EDITABLE HERE. Not "ignored" — refused, loudly,
     so a caller that thinks it is renumbering a product finds out
     rather than believing it worked. */
  if (patch.sku !== undefined && patch.sku !== before.sku) {
    throw new ConflictError(
      'A SKU cannot be changed once issued: stock movements and order lines already quote '
      + before.sku + '. Create a new variant if this is genuinely a different product.',
      { currentSku: before.sku },
    );
  }

  const categoryId = patch.categoryId ?? before.categoryId;
  const category = categoryId === before.categoryId
    ? before.category
    : await prisma.productCategory.findUnique({ where: { id: categoryId } });
  if (!category) throw new ValidationError([{ field: 'categoryId', message: 'No such category.' }]);

  // Validated as a MERGE of what is stored and what is being
  // changed, so an edit that touches one field is not treated as
  // an attempt to clear the rest.
  const merged = { ...before, ...patch, brandId: patch.brandId ?? before.brandId };
  const { warnings } = validateProduct(merged, category.code);

  const data = {};
  for (const key of [
    'name', 'size', 'lengthMm', 'widthMm', 'thicknessMm', 'finish', 'colour',
    'uom', 'piecesPerUnit', 'areaSqftPerUnit', 'purchasePrice', 'sellingPrice',
    'mrp', 'priceBasis', 'hsnCode', 'reorderLevel', 'imageUrl', 'attributes', 'status',
  ]) {
    if (patch[key] !== undefined) data[key] = patch[key];
  }
  // Typing a value into ANY of these four fields on one SKU, here
  // through the ordinary single-product edit path, IS the manual
  // override: it marks the field as no longer following its
  // catalog's default, so a later catalog-wide update skips it.
  // The bulk-update engine (catalogBulkUpdate.mjs) is the only
  // other writer of these columns, and it sets them explicitly
  // itself rather than going through this function.
  if (patch.thicknessMm !== undefined) data.thicknessOverride = true;
  if (patch.mrp !== undefined) data.mrpOverride = true;
  if (patch.sellingPrice !== undefined) data.sellingPriceOverride = true;
  if (patch.size !== undefined) data.sizeOverride = true;
  if (patch.categoryId !== undefined) data.categoryId = patch.categoryId;

  /* MOVING A PRODUCT TO ANOTHER BRAND.
     brandId was accepted and validated above but never written,
     so a caller asking for it was told "Updated successfully"
     and got nothing -- the one failure worse than a refusal.
     It is written now.

     A catalog and a product line each belong to exactly one
     brand, so neither can follow the product across. The Drive
     sync, which moves a product between brands when the studio
     re-files its photo, hands it the new brand's catalog in the
     same write; there is no such catalog to hand it here, so the
     old one is let go rather than left pointing into a brand this
     product no longer belongs to. The next Drive sync files it
     again by its own name. An explicit catalog or line in the
     same patch is honoured instead -- the caller said where it
     goes, so it is not second-guessed. */
  if (patch.brandId !== undefined && patch.brandId !== before.brandId) {
    const brand = await prisma.brand.findUnique({ where: { id: patch.brandId } });
    if (!brand) throw new ValidationError([{ field: 'brandId', message: 'No such brand.' }]);
    data.brandId = patch.brandId;
    if (patch.headId === undefined && before.collectionId) data.collectionId = null;
    if (patch.productLineId === undefined && before.productLineId) data.productLineId = null;
  }

  if (patch.headId !== undefined) data.collectionId = patch.headId || null;
  if (patch.productLineId !== undefined) {
    if (patch.productLineId) {
      const line = await prisma.productLine.findUnique({ where: { id: patch.productLineId } });
      if (!line) throw new ValidationError([{ field: 'productLineId', message: 'No such product.' }]);
      const brandId = patch.brandId ?? before.brandId;
      if (line.brandId !== brandId) {
        throw new ValidationError([{
          field: 'productLineId',
          message: 'This product belongs to a different brand than this variant.',
        }]);
      }
    }
    data.productLineId = patch.productLineId || null;
  }
  /* ---------- REBUILDING THE PRODUCT CODE ----------

     The code is built from the brand, product name, collection,
     size, finish and colour. When a PERSON corrects one of those,
     the code that described the old values is wrong, and the
     approved rule is that it follows the correction.

     Only a person's correction, though. THIS FUNCTION IS THAT
     DISTINCTION: the Sheets import, the Drive sync and the
     reconciliation job all write through `prisma.product.update`
     directly and never pass through here, so a scheduled run that
     refiles a photo or fills in a catalog leaves every code
     untouched. What reaches this line came from someone editing
     the product -- the Product Master row editor or the Control
     Panel -- which is exactly when the code should move.

     Two things still stop it, and neither is treated as a failed
     edit. The correction itself is saved either way; only the code
     stays behind, with the reason attached:

       - REAL HISTORY QUOTES IT. A stock movement, order line or
         invoice naming this code is a document that cannot be
         made to say something else afterwards.

       - THE NEW CODE IS ANOTHER PRODUCT'S. Assigning it would put
         one code on two products, and bolting a number on would
         invent a distinction the metadata does not contain. */
  const skuRebuildNotes = [];
  if (!patch.sku) {
    const nextBrand = data.brandId && data.brandId !== before.brandId
      ? await prisma.brand.findUnique({ where: { id: data.brandId } })
      : before.brand;
    const nextCollectionId = data.collectionId !== undefined ? data.collectionId : before.collectionId;
    const nextCollection = nextCollectionId === before.collectionId
      ? before.collection
      : (nextCollectionId ? await prisma.collection.findUnique({ where: { id: nextCollectionId } }) : null);

    const rebuilt = candidateSku({
      brandName: nextBrand?.name,
      productName: data.name ?? before.name,
      collectionName: nextCollection?.name ?? null,
      size: data.size !== undefined ? data.size : before.size,
      finish: data.finish !== undefined ? data.finish : before.finish,
      colour: data.colour !== undefined ? data.colour : before.colour,
    });

    if (rebuilt && rebuilt !== before.sku) {
      const quotedBy = await findBlockedProductIds([id]);
      const taken = await prisma.product.findUnique({
        where: { sku: rebuilt },
        select: { id: true, name: true },
      });

      if (quotedBy.has(id)) {
        skuRebuildNotes.push(
          'The product code stays ' + before.sku + ': its ' + quotedBy.get(id)
          + ' already quote that code. ' + rebuilt + ' is what this product\'s details now describe.',
        );
      } else if (taken && taken.id !== id) {
        skuRebuildNotes.push(
          'The product code stays ' + before.sku + ': these details produce ' + rebuilt
          + ', which is already "' + taken.name + '". Two products cannot share a code.',
        );
      } else {
        data.sku = rebuilt;
      }
    }
  }

  data.updatedById = actor?.id ?? null;

  return prisma.$transaction(async (tx) => {
    /* QUEUED BEFORE THE WRITE, not after.
       Every write to products now queues an outbound event through
       a database trigger, so that the Sheets import, the Drive
       sync and the Control Panel's bulk corrections reach the
       other ERP too -- see the migration
       20261228120000_queue_every_product_change.
       The trigger inserts only when this product has no PENDING
       event, so queuing here FIRST means the trigger finds this
       row and leaves it alone: one event per edit, not two. The
       call stays rather than letting the trigger do it alone
       because only this path knows the correlationId -- the
       marker that says "this push is the echo of a change request
       the other side asked for", which is what stops their own
       request coming back at them as a fresh edit. */
    await enqueueProductSync(tx, { id, sku: data.sku ?? before.sku }, {
      dedupeSuffix: syncToken,
      correlationId: syncCorrelationId,
    });

    let after = await tx.product.update({ where: { id }, data, select: LIST_SELECT });

    if (patch.applicationCategoryIds !== undefined) {
      await tx.productApplicationCategory.deleteMany({ where: { productId: id } });
      if (patch.applicationCategoryIds.length) {
        await tx.productApplicationCategory.createMany({
          data: patch.applicationCategoryIds.map((categoryId) => ({ productId: id, categoryId })),
          skipDuplicates: true,
        });
      }
      after = await tx.product.findUniqueOrThrow({ where: { id }, select: LIST_SELECT });
    }

    await record(tx, {
      entityType: 'Product',
      entityId: id,
      action: 'UPDATE',
      actorUserId: actor?.id,
      before,
      after,
      summary: 'Updated variant ' + before.sku,
    });

    /* A renumbering is its own event, logged separately from the
       edit that caused it -- the create path does the same, so
       "when did this product's code change, and to what?" is
       answerable without reading a field-by-field diff. */
    if (data.sku && data.sku !== before.sku) {
      await record(tx, {
        entityType: 'Product',
        entityId: id,
        action: 'UPDATE',
        actorUserId: actor?.id,
        before: { sku: before.sku },
        after: { sku: data.sku, assignment: 'rebuilt from edited details' },
        summary: 'Product code ' + before.sku + ' -> ' + data.sku,
      });
    }

    return { ...shape(after), warnings: [...warnings, ...skuRebuildNotes] };
  });
}

/** ACTIVE / INACTIVE / DISCONTINUED. Never "out of stock". */
export async function setStatus(id, status, actor, reason) {
  const before = await prisma.product.findUnique({ where: { id }, select: { id: true, sku: true, status: true } });
  if (!before) throw new NotFoundError('Product');

  return prisma.$transaction(async (tx) => {
    const after = await tx.product.update({
      where: { id },
      data: { status, updatedById: actor?.id ?? null },
      select: LIST_SELECT,
    });
    await record(tx, {
      entityType: 'Product',
      entityId: id,
      action: 'UPDATE',
      actorUserId: actor?.id,
      before: { status: before.status },
      after: { status },
      summary: before.sku + ': status ' + before.status + ' -> ' + status
        + (reason ? ' (' + reason + ')' : ''),
    });
    return shape(after);
  });
}

/**
 * Archive — the supported answer to "delete this product".
 *
 * A product with stock movements CANNOT be deleted: the database
 * restricts it, because deleting it would orphan the entries that
 * explain where the stock went. Archiving hides it from every
 * default list and keeps all of that intact.
 */
export async function archive(id, actor, reason) {
  const before = await prisma.product.findUnique({
    where: { id },
    select: { id: true, sku: true, name: true, archivedAt: true,
      _count: { select: { stockEntries: true, purchaseOrderLines: true, salesOrderLines: true } } },
  });
  if (!before) throw new NotFoundError('Product');
  if (before.archivedAt) throw new ConflictError('This product is already archived.');

  return prisma.$transaction(async (tx) => {
    const after = await tx.product.update({
      where: { id },
      data: { archivedAt: new Date(), archivedById: actor?.id ?? null, updatedById: actor?.id ?? null },
      select: LIST_SELECT,
    });
    await record(tx, {
      entityType: 'Product',
      entityId: id,
      action: 'DELETE',
      actorUserId: actor?.id,
      after: { archivedAt: after.archivedAt },
      summary: 'Archived ' + before.sku + ' (' + before.name + ')'
        + '. ' + before._count.stockEntries + ' stock movement(s) and '
        + (before._count.purchaseOrderLines + before._count.salesOrderLines)
        + ' order line(s) preserved.'
        + (reason ? ' Reason: ' + reason : ''),
    });
    return shape(after);
  });
}

/**
 * Archives every product this ERP only has because the separate
 * CASA-integration pipeline pushed it in, from before this build
 * existed (ImportBatch.sourceType CASA_PUSH -- see that enum's own
 * comment in prisma/schema.prisma). Only products that batch
 * ACTUALLY CREATED (ImportRow.createdProductId) are touched: a row
 * that merely matched an existing product is leaving that
 * product's own history alone, because that product is real
 * catalogue data CASA happened to reference, not CASA's data.
 *
 * Archiving, not deleting, for the same reason archive() always
 * is: a product with stock/order history cannot be deleted without
 * orphaning it, and the database refuses. Archived products are
 * excluded from every default list (Product Master, Catalogue
 * Structure) and from outbox.service.mjs's eligible-product
 * queries (`where: { archivedAt: null }`), so they also stop being
 * candidates for a future push to the external CRM.
 */
export async function archiveCasaPushedProducts(actor) {
  const batches = await prisma.importBatch.findMany({
    where: { sourceType: 'CASA_PUSH' },
    select: { id: true },
  });
  if (batches.length === 0) return { batchesFound: 0, productsArchived: 0, alreadyArchived: 0 };

  const rows = await prisma.importRow.findMany({
    where: { batchId: { in: batches.map((b) => b.id) }, createdProductId: { not: null } },
    select: { createdProductId: true },
    distinct: ['createdProductId'],
  });
  const productIds = rows.map((r) => r.createdProductId);

  let productsArchived = 0;
  let alreadyArchived = 0;
  for (const id of productIds) {
    // eslint-disable-next-line no-await-in-loop
    const before = await prisma.product.findUnique({ where: { id }, select: { archivedAt: true } });
    if (!before) continue;
    if (before.archivedAt) { alreadyArchived += 1; continue; }
    // eslint-disable-next-line no-await-in-loop
    await archive(id, actor, 'Pushed in by the legacy CASA integration, before this build existed.');
    productsArchived += 1;
  }

  return { batchesFound: batches.length, productsArchived, alreadyArchived };
}

/* The exact 14 SKUs prisma/seed.mjs's own PRODUCTS array creates.
   Fixed, not a pattern: a real product the studio names "DV-1001"
   of its own accord is not this file's business to guess about,
   but these fourteen exact codes are owned entirely by the seed
   script, which this file imports nothing from. */
const SEED_DEMO_PRODUCT_SKUS = [
  'DV-1001', 'DV-1002', 'DV-1003', 'DV-1004', 'DV-1005', 'DV-1006', 'DV-1007',
  'DV-1008', 'DV-1009', 'DV-1010', 'DV-1011', 'DV-1012', 'DV-1013', 'DV-1014',
];

/**
 * Archives the fourteen sample products prisma/seed.mjs creates so
 * a freshly-seeded database (the ADMIN user, roles, a warehouse,
 * categories and document sequences a bare-tables database needs
 * just to run at all) is never empty of products either. Once the
 * real catalogue exists -- from Google Sheets/Drive sync -- these
 * are demo data, not a product list to keep. Never touches the
 * seed's Brands/Collections (Somany, Morson, Simpolo, Varmora,
 * their series): a real brand synced from Drive can resolve to the
 * very same row by name (Morson is both), and that row is real
 * catalogue data now, not demo data to remove.
 */
export async function archiveSeedDemoProducts(actor) {
  const products = await prisma.product.findMany({
    where: { sku: { in: SEED_DEMO_PRODUCT_SKUS } },
    select: { id: true, archivedAt: true },
  });

  let productsArchived = 0;
  let alreadyArchived = 0;
  for (const p of products) {
    if (p.archivedAt) { alreadyArchived += 1; continue; }
    // eslint-disable-next-line no-await-in-loop
    await archive(p.id, actor, 'Sample product from prisma/seed.mjs, replaced by the real catalogue import.');
    productsArchived += 1;
  }

  return { productsFound: products.length, productsArchived, alreadyArchived };
}

/**
 * Archives every not-yet-archived product (Control Panel "delete
 * all Product Master data"). One SQL statement for every row,
 * whether it is one product or several thousand -- archive() going
 * row by row here once meant a separate SELECT, UPDATE and audit
 * INSERT (as its own transaction) for each product in turn, which
 * is what made this take noticeably long for a real catalogue.
 * Archiving itself can never be refused (no restrict relation
 * blocks setting archivedAt), so there is nothing a bulk statement
 * could get wrong that the row-by-row version would have caught.
 */
export async function archiveAllProducts(actor) {
  const result = await prisma.$transaction(async (tx) => {
    const archived = await tx.product.updateMany({
      where: { archivedAt: null },
      data: { archivedAt: new Date(), archivedById: actor?.id ?? null, updatedById: actor?.id ?? null },
    });
    if (archived.count > 0) {
      await record(tx, {
        entityType: 'Product',
        entityId: randomUUID(),
        action: 'DELETE',
        actorUserId: actor?.id,
        summary: 'Bulk-archived ' + archived.count + ' product(s) (Control Panel "delete all Product Master data").',
      });
    }
    return archived.count;
  });
  return { productsFound: result, productsArchived: result };
}

/**
 * The exact table a real SQL DELETE was refused over, read off
 * Prisma's own error, so the Bin's "permanently delete" error says
 * something truer than a generic "it's in use somewhere" -- and so
 * productHead.service.mjs's own deletePermanently() can give the
 * same honest answer without repeating this parsing.
 */
export function friendlyRestrictError(err, label) {
  if (err?.code !== 'P2003') return null;
  const index = err.meta?.driverAdapterError?.cause?.constraint?.index;
  const table = typeof index === 'string'
    ? index.replace(/_[A-Za-z]+_fkey$/, '').replace(/_/g, ' ')
    : 'related records';
  return new ConflictError(
    'This ' + label + ' cannot be permanently deleted: it still has ' + table
    + ' the database refuses to orphan. It stays safely in the Bin -- restore it, or leave it there.',
  );
}

/**
 * Permanently delete -- a REAL SQL DELETE, unlike every other
 * function in this file. Only ever allowed from the Bin (the
 * product must already be archived): Control Panel always offers
 * archive() first, and this is the one further step past it. The
 * database still refuses outright if anything restricts deleting
 * this row (stock movements, purchase/sales history, a website
 * sync record...) -- that refusal is surfaced as a clear error,
 * never worked around.
 */
export async function deletePermanently(id, actor) {
  const before = await prisma.product.findUnique({
    where: { id },
    select: { id: true, sku: true, name: true, archivedAt: true },
  });
  if (!before) throw new NotFoundError('Product');
  if (!before.archivedAt) throw new ConflictError('Only a product already in the Bin can be permanently deleted. Delete it first.');

  try {
    await prisma.$transaction(async (tx) => {
      // The row that created this product goes with it; a row that
      // only matched it keeps its place and lets the link go --
      // the same rule, and the same reasoning, as
      // deleteProductBatch() below.
      await tx.importRow.deleteMany({ where: { createdProductId: id } });
      await tx.importRow.updateMany({ where: { matchedProductId: id }, data: { matchedProductId: null } });
      await tx.product.delete({ where: { id } });
      await record(tx, {
        entityType: 'Product',
        entityId: id,
        action: 'DELETE',
        actorUserId: actor?.id,
        summary: 'Permanently deleted ' + before.sku + ' (' + before.name + ') from the Bin.',
      });
    });
  } catch (err) {
    throw friendlyRestrictError(err, 'product') ?? err;
  }
  return { id, sku: before.sku };
}

/** One real SQL DELETE for the WHOLE batch -- the only query run
 *  when nothing in it is blocked. Postgres aborts the entire
 *  statement on the first row any restrict relation refuses, so a
 *  thrown P2003 here means at least one id in the batch is
 *  blocked, not which one; deletePermanentlyInBatches() below
 *  narrows that down. */
async function deleteProductBatch(ids, actor) {
  return prisma.$transaction(async (tx) => {
    const archived = await tx.product.findMany({
      where: { id: { in: ids }, archivedAt: { not: null } },
      select: { id: true },
    });
    const ready = archived.map((row) => row.id);
    if (ready.length === 0) return 0;

    /* AN IMPORT ROW DOES NOT OUTLIVE THE PRODUCT IT CLAIMS.
       ImportRow points at a Product twice -- createdProductId for
       the product a sheet row made, matchedProductId for the one
       it matched -- and both are onDelete: Restrict, so every
       product that arrived through a Sheets or Drive import is
       held by its own import history and Postgres refuses the
       DELETE with P2003. Neither belongs with the relations in
       PRODUCT_RESTRICT_RELATIONS: orphaning a stock ledger entry
       or a sales invoice line would leave the books describing a
       product that no longer exists, and that must never happen,
       but no ledger depends on an import row.

       THE TWO LINKS ARE NOT THE SAME THING, and the database
       already says so. The check constraint
       import_row_imported_has_a_product requires an IMPORTED row
       to name something it created, and its own migration gives
       the reason: "an import row claiming a product it cannot
       point at is a broken audit trail". A sheet row that created
       a product names it in createdProductId and nothing else, so
       simply clearing that column leaves exactly the broken row
       the constraint exists to forbid -- the write is refused
       with 23514 and the delete fails all over again.

       So a row that CREATED one of these products goes with it:
       its whole subject is a product that no longer exists.
       A row that merely MATCHED one stays -- it records what the
       sheet said and that something already in the ERP answered
       to it, which is still true -- and only lets the link go.
       Drive's own catalog rows name a brand or a catalog instead
       and are untouched either way. */
    await tx.importRow.deleteMany({ where: { createdProductId: { in: ready } } });
    await tx.importRow.updateMany({
      where: { matchedProductId: { in: ready } },
      data: { matchedProductId: null },
    });

    const result = await tx.product.deleteMany({ where: { id: { in: ready } } });
    if (result.count > 0) {
      await record(tx, {
        entityType: 'Product',
        entityId: randomUUID(),
        action: 'DELETE',
        actorUserId: actor?.id,
        summary: 'Permanently deleted ' + result.count + ' product(s) in bulk from the Bin.',
      });
    }
    return result.count;
  });
}

/** Every Restrict relation that can block a real SQL DELETE of a
 *  Product (same ones friendlyRestrictError() names, read here
 *  directly in bulk instead of waiting for Postgres to refuse a
 *  DELETE one id at a time). Keep this in step with the Product
 *  model's own onDelete: Restrict relations in schema.prisma.
 *
 *  ImportRow is the deliberate exception. It is Restrict in the
 *  schema too, but no ledger depends on it, so
 *  deleteProductBatch() clears it out of the way instead of
 *  refusing the delete -- see the note there for which of its two
 *  links is dropped and which row goes entirely. Everything
 *  listed here is real business history, and the database is
 *  right to refuse to orphan it. */
const PRODUCT_RESTRICT_RELATIONS = [
  ['inventoryBalance', 'inventory balances'],
  ['stockLedgerEntry', 'stock ledger entries'],
  ['stockAdjustmentLine', 'stock adjustment lines'],
  ['purchaseOrderLine', 'purchase order lines'],
  ['goodsReceiptNoteLine', 'goods receipt note lines'],
  ['purchaseReturnLine', 'purchase return lines'],
  ['salesOrderLine', 'sales order lines'],
  ['quotationLine', 'quotation lines'],
  ['salesInvoiceLine', 'sales invoice lines'],
  ['deliveryChallanLine', 'delivery challan lines'],
  ['salesReturnLine', 'sales return lines'],
  ['warehouseTransferLine', 'warehouse transfer lines'],
  ['changeRequest', 'change requests'],
  ['websiteProductMapping', 'website product mappings'],
];

/** Which of a whole batch of ids cannot be deleted, and by what --
 *  a FIXED number of queries (one per restrict relation, 14 total)
 *  regardless of how many of the ids turn out blocked. Real
 *  catalogue data routinely has most products carrying some stock
 *  or sales history, so retrying one-at-a-time on every refusal
 *  (the previous approach) cost a full extra round trip PER
 *  blocked row -- on a large Bin, minutes instead of this. */
export async function findBlockedProductIds(ids) {
  const labelById = new Map();
  for (const [relation, label] of PRODUCT_RESTRICT_RELATIONS) {
    const rows = await prisma[relation].findMany({
      where: { productId: { in: ids } },
      distinct: ['productId'],
      select: { productId: true },
    });
    for (const row of rows) {
      if (!labelById.has(row.productId)) labelById.set(row.productId, label);
    }
  }
  return labelById;
}

/* HOW MANY ROWS ONE TRANSACTION MAY DELETE.
   An interactive transaction gets 5 seconds from Prisma unless it
   is told otherwise, and emptying a real Bin is thousands of rows,
   each checked against fourteen relations the database refuses to
   orphan. On this machine that is fast; from a hosted app to a
   hosted database it is the same work plus a network round trip
   per statement, and past the five seconds Prisma abandons the
   transaction with P2028 and the whole delete fails having removed
   nothing -- a long wait ending in a server error, which is
   exactly what emptying a full Bin did. Chunks keep each
   transaction short whatever the Bin holds, and a chunk that
   commits stays committed, so the work moves forward instead of
   starting over. */
const DELETE_CHUNK = 500;

function chunked(ids) {
  const out = [];
  for (let i = 0; i < ids.length; i += DELETE_CHUNK) out.push(ids.slice(i, i + DELETE_CHUNK));
  return out;
}

/**
 * Permanently delete every id in `ids`, in as few queries as
 * possible: the blocked ones are found up front (14 fixed queries,
 * not one per id), then the rest are deleted in chunks, each its
 * own short transaction.
 */
export async function deletePermanentlyInBatches(ids, actor) {
  if (ids.length === 0) return { deleted: 0, blocked: [] };
  const labelById = await findBlockedProductIds(ids);
  const deletableIds = ids.filter((id) => !labelById.has(id));
  let deleted = 0;
  for (const chunk of chunked(deletableIds)) {
    // eslint-disable-next-line no-await-in-loop
    deleted += await deleteProductBatch(chunk, actor);
  }
  const blocked = [...labelById.entries()].map(([id, label]) => ({
    id,
    reason: 'This product cannot be permanently deleted: it still has ' + label
      + ' the database refuses to orphan. It stays safely in the Bin -- restore it, or leave it there.',
  }));
  return { deleted, blocked };
}

/**
 * Permanently delete every product in the Bin. Not all-or-nothing:
 * a product with real history blocking it does not stop every
 * other one from going through -- it is reported back by name and
 * reason instead, still sitting safely in the Bin.
 */
export async function deleteAllPermanently(actor) {
  const rows = await prisma.product.findMany({ where: { archivedAt: { not: null } }, select: { id: true, sku: true } });
  const result = await deletePermanentlyInBatches(rows.map((r) => r.id), actor);
  const skuById = new Map(rows.map((r) => [r.id, r.sku]));
  return {
    attempted: rows.length,
    deleted: result.deleted,
    blocked: result.blocked.map((b) => ({ id: b.id, label: skuById.get(b.id), reason: b.reason })),
  };
}

export async function restore(id, actor) {
  const before = await prisma.product.findUnique({ where: { id }, select: { id: true, sku: true, archivedAt: true } });
  if (!before) throw new NotFoundError('Product');
  if (!before.archivedAt) throw new ConflictError('This product is not archived.');

  return prisma.$transaction(async (tx) => {
    const after = await tx.product.update({
      where: { id },
      data: { archivedAt: null, archivedById: null, updatedById: actor?.id ?? null },
      select: LIST_SELECT,
    });
    await record(tx, {
      entityType: 'Product',
      entityId: id,
      action: 'UPDATE',
      actorUserId: actor?.id,
      summary: 'Restored ' + before.sku + ' from the archive',
    });
    return shape(after);
  });
}

function shape(p) {
  const onHand = (p.inventory ?? []).reduce((s, i) => s + Number(i.quantityOnHand), 0);
  const reserved = (p.inventory ?? []).reduce((s, i) => s + Number(i.quantityReserved), 0);
  const reorderLevel = Number(p.reorderLevel ?? 0);

  return {
    id: p.id,
    sku: p.sku,
    name: p.name,
    brand: p.brand,
    category: p.category,
    productHead: p.collection,
    productLine: p.productLine,
    size: displaySize(p.size),
    lengthMm: p.lengthMm,
    widthMm: p.widthMm,
    thicknessMm: p.thicknessMm === null ? null : Number(p.thicknessMm),
    finish: p.finish,
    colour: p.colour,
    uom: p.uom,
    piecesPerUnit: p.piecesPerUnit,
    areaSqftPerUnit: p.areaSqftPerUnit === null ? null : Number(p.areaSqftPerUnit),
    purchasePrice: Number(p.purchasePrice),
    sellingPrice: Number(p.sellingPrice),
    mrp: p.mrp === null ? null : Number(p.mrp),
    priceBasis: p.priceBasis,
    hsnCode: p.hsnCode,
    reorderLevel,
    imageUrl: p.imageUrl,
    // Whether this product has an image Drive can still refresh.
    // The list/detail screens gate their <img> on this OR imageUrl:
    // imageUrl alone can be null when the sheet import's one-time
    // thumbnail fetch failed (a network blip, Drive rate limiting)
    // even though the file itself was found and driveFileId set --
    // this still lets the self-healing image route serve it.
    hasImage: Boolean(p.imageUrl || p.driveFileId),
    // Whether this SKU follows its catalog's default or a person
    // set it on purpose. true everywhere a product has no catalog
    // (collectionId null) or predates this feature — there is
    // nothing for it to be "inherited" from.
    overrides: {
      thicknessMm: p.thicknessOverride ?? true,
      mrp: p.mrpOverride ?? true,
      sellingPrice: p.sellingPriceOverride ?? true,
      size: p.sizeOverride ?? true,
    },
    // Where this product is meant to be used (Floor, Wall,
    // Bathroom...) — the same database-backed list Settings
    // manages, never a free-text tag.
    applicationCategories: (p.applicationCategories ?? []).map((ac) => ac.category),
    attributes: p.attributes ?? null,
    status: p.status,
    isArchived: p.archivedAt !== null,
    archivedAt: p.archivedAt,
    // Derived from inventory on every read. Never a stored field,
    // never a product status.
    stock: {
      onHand,
      reserved,
      available: onHand - reserved,
      isLowStock: onHand > 0 && onHand <= reorderLevel,
      isOutOfStock: onHand <= 0,
    },
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  };
}
