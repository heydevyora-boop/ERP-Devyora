import { prisma } from '../../db/client.mjs';
import { AppError } from '../errors.mjs';
import { record } from './audit.mjs';
import { normaliseName } from './normalise.mjs';
import { findBlockedProductIds } from './product.service.mjs';

/* ============================================================
   FIND AND REPLACE, ACROSS PRODUCT MASTER
   ============================================================

   One correction, applied everywhere it is wrong. A brand typed
   three different ways, a finish spelled wrong on four hundred
   rows, a size written "600X1200" on some and "600x1200" on the
   rest: fixing those one product at a time is not work anyone
   should be asked to do.

   ALWAYS PREVIEW, THEN APPLY. preview() answers the question
   "what would this do" without writing anything -- how many rows
   match, what each would become, and what cannot be done at all
   -- and apply() does exactly what the preview described. The
   two share the same matching code, so the preview cannot drift
   from the result.

   ARCHIVED PRODUCTS ARE NOT TOUCHED. The Bin is deliberately
   outside every default list, and a correction to the catalogue
   is not a reason to reach into it.
   ============================================================ */

/** The columns a person can correct from the Control Panel. Image
 *  is not here on purpose -- a picture is not text to be
 *  search-and-replaced, and the Drive sync owns it. Category is
 *  not here either: it is a fixed list chosen in Settings, not
 *  free text, so it is changed by picking one, not by spelling. */
export const REPLACEABLE_FIELDS = [
  { field: 'sku', label: 'SKU', kind: 'column', column: 'sku' },
  { field: 'name', label: 'Product name', kind: 'column', column: 'name' },
  { field: 'brand', label: 'Brand', kind: 'brand' },
  { field: 'size', label: 'Size', kind: 'column', column: 'size' },
  { field: 'finish', label: 'Finish', kind: 'column', column: 'finish' },
  { field: 'colour', label: 'Colour', kind: 'column', column: 'colour' },
];

const BY_FIELD = new Map(REPLACEABLE_FIELDS.map((f) => [f.field, f]));

/** How many rows one statement may rewrite. The column path is a
 *  single UPDATE whatever the size, so this only bounds the two
 *  paths that must work row by row (a unique SKU, a brand merge). */
const CHUNK = 500;

