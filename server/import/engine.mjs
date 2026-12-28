import { prisma } from '../../db/client.mjs';
import { mapMasterRow, inferCategoryCode, FIELDS_ABSENT_FROM_SOURCE } from './mapping.mjs';
import { rowFingerprint, classify } from './duplicates.mjs';
import { readUpload, describeHeaders, readGoogleSheet, googleSheetsConfig } from './sources.mjs';
import { resolveDriveFileThumbnail, extractDriveFileId } from './googleDrive.mjs';
import { validateProduct } from '../services/productRules.mjs';
import * as productService from '../services/product.service.mjs';
import * as brandService from '../services/brand.service.mjs';
import * as productLineService from '../services/productLine.service.mjs';
import { record } from '../services/audit.mjs';
import { nextDocumentNumber } from '../../db/stock.mjs';
import { AppError, NotFoundError } from '../errors.mjs';
import { normaliseName, normaliseCode, normaliseForContainment } from '../services/normalise.mjs';
import { checkArchivalSafety } from './archivalSafety.mjs';

/* ============================================================
   THE IMPORT ENGINE
   ============================================================

       read  ->  map  ->  validate  ->  classify  ->  PREVIEW
                                                        |
                                            explicit confirmation
                                                        |
                                                     import
                                                        |
                                                  reconcile

   NOTHING IS WRITTEN TO THE PRODUCT MASTER BEFORE THE PREVIEW IS
   CONFIRMED. Reading, mapping, validating and classifying all
   happen first and are stored on the batch; `confirm` is the only
   function that creates a product, and it only acts on rows the
   preview already marked importable.

   IT GOES THROUGH THE PRODUCT MASTER SERVICES, not around them.
   productService.create() does the category-aware validation, the
   SKU allocation, the duplicate check and the audit row. An
   import that wrote to `products` directly would be a second,
   weaker set of rules — and the weaker one always wins, because
   it is the one that loads nine hundred rows at a time.
   ============================================================ */

/* A row whose source never says Floor or Wall is not guessed at --
   same reasoning as SIZE_NOT_LISTED in mapping.mjs: which one it is
   gets decided later, per catalog, through Catalog Structure's own
   Complete Catalog Update (categoryId is one of its supported
   fields; see catalogBulkUpdate.mjs), not invented here and not
   left to block the row. Every product needs SOME category row to
   satisfy the database (Product.categoryId has no default), so an
   undecided row gets this one instead of FLOOR or WALL. */
export const UNCLASSIFIED_CATEGORY_CODE = 'UNCLASSIFIED';

/** Get-or-create the sentinel category. Idempotent: `code` is
 *  unique, so a second import finds the same row rather than
 *  making another. Exported: catalogDriveSync.mjs uses the SAME
 *  sentinel for a Drive folder that names no product it can match,
 *  rather than inventing a second "unclassified" row. */
export async function ensureUnclassifiedCategory() {
  return prisma.productCategory.upsert({
    where: { code: UNCLASSIFIED_CATEGORY_CODE },
    update: {},
    create: {
      code: UNCLASSIFIED_CATEGORY_CODE,
      name: 'Unclassified (Floor/Wall not yet decided)',
    },
  });
}

const SYSTEM_ACTOR_EMAIL = 'automated-sync@devyora.internal';

/** Get-or-create the actor an unattended run (no person at the
 *  keyboard -- a scheduled Drive/Sheets sync) records itself as.
 *  Exists because a few writes (archiving a product) are only
 *  valid with a real actor id attached -- see
 *  product_archival_is_complete -- and "nobody" is not a value
 *  that constraint accepts, nor should it be: every archival
 *  needs to say who did it, even when the answer is "the
 *  scheduler," not a person. Never signs in: no password, no
 *  role, just an identity for the audit trail to point at. */
export async function ensureSystemActor() {
  return prisma.user.upsert({
    where: { email: SYSTEM_ACTOR_EMAIL },
    update: {},
    create: { email: SYSTEM_ACTOR_EMAIL, name: 'Automated Sync', status: 'INVITED' },
    select: { id: true },
  });
}

/**
 * Find the Collection the source's "Catalog" names, under this
 * brand -- typically one Google Drive sync already created from
 * the real folder structure.
 *
 * Exact name match first. Failing that, a CONTAINED match: the
 * sheet's "Catalog" text and the Drive folder that became a
 * Collection are populated independently of each other (text
 * extraction vs. however the folders were actually organised), so
 * one commonly carries a prefix or suffix the other does not --
 * e.g. a Drive folder named "800x2400mm Brillo Collection" against
 * a sheet that just says "Brillo Collection". Matched only when
 * EXACTLY ONE collection under this brand contains the other's
 * full text, never a looser resemblance; more than one candidate,
 * or none, is left unassigned for a person to place by hand --
 * same as matching nothing at all.
 */
async function findMatchingCollection(brandId, catalogueName, { size } = {}) {
  const exact = await prisma.collection.findFirst({
    where: { brandId, name: { equals: catalogueName, mode: 'insensitive' } },
    select: { id: true },
  });
  if (exact) return exact;

  const siblings = await prisma.collection.findMany({ where: { brandId }, select: { id: true, name: true } });
  const needle = normaliseForContainment(catalogueName);
  const candidates = siblings.filter((c) => {
    const hay = normaliseForContainment(c.name);
    return hay.length > 0 && needle.length > 0 && (hay.includes(needle) || needle.includes(hay));
  });
  if (candidates.length === 1) return candidates[0];

  /* SEVERAL FOLDERS CONTAIN THIS NAME -- LET THE SIZE DECIDE.
     A brand commonly has one catalogue per size: "800x2400mm
     Brillo Collection" and "Adicon_Brillo Collection_May-2025"
     both contain a sheet's "Brillo Collection", and the rule
     above gave up on both, so every product in either folder was
     left out of the catalogue -- permanently and silently, since
     nothing ever re-asks. That is what a Catalogue Structure
     showing "0 product(s)" under a folder full of tiles is.

     The product's own size settles it when exactly one of those
     folder names carries that size. This is not a guess about
     which folder looks closest: it is the folder that says, in
     its own name, the size this product is. Anything less
     certain still goes unplaced -- see ambiguousCatalogues
     below, which is how a person gets to hear about it instead
     of the silence this replaces. */
  const sizeDigits = String(size ?? '').match(/\d+/g);
  if (candidates.length > 1 && sizeDigits && sizeDigits.length >= 2) {
    const token = sizeDigits.slice(0, 2).join('X');
    const bySize = candidates.filter((c) => {
      const folderDigits = String(c.name).match(/\d+/g);
      if (!folderDigits || folderDigits.length < 2) return false;
      return folderDigits.slice(0, 2).join('X') === token;
    });
    if (bySize.length === 1) return bySize[0];
  }
  return null;
}

/**
 * A product imported before its Collection existed is left
 * unassigned by findMatchingCollection() above, by design -- but
 * nothing ever re-checks it once a matching Collection shows up
 * later (most often Drive sync creating or linking it from the
 * real folder structure, after the product's own row already ran).
 * This re-runs the SAME exact/unambiguous rule, from the product's
 * own ORIGINAL "Catalog" text, for every still-unassigned product
 * under one brand -- called once Drive sync finishes with that
 * brand, the only place a Collection's existence can just have
 * changed. Never a looser match than a fresh import would use, and
 * never moves a product someone has already placed by hand (the
 * product has to still be unassigned to begin with).
 *
 * THE ROW CAN BE EITHER KIND. A product this row CREATED
 * (createdProductId) is the common case, but a product that
 * already existed and was only RECOGNISED (matchedProductId --
 * EXISTING_RECORD/EXACT_DUPLICATE) carries the same "Catalog" text
 * and is just as much an orphan if no Collection matched it back
 * when that import ran. Whichever row touched this product most
 * recently is the one trusted, same as before.
 */
