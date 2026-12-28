import { prisma } from '../../db/client.mjs';
import { validateProduct } from './productRules.mjs';
import { record } from './audit.mjs';
import { ValidationError, NotFoundError, AppError } from '../errors.mjs';

/* ============================================================
   THE REUSABLE BULK-UPDATE ENGINE
   ============================================================
   ONE service behind Thickness, MRP, Selling, Size and Category --
   not five separate pieces of logic that quietly drift apart.
   Every field goes through the same shape:

       preview()  ->  explicit confirmation  ->  apply()

   TWO MODES.

   'catalog' -- a Complete Catalog Update. Writes the catalog's
   (Collection's) own default AND, in the same transaction, every
   variant under it that is still FOLLOWING that default. A variant
   a person has set by hand (override = true, or -- for category,
   which has no override column -- a categoryId that already
   differs from the catalog's old one) is left alone UNLESS
   `overwriteOverrides` says to replace it too, and the caller is
   shown exactly which products that is before it can happen.

   'individual' -- a hand-picked set of SKUs (by product id, found
   through whatever search the screen offers). Always a manual
   override: the point of picking a SKU out one at a time is that
   this one is meant to differ from its catalog.

   THICKNESS / MRP / SELLING / SIZE share one code path, because
   Product.thicknessMm/mrp/sellingPrice/size and their *Override
   booleans are structurally identical. CATEGORY is its own branch:
   there is no categoryOverride column (a product's category is
   never optional), so "has this product been set by hand" is
   detected by comparing its current categoryId against the
   catalog's CURRENT default rather than reading a flag.
   ============================================================ */

const OVERRIDE_FIELD = {
  thicknessMm: { column: 'thicknessMm', overrideColumn: 'thicknessOverride', defaultColumn: 'defaultThicknessMm', label: 'Thickness' },
  mrp: { column: 'mrp', overrideColumn: 'mrpOverride', defaultColumn: 'defaultMrp', label: 'MRP' },
  sellingPrice: { column: 'sellingPrice', overrideColumn: 'sellingPriceOverride', defaultColumn: 'defaultSellingPrice', label: 'Selling' },
  size: { column: 'size', overrideColumn: 'sizeOverride', defaultColumn: 'defaultSize', label: 'Size' },
};

const SUPPORTED_FIELDS = [...Object.keys(OVERRIDE_FIELD), 'categoryId'];

function assertField(field) {
  if (!SUPPORTED_FIELDS.includes(field)) {
    throw new ValidationError([{ field: 'field', message: '"' + field + '" is not a field the bulk-update engine supports.' }]);
  }
}

function numberOrNull(v) {
  return v === null || v === undefined ? null : Number(v);
}

/**
 * What would happen, without changing anything.
 *
 * @param {object} args
 * @param {string} args.field          one of SUPPORTED_FIELDS
 * @param {*}      args.value          the proposed new value
 * @param {string} [args.collectionId] required for mode 'catalog'
 * @param {string[]} [args.productIds] required for mode 'individual'
 * @param {boolean} [args.overwriteOverrides]  'catalog' mode only
 */
export async function preview({ field, value, collectionId, productIds, overwriteOverrides = false }) {
  assertField(field);

  if (productIds?.length) return previewIndividual({ field, value, productIds });
  if (collectionId) return previewCatalog({ field, value, collectionId, overwriteOverrides });
  throw new ValidationError([{ field: 'collectionId', message: 'Give either a catalog (collectionId) or a list of products (productIds).' }]);
}

async function previewIndividual({ field, value, productIds }) {
  const products = await prisma.product.findMany({
    where: { id: { in: productIds }, archivedAt: null },
    select: baseSelect(field),
  });
  const found = new Set(products.map((p) => p.id));
  const missing = productIds.filter((id) => !found.has(id));
  if (missing.length) {
    throw new NotFoundError('Product(s) ' + missing.join(', '));
  }

  return {
    mode: 'individual',
    field,
    newValue: shapeValue(field, value),
    affected: products.map((p) => shapeRow(field, p)),
    excluded: [],
    affectedCount: products.length,
    excludedCount: 0,
  };
}