function escapeRegex(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The replacement itself, in JS, so the preview can show the
 *  exact string the database will end up holding.
 *
 *  `contains` rewrites every occurrence inside the value and
 *  leaves the rest of it alone ("Seron Carving" -> "SERON
 *  Carving"); `exact` replaces the whole value, but only when the
 *  whole value is what was searched for. Both ignore case when
 *  matching -- someone correcting "seron" means the ones typed
 *  "Seron" and "SERON" too -- and neither ever touches a value it
 *  did not match. */
function replacedValue(value, find, replace, mode) {
  if (value === null || value === undefined) return null;
  const text = String(value);
  if (mode === 'exact') {
    return text.trim().toLowerCase() === find.trim().toLowerCase() ? replace : null;
  }
  const pattern = new RegExp(escapeRegex(find), 'gi');
  if (!pattern.test(text)) return null;
  return text.replace(new RegExp(escapeRegex(find), 'gi'), replace);
}

function validate({ field, find, replace, mode }) {
  const spec = BY_FIELD.get(field);
  if (!spec) {
    throw new AppError('"' + field + '" is not a field this can change. Choose one of: '
      + REPLACEABLE_FIELDS.map((f) => f.field).join(', ') + '.',
    { status: 422, code: 'FIELD_NOT_REPLACEABLE' });
  }
  if (typeof find !== 'string' || find.trim() === '') {
    throw new AppError('Type the text to look for.', { status: 422, code: 'FIND_REQUIRED' });
  }
  if (typeof replace !== 'string') {
    throw new AppError('Type what it should become (an empty box deletes the text).', { status: 422, code: 'REPLACE_REQUIRED' });
  }
  if (mode !== 'contains' && mode !== 'exact') {
    throw new AppError('Match must be "contains" or "exact".', { status: 422, code: 'BAD_MATCH_MODE' });
  }
  return spec;
}

/* ---------- the product's own text columns ---------- */

async function matchingProducts(spec, find, mode, productIds) {
  const where = {
    archivedAt: null,
    ...(productIds?.length ? { id: { in: productIds } } : {}),
    ...(mode === 'exact'
      ? { [spec.column]: { equals: find.trim(), mode: 'insensitive' } }
      : { [spec.column]: { contains: find, mode: 'insensitive' } }),
  };
  return prisma.product.findMany({
    where,
    select: { id: true, sku: true, name: true, [spec.column]: true },
    orderBy: { sku: 'asc' },
  });
}

/** Rows whose new SKU would collide -- with a SKU already in the
 *  database, or with another row in this very batch. SKU is
 *  unique, so these are reported and skipped rather than left for
 *  the database to refuse halfway through. */
async function skuCollisions(changes) {
  const wanted = changes.map((c) => c.after);
  const takenRows = await prisma.product.findMany({
    where: { sku: { in: wanted } },
    select: { id: true, sku: true },
  });
  const takenBy = new Map(takenRows.map((r) => [r.sku, r.id]));
  const seen = new Map();
  const blocked = [];
  for (const change of changes) {
    const owner = takenBy.get(change.after);
    if (owner && owner !== change.id) {
      blocked.push({ ...change, reason: 'Another product already uses the SKU "' + change.after + '".' });
      continue;
    }
    if (seen.has(change.after)) {
      blocked.push({ ...change, reason: 'Two of the matched products would both become "' + change.after + '".' });
      continue;
    }
    seen.set(change.after, change.id);
  }
  return blocked;
}

async function planColumn(spec, find, replace, mode, productIds) {
  const rows = await matchingProducts(spec, find, mode, productIds);
  const changes = [];
  for (const row of rows) {
    const after = replacedValue(row[spec.column], find, replace, mode);
    if (after === null || after === row[spec.column]) continue;
    changes.push({ id: row.id, sku: row.sku, name: row.name, before: row[spec.column], after });
  }
  if (spec.field !== 'sku') return { changes, blocked: [] };

  /* A SKU IS NOT FREE TO REWRITE ONCE IT HAS BEEN USED.
     product.service.mjs refuses a single-product SKU edit
     outright, and its reason holds here too: a stock movement, an
     order line, an invoice already quotes that code on paper
     somebody kept. What makes this tool different is that it is
     for a catalogue just imported with the codes typed wrong, and
     most of those products have no history at all -- so rather
     than refusing every SKU change or allowing all of them, each
     product is asked the same question the Bin asks before a
     permanent delete: does anything real still cite it? The ones
     that do are reported and left exactly as they were. */
  const empty = changes.filter((c) => c.after.trim() === '');
  const usable = changes.filter((c) => c.after.trim() !== '');
  const inUse = await findBlockedProductIds(usable.map((c) => c.id));
  const blocked = [
    ...empty.map((c) => ({ ...c, reason: 'A product cannot have an empty SKU.' })),
    ...usable
      .filter((c) => inUse.has(c.id))
      .map((c) => ({ ...c, reason: 'Its ' + inUse.get(c.id) + ' already quote this SKU.' })),
    ...await skuCollisions(usable.filter((c) => !inUse.has(c.id))),
  ];
  const blockedIds = new Set(blocked.map((b) => b.id));
  return { changes: changes.filter((c) => !blockedIds.has(c.id)), blocked };
}

/* ---------- the brand a product points at ---------- */

/** Brands whose NAME matches, and what each would become.
 *
 *  A brand is a row of its own, not a column on the product, so
 *  there are two ways this can land. If nothing else answers to
 *  the new name the brand is simply RENAMED, and every product
 *  under it follows at once. If another brand already has that
 *  name then the two were always the same company typed twice,
 *  so this one's products MOVE to it -- which is the whole point
 *  of correcting a misspelled brand. The emptied brand is left
 *  behind rather than deleted; Control Panel can remove it, and
 *  deleting rows nobody asked to delete is not this tool's job. */
async function planBrand(find, replace, mode, productIds) {
  const all = await prisma.brand.findMany({ select: { id: true, name: true } });
  const byNormalisedName = new Map(all.map((b) => [normaliseName(b.name), b]));

  const scoped = productIds?.length
    ? new Set((await prisma.product.findMany({
      where: { id: { in: productIds }, archivedAt: null },
      select: { brandId: true },
      distinct: ['brandId'],
    })).map((p) => p.brandId))
    : null;

  const changes = [];
  const blocked = [];
  for (const brand of all) {
    if (scoped && !scoped.has(brand.id)) continue;
    const after = replacedValue(brand.name, find, replace, mode);
    if (after === null || after === brand.name) continue;

    const products = await prisma.product.count({ where: { brandId: brand.id, archivedAt: null } });
    if (after.trim() === '') {
      blocked.push({ id: brand.id, before: brand.name, after, products, reason: 'A brand cannot have an empty name.' });
      continue;
    }
    const existing = byNormalisedName.get(normaliseName(after));
    changes.push({
      id: brand.id,
      before: brand.name,
      after: after.trim(),
      products,
      action: existing && existing.id !== brand.id ? 'MERGE' : 'RENAME',
      mergeIntoId: existing && existing.id !== brand.id ? existing.id : null,
    });
  }
  return { changes, blocked };
}

/* ---------- preview ---------- */

/** What this would do, written to nothing. `changes` is capped
 *  for the screen's sake; `matched` is the real total. */
export async function preview({ field, find, replace, mode = 'contains', productIds, sample = 50 }) {
  const spec = validate({ field, find, replace, mode });
  const plan = spec.kind === 'brand'
    ? await planBrand(find, replace, mode, productIds)
    : await planColumn(spec, find, replace, mode, productIds);

  const productsAffected = spec.kind === 'brand'
    ? plan.changes.reduce((sum, c) => sum + c.products, 0)
    : plan.changes.length;

  return {
    field,
    label: spec.label,
    find,
    replace,
    mode,
    matched: plan.changes.length,
    productsAffected,
    blocked: plan.blocked,
    changes: plan.changes.slice(0, sample),
    truncated: plan.changes.length > sample,
  };
}

/* ---------- apply ---------- */

/** One statement per chunk, not one per product.
 *
 *  Correcting a misspelling across a real catalogue means
 *  rewriting a few thousand rows, and a thousand separate UPDATE
 *  round trips to a hosted database is seconds of waiting for
 *  work the database does in milliseconds. This hands it the new
 *  values as two arrays and lets it join them to their rows in a
 *  single pass.
 *
 *  The values are the ones preview() computed, carried over
 *  verbatim rather than recomputed as SQL -- so what the screen
 *  showed is literally what is written, with no second
 *  implementation of the matching rule to drift from the first.
 *  The column name is interpolated because SQL cannot parameterise
 *  an identifier; it is never user input, only one of the fixed
 *  REPLACEABLE_FIELDS entries. */
async function applyColumn(spec, changes, actor) {
  let updated = 0;
  for (let i = 0; i < changes.length; i += CHUNK) {
    const slice = changes.slice(i, i + CHUNK);
    // eslint-disable-next-line no-await-in-loop
    updated += await prisma.$executeRawUnsafe(
      'UPDATE "products" AS p SET "' + spec.column + '" = v.val, "updatedAt" = NOW()'
      + (actor?.id ? ', "updatedById" = $3::uuid' : '')
      + ' FROM (SELECT unnest($1::uuid[]) AS id, unnest($2::text[]) AS val) AS v'
      + ' WHERE p."id" = v.id',
      slice.map((c) => c.id),
      slice.map((c) => c.after),
      ...(actor?.id ? [actor.id] : []),
    );
  }
  return updated;
}

async function applyBrand(changes, actor) {
  let renamed = 0;
  let merged = 0;
  let moved = 0;
  for (const change of changes) {
    if (change.action === 'RENAME') {
      // eslint-disable-next-line no-await-in-loop
      await prisma.brand.update({ where: { id: change.id }, data: { name: change.after } });
      renamed += 1;
      moved += change.products;
    } else {
      // eslint-disable-next-line no-await-in-loop
      const result = await prisma.product.updateMany({
        where: { brandId: change.id, archivedAt: null },
        data: { brandId: change.mergeIntoId, updatedById: actor?.id ?? undefined },
      });
      merged += 1;
      moved += result.count;
    }
  }
  return { renamed, merged, moved };
}

/** Do exactly what preview() described. Re-plans from scratch
 *  rather than trusting a list posted back from a browser: the
 *  catalogue may have moved on since the preview was drawn, and
 *  the matching rule is the only thing worth trusting. */
export async function apply({ field, find, replace, mode = 'contains', productIds }, actor) {
  const spec = validate({ field, find, replace, mode });
  const plan = spec.kind === 'brand'
    ? await planBrand(find, replace, mode, productIds)
    : await planColumn(spec, find, replace, mode, productIds);

  if (plan.changes.length === 0) {
    return { field, matched: 0, updated: 0, blocked: plan.blocked, summary: 'Nothing matched "' + find + '".' };
  }

  let updated;
  let summary;
  if (spec.kind === 'brand') {
    const result = await applyBrand(plan.changes, actor);
    updated = result.renamed + result.merged;
    summary = 'Brand: "' + find + '" -> "' + replace + '" -- '
      + result.renamed + ' renamed, ' + result.merged + ' merged into a brand of that name, '
      + result.moved + ' product(s) affected.';
  } else {
    updated = await applyColumn(spec, plan.changes, actor);
    summary = spec.label + ': "' + find + '" -> "' + replace + '" on ' + updated + ' product(s).';
  }

  await record(prisma, {
    entityType: spec.kind === 'brand' ? 'Brand' : 'Product',
    entityId: plan.changes[0].id,
    action: 'UPDATE',
    actorUserId: actor?.id,
    summary,
  });

  return {
    field,
    matched: plan.changes.length,
    updated,
    blocked: plan.blocked,
    summary,
  };
}