export async function backfillOrphanCollections(brandId) {
  const orphans = await prisma.product.findMany({
    where: { brandId, collectionId: null, archivedAt: null },
    select: { id: true, size: true },
  });

  let backfilled = 0;
  for (const orphan of orphans) {
    // eslint-disable-next-line no-await-in-loop
    const sourceRow = await prisma.importRow.findFirst({
      where: { OR: [{ createdProductId: orphan.id }, { matchedProductId: orphan.id }] },
      select: { mappedData: true },
      orderBy: { processedAt: 'desc' },
    });
    const catalogueName = sourceRow?.mappedData?.catalogueName;
    if (!catalogueName) continue;

    // eslint-disable-next-line no-await-in-loop
    const collection = await findMatchingCollection(brandId, catalogueName, { size: orphan.size });
    if (!collection) continue;

    // eslint-disable-next-line no-await-in-loop
    await prisma.product.update({ where: { id: orphan.id }, data: { collectionId: collection.id } });
    backfilled += 1;
  }
  return backfilled;
}

/** Picks the single longest-matching candidate out of a list of
 *  { item, key } pairs already confirmed to match -- a longer key
 *  is always the more specific match, so it wins a tie; several
 *  candidates tied at the SAME longest length is a genuine
 *  ambiguity and returns null rather than guess which one. */
function longestUnambiguousMatch(candidates) {
  if (candidates.length === 0) return null;
  const maxLen = Math.max(...candidates.map((c) => c.key.length));
  const longest = candidates.filter((c) => c.key.length === maxLen);
  return longest.length === 1 ? longest[0].item : null;
}

/** Matches one product to a Collection under its OWN brand, purely
 *  from its name and SKU -- the rule linkProductsToCatalogsByName()
 *  below applies to every candidate. Three priorities, each
 *  unambiguous-only: */
function matchProductToCollection(product, collections) {
  // normaliseForContainment, not normaliseName: a sheet-imported
  // product is routinely named after the extraction pipeline's own
  // Product ID, hyphens between every word, while the real Collection
  // it belongs to is named the way a person actually wrote it, with
  // spaces and sometimes an underscore -- "surfaces_g" needs to be
  // found inside "surfaces-g-1-0071", not missed over a word-break
  // spelled differently.
  const productName = normaliseForContainment(product.name);

  // 1. The product's own name contains a Collection's name --
  //    "ADICON-800X2400MM-BRILLO-COLLECTION-xxxx" contains "ADICON".
  const byName = collections
    .map((c) => ({ item: c, key: normaliseForContainment(c.name) }))
    .filter((m) => m.key.length > 0 && productName.includes(m.key));
  const nameMatch = longestUnambiguousMatch(byName);
  if (nameMatch) return nameMatch;

  // 2. This brand has exactly ONE active Collection -- the
  //    product's own brandId already proves it belongs under this
  //    brand, so that lone Collection is the only one it could mean
  //    (the common "catalog name IS the brand name" shape).
  if (collections.length === 1) return collections[0];

  // 3. The product's own SKU contains a Collection's `code`.
  const productSku = normaliseCode(product.sku);
  const byCode = collections
    .map((c) => ({ item: c, key: normaliseCode(c.code) }))
    .filter((m) => m.key.length > 0 && productSku.includes(m.key));
  return longestUnambiguousMatch(byCode);
}

/**
 * Safe, additive, LINKING-ONLY pass: finds products that already
 * exist in Product Master but are not correctly linked to their
 * Collection ("Catalog"), and fixes only the link. Never creates a
 * product, never deletes or moves one out of Product Master, never
 * touches its name, SKU, image or any other field, and never goes
 * through the normal import/upsert/duplicate-classification flow --
 * so it finds and fixes a product regardless of how or when it was
 * imported, including one some earlier import already classified
 * as EXACT_DUPLICATE or EXISTING_RECORD, which this never
 * re-classifies or re-touches beyond collectionId.
 *
 * SCOPE: every active product under this brand whose link is
 * either MISSING (collectionId null) or CLEARLY WRONG (it points at
 * a Collection belonging to a DIFFERENT brand than this product's
 * own brandId already says -- an objective inconsistency, never a
 * person's deliberate placement). A product already linked to one
 * of THIS brand's own Collections is left alone outright, whatever
 * its name says -- this never second-guesses an existing, internally
 * consistent link.
 *
 * Matching is name/SKU-only (see matchProductToCollection() above)
 * and always unambiguous-only: more than one equally-good candidate
 * means the product is left unlinked and logged, never guessed.
 */
export async function linkProductsToCatalogsByName(brandId) {
  const collections = await prisma.collection.findMany({
    where: { brandId, isActive: true },
    select: { id: true, name: true, code: true },
  });

  const candidates = await prisma.product.findMany({
    where: {
      brandId,
      archivedAt: null,
      OR: [
        { collectionId: null },
        { collection: { brandId: { not: brandId } } },
      ],
    },
    select: { id: true, name: true, sku: true },
  });

  let linked = 0;
  let skipped = 0;
  for (const product of candidates) {
    const match = matchProductToCollection(product, collections);
    if (!match) { skipped += 1; continue; }
    // eslint-disable-next-line no-await-in-loop
    await prisma.product.update({ where: { id: product.id }, data: { collectionId: match.id } });
    linked += 1;
    console.log('[catalog-link] "' + product.name + '" (' + product.sku + ') linked into catalog "' + match.name + '".');
  }
  if (skipped) {
    console.log('[catalog-link] ' + skipped + ' product(s) under this brand matched no catalog unambiguously -- left unlinked, not guessed.');
  }
  return { linked, skipped };
}

/** Final row states, and the batch counter each feeds. */
const FINAL_STATUS_COUNTER = {
  IMPORTED: 'rowsImported',
  SKIPPED_DUPLICATE: 'rowsDuplicate',
  SKIPPED_EXISTING: 'rowsExisting',
  INCOMPLETE: 'rowsIncomplete',
  REVIEW_REQUIRED: 'rowsReview',
  REJECTED: 'rowsRejected',
  FAILED: 'rowsFailed',
};

/* ── 1. READ AND PREPARE ─────────────────────────────────── */

/**
 * Create a batch, read the source, map, validate and classify
 * every row. Writes nothing to the Product Master.
 */