async function previewCatalog({ field, value, collectionId, overwriteOverrides }) {
  const collection = await prisma.collection.findUnique({
    where: { id: collectionId },
    include: { brand: { select: { id: true, name: true } } },
  });
  if (!collection) throw new NotFoundError('Catalog');

  const products = await prisma.product.findMany({
    where: { collectionId, archivedAt: null },
    select: baseSelect(field),
  });

  const { affected, excluded } = splitByOverride(field, products, collection, overwriteOverrides);

  return {
    mode: 'catalog',
    field,
    catalog: { id: collection.id, name: collection.name, brand: collection.brand },
    currentDefault: currentDefaultOf(field, collection),
    newValue: shapeValue(field, value),
    affected: affected.map((p) => shapeRow(field, p)),
    excluded: excluded.map((p) => shapeRow(field, p)),
    affectedCount: affected.length,
    excludedCount: excluded.length,
  };
}

/** Which of a catalog's products are following its default right
 *  now, and which were set by hand. */
function splitByOverride(field, products, collection, overwriteOverrides) {
  if (field === 'categoryId') {
    // Same first-default rule as the four override-flagged fields
    // below: a catalog with no category of its own yet has nothing
    // for a product to have diverged from.
    if (collection.categoryId === null || collection.categoryId === undefined) {
      return { affected: products, excluded: [] };
    }
    const followingOldDefault = (p) => p.categoryId === collection.categoryId;
    const following = products.filter(followingOldDefault);
    const overridden = products.filter((p) => !followingOldDefault(p));
    return overwriteOverrides
      ? { affected: products, excluded: [] }
      : { affected: following, excluded: overridden };
  }

  const { overrideColumn, defaultColumn } = OVERRIDE_FIELD[field];
  // A catalog with NO default set yet (the first-ever Complete
  // Catalog Update for this field) has nothing for any product to
  // have diverged FROM, so every product is eligible regardless of
  // its override flag -- that flag only means something once a
  // real default exists to compare against.
  if (collection[defaultColumn] === null || collection[defaultColumn] === undefined) {
    return { affected: products, excluded: [] };
  }
  const isOverridden = (p) => p[overrideColumn] === true;
  const following = products.filter((p) => !isOverridden(p));
  const overridden = products.filter(isOverridden);
  return overwriteOverrides
    ? { affected: products, excluded: [] }
    : { affected: following, excluded: overridden };
}

function baseSelect(field) {
  const select = {
    id: true, sku: true, name: true, categoryId: true,
    category: { select: { id: true, name: true, code: true } },
  };
  if (field === 'categoryId') return select;
  const { column, overrideColumn } = OVERRIDE_FIELD[field];
  select[column] = true;
  select[overrideColumn] = true;
  return select;
}

function currentDefaultOf(field, collection) {
  if (field === 'categoryId') return collection.categoryId ?? null;
  const { defaultColumn } = OVERRIDE_FIELD[field];
  const raw = collection[defaultColumn];
  return field === 'size' ? (raw ?? null) : numberOrNull(raw);
}

function shapeValue(field, value) {
  if (field === 'size' || field === 'categoryId') return value;
  return numberOrNull(value);
}

function shapeRow(field, p) {
  const row = { id: p.id, sku: p.sku, name: p.name };
  if (field === 'categoryId') {
    row.currentValue = p.category ? { id: p.category.id, name: p.category.name } : null;
    return row;
  }
  const { column, overrideColumn } = OVERRIDE_FIELD[field];
  row.currentValue = field === 'size' ? (p[column] ?? null) : numberOrNull(p[column]);
  row.isOverride = p[overrideColumn] === true;
  return row;
}

/**
 * Apply a previewed update. Same arguments as preview(), plus the
 * actor doing it. All-or-nothing: either every affected row and
 * (for 'catalog') the catalog default change together, or none of
 * it, and the row's own audit entry is written in the same
 * transaction as the row.
 */
