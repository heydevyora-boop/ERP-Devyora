import { prisma, disconnect } from '../db/client.mjs';
import { normaliseName } from '../server/services/normalise.mjs';

/* ============================================================
   WHY ARE SO MANY PRODUCTS NOT INSIDE ANY CATALOG?
   ============================================================
   READ-ONLY. Writes nothing, changes nothing -- safe to run
   against the real database as many times as needed.

   A product's Collection (its "catalog") is only ever set by an
   EXACT name match, or an unambiguous CONTAINS match, between the
   sheet's own "Catalog" text and an existing Collection's name
   (server/import/engine.mjs, findMatchingCollection()) -- by
   design, never a guess. This script finds out WHICH of three
   things is actually happening for the unassigned products in this
   database:

     (a) a genuine bug -- the product's own source "Catalog" text
         DOES exactly match a Collection under its brand today, and
         yet was left unassigned anyway;
     (b) an ambiguous match -- the source text is CONTAINED in (or
         contains) more than one Collection's name under the brand,
         most often because two near-identical Collections exist
         (e.g. a Drive folder re-uploaded once already shows up as
         "X" and "X (1)") -- never guessed between, by design;
     (c) a real gap -- the source text matches no Collection at all,
         because the catalog it names was never created (no Drive
         folder, no Sheets row ever matched it).

   It also reports near-duplicate Collection names under the same
   brand directly, since (b) is usually caused by exactly that.

   Run:  node scripts/diagnose-unassigned-products.mjs [brandName]
   With no argument, every brand is covered.
   ============================================================ */

const brandFilter = process.argv[2] || null;

/** Same rule as engine.mjs's findMatchingCollection(), reproduced
 *  read-only so this script's verdict matches what a real import
 *  would actually decide. */
function matchCollections(catalogueName, collections) {
  const needle = normaliseName(catalogueName);
  if (!needle) return [];
  const exact = collections.filter((c) => normaliseName(c.name) === needle);
  if (exact.length > 0) return exact;
  return collections.filter((c) => {
    const hay = normaliseName(c.name);
    return hay.length > 0 && (hay.includes(needle) || needle.includes(hay));
  });
}

/** Strips a trailing "(1)", "(2)", " - copy", extra whitespace --
 *  the shapes a re-uploaded or re-synced Drive folder commonly ends
 *  up with -- to group what is probably the SAME catalog under one
 *  base name. */
function baseCatalogName(name) {
  return normaliseName(name)
    .replace(/\s*\(\d+\)\s*$/, '')
    .replace(/\s*-\s*copy\s*$/i, '')
    .trim();
}

async function main() {
  const brands = await prisma.brand.findMany({
    where: brandFilter ? { name: { equals: brandFilter, mode: 'insensitive' } } : {},
    select: { id: true, name: true },
    orderBy: { name: 'asc' },
  });
  if (brandFilter && brands.length === 0) {
    console.log('No brand named "' + brandFilter + '".');
    return;
  }

  let totalUnassigned = 0;
  let totalBug = 0;
  let totalAmbiguous = 0;
  let totalGap = 0;
  let totalNoSourceRow = 0;

  for (const brand of brands) {
    const collections = await prisma.collection.findMany({
      where: { brandId: brand.id },
      select: { id: true, name: true },
    });

    // Near-duplicate Collections under this brand.
    const groups = new Map();
    for (const c of collections) {
      const base = baseCatalogName(c.name);
      if (!groups.has(base)) groups.set(base, []);
      groups.get(base).push(c.name);
    }
    const dupeGroups = [...groups.entries()].filter(([, names]) => names.length > 1);

    const unassigned = await prisma.product.findMany({
      where: { brandId: brand.id, collectionId: null, archivedAt: null },
      select: { id: true, sku: true, name: true },
    });
    if (unassigned.length === 0 && dupeGroups.length === 0) continue;

    console.log('\n=== ' + brand.name + ' ===');
    console.log('  Collections: ' + collections.length + '   Unassigned products: ' + unassigned.length);
    if (dupeGroups.length > 0) {
      console.log('  Near-duplicate catalog names (likely re-uploaded Drive folders):');
      for (const [base, names] of dupeGroups) console.log('    "' + base + '" -> ' + names.join(' | '));
    }

    if (unassigned.length === 0) continue;

    let bug = 0;
    let ambiguous = 0;
    let gap = 0;
    let noSourceRow = 0;
    const ambiguousExamples = new Map(); // catalogueName -> candidate collection names
    const gapExamples = new Set();

    for (const product of unassigned) {
      // eslint-disable-next-line no-await-in-loop
      const sourceRow = await prisma.importRow.findFirst({
        where: { createdProductId: product.id },
        select: { mappedData: true },
        orderBy: { processedAt: 'desc' },
      });
      const catalogueName = sourceRow?.mappedData?.catalogueName;
      if (!catalogueName) { noSourceRow += 1; continue; }

      const matches = matchCollections(catalogueName, collections);
      if (matches.length === 1) {
        bug += 1;
      } else if (matches.length > 1) {
        ambiguous += 1;
        if (!ambiguousExamples.has(catalogueName)) ambiguousExamples.set(catalogueName, matches.map((m) => m.name));
      } else {
        gap += 1;
        gapExamples.add(catalogueName);
      }
    }

    console.log('    (a) exact/unambiguous match exists today but product was left unassigned (a real bug): ' + bug);
    console.log('    (b) source "Catalog" text is ambiguous between 2+ existing catalogs: ' + ambiguous);
    if (ambiguousExamples.size > 0) {
      for (const [name, candidates] of [...ambiguousExamples.entries()].slice(0, 5)) {
        console.log('        "' + name + '" matches: ' + candidates.join(' | '));
      }
    }
    console.log('    (c) source "Catalog" text matches no existing catalog at all (a real gap, no bug): ' + gap);
    if (gapExamples.size > 0) {
      console.log('        e.g.: ' + [...gapExamples].slice(0, 5).join(' | '));
    }
    console.log('    no import record found for this product at all (created another way): ' + noSourceRow);

    totalUnassigned += unassigned.length;
    totalBug += bug;
    totalAmbiguous += ambiguous;
    totalGap += gap;
    totalNoSourceRow += noSourceRow;
  }

  console.log('\n==========================================================');
  console.log('TOTAL unassigned: ' + totalUnassigned);
  console.log('  (a) real bug (should already be assigned):    ' + totalBug);
  console.log('  (b) ambiguous between duplicate catalogs:      ' + totalAmbiguous);
  console.log('  (c) genuine gap (catalog never existed):       ' + totalGap);
  console.log('  no import record found:                        ' + totalNoSourceRow);
  console.log('==========================================================');
}

try {
  await main();
} finally {
  await disconnect();
}