export async function prepare({ sourceType, buffer, filename, sheetName }, actor) {
  const source = sourceType === 'GOOGLE_SHEETS'
    ? await readGoogleSheet(sheetName)         // reads live, the chosen tab (or the default) -- or throws exactly why not
    : await readUpload(buffer, filename, sheetName);

  const batchNo = await nextDocumentNumber('IMPORT_BATCH');

  const batch = await prisma.importBatch.create({
    data: {
      batchNo,
      sourceType,
      sourceRef: filename ?? googleSheetsConfig().spreadsheetId ?? 'unknown',
      sourceSheet: source.sheetName,
      sourceFingerprint: source.fingerprint,
      sourceRowsExpected: source.sourceRowsExpected,
      status: 'READING',
      startedById: actor?.id ?? null,
    },
  });

  const headerReport = describeHeaders(source.headers);

  // Rows are written in one transaction so a batch is never half
  // read: either every row is there to be previewed, or the batch
  // failed and nothing is.
  const prepared = [];
  const seenFingerprints = new Set();

  for (const row of source.rows) {
    const mapped = mapMasterRow(row.data);
    const fingerprint = rowFingerprint(mapped);

    /* THE SAME PRODUCT TWICE IN ONE FILE. The database would
       refuse the second on (batchId, fingerprint), which would
       fail the whole batch. Caught here instead and recorded as
       what it is. */
    const repeated = seenFingerprints.has(fingerprint);
    seenFingerprints.add(fingerprint);

    /* A row missing its Brand or its Product Name has not
       identified a product at all -- it hashes to the same
       fingerprint as every other row missing the same fields (see
       mapMasterRow's own doc: one MASTER row is one extracted
       image, not one product), but that is not a real repeat of a
       real product, just two rows equally unidentified. Reporting
       the second such row onward as "the same product appears
       earlier" claimed a duplicate that was never identified in
       the first place, and buried however many rows genuinely
       still need a Brand or Product Name behind one count -- each
       is assessed on its own and correctly comes back INCOMPLETE
       naming what IT is missing. Size is not part of this check:
       it is no longer mandatory (every row gets a usable value,
       real or SIZE_NOT_LISTED), so two rows that genuinely share
       Brand and Product Name are a real in-file duplicate whether
       or not either one's size was ever listed. The stored
       fingerprint still gets suffixed below regardless, because
       (batchId, fingerprint) must stay unique no matter why two
       rows share one. */
    const unidentifiable = !mapped.brandName || !mapped.name;

    prepared.push({ row, mapped, fingerprint, repeated, unidentifiable });
  }

  await prisma.importBatch.update({
    where: { id: batch.id },
    data: { status: 'VALIDATING', sourceRowsRead: prepared.length },
  });

  const categories = await prisma.productCategory.findMany({ select: { id: true, code: true, name: true } });
  const byCode = new Map(categories.map((c) => [c.code, c]));
  if (!byCode.has(UNCLASSIFIED_CATEGORY_CODE)) {
    byCode.set(UNCLASSIFIED_CATEGORY_CODE, await ensureUnclassifiedCategory());
  }

  const rowRecords = [];
  for (const { row, mapped, fingerprint, repeated, unidentifiable } of prepared) {
    const assessment = repeated && !unidentifiable
      ? {
        status: 'SKIPPED_DUPLICATE',
        classification: 'EXACT_DUPLICATE',
        errors: [{ field: '(row)', message: 'The same product appears earlier in this same file.' }],
        matchedProductId: null,
      }
      : await assess(mapped, byCode, batch.id);

    rowRecords.push({
      batchId: batch.id,
      sourceRowNumber: row.sourceRowNumber,
      fingerprint: repeated ? fingerprint + ':dup:' + row.sourceRowNumber : fingerprint,
      rawData: row.data,
      mappedData: mapped,
      status: assessment.status,
      classification: assessment.classification,
      errors: assessment.errors.length ? assessment.errors : undefined,
      matchedProductId: assessment.matchedProductId,
    });
  }

  await prisma.importRow.createMany({ data: rowRecords });
  await refreshCounters(batch.id, 'PREVIEW_READY');

  await record(prisma, {
    entityType: 'ImportBatch',
    entityId: batch.id,
    action: 'IMPORT',
    actorUserId: actor?.id,
    summary: 'Read ' + rowRecords.length + ' row(s) from ' + (filename ?? source.sheetName)
      + ' into batch ' + batchNo + '. Nothing imported yet.',
  });

  return { batchId: batch.id, batchNo, headerReport };
}

/** Validate and classify one mapped row. No writes. */
async function assess(mapped, categoriesByCode, batchId) {
  const errors = [];

  // ── the only two mandatory whatever the product is ─────────
  // Everything else a category might otherwise require --
  // thickness, finish, colour, size -- is assigned later, in bulk,
  // through Catalog Structure; demanding it here would block an
  // import on data the business deliberately fills in afterwards,
  // not data the sheet failed to give.
  if (!mapped.brandName) errors.push({ field: 'Brand', message: 'Brand is missing.' });
  if (!mapped.name) errors.push({ field: 'Product Name', message: 'Product name is missing.' });

  if (errors.length > 0) {
    // INCOMPLETE, not REJECTED. The row is not wrong, it is
    // unfinished: fill the gap in the sheet and re-import, and it
    // will come through.
    return { status: 'INCOMPLETE', classification: null, errors, matchedProductId: null };
  }

  // ── which category, decided later if the source does not say ──
  // Floor/Wall is, like size, assigned in bulk afterwards through
  // Catalog Structure for the whole catalog at once -- not guessed
  // here, but also no longer left to block the row: a source that
  // is silent on it gets UNCLASSIFIED_CATEGORY_CODE instead.
  const code = inferCategoryCode(mapped) ?? UNCLASSIFIED_CATEGORY_CODE;
  const category = categoriesByCode.get(code);

  // The same rules the Product Master applies by hand for Brand,
  // Product Name and Size -- skipCategoryRequirements leaves out a
  // category's OWN required columns (Thickness, Finish, Colour,
  // ...), because those are assigned in bulk afterwards through
  // Catalog Structure, not demanded of the sheet. Two standards for
  // Brand/Name/Size would mean imports quietly lowering the bar on
  // the one thing every variant actually commits to.
  try {
    validateProduct({
      brandId: 'pending',          // resolved at import; presence is what is checked
      name: mapped.name,
      size: mapped.size,
      thicknessMm: mapped.thicknessMm,
      finish: mapped.finish,
      colour: mapped.colour,
    }, category.code, { skipCategoryRequirements: true });
  } catch (err) {
    return {
      status: 'INCOMPLETE',
      classification: null,
      errors: (err.fields ?? []).map((f) => ({
        field: sourceColumnFor(f.field),
        message: f.message,
      })),
      matchedProductId: null,
    };
  }

  // ── already in the ERP? ──────────────────────────────────
  const verdict = await classify(mapped, { batchId });

  if (verdict.classification === 'EXACT_DUPLICATE') {
    return {
      status: 'SKIPPED_DUPLICATE',
      classification: verdict.classification,
      errors: [{ field: '(row)', message: verdict.reason }],
      matchedProductId: verdict.matchedProductId,
    };
  }
  if (verdict.classification === 'EXISTING_RECORD') {
    return {
      status: 'SKIPPED_EXISTING',
      classification: verdict.classification,
      errors: [{
        field: 'SKU / Product Code',
        message: verdict.reason
          + ' Not overwritten: this phase has no approved update rule.',
      }],
      matchedProductId: verdict.matchedProductId,
    };
  }
  if (verdict.classification === 'POSSIBLE_DUPLICATE') {
    return {
      status: 'REVIEW_REQUIRED',
      classification: verdict.classification,
      errors: [{ field: '(row)', message: verdict.reason, candidates: verdict.candidates }],
      matchedProductId: null,
    };
  }

  return { status: 'VALID', classification: 'NEW_RECORD', errors: [], matchedProductId: null };
}

/** Name the SOURCE column, not the ERP field, in an error a
 *  person will go and fix in their spreadsheet. */