export async function apply({ field, value, collectionId, productIds, overwriteOverrides = false }, actor) {
  assertField(field);

  const plan = await preview({ field, value, collectionId, productIds, overwriteOverrides });
  if (plan.affectedCount === 0) {
    throw new AppError('Nothing to update: no product matched.', { status: 409, code: 'NOTHING_TO_UPDATE' });
  }

  if (field === 'categoryId') {
    const category = await prisma.productCategory.findUnique({ where: { id: value } });
    if (!category) throw new ValidationError([{ field: 'categoryId', message: 'No such category.' }]);
    // Each affected product must still satisfy ITS OWN size,
    // thickness, finish and colour under the NEW category's
    // rules before anything is written — the bulk tool is held to
    // exactly the standard the single-product form already is.
    const full = await prisma.product.findMany({
      where: { id: { in: plan.affected.map((p) => p.id) } },
    });
    const problems = [];
    for (const p of full) {
      try {
        validateProduct(p, category.code);
      } catch (err) {
        problems.push({ id: p.id, sku: p.sku, fields: err.fields ?? [] });
      }
    }
    if (problems.length) {
      throw new ValidationError(problems.flatMap((p) => p.fields.map((f) => ({
        field: f.field, message: p.sku + ': ' + f.message,
      }))));
    }
  }

  return prisma.$transaction(async (tx) => {
    if (plan.mode === 'catalog' && field !== 'categoryId') {
      const { defaultColumn } = OVERRIDE_FIELD[field];
      await tx.collection.update({ where: { id: collectionId }, data: { [defaultColumn]: value } });
    }
    if (plan.mode === 'catalog' && field === 'categoryId') {
      await tx.collection.update({ where: { id: collectionId }, data: { categoryId: value } });
    }

    const ids = plan.affected.map((p) => p.id);

    if (field === 'categoryId') {
      await tx.product.updateMany({ where: { id: { in: ids } }, data: { categoryId: value, updatedById: actor?.id ?? null } });
    } else {
      const { column, overrideColumn } = OVERRIDE_FIELD[field];
      // mode 'catalog' => now following the (new) default, so the
      // override flag clears, including for a row that was
      // overridden and is only in this list because the caller
      // chose to replace overrides too -- that choice IS removing
      // the override.
      // mode 'individual' => a deliberate per-SKU decision, so the
      // flag is set, whatever it was before.
      const isOverrideAfter = plan.mode === 'individual';
      await tx.product.updateMany({
        where: { id: { in: ids } },
        data: { [column]: value, [overrideColumn]: isOverrideAfter, updatedById: actor?.id ?? null },
      });
    }

    for (const row of plan.affected) {
      await record(tx, {
        entityType: 'Product',
        entityId: row.id,
        action: 'UPDATE',
        actorUserId: actor?.id,
        before: { [field]: row.currentValue },
        after: { [field]: plan.newValue },
        summary: (plan.mode === 'catalog'
          ? 'Catalog-wide ' + (OVERRIDE_FIELD[field]?.label ?? 'Category') + ' update'
          : 'Individual ' + (OVERRIDE_FIELD[field]?.label ?? 'Category') + ' update')
          + ' on ' + row.sku,
      });
      /* The outbound event is no longer written here. The
         updateMany above already queued one per product it
         actually changed, through the database trigger added in
         20261228120000_queue_every_product_change -- which also
         covers the Sheets import, the Drive sync and the Control
         Panel, none of which ever queued anything. Writing one
         here too would queue every product twice.

         The resubmission this used to guard against (a bulk
         update sent again after a client timeout) is still
         covered, and more directly: the second run writes the
         same values, the trigger sees a row identical to itself,
         and nothing is queued at all. */
    }

    if (plan.mode === 'catalog') {
      await record(tx, {
        entityType: 'ProductHead',
        entityId: collectionId,
        action: 'UPDATE',
        actorUserId: actor?.id,
        before: { [field]: plan.currentDefault },
        after: { [field]: plan.newValue },
        summary: 'Set catalog default ' + (OVERRIDE_FIELD[field]?.label ?? 'Category') + ' to ' + plan.newValue
          + ' (' + plan.affectedCount + ' product(s) updated, ' + plan.excludedCount + ' with a manual exception left alone)',
      });
    }

    return {
      mode: plan.mode,
      field,
      updated: plan.affectedCount,
      skipped: plan.excludedCount,
      skippedProducts: plan.excluded,
    };
  });
}