function sourceColumnFor(erpField) {
  return {
    brandId: 'Brand',
    name: 'Product Name',
    size: 'Dimensions',
    thicknessMm: 'Thickness',
    finish: 'Resolved Finish',
    colour: 'AI Color',
  }[erpField] ?? erpField;
}

/* ── 2. PREVIEW ──────────────────────────────────────────── */

export async function preview(batchId, { page = 1, pageSize = 50, status, duplicateKind } = {}) {
  const batch = await prisma.importBatch.findUnique({ where: { id: batchId } });
  if (!batch) throw new NotFoundError('Import batch');

  /* TWO UNRELATED THINGS WERE BOTH CALLED "DUPLICATE".
     A row the sheet itself lists twice means no product is
     missing -- the sheet simply says the same thing twice. A row
     matching a product an earlier batch created means the product
     is in the ERP already. Added together, as they were, the
     total answers neither question: a person comparing the
     sheet's row count with Product Master's product count sees a
     shortfall and no way to find out whether anything was lost.
     They are separable because classify() always names the
     product it matched, and an in-file repeat never has one. */
  const where = {
    batchId,
    ...(status ? { status } : {}),
    ...(duplicateKind === 'IN_FILE' ? { status: 'SKIPPED_DUPLICATE', matchedProductId: null } : {}),
    ...(duplicateKind === 'ALREADY_IMPORTED' ? { status: 'SKIPPED_DUPLICATE', matchedProductId: { not: null } } : {}),
  };
  const [rows, total, byStatus, byClass, repeatedInFile, accountedRows] = await Promise.all([
    prisma.importRow.findMany({
      where,
      orderBy: { sourceRowNumber: 'asc' },
      skip: (page - 1) * pageSize,
      take: pageSize,
      include: {
        matchedProduct: { select: { id: true, sku: true, name: true } },
        createdProduct: { select: { id: true, sku: true, name: true } },
      },
    }),
    prisma.importRow.count({ where }),
    prisma.importRow.groupBy({ by: ['status'], where: { batchId }, _count: { _all: true } }),
    /* Counted SEPARATELY from status, because REVIEW_REQUIRED
       covers two unrelated things: a row that looks like an
       existing product, and a row whose category the source did
       not state. Reporting both as "possible duplicates" told the
       reviewer something untrue about what they were looking at. */
    prisma.importRow.groupBy({ by: ['classification'], where: { batchId }, _count: { _all: true } }),
    prisma.importRow.count({ where: { batchId, status: 'SKIPPED_DUPLICATE', matchedProductId: null } }),
    /* EVERY PRODUCT THIS SHEET ACCOUNTS FOR, counted once each.
       The row count and the product count are different numbers
       whenever a sheet names one product on more than one row,
       and without this there is no way to see which of the two
       Product Master should be compared against. */
    prisma.importRow.findMany({
      where: { batchId, OR: [{ createdProductId: { not: null } }, { matchedProductId: { not: null } }] },
      select: { createdProductId: true, matchedProductId: true },
    }),
  ]);
  const productIdsNamed = new Set(
    accountedRows.map((r) => r.createdProductId ?? r.matchedProductId),
  );

  const counts = Object.fromEntries(byStatus.map((s) => [s.status, s._count._all]));
  const classes = Object.fromEntries(byClass.map((c) => [c.classification, c._count._all]));
  const willImport = counts.VALID ?? 0;

  return {
    batch: shapeBatch(batch),
    summary: {
      sourceRowsExpected: batch.sourceRowsExpected,
      sourceRowsRead: batch.sourceRowsRead,
      sourceCompleteness: batch.sourceRowsExpected === null
        ? 'UNVERIFIED'
        : (batch.sourceRowsExpected === batch.sourceRowsRead ? 'VERIFIED' : 'MISMATCH'),
      valid: willImport,
      newProducts: classes.NEW_RECORD ?? 0,
      existingProducts: counts.SKIPPED_EXISTING ?? 0,
      possibleDuplicates: classes.POSSIBLE_DUPLICATE ?? 0,
      exactDuplicates: counts.SKIPPED_DUPLICATE ?? 0,
      // Of those: the sheet says the same thing twice (no product
      // is missing), versus a product an earlier batch created.
      repeatedInFile,
      alreadyImported: (counts.SKIPPED_DUPLICATE ?? 0) - repeatedInFile,
      // How many DISTINCT products these rows name -- the number
      // to compare Product Master against, not the row count.
      productsAccountedFor: productIdsNamed.size,
      missingMandatory: counts.INCOMPLETE ?? 0,
      // Everything a person has to look at, for whatever reason:
      // a possible duplicate OR an undecidable category.
      requiringReview: counts.REVIEW_REQUIRED ?? 0,
      invalid: counts.REJECTED ?? 0,
      failed: counts.FAILED ?? 0,
      willBeImported: willImport,
      willNotBeImported: batch.sourceRowsRead - willImport,
    },
    rows: rows.map(shapeRow),
    page,
    pageSize,
    total,
    pageCount: Math.max(1, Math.ceil(total / pageSize)),
    /* Said on every preview, because it is the question somebody
       will eventually ask of an imported product: why has it no
       price and no series? */
    fieldsNotInSource: FIELDS_ABSENT_FROM_SOURCE,
  };
}

/* ── 3. IMPORT ───────────────────────────────────────────── */

/**
 * Import the rows the preview marked VALID.
 *
 * @param {string[]} [onlyRowIds]  a subset, for retrying or for
 *        importing only the rows a person has reviewed.
 */
export async function confirm(batchId, { onlyRowIds, includeReviewed = false } = {}, actor) {
  const batch = await prisma.importBatch.findUnique({ where: { id: batchId } });
  if (!batch) throw new NotFoundError('Import batch');

  /* A GOOGLE_DRIVE batch's rows are brand and catalog FOLDERS,
     already created or linked by applyDriveSync() itself -- never
     a product pending creation. importOneRow() below expects a
     mapped product (brandName, name, size); handed a folder row
     instead, inferCategoryCode() has nothing to infer from, and
     the resulting null reached Prisma raw, as an unhandled
     "Argument `code` must not be null" rather than a real error.
     A folder row that still needs attention is fixed by running
     Drive sync again (idempotent, per its own doc comment), never
     by retrying it through the product importer. */
  if (batch.sourceType === 'GOOGLE_DRIVE') {
    throw new AppError(
      'Batch ' + batch.batchNo + ' is a Google Drive sync, not a product import -- it already '
      + 'created or linked every brand and catalog it could read. A row still failed or needing '
      + 'review means one folder or image could not be matched; run Drive sync again to retry it '
      + '(safe to repeat), rather than retrying rows from this screen.',
      { status: 409, code: 'NOT_A_PRODUCT_BATCH' },
    );
  }

  if (!['PREVIEW_READY', 'COMPLETED_WITH_ERRORS', 'IMPORTING'].includes(batch.status)) {
    throw new AppError(
      'Batch ' + batch.batchNo + ' is ' + batch.status + ' and cannot be imported.',
      { status: 409, code: 'BATCH_NOT_IMPORTABLE' },
    );
  }

  /* ONE IMPORT AT A TIME PER BATCH. Two confirmations racing
     would both read the same VALID rows and both try to create
     the same products; the unique SKU constraint would catch most
     of it and the counters would be wrong either way. The status
     move is the lock: the second caller finds IMPORTING. */
  const claimed = await prisma.importBatch.updateMany({
    where: { id: batchId, status: batch.status },
    data: { status: 'IMPORTING' },
  });
  if (claimed.count === 0) {
    throw new AppError(
      'Batch ' + batch.batchNo + ' is already being imported.',
      { status: 409, code: 'IMPORT_IN_PROGRESS' },
    );
  }

  const importable = ['VALID', 'FAILED', ...(includeReviewed ? ['REVIEW_REQUIRED'] : [])];
  const rows = await prisma.importRow.findMany({
    where: {
      batchId,
      status: { in: importable },
      ...(onlyRowIds?.length ? { id: { in: onlyRowIds } } : {}),
    },
    orderBy: { sourceRowNumber: 'asc' },
  });

  let imported = 0;
  let failed = 0;
  let codeCollisions = 0;

  for (const row of rows) {
    try {
      const product = await importOneRow(row, actor);
      await prisma.importRow.update({
        where: { id: row.id },
        data: {
          status: 'IMPORTED',
          classification: 'NEW_RECORD',
          createdProductId: product.id,
          attempts: { increment: 1 },
          processedAt: new Date(),
          lastError: null,
          errors: undefined,
        },
      });
      imported += 1;
    } catch (err) {
      /* TWO PRODUCTS, ONE CODE is a question, not a breakage.
         The approved rule is explicit: flag it for review rather
         than assign a code that is already somebody else's. So
         the row waits as REVIEW_REQUIRED with both products
         named -- a person decides whether these are really two
         tiles or the same one recorded twice, and can import it
         deliberately afterwards (includeReviewed) once the
         metadata actually separates them. Marking it FAILED
         would say the import broke, which it did not. */
      const needsReview = err?.code === 'NEEDS_HUMAN_REVIEW';

      /* ONE BAD ROW MUST NOT COST THE BATCH. Each row is its own
         transaction inside importOneRow, so a failure rolls back
         that row and nothing else; it is marked FAILED with the
         reason and can be retried on its own. */
      await prisma.importRow.update({
        where: { id: row.id },
        data: {
          status: needsReview ? 'REVIEW_REQUIRED' : 'FAILED',
          classification: needsReview ? 'POSSIBLE_DUPLICATE' : undefined,
          attempts: { increment: 1 },
          processedAt: new Date(),
          lastError: String(err.message ?? err).slice(0, 1000),
          errors: err.fields ?? undefined,
        },
      });
      if (needsReview) codeCollisions += 1;
      else failed += 1;
    }
  }

  const retried = rows.filter((r) => r.attempts > 0).length;
  if (retried > 0) {
    await prisma.importBatch.update({
      where: { id: batchId },
      data: { rowsRetried: { increment: retried } },
    });
  }

  /* A row this batch recognised as an EXISTING product -- by its
     own SKU (EXISTING_RECORD), or because every identifying
     attribute already matches one (EXACT_DUPLICATE, by FAR the
     common case on a re-upload of a sheet that has not changed --
     see duplicates.mjs's rowFingerprint()) -- is never created
     again and never overwritten, "this phase has no approved update
     rule", per assess() above. A genuinely MISSING image or catalog
     placement is not data to protect, though: if the sheet names
     one for a product that has neither yet, it is filled in here,
     the same "only if missing" rule Drive-folder sync already
     applies to its own matches. Re-uploading the SAME sheet after
     fixing how its Drive link is read (the usual way a product ever
     gets as far as EXACT_DUPLICATE with real data behind it) is
     exactly the case this exists for. Scoped to these two fields,
     regardless of onlyRowIds, since recognising an existing product
     is not something a partial retry opted into or out of. */
  let imagesBackfilled = 0;
  let collectionsBackfilled = 0;
  let catalogueUnmatched = 0;
  let productsRestored = 0;
  let brandsCorrected = 0;
  const existingRows = await prisma.importRow.findMany({
    where: { batchId, classification: { in: ['EXISTING_RECORD', 'EXACT_DUPLICATE'] }, matchedProductId: { not: null } },
    select: { matchedProductId: true, mappedData: true },
  });

  /* BULK-PREFETCHED, NOT ONE QUERY PER ROW. This loop looks at
     every existing product the sheet still names -- thousands on
     a real catalogue -- on every single scheduled pass. Reading
     the product, and reading whether the sheet's brand text
     matches a real Brand, one row at a time turned into thousands
     of sequential round trips every 30 minutes; both are read
     here once in bulk instead (brands: a handful, never one query
     per product) and matched in memory below. findMatchingCollection
     itself is unchanged, only memoized per (brand, catalogue name)
     pair just below it, since many rows under one catalogue share
     the exact same pair. None of this changes what gets restored,
     backfilled or corrected -- only how many queries deciding it
     costs. */
  const productIds = [...new Set(existingRows.map((r) => r.matchedProductId))];
  const existingProducts = await prisma.product.findMany({
    where: { id: { in: productIds } },
    select: { id: true, name: true, imageUrl: true, driveFileId: true, collectionId: true, brandId: true, archivedAt: true },
  });
  const productById = new Map(existingProducts.map((p) => [p.id, p]));

  const activeBrands = await prisma.brand.findMany({
    where: { isActive: true },
    select: { id: true, name: true },
  });
  const brandIdByLowerName = new Map(activeBrands.map((b) => [b.name.toLowerCase(), b.id]));

  const collectionCache = new Map();
  /* Keyed on the SIZE too, now that the size is what settles a
     catalogue name matching several folders. Without it the first
     product under "Brillo Collection" would decide the folder for
     every other size's products as well. */
  async function cachedFindMatchingCollection(brandId, catalogueName, size) {
    const key = brandId + '::' + catalogueName.toLowerCase() + '::' + String(size ?? '').toLowerCase();
    if (collectionCache.has(key)) return collectionCache.get(key);
    const result = await findMatchingCollection(brandId, catalogueName, { size });
    collectionCache.set(key, result);
    return result;
  }

  for (const existingRow of existingRows) {
    const product = productById.get(existingRow.matchedProductId);
    if (!product) continue;

    /* A PRODUCT THE SHEET STOPPED NAMING, AND THEN NAMES AGAIN,
       IS RESTORED, NOT RECREATED. Matched here by the same SKU
       or identifying attributes that ever matched it in the
       first place (classify(), above) -- the sheet is naming
       this exact product again, so whatever archived it no
       longer applies. Mirrors the same reappeared-in-Drive
       restore catalogDriveSync.mjs already does for brands and
       collections. */
    if (product.archivedAt) {
      // eslint-disable-next-line no-await-in-loop
      await productService.restore(existingRow.matchedProductId, actor);
      productsRestored += 1;
    }

    const driveUrl = existingRow.mappedData?.imageUrl;
    if (driveUrl && !product.imageUrl) {
      // eslint-disable-next-line no-await-in-loop
      const resolved = await resolveDriveFileThumbnail(driveUrl);
      if (resolved) {
        // eslint-disable-next-line no-await-in-loop
        await prisma.product.update({ where: { id: existingRow.matchedProductId }, data: { imageUrl: resolved } });
        imagesBackfilled += 1;
      }
    }
    // driveFileId is never a person's choice the way imageUrl can
    // be, so it is backfilled whenever missing -- even on a product
    // whose imageUrl is already set -- so the image-serving route
    // can ask Google for a fresh thumbnail instead of ever handing
    // out a stored one that has gone stale.
    if (driveUrl && !product.driveFileId) {
      const fileId = extractDriveFileId(driveUrl);
      if (fileId) {
        // eslint-disable-next-line no-await-in-loop
        await prisma.product.update({ where: { id: existingRow.matchedProductId }, data: { driveFileId: fileId } });
      }
    }

    /* THE SHEET'S OWN PRODUCT NAME CAN BE A CORRECTION, NOT NOISE --
       same reasoning as the Brand correction just below. A product
       this row matches by SKU or by its other identifying
       attributes can still be carrying the WRONG name, if it was
       first created by something other than this sheet (Drive
       folder sync names a product after its own folder, which is
       not always a real product name). Nothing here tracks "a
       person renamed this on purpose in the ERP" as distinct from
       "this name was always wrong" -- so, exactly like Brand, this
       always corrects to the sheet's own Product Name rather than
       only filling in a blank, since re-uploading a sheet with the
       right name is exactly what this is for. */
    const sheetName = existingRow.mappedData?.name;
    if (sheetName && sheetName !== product.name) {
      // eslint-disable-next-line no-await-in-loop
      await prisma.product.update({ where: { id: existingRow.matchedProductId }, data: { name: sheetName } });
    }

    /* THE SHEET'S OWN BRAND TEXT CAN BE A CORRECTION, NOT NOISE.
       Unlike imageUrl/collectionId above, there is no "only if
       missing" rule here on purpose: a wrong Brand on the row that
       first created this product (a data-entry mistake in the
       source, not a person's deliberate reassignment in the ERP --
       nothing here tracks that distinction for Brand the way
       thicknessOverride etc. do for a SKU's own fields) is exactly
       what re-uploading a corrected sheet is FOR. Scoped tight: only
       ever MOVES a product to a Brand that already exists by exact
       name -- never creates one here, so a typo in the sheet cannot
       conjure a phantom Brand on a quiet backfill pass. */
    const sheetBrandName = existingRow.mappedData?.brandName;
    if (sheetBrandName) {
      const correctedBrandId = brandIdByLowerName.get(sheetBrandName.toLowerCase());
      if (correctedBrandId && correctedBrandId !== product.brandId) {
        // eslint-disable-next-line no-await-in-loop
        await prisma.product.update({ where: { id: existingRow.matchedProductId }, data: { brandId: correctedBrandId } });
        product.brandId = correctedBrandId; // so the catalog placement just below resolves under the corrected brand, same pass
        brandsCorrected += 1;
      }
    }

    const catalogueName = existingRow.mappedData?.catalogueName;
    if (catalogueName && !product.collectionId) {
      // eslint-disable-next-line no-await-in-loop
      const collection = await cachedFindMatchingCollection(product.brandId, catalogueName, product.size);
      if (collection) {
        // eslint-disable-next-line no-await-in-loop
        await prisma.product.update({ where: { id: existingRow.matchedProductId }, data: { collectionId: collection.id } });
        collectionsBackfilled += 1;
      } else {
        /* COUNTED, NOT SWALLOWED. This product names a catalogue
           that matches no folder under its brand, or matches
           several that its size cannot tell apart. Either way it
           stays out of Catalogue Structure -- which is fine, and
           deliberate, but used to happen in total silence: the
           button that runs this reported a flat "nothing to do",
           so the only visible evidence was a catalogue folder
           reading "0 product(s)" with no way to find out why. */
        catalogueUnmatched += 1;
      }
    }
  }

  const result = await reconcile(batchId);

  /* A PRODUCT REMOVED FROM THE SHEET IS ARCHIVED, NEVER
     HARD-DELETED -- but only once this scan itself is trusted.
     reconcile() above is what says so: PASSED means every row
     the sheet actually has was read, so a product this run's
     rows never named really is missing, not merely a casualty of
     a short read. FAILED or UNVERIFIED must never cost a product
     its place -- an interrupted or partial scan proves nothing
     about what the sheet still contains. */
  const sheetArchival = result.reconciliation === 'PASSED'
    ? await archiveProductsRemovedFromSheet(batch, actor)
    : { productsArchived: 0, archivalSkippedForSafety: null };

  await record(prisma, {
    entityType: 'ImportBatch',
    entityId: batchId,
    action: 'IMPORT',
    actorUserId: actor?.id,
    summary: 'Batch ' + batch.batchNo + ': imported ' + imported + ', failed ' + failed
      + (codeCollisions > 0 ? ', ' + codeCollisions + ' held for review (product code already used)' : '')
      + ', ' + imagesBackfilled + ' existing product image(s) filled in'
      + ', ' + collectionsBackfilled + ' placed into their catalog'
      + (brandsCorrected > 0 ? ', ' + brandsCorrected + ' moved to the Brand the sheet now names' : '')
      + (productsRestored > 0 ? ', ' + productsRestored + ' restored (reappeared in the sheet)' : '')
      + (sheetArchival.productsArchived > 0 ? ', ' + sheetArchival.productsArchived + ' archived (no longer in the sheet)' : '')
      + (sheetArchival.archivalSkippedForSafety ? '. ARCHIVAL SKIPPED FOR SAFETY: ' + sheetArchival.archivalSkippedForSafety.reason : '')
      + '. Reconciliation ' + result.reconciliation + '.',
  });

  return {
    imported, failed, codeCollisions, imagesBackfilled, collectionsBackfilled, catalogueUnmatched, productsRestored, brandsCorrected,
    productsArchived: sheetArchival.productsArchived,
    archivalSkippedForSafety: sheetArchival.archivalSkippedForSafety,
    ...result,
  };
}

/**
 * Archive every product this sheet tab has ever actively claimed
 * but no longer names -- gated on the same large-deletion safety
 * check (checkArchivalSafety) the Drive sync applies to brands and
 * catalogs. Scoped to GOOGLE_SHEETS: an EXCEL_UPLOAD is a one-off
 * file a person chose to hand-feed, never the sheet's own
 * continuous census, so it never triggers this.
 */
async function archiveProductsRemovedFromSheet(batch, actor) {
  if (batch.sourceType !== 'GOOGLE_SHEETS') {
    return { productsArchived: 0, archivalSkippedForSafety: null };
  }

  const rows = await prisma.importRow.findMany({
    where: { batchId: batch.id },
    select: { createdProductId: true, matchedProductId: true, errors: true },
  });

  // Everything this run's rows actually named -- created, matched
  // by SKU or by its identifying attributes, or merely offered as
  // a POSSIBLE_DUPLICATE candidate still awaiting a person's
  // decision. None of these is "gone": the sheet still names them,
  // even where the row itself needs attention before it can import.
  const stillInSheet = new Set();
  for (const row of rows) {
    if (row.createdProductId) stillInSheet.add(row.createdProductId);
    if (row.matchedProductId) stillInSheet.add(row.matchedProductId);
    for (const err of row.errors ?? []) {
      for (const candidate of err.candidates ?? []) {
        if (candidate?.id) stillInSheet.add(candidate.id);
      }
    }
  }

  // Every product THIS SAME TAB has ever named, across every run
  // whose read of it was trusted -- the population a disappearance
  // is measured against. A product this tab never claimed is none
  // of its business to archive.
  const everNamedByThisTab = await prisma.importRow.findMany({
    where: {
      batch: { sourceType: 'GOOGLE_SHEETS', sourceSheet: batch.sourceSheet, reconciliation: 'PASSED' },
      OR: [{ createdProductId: { not: null } }, { matchedProductId: { not: null } }],
    },
    select: { createdProductId: true, matchedProductId: true },
  });
  const everNamedIds = new Set();
  for (const row of everNamedByThisTab) {
    if (row.createdProductId) everNamedIds.add(row.createdProductId);
    if (row.matchedProductId) everNamedIds.add(row.matchedProductId);
  }

  // Only the ones still active are "previously active" to measure
  // against -- one this tab archived several runs ago is already
  // gone, not freshly missing, and must not dilute today's percent.
  const stillActive = await prisma.product.findMany({
    where: { id: { in: [...everNamedIds] }, archivedAt: null },
    select: { id: true },
  });
  const activeIds = stillActive.map((p) => p.id);
  const goneIds = activeIds.filter((id) => !stillInSheet.has(id));

  if (goneIds.length === 0) return { productsArchived: 0, archivalSkippedForSafety: null };

  const safety = await checkArchivalSafety({
    totalConsidered: activeIds.length,
    totalGone: goneIds.length,
    kind: 'product',
  });
  if (!safety.allowed) {
    return { productsArchived: 0, archivalSkippedForSafety: safety };
  }

  // An unattended (no actor) run still needs a real id to record
  // as who archived it -- product_archival_is_complete rejects
  // "nobody", same reasoning as Drive sync's own archivedById().
  const archivingActor = actor?.id ? actor : await ensureSystemActor();

  let productsArchived = 0;
  for (const productId of goneIds) {
    // eslint-disable-next-line no-await-in-loop
    await productService.archive(productId, archivingActor, 'No longer present in the "' + batch.sourceSheet + '" sheet.');
    productsArchived += 1;
  }

  return { productsArchived, archivalSkippedForSafety: null };
}

/**
 * One row, one transaction, through the Product Master services.
 *
 * NO STOCK IS MOVED. Importing a product says the studio sells
 * it; it says nothing about how many are on the shelf. Stock
 * arrives through the ledger, which is a later phase, and there
 * is no call from here that could write one.
 */
async function importOneRow(row, actor) {
  const mapped = row.mappedData;

  // The brand, found or created. Created with confirmDistinct so
  // a near-match does not stop an import mid-flight -- the import
  // preview is where that judgement belongs, and an exact
  // duplicate is still refused by the service.
  let brand = await prisma.brand.findFirst({
    where: { name: { equals: mapped.brandName, mode: 'insensitive' } },
    select: { id: true, name: true, code: true },
  });
  if (!brand) {
    brand = await brandService.create({ name: mapped.brandName, confirmDistinct: true }, actor);
  }

  /* THE SOURCE'S "CATALOG" LINKS A PRODUCT TO A COLLECTION ONLY
     WHEN IT NAMES ONE THAT ALREADY EXISTS under this brand --
     never guessed, never created here. The source's "Catalog" is
     the PDF a product was found in, not reliably a real series, so
     a name that matches nothing leaves the product unassigned for
     a person to place by hand, exactly as before this. */
  const collection = mapped.catalogueName
    ? await findMatchingCollection(brand.id, mapped.catalogueName, { size: mapped.size })
    : null;

  // Same resolution as assess(): a source silent on Floor/Wall gets
  // the sentinel category rather than blocking the row -- which one
  // it really is gets decided later, per catalog, via Catalog
  // Structure's Complete Catalog Update.
  const categoryCode = inferCategoryCode(mapped) ?? UNCLASSIFIED_CATEGORY_CODE;
  const category = categoryCode === UNCLASSIFIED_CATEGORY_CODE
    ? await ensureUnclassifiedCategory()
    : await prisma.productCategory.findUnique({ where: { code: categoryCode } });
  if (!category) {
    throw new AppError('No ERP category matches "' + categoryCode + '".', { status: 422, code: 'NO_CATEGORY' });
  }

  /* THE PRODUCT (the hierarchy level above a variant) IS
     RESOLVED, not left unset -- unlike the head, this one the
     source DOES say: "Product Name" is the same string across a
     tile's Matte row and its Glossy row, exactly the signal a
     product groups on. Found by an EXACT match within this brand
     so a second import of the same sheet joins the same product
     rather than making a sibling; a near-miss is NOT guessed at
     here -- confirmDistinct, same reasoning as the brand above,
     because the import preview is where that judgement belongs,
     and a person can merge two products afterwards in the Product
     Master if the sheet really did spell one name two ways. */
  let productLine = await prisma.productLine.findFirst({
    where: { brandId: brand.id, name: { equals: mapped.name, mode: 'insensitive' } },
    select: { id: true },
  });
  if (!productLine) {
    productLine = await productLineService.create({
      name: mapped.name, brandId: brand.id, categoryId: category.id,
      collectionId: collection?.id, confirmDistinct: true,
    }, actor);
  }

  // The sheet's "Drive URL" column names a file, not an image --
  // resolved to Drive's own thumbnailLink so it is something an
  // <img> tag can actually show, the same rule googleDrive.mjs
  // applies to every image Drive-folder sync ever attaches.
  const resolvedImageUrl = mapped.imageUrl ? await resolveDriveFileThumbnail(mapped.imageUrl) : null;
  const driveFileId = mapped.imageUrl ? extractDriveFileId(mapped.imageUrl) : null;

  const product = await productService.create({
    name: mapped.name,
    brandId: brand.id,
    categoryId: category.id,
    productLineId: productLine.id,
    headId: collection?.id,
    size: mapped.size,
    lengthMm: mapped.lengthMm ?? undefined,
    widthMm: mapped.widthMm ?? undefined,
    thicknessMm: mapped.thicknessMm ?? undefined,
    finish: mapped.finish ?? undefined,
    colour: mapped.colour ?? undefined,
    // No price in the source. Left at zero rather than invented,
    // and the preview says so out loud.
    purchasePrice: 0,
    sellingPrice: 0,
    imageUrl: resolvedImageUrl ?? undefined,
    driveFileId: driveFileId ?? undefined,
    /* NO MANUAL SKU. The code is GENERATED, to the approved
       format, from this product's brand, name, collection, size,
       finish and colour -- see services/sku.mjs.

       The sheet's "Product ID" column used to be copied in here
       as the code, which is why Product Master filled with
       entries like SERON-UNIVERSAL-COLLECTION-2-0-0140: a row
       reference standing where a product's identity belongs. It
       is a key into the spreadsheet, not a description of the
       tile, and it told nobody which brand, size or finish they
       were holding. Duplicate detection never relied on it --
       classify() matches the separate "SKU / Product Code"
       column -- so the sheet's own identifiers are unaffected by
       no longer being copied here. */
    confirmDistinct: true,
    // Same relaxation as assess(): a category's own required
    // columns are filled in bulk later via Catalog Structure, not
    // demanded of the sheet. Matches the preview exactly, so a row
    // the preview marked VALID is never refused at confirm time.
    skipCategoryRequirements: true,
  }, actor);

  // The catalogue image, UNAPPROVED. An extracted crop is not a
  // product image until a person says so -- the database CHECK
  // from step 3 forbids an unapproved image being MAIN anyway.
  if (resolvedImageUrl) {
    await prisma.productImage.create({
      data: {
        productId: product.id,
        url: resolvedImageUrl,
        role: 'GALLERY',
        source: 'CATALOGUE_EXTRACTION',
        isApproved: false,
        catalogueName: mapped.catalogueName ?? null,
        cataloguePage: mapped.cataloguePage ?? null,
        extractionRef: mapped.extractionRef ?? null,
        uploadedById: actor?.id ?? null,
      },
    });
  }

  return product;
}

/* ── 4. RECONCILE ────────────────────────────────────────── */

/**
 * Recount from the rows, compare, and decide the batch's fate.
 *
 * A batch is COMPLETED only when every row read is in exactly one
 * final category and those add up. Anything else is told the
 * truth: COMPLETED_WITH_ERRORS, or FAILED with the discrepancy.
 */
export async function reconcile(batchId) {
  /* COUNTED FIRST, WRITTEN ONCE.
     An earlier version wrote the counters and then the status in
     two updates, and that made the one case this function exists
     for impossible: a batch that has genuinely lost a row has
     counters that no longer sum to the rows read, so the CHECK
     constraint refused the first write and reconcile() threw
     instead of marking the batch FAILED. Counters and status go
     in together, and FAILED is the status under which they are
     allowed not to add up -- which is the whole point of it. */
  const counters = await computeCounters(batchId);
  const batch = await prisma.importBatch.findUniqueOrThrow({ where: { id: batchId } });

  const finalTotal = counters.rowsImported + counters.rowsDuplicate + counters.rowsExisting
    + counters.rowsIncomplete + counters.rowsReview + counters.rowsRejected;
  const unfinished = counters.rowsFailed + counters.rowsPending;
  const accounted = finalTotal + unfinished;

  let reconciliation;
  let note = null;

  if (accounted !== batch.sourceRowsRead) {
    reconciliation = 'FAILED';
    note = 'Rows read: ' + batch.sourceRowsRead + '. Rows accounted for: ' + accounted
      + '. ' + Math.abs(batch.sourceRowsRead - accounted) + ' row(s) are unaccounted for.';
  } else if (batch.sourceRowsExpected === null) {
    /* The source could not say how many rows it had, so "did we
       read all of them?" is genuinely unanswerable. Reported as
       UNVERIFIED rather than PASSED: a check that cannot fail is
       not a check. */
    reconciliation = 'UNVERIFIED';
    note = 'The source did not report a row count, so completeness cannot be verified.';
  } else if (batch.sourceRowsExpected !== batch.sourceRowsRead) {
    reconciliation = 'FAILED';
    note = 'The source has ' + batch.sourceRowsExpected + ' row(s) but '
      + batch.sourceRowsRead + ' were read.';
  } else {
    reconciliation = 'PASSED';
  }

  const status = reconciliation === 'FAILED' ? 'FAILED'
    : unfinished > 0 ? 'COMPLETED_WITH_ERRORS'
      : (counters.rowsRejected + counters.rowsIncomplete + counters.rowsReview) > 0
        ? 'COMPLETED_WITH_ERRORS'
        : 'COMPLETED';

  await prisma.importBatch.update({
    where: { id: batchId },
    data: {
      ...counters,
      status,
      reconciliation,
      reconciliationNote: note,
      completedAt: new Date(),
      errorSummary: unfinished > 0
        ? counters.rowsFailed + ' row(s) failed and can be retried.'
        : null,
    },
  });

  return {
    status,
    reconciliation,
    note,
    counters,
    sourceRowsRead: batch.sourceRowsRead,
    sourceRowsExpected: batch.sourceRowsExpected,
  };
}

/** Count the rows. Reads only — writes nothing. */
async function computeCounters(batchId) {
  const grouped = await prisma.importRow.groupBy({
    by: ['status'], where: { batchId }, _count: { _all: true },
  });
  const by = Object.fromEntries(grouped.map((g) => [g.status, g._count._all]));

  return {
    rowsValid: by.VALID ?? 0,
    rowsImported: by.IMPORTED ?? 0,
    rowsDuplicate: by.SKIPPED_DUPLICATE ?? 0,
    rowsExisting: by.SKIPPED_EXISTING ?? 0,
    rowsIncomplete: by.INCOMPLETE ?? 0,
    rowsReview: by.REVIEW_REQUIRED ?? 0,
    rowsRejected: by.REJECTED ?? 0,
    rowsFailed: by.FAILED ?? 0,
    // A row that is valid has not been dealt with yet: it is
    // waiting for somebody to confirm the import.
    rowsPending: (by.PENDING ?? 0) + (by.VALID ?? 0),
  };
}

/** Count the rows and store the result. Used on the preview
 *  path, where the batch is not yet in a status whose totals the
 *  database constrains. */
async function refreshCounters(batchId, status) {
  const counters = await computeCounters(batchId);
  await prisma.importBatch.update({
    where: { id: batchId },
    data: { ...counters, ...(status ? { status } : {}) },
  });
  return counters;
}

/* ── 5. HISTORY ──────────────────────────────────────────── */

export async function listBatches({ page = 1, pageSize = 25 } = {}) {
  const [rows, total] = await Promise.all([
    prisma.importBatch.findMany({
      orderBy: { startedAt: 'desc' },
      skip: (page - 1) * pageSize,
      take: pageSize,
      include: { startedBy: { select: { name: true, email: true } } },
    }),
    prisma.importBatch.count(),
  ]);
  return {
    rows: rows.map(shapeBatch),
    page, pageSize, total,
    pageCount: Math.max(1, Math.ceil(total / pageSize)),
  };
}

export async function getBatch(batchId) {
  const batch = await prisma.importBatch.findUnique({
    where: { id: batchId },
    include: { startedBy: { select: { name: true, email: true } } },
  });
  if (!batch) throw new NotFoundError('Import batch');

  const [check] = await prisma.$queryRaw`
    SELECT counts_agree, counters_match_rows, source_count_unverified, actual_rows
    FROM v_import_reconciliation WHERE batch_id = ${batchId}::uuid
  `;

  return {
    ...shapeBatch(batch),
    // Recomputed from the rows, beside the stored counters, so a
    // drift between the two is visible rather than trusted away.
    verification: check ?? null,
  };
}

export function shapeBatch(b) {
  return {
    id: b.id,
    batchNo: b.batchNo,
    sourceType: b.sourceType,
    sourceRef: b.sourceRef,
    sourceSheet: b.sourceSheet,
    status: b.status,
    reconciliation: b.reconciliation,
    reconciliationNote: b.reconciliationNote,
    sourceRowsExpected: b.sourceRowsExpected,
    sourceRowsRead: b.sourceRowsRead,
    counts: {
      valid: b.rowsValid,
      imported: b.rowsImported,
      duplicate: b.rowsDuplicate,
      existing: b.rowsExisting,
      incomplete: b.rowsIncomplete,
      review: b.rowsReview,
      rejected: b.rowsRejected,
      failed: b.rowsFailed,
      pending: b.rowsPending,
      retried: b.rowsRetried,
    },
    errorSummary: b.errorSummary,
    startedBy: b.startedBy?.name ?? null,
    startedAt: b.startedAt,
    completedAt: b.completedAt,
  };
}

function shapeRow(r) {
  return {
    id: r.id,
    sourceRowNumber: r.sourceRowNumber,
    status: r.status,
    classification: r.classification,
    errors: r.errors ?? [],
    attempts: r.attempts,
    lastError: r.lastError,
    matchedProduct: r.matchedProduct ?? null,
    createdProduct: r.createdProduct ?? null,
    // Only the fields a reviewer needs; the raw row is available
    // in the row detail rather than in every list response.
    summary: {
      brand: r.mappedData?.brandName ?? null,
      name: r.mappedData?.name ?? null,
      size: r.mappedData?.size ?? null,
      colour: r.mappedData?.colour ?? null,
      finish: r.mappedData?.finish ?? null,
      sourceSku: r.mappedData?.sourceSku ?? null,
    },
  };
}
