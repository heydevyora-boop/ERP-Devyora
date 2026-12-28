import { generateKeyPairSync } from 'node:crypto';
import { useTestDatabase, migrate, seed } from './helpers/testdb.mjs';

/**
 * THE IMPORT ENGINE — the twenty-five cases the brief asks for.
 *
 * Against an ISOLATED database, built from the project's own
 * migrations and seed, whose name must contain "test" or nothing
 * runs at all.
 *
 * EVERY CHECK LOOKS AT REAL ROWS. A test that passes because
 * nothing was created is not a passing test, so each one asserts
 * a count or an identity rather than "it did not throw".
 *
 * Run:  node test/import_engine_test.mjs
 */

useTestDatabase();
migrate();
seed();

const { prisma, disconnect } = await import('../db/client.mjs');
const engine = await import('../server/import/engine.mjs');
const products = await import('../server/services/product.service.mjs');
const { masterRow, buildWorkbook } = await import('./fixtures/make.mjs');
const { rowFingerprint, classify } = await import('../server/import/duplicates.mjs');
const { readUpload, googleSheetsConfig, readGoogleSheet } = await import('../server/import/sources.mjs');
const { mapMasterRow } = await import('../server/import/mapping.mjs');

let passed = 0;
const failures = [];

function check(label, ok, extra) {
  if (ok) { passed += 1; console.log('  PASS  ' + label); return; }
  failures.push(label);
  console.log('  FAIL  ' + label + (extra === undefined ? '' : '  ' + JSON.stringify(extra).slice(0, 260)));
}

async function refused(fn) {
  try { return { threw: false, value: await fn() }; }
  catch (err) { return { threw: true, err }; }
}

const actor = await prisma.user.findUniqueOrThrow({ where: { email: 'admin@devyora.local' } });
const stamp = Date.now();
const BRAND = 'Archrock ' + stamp;

/** Batches created by THIS run. The test database persists, and
 *  §11 deliberately leaves one earlier batch in a broken state —
 *  so a check over "every batch in the database" would be failing
 *  on last run's intentional damage rather than on anything this
 *  one did. */
const myBatches = [];

/** A complete, importable tile row. */
const tile = (over = {}) => masterRow({
  Brand: BRAND,
  'Product Name': 'Adobe Grey',
  Dimensions: '600x1200mm',
  Thickness: '9',
  'Finish Extracted': 'Matte',
  'AI Color': 'Grey',
  'Floor / Wall': 'FLOOR',
  Catalog: 'Adobe Collection',
  Page: '14',
  'Drive URL': 'https://drive.google.com/file/d/aaa',
  ...over,
});

async function importFile(rows, filename = 'master.xlsx') {
  const buffer = await buildWorkbook(rows);
  const prepared = await engine.prepare(
    { sourceType: 'EXCEL_UPLOAD', buffer, filename }, actor,
  );
  myBatches.push(prepared.batchId);
  return prepared;
}

try {
  /* ── 1. a valid Excel import ──────────────────────────── */
  /* What the ledger held BEFORE this suite imported anything.
     Importing a catalogue must not post a single stock movement:
     a product and the stock of it are different facts, and a
     spreadsheet of products is not a delivery note. Measured as a
     delta rather than an absolute, because this database is
     shared with the other suites and with manual checks. */
  const ledgerBefore = await prisma.stockLedgerEntry.count();

  console.log('\n1. a valid Excel import');

  const productsBefore = await prisma.product.count();
  const first = await importFile([
    tile(),
    tile({ 'Product Name': 'Adobe Beige', 'AI Color': 'Beige' }),
    tile({ 'Product Name': 'Adobe Charcoal', 'AI Color': 'Charcoal', Dimensions: '800x1600mm', Thickness: '12' }),
  ]);
  const firstPreview = await engine.preview(first.batchId);

  check('1a. a batch is created with a number', /^IMP-\d{4}-\d{4}$/.test(first.batchNo), first.batchNo);
  check('1b. all three rows were read', firstPreview.summary.sourceRowsRead === 3, firstPreview.summary);
  check('1c. the preview says all three would import', firstPreview.summary.willBeImported === 3);
  check('1d. NOTHING was written to the Product Master by the preview',
    (await prisma.product.count()) === productsBefore,
    { before: productsBefore, now: await prisma.product.count() });

  const firstRun = await engine.confirm(first.batchId, {}, actor);
  check('1e. confirming imported exactly three', firstRun.imported === 3, firstRun);
  check('1f. ...and three products really exist',
    (await prisma.product.count({ where: { brand: { name: BRAND } } })) === 3);
  check('1g. the brand was created once, not three times',
    (await prisma.brand.count({ where: { name: BRAND } })) === 1);
  check('1h. every imported product has a SKU',
    (await prisma.product.findMany({ where: { brand: { name: BRAND } }, select: { sku: true } }))
      .every((p) => p.sku && p.sku.length > 3));

  /* ── 2. Google Sheets: real reader, refuses rather than invents ── */
  console.log('\n2. Google Sheets');

  const config = googleSheetsConfig();
  check('2a. no live Sheets connection is configured here',
    config.configured === false && config.missing.length === 2, config);

  const sheetsAttempt = await refused(() => readGoogleSheet());
  check('2b. asking for a Sheets import with nothing configured refuses rather than returning invented rows',
    sheetsAttempt.threw && sheetsAttempt.err.code === 'GOOGLE_SHEETS_NOT_AVAILABLE');
  check('2c. ...and the refusal names what is missing',
    sheetsAttempt.err.details.missing.includes('ERP_GOOGLE_SHEET_ID'));

  // Configured, but with credentials that are not real -- the
  // adapter must still never invent rows; it has to fail on
  // contacting Google, with a message that says why.
  process.env.ERP_GOOGLE_SHEET_ID = 'not-a-real-sheet-id';
  process.env.ERP_GOOGLE_SERVICE_ACCOUNT = 'this is not json at all';
  const badJsonAttempt = await refused(() => readGoogleSheet());
  check('2d. configured but with a non-JSON service account refuses clearly, not with a crash',
    badJsonAttempt.threw && badJsonAttempt.err.code === 'GOOGLE_SERVICE_ACCOUNT_INVALID',
    badJsonAttempt.err);

  process.env.ERP_GOOGLE_SERVICE_ACCOUNT = JSON.stringify({ client_email: 'nobody@example.com' });
  const missingKeyAttempt = await refused(() => readGoogleSheet());
  check('2e. ...and a service account JSON with no private_key is caught the same way',
    missingKeyAttempt.threw && missingKeyAttempt.err.code === 'GOOGLE_SERVICE_ACCOUNT_INVALID');

  // PEM-shaped but not a real key: Node's own signer rejects the
  // unparsable DER before any network call is made -- so this is
  // caught locally, same code as the other two malformed-key
  // cases, and never reaches "invent some rows instead".
  process.env.ERP_GOOGLE_SERVICE_ACCOUNT = JSON.stringify({
    client_email: 'fake@fake-project.iam.gserviceaccount.com',
    private_key: '-----BEGIN PRIVATE KEY-----\n'
      + Buffer.from('not a real key').toString('base64') + '\n-----END PRIVATE KEY-----\n',
  });
  const fakeKeyAttempt = await refused(() => readGoogleSheet());
  check('2f. a PEM-shaped but fake key fails signing, not by inventing rows',
    fakeKeyAttempt.threw && fakeKeyAttempt.err.code === 'GOOGLE_SERVICE_ACCOUNT_INVALID',
    fakeKeyAttempt.err);

  delete process.env.ERP_GOOGLE_SHEET_ID;
  delete process.env.ERP_GOOGLE_SERVICE_ACCOUNT;
  check('2g. unset again: back to NOT_AVAILABLE, exactly like before anything in this section ran',
    (await refused(() => readGoogleSheet())).err.code === 'GOOGLE_SHEETS_NOT_AVAILABLE');

  /* ── 3-5. the two mandatory fields ────────────────────── */
  console.log('\n3. missing brand and name; size is no longer mandatory');

  const missing = await importFile([
    tile({ Brand: '' }),
    tile({ 'Product Name': '' }),
    tile({ Dimensions: '', Length: '', Width: '', 'Product Name': 'No Size One' }),
    tile({ 'Product Name': 'Complete One' }),
  ]);
  const missingPreview = await engine.preview(missing.batchId);
  const byRow = Object.fromEntries(missingPreview.rows.map((r) => [r.sourceRowNumber, r]));

  check('3a. a row with no brand is INCOMPLETE',
    byRow[2].status === 'INCOMPLETE'
    && byRow[2].errors.some((e) => e.field === 'Brand'), byRow[2].errors);
  check('3b. a row with no product name is INCOMPLETE',
    byRow[3].status === 'INCOMPLETE'
    && byRow[3].errors.some((e) => e.field === 'Product Name'));
  check('3c. a tile with no size is VALID — size is assigned later, in bulk, via Catalog Structure',
    byRow[4].status === 'VALID', byRow[4]);
  check('3d. the errors on the rows that really are incomplete name the SOURCE column, not the ERP field',
    byRow[2].errors.every((e) => !e.field.includes('Id'))
    && byRow[3].errors.every((e) => !e.field.includes('Id')), [byRow[2].errors, byRow[3].errors]);
  check('3e. the good row in the same file is unaffected', byRow[5].status === 'VALID');

  const missingRun = await engine.confirm(missing.batchId, {}, actor);
  check('3f. the complete row AND the no-size row both imported', missingRun.imported === 2, missingRun);
  check('3g. the two rows missing Brand or Product Name were kept, not discarded',
    (await prisma.importRow.count({ where: { batchId: missing.batchId, status: 'INCOMPLETE' } })) === 2);

  const noSizeProduct = await prisma.product.findFirst({
    where: { brand: { name: BRAND }, name: 'No Size One' },
  });
  check('3h. the no-size row’s product carries the placeholder, not a guessed measurement',
    noSizeProduct?.size === 'SIZE NOT LISTED', noSizeProduct?.size);

  /* ── 6. category-aware validation ─────────────────────── */
  console.log('\n4. category-aware validation');

  const noCategory = await importFile([tile({ 'Floor / Wall': '', 'Suitable for Wall': '', 'Suitable for Floor': '', 'Product Name': 'Undecidable ' + stamp })]);
  const noCategoryPreview = await engine.preview(noCategory.batchId);
  check('4a. a row whose category cannot be decided is VALID, not guessed and not blocked',
    noCategoryPreview.rows[0].status === 'VALID',
    noCategoryPreview.rows[0]);

  await engine.confirm(noCategory.batchId, {}, actor);
  const undecidableProduct = await prisma.product.findFirst({
    where: { brand: { name: BRAND }, name: 'Undecidable ' + stamp }, include: { category: true },
  });
  check('4b. ...and the product it creates sits in the sentinel category, for a person to '
    + 'reassign per catalog later — never guessed as FLOOR or WALL',
    undecidableProduct?.category.code === 'UNCLASSIFIED', undecidableProduct?.category.code);

  const wallRow = await importFile([tile({ 'Floor / Wall': 'WALL', 'Product Name': 'Wall One ' + stamp })]);
  await engine.confirm(wallRow.batchId, {}, actor);
  const wallProduct = await prisma.product.findFirst({
    where: { name: 'Wall One ' + stamp }, include: { category: true },
  });
  check('4c. a wall row lands in the Wall Tiles category',
    wallProduct?.category.code === 'WALL', wallProduct?.category.code);

  const noThickness = await importFile([tile({ Thickness: '', 'Product Name': 'No Thickness' })]);
  const noThicknessPreview = await engine.preview(noThickness.batchId);
  check('4d. a floor tile with no thickness is VALID — a category\'s own required columns are '
    + 'filled in bulk later via Catalog Structure, not demanded of the sheet',
    noThicknessPreview.rows[0].status === 'VALID', noThicknessPreview.rows[0]);

  await engine.confirm(noThickness.batchId, {}, actor);
  const noThicknessProduct = await prisma.product.findFirst({ where: { brand: { name: BRAND }, name: 'No Thickness' } });
  check('4e. ...and the product it creates really has no thickness, not an invented one',
    noThicknessProduct?.thicknessMm === null, noThicknessProduct?.thicknessMm);

  /* ── 7. numbers that are not numbers ──────────────────── */
  console.log('\n5. invalid values');

  const junk = mapMasterRow({ Thickness: 'about nine', Page: 'fourteen', Length: '' });
  check('5a. unparseable numbers become null, never NaN',
    junk.thicknessMm === null && junk.cataloguePage === null, junk);

  const placeholder = mapMasterRow({ 'Resolved Finish': 'UNKNOWN', 'AI Color': 'NOT_CLASSIFIED' });
  check('5b. the pipeline’s own placeholders are treated as absent, not as values',
    placeholder.finish === null && placeholder.colour === null);

  /* ── 8-10. duplicates ─────────────────────────────────── */
  console.log('\n6. duplicate detection');

  // The identical row again, in a new file.
  const again = await importFile([tile()]);
  const againPreview = await engine.preview(again.batchId);
  check('6a. a row already imported by an earlier batch is an EXACT_DUPLICATE',
    againPreview.rows[0].classification === 'EXACT_DUPLICATE'
    && againPreview.rows[0].status === 'SKIPPED_DUPLICATE',
    againPreview.rows[0]);
  check('6b. ...and the reason names the batch that loaded it',
    /batch IMP-/.test(againPreview.rows[0].errors[0].message), againPreview.rows[0].errors);

  const countBefore = await prisma.product.count({ where: { brand: { name: BRAND } } });
  await engine.confirm(again.batchId, {}, actor);
  check('6c. re-importing the same file creates NO new products',
    (await prisma.product.count({ where: { brand: { name: BRAND } } })) === countBefore,
    { before: countBefore, after: await prisma.product.count({ where: { brand: { name: BRAND } } }) });

  // Same product twice in ONE file.
  const twice = await importFile([tile({ 'Product Name': 'Twinned' }), tile({ 'Product Name': 'Twinned' })]);
  const twicePreview = await engine.preview(twice.batchId);
  check('6d. the same product listed twice in one file is caught',
    twicePreview.rows.filter((r) => r.status === 'SKIPPED_DUPLICATE').length === 1,
    twicePreview.rows.map((r) => r.status));
  await engine.confirm(twice.batchId, {}, actor);
  /* Scoped to THIS run's brand. The test database persists
     between runs, so counting by name alone picked up the
     'Twinned' left by the previous run and reported two. */
  check('6e. ...and only one product comes of it',
    (await prisma.product.count({ where: { name: 'Twinned', brand: { name: BRAND } } })) === 1,
    await prisma.product.count({ where: { name: 'Twinned', brand: { name: BRAND } } }));

  /* A MASTER row whose image has not been matched to a product yet
     has no Brand, no Product Name and no size -- every such row
     hashes to the SAME fingerprint as every other one, but that is
     not a real repeat of a real product: nothing was identified in
     either row. The bug this proves fixed: the second (and every
     later) one used to be reported as "the same product appears
     earlier in this file", hiding however many rows genuinely still
     need a Product Name behind one duplicate count. */
  const unidentified = await importFile([
    tile({ Brand: '', 'Product Name': '', Dimensions: '', Length: '', Width: '' }),
    tile({ Brand: '', 'Product Name': '', Dimensions: '', Length: '', Width: '' }),
    tile({ Brand: '', 'Product Name': '', Dimensions: '', Length: '', Width: '' }),
  ]);
  const unidentifiedPreview = await engine.preview(unidentified.batchId);
  check('6f. three rows with no Brand, Product Name or size are each INCOMPLETE, not duplicates of each other',
    unidentifiedPreview.rows.every((r) => r.status === 'INCOMPLETE'),
    unidentifiedPreview.rows.map((r) => r.status));
  check('6g. ...and each still names what it is missing',
    unidentifiedPreview.rows.every((r) => r.errors.some((e) => e.field === 'Brand')),
    unidentifiedPreview.rows.map((r) => r.errors));

  /* THE REAL-WORLD SHAPE OF THE BUG: Brand IS present (the sheet's
     own folder/row already names it), only Product Name is blank,
     across several rows for the same brand. The shortcut above
     must not catch these either -- it only stands down when
     NEITHER Brand nor Product Name identifies anything; here Brand
     does, so without this case each row would have reused the
     first row's fingerprint and been reported as "the same product
     appears earlier", when really every one of them is still
     missing its own Product Name. */
  const brandOnly = await importFile([
    tile({ 'Product Name': '' }),
    tile({ 'Product Name': '' }),
    tile({ 'Product Name': '' }),
  ]);
  const brandOnlyPreview = await engine.preview(brandOnly.batchId);
  check('6i. several rows with a Brand but no Product Name are each INCOMPLETE, not duplicates of each other',
    brandOnlyPreview.rows.every((r) => r.status === 'INCOMPLETE'),
    brandOnlyPreview.rows.map((r) => r.status));
  check('6j. ...and each names Product Name as what is missing, never "duplicate"',
    brandOnlyPreview.rows.every((r) => r.errors.some((e) => e.field === 'Product Name')),
    brandOnlyPreview.rows.map((r) => r.errors));

  // A possible duplicate: same name, different size.
  const possible = await importFile([tile({ Dimensions: '1200x2400mm', Thickness: '15' })]);
  const possiblePreview = await engine.preview(possible.batchId);
  check('6f. same brand and name with a different size is a POSSIBLE_DUPLICATE',
    possiblePreview.rows[0].classification === 'POSSIBLE_DUPLICATE',
    possiblePreview.rows[0].classification);
  check('6g. ...and is NOT imported without a person saying so',
    possiblePreview.rows[0].status === 'REVIEW_REQUIRED'
    && possiblePreview.summary.willBeImported === 0);
  check('6h. the existing candidates are named for the reviewer',
    (possiblePreview.rows[0].errors[0].candidates ?? []).length > 0);

  /* ── 11-12. variants stay separate ────────────────────── */
  console.log('\n7. different variants are different products');

  const beforeVariants = await prisma.product.count({ where: { brand: { name: BRAND } } });
  const reviewed = await engine.confirm(possible.batchId, { includeReviewed: true }, actor);
  check('7a. a reviewed possible-duplicate imports when explicitly approved',
    reviewed.imported === 1, reviewed);
  check('7b. ...as a SEPARATE product, because the size differs',
    (await prisma.product.count({ where: { brand: { name: BRAND } } })) === beforeVariants + 1);

  const sizes = await prisma.product.findMany({
    where: { brand: { name: BRAND }, name: 'Adobe Grey' },
    select: { sku: true, size: true, productLineId: true },
  });
  check('7c. the two sizes of one name are two rows with two SKUs',
    sizes.length === 2 && new Set(sizes.map((s) => s.size)).size === 2
    && new Set(sizes.map((s) => s.sku)).size === 2, sizes);
  check('7c2. ...but ONE product (the hierarchy level above a SKU), not two',
    sizes.every((s) => s.productLineId !== null) && new Set(sizes.map((s) => s.productLineId)).size === 1,
    sizes.map((s) => s.productLineId));

  const finishFp = rowFingerprint({ brandName: BRAND, name: 'X', size: '600x600mm', colour: 'Grey', finish: 'Matte' });
  const glossFp = rowFingerprint({ brandName: BRAND, name: 'X', size: '600x600mm', colour: 'Grey', finish: 'Glossy' });
  check('7d. a different finish is a different fingerprint', finishFp !== glossFp);

  /* ── 13-14. partial failure and retry ─────────────────── */
  console.log('\n8. partial failure, and retrying only what failed');

  /* NAMES THAT REALLY DIFFER. The approved code format takes the
     first three characters of the product name, so "Partial A",
     "Partial B" and "Partial C" are one product as far as a code
     is concerned -- they would collide with each other and this
     section would be measuring that instead of what it is for.
     Three distinguishable names keep the subject of the test the
     partial failure and the retry. */
  const partial = await importFile([
    tile({ 'Product Name': 'Alpha Partial' }),
    tile({ 'Product Name': 'Bravo Partial' }),
    tile({ 'Product Name': 'Charlie Partial' }),
  ]);

  /* Force the middle row to fail at import time by taking its
     SKU first. The source SKU is unique in the ERP, so the
     service refuses it -- a real failure through the real path,
     not a stubbed one. */
  const rowsOfPartial = await prisma.importRow.findMany({
    where: { batchId: partial.batchId }, orderBy: { sourceRowNumber: 'asc' },
  });
  await prisma.importRow.update({
    where: { id: rowsOfPartial[1].id },
    data: { mappedData: { ...rowsOfPartial[1].mappedData, brandName: null } },
  });

  const partialRun = await engine.confirm(partial.batchId, {}, actor);
  check('8a. the good rows imported even though one failed',
    partialRun.imported === 2 && partialRun.failed === 1, partialRun);
  check('8b. the batch is COMPLETED_WITH_ERRORS, never COMPLETED',
    partialRun.status === 'COMPLETED_WITH_ERRORS', partialRun.status);
  check('8c. the failed row kept its error',
    (await prisma.importRow.findFirst({ where: { batchId: partial.batchId, status: 'FAILED' } }))?.lastError !== null);

  // Repair the row and retry only it.
  const failedRow = await prisma.importRow.findFirstOrThrow({
    where: { batchId: partial.batchId, status: 'FAILED' },
  });
  await prisma.importRow.update({
    where: { id: failedRow.id },
    data: { mappedData: { ...failedRow.mappedData, brandName: BRAND } },
  });

  const retry = await engine.confirm(partial.batchId, { onlyRowIds: [failedRow.id] }, actor);
  check('8d. retrying just that row imports it', retry.imported === 1, retry);
  check('8e. ...and the already-imported rows were not touched again',
    (await prisma.importRow.count({ where: { batchId: partial.batchId, status: 'IMPORTED' } })) === 3);
  check('8f. the batch now reconciles and is COMPLETED',
    retry.status === 'COMPLETED' && retry.reconciliation === 'PASSED', retry);
  check('8g. the retry was counted',
    (await prisma.importBatch.findUniqueOrThrow({ where: { id: partial.batchId } })).rowsRetried > 0);

  /* ── 16. fingerprints are stable ──────────────────────── */
  console.log('\n9. fingerprints');

  const fpA = rowFingerprint(mapMasterRow(tile()));
  const fpB = rowFingerprint(mapMasterRow(tile({ Notes: 'changed note', 'AI Tone': 'warm', Page: '99' })));
  check('9a. a changed note or page does NOT change the fingerprint', fpA === fpB);

  const fpC = rowFingerprint(mapMasterRow(tile({ Brand: '  ARCHROCK ' + stamp + '  ' })));
  check('9b. case and spacing do not change it either', fpA === fpC);

  const fpD = rowFingerprint(mapMasterRow(tile({ Dimensions: '300x300mm' })));
  check('9c. a different size DOES change it', fpA !== fpD);

  /* ── 17-18. history and row-level errors ──────────────── */
  console.log('\n10. history and reporting');

  const history = await engine.listBatches({ pageSize: 50 });
  check('10a. every batch is in the history', history.total >= 7, history.total);
  check('10b. each carries its counts and reconciliation',
    history.rows.every((b) => b.counts && b.reconciliation));

  const detail = await engine.getBatch(first.batchId);
  check('10c. a batch detail recomputes its totals from the rows',
    detail.verification?.counters_match_rows === true, detail.verification);

  const errorRows = await prisma.importRow.findMany({
    where: { batchId: missing.batchId, status: 'INCOMPLETE' },
  });
  check('10d. every rejected row carries field-level errors',
    errorRows.every((r) => Array.isArray(r.errors) && r.errors.length > 0
      && r.errors[0].field && r.errors[0].message));
  check('10e. the raw source row is kept for every row',
    errorRows.every((r) => r.rawData && Object.keys(r.rawData).length > 10));

  /* ── 19-21. reconciliation ────────────────────────────── */
  console.log('\n11. reconciliation');

  const good = await engine.getBatch(first.batchId);
  check('11a. a clean batch reconciles', good.reconciliation === 'PASSED', good.reconciliation);
  check('11b. its categories add up to the rows read',
    good.counts.imported + good.counts.duplicate + good.counts.existing
    + good.counts.incomplete + good.counts.review + good.counts.rejected
    === good.sourceRowsRead, good.counts);

  const drifted = await prisma.$queryRaw`
    SELECT batch_id, counts_agree, counters_match_rows FROM v_import_reconciliation
    WHERE batch_id = ANY(${myBatches}::uuid[])
      AND (NOT counts_agree OR NOT counters_match_rows)
  `;
  check('11c. not one batch THIS RUN created has drifted from its own rows',
    drifted.length === 0, drifted);

  /* CORRUPTING A BATCH'S COUNTERS TURNS OUT TO BE IMPOSSIBLE,
     which is a better outcome than the one this test was written
     to check. The CHECK constraints refuse any write where the
     categories do not add up to the rows read, under either
     completed status -- so the drift the view was built to detect
     cannot be stored in the first place.

     Both are still worth proving: that the write is refused, and
     that the view notices if drift arrives some other way. */
  const lieCompleted = await refused(() => prisma.importBatch.update({
    where: { id: first.batchId }, data: { rowsImported: 99 },
  }));
  check('11d. a counter that does not match the rows cannot be written at all',
    lieCompleted.threw && /check constraint/i.test(String(lieCompleted.err.message)),
    lieCompleted.threw ? 'CHECK held' : 'IT WAS ALLOWED');

  const lieUnfinished = await refused(() => prisma.importBatch.update({
    where: { id: partial.batchId },
    data: { status: 'COMPLETED', rowsPending: 5, rowsFailed: 2 },
  }));
  check('11e. nor can a batch be called COMPLETED with rows outstanding',
    lieUnfinished.threw, lieUnfinished.threw ? 'CHECK held' : 'IT WAS ALLOWED');

  /* RECONCILIATION FAILURE, staged the one way drift can really
     happen: a row disappearing from underneath a finished batch.
     Deleting an import row touches no batch counter, so no
     constraint fires -- and the batch is then describing rows it
     no longer has. */
  const victim = await prisma.importRow.findFirstOrThrow({
    where: { batchId: missing.batchId, status: 'INCOMPLETE' },
  });
  await prisma.importRow.delete({ where: { id: victim.id } });

  const [drift] = await prisma.$queryRaw`
    SELECT counters_match_rows, counts_agree, actual_rows
    FROM v_import_reconciliation WHERE batch_id = ${missing.batchId}::uuid
  `;
  check('11f. the view notices a batch whose rows no longer match its counters',
    drift.counters_match_rows === false || drift.counts_agree === false, drift);

  const failedReconcile = await engine.reconcile(missing.batchId);
  check('11g. reconciling such a batch FAILS rather than quietly recounting',
    failedReconcile.reconciliation === 'FAILED', failedReconcile.reconciliation);
  check('11h. ...and says exactly what is missing',
    /unaccounted for|row\(s\) but/.test(failedReconcile.note ?? ''), failedReconcile.note);
  check('11i. the batch is left FAILED, never COMPLETED',
    (await prisma.importBatch.findUniqueOrThrow({ where: { id: missing.batchId } })).status === 'FAILED');

  /* ── 21. unverified source count ──────────────────────── */
  console.log('\n12. an unverifiable source');

  await prisma.importBatch.update({
    where: { id: wallRow.batchId }, data: { sourceRowsExpected: null },
  });
  const unverified = await engine.reconcile(wallRow.batchId);
  check('12a. a source that cannot report its row count is UNVERIFIED, not PASSED',
    unverified.reconciliation === 'UNVERIFIED', unverified.reconciliation);
  check('12b. ...and the preview says so too',
    (await engine.preview(wallRow.batchId)).summary.sourceCompleteness === 'UNVERIFIED');

  /* ── 22. concurrent imports ───────────────────────────── */
  console.log('\n13. two people confirming the same batch at once');

  /* Distinguishable names, for the same reason as section 8: the
     code takes three characters from the name, so "Race A" and
     "Race B" are one code and this section would be measuring a
     collision rather than the double-confirm it exists for. */
  const racy = await importFile([
    tile({ 'Product Name': 'Delta Race' }),
    tile({ 'Product Name': 'Echo Race' }),
  ]);

  const [a, b] = await Promise.allSettled([
    engine.confirm(racy.batchId, {}, actor),
    engine.confirm(racy.batchId, {}, actor),
  ]);
  const succeeded = [a, b].filter((r) => r.status === 'fulfilled');
  const blocked = [a, b].filter((r) => r.status === 'rejected');

  check('13a. exactly one confirmation ran', succeeded.length === 1,
    { ok: succeeded.length, blocked: blocked.length });
  check('13b. the other was told the batch was already importing',
    blocked[0]?.reason?.code === 'IMPORT_IN_PROGRESS', blocked[0]?.reason?.code);
  check('13c. each product was created exactly once',
    (await prisma.product.count({
      where: { name: { in: ['Delta Race', 'Echo Race'] }, brand: { name: BRAND } },
    })) === 2,
    await prisma.product.count({ where: { name: { in: ['Delta Race', 'Echo Race'] }, brand: { name: BRAND } } }));

  /* ── 23. no stock is moved ────────────────────────────── */
  console.log('\n14. an import moves no stock');

  const importedProducts = await prisma.product.findMany({
    where: { brand: { name: BRAND } }, select: { id: true },
  });
  const movements = await prisma.stockLedgerEntry.count({
    where: { productId: { in: importedProducts.map((p) => p.id) } },
  });
  check('14a. not one stock ledger entry was created by any import',
    movements === 0, movements);

  const balances = await prisma.inventoryBalance.count({
    where: { productId: { in: importedProducts.map((p) => p.id) } },
  });
  check('14b. ...and no inventory balance either', balances === 0, balances);

  /* ── 24. the existing catalogue is untouched ──────────── */
  console.log('\n15. what was already there');

  const seeded = await prisma.product.findMany({
    where: { sku: { startsWith: 'DV-' } },
    select: { sku: true, name: true, purchasePrice: true, status: true, archivedAt: true },
    orderBy: { sku: 'asc' },
  });
  check('15a. all fourteen seeded products are still there', seeded.length === 14, seeded.length);
  check('15b. none of them was archived or restatused by an import',
    seeded.every((p) => p.archivedAt === null) && seeded.some((p) => p.status === 'ACTIVE'));
  check('15c. their prices are untouched',
    Number(seeded.find((p) => p.sku === 'DV-1001').purchasePrice) === 62);

  /* A DELTA, not an absolute. An earlier version of this check
     asserted "exactly twelve movements for DV- products", which
     was true on the day it was written and became false as soon
     as anything else used this shared database -- it failed for a
     reason that had nothing to do with importing. What this is
     really asserting is that the import engine posts no stock
     movements at all, and a before-and-after comparison says
     exactly that, whatever else has ever touched the database. */
  const ledgerAfter = await prisma.stockLedgerEntry.count();
  check('15d. importing a catalogue posted no stock movements whatsoever',
    ledgerAfter === ledgerBefore, ledgerBefore + ' -> ' + ledgerAfter);

  const importedWithStock = await prisma.stockLedgerEntry.count({
    where: { referenceType: 'MANUAL', reason: 'OPENING_STOCK', product: { brand: { name: BRAND } } },
  });
  check('15e. and none of the imported products was given stock out of thin air',
    importedWithStock === 0, importedWithStock);

  /* ── 25. the imported products are real and correct ───── */
  console.log('\n16. what the import actually produced');

  const adobe = await prisma.product.findFirst({
    where: { brand: { name: BRAND }, name: 'Adobe Grey', size: '600x1200mm' },
    include: { brand: true, category: true, collection: true, productLine: true, images: true },
  });
  check('16a. the product carries what the source said',
    adobe?.size === '600x1200mm' && Number(adobe.thicknessMm) === 9
    && adobe.finish === 'Matte' && adobe.colour === 'Grey', {
      size: adobe?.size, thickness: adobe?.thicknessMm, finish: adobe?.finish, colour: adobe?.colour,
    });
  check('16b. its price is zero, because the source has none — not an invented figure',
    Number(adobe.purchasePrice) === 0 && Number(adobe.sellingPrice) === 0);
  check('16c. no product head was assigned, because the source has no series',
    adobe.collectionId === null);
  check('16c2. but the product (the hierarchy level above a SKU) WAS resolved -- the source does say this',
    adobe.productLineId !== null && adobe.productLine?.name === 'Adobe Grey', adobe.productLine);
  check('16d. with no Drive credentials configured, the sheet\'s raw (unrenderable) Drive link is never stored as an image',
    adobe.images.length === 0, adobe.images);

  const audits = await prisma.auditLog.count({ where: { entityType: 'ImportBatch' } });
  check('16f. every import wrote an audit record', audits >= 7, audits);

  console.log('\n16f2. a product code is GENERATED, never copied from a column of the sheet');
  /* The import used to copy the sheet's "Product ID" into the code
     column, which filled Product Master with entries like
     SERON-UNIVERSAL-COLLECTION-2-0-0140 -- a key into a
     spreadsheet standing where a product's identity belongs. The
     approved format replaced that: the code is built from the
     product's own brand, name, collection, size, finish and
     colour, and NEITHER sheet column is copied into it. */
  const productIdValue = 'ARCHROCK-ADOBE-0001-' + stamp;
  await importFile([tile({
    'Product Name': 'Product ID SKU Test', 'Product ID': productIdValue, 'SKU / Product Code': 'IGNORED-' + stamp,
  })]).then((b) => engine.confirm(b.batchId, {}, actor));
  const productIdSkuProduct = await prisma.product.findFirst({ where: { brand: { name: BRAND }, name: 'Product ID SKU Test' } });
  check('16f2. the code is built to the approved format, not taken from the sheet\'s Product ID',
    productIdSkuProduct?.sku === 'AR-PRO-600X1200-MAT-GRE', productIdSkuProduct?.sku);
  check('16f3. ...and neither the Product ID nor the SKU / Product Code column appears in it',
    !productIdSkuProduct.sku.includes(stamp)
    && !productIdSkuProduct.sku.startsWith('ARCHROCK-')
    && !productIdSkuProduct.sku.startsWith('IGNORED-'),
    productIdSkuProduct?.sku);

  console.log('\n16g-16i. a "Catalog" that matches an EXISTING Collection by name links to it; one that matches nothing still does not');
  const archrockBrand = await prisma.brand.findFirstOrThrow({ where: { name: BRAND } });
  const onyxCollection = await prisma.collection.create({
    data: { brandId: archrockBrand.id, name: 'Onyx Series', code: 'ONYX' + stamp },
  });
  const autoLink = await importFile([
    tile({ 'Product Name': 'Onyx Black', 'AI Color': 'Black', Catalog: 'Onyx Series' }),
    tile({ 'Product Name': 'Unlisted Tile', 'AI Color': 'White', Catalog: 'Some Catalog Nobody Made' }),
  ]);
  await engine.confirm(autoLink.batchId, {}, actor);
  const onyxProduct = await prisma.product.findFirst({ where: { brand: { name: BRAND }, name: 'Onyx Black' } });
  check('16g. a product whose source "Catalog" matches an existing Collection by name is linked to it',
    onyxProduct?.collectionId === onyxCollection.id, onyxProduct);
  check('16h. the Collection\'s own counts now reflect it, instead of staying at zero',
    (await prisma.productLine.count({ where: { collectionId: onyxCollection.id } })) === 1
    && (await prisma.product.count({ where: { collectionId: onyxCollection.id } })) === 1);
  const unlistedProduct = await prisma.product.findFirst({ where: { brand: { name: BRAND }, name: 'Unlisted Tile' } });
  check('16i. a "Catalog" that matches no existing Collection still leaves the product unassigned',
    unlistedProduct?.collectionId === null, unlistedProduct);

  /* The sheet's "Catalog" text and the Drive folder that became a
     Collection are populated independently -- a Drive folder
     routinely carries a dimension prefix the sheet's own "Catalog"
     column does not (real example: Drive folder "800x2400mm Brillo
     Collection", sheet says just "Brillo Collection"). An exact
     match misses this entirely and the Collection stays stuck at
     zero products forever, even though every one of its real
     products already imported -- just unassigned. */
  console.log('\n16j-16k. a "Catalog" that only partially matches (a Drive folder\'s own prefix/suffix) still links -- unless that is ambiguous');
  const brilloCollection = await prisma.collection.create({
    data: { brandId: archrockBrand.id, name: '800x2400mm Brillo Collection ' + stamp, code: 'BRIL' + stamp },
  });
  const partialMatch = await importFile([
    tile({ 'Product Name': 'Brillo Partial', 'AI Color': 'Tan', Catalog: 'Brillo Collection ' + stamp }),
  ]);
  await engine.confirm(partialMatch.batchId, {}, actor);
  const brilloProduct = await prisma.product.findFirst({ where: { brand: { name: BRAND }, name: 'Brillo Partial' } });
  check('16j. a "Catalog" that is contained in (or contains) exactly ONE existing Collection\'s name still links to it',
    brilloProduct?.collectionId === brilloCollection.id, brilloProduct);

  const secondBrillo = await prisma.collection.create({
    data: { brandId: archrockBrand.id, name: '900x1800mm Brillo Collection ' + stamp, code: 'BRIL2' + stamp },
  });
  const ambiguousMatch = await importFile([
    tile({ 'Product Name': 'Brillo Ambiguous', 'AI Color': 'Navy', Catalog: 'Brillo Collection ' + stamp }),
  ]);
  await engine.confirm(ambiguousMatch.batchId, {}, actor);
  const ambiguousProduct = await prisma.product.findFirst({ where: { brand: { name: BRAND }, name: 'Brillo Ambiguous' } });
  check('16k. ...but TWO collections that could equally match leave the product unassigned, never guessed',
    ambiguousProduct?.collectionId === null, { ambiguousProduct, secondBrillo: secondBrillo.id });

  /* ── file safety ──────────────────────────────────────── */
  console.log('\n17. file handling');

  const notASpreadsheet = await refused(() => readUpload(Buffer.from('this is just text'), 'evil.xlsx'));
  check('17a. a file that is not a spreadsheet is refused clearly',
    notASpreadsheet.threw && notASpreadsheet.err.code === 'UNREADABLE_FILE');

  const wrongType = await refused(() => readUpload(Buffer.from('x'), 'payload.exe'));
  check('17b. an unsupported extension is refused',
    wrongType.threw && wrongType.err.code === 'UNSUPPORTED_FILE_TYPE');

  const empty = await refused(() => readUpload(Buffer.alloc(0), 'empty.xlsx'));
  check('17c. an empty file is refused', empty.threw && empty.err.code === 'EMPTY_FILE');

  const formulaBook = await buildWorkbook([tile({ 'Product Name': '=cmd|calc!A1' })]);
  const readBack = await readUpload(formulaBook, 'formula.xlsx');
  check('17d. a cell that would become a formula is neutralised on read',
    readBack.rows[0].data['Product Name'].startsWith("'="),
    readBack.rows[0].data['Product Name']);

  /* ── the sheet's own "Drive URL" column, made renderable ── */
  console.log('\n18. the sheet\'s own Drive URL column becomes a renderable product image');

  const { privateKey: driveImagePrivateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const FAKE_SERVICE_ACCOUNT = JSON.stringify({
    client_email: 'erp-fixture@fixture-project.iam.gserviceaccount.com',
    private_key: driveImagePrivateKey.export({ type: 'pkcs8', format: 'pem' }),
  });
  // Stamped, not literal: driveFileId is now a cross-run matching
  // key (section 20 below), so a fixed id here would collide with
  // whatever a previous run of this same suite already left behind
  // under it -- the test database is never wiped between runs.
  const DRIVE_FILE_FIXTURES = {
    ['fixture-file-new-' + stamp]: { thumbnailLink: 'https://drive.example/thumb/fixture-file-new-' + stamp },
    ['fixture-file-existing-' + stamp]: { thumbnailLink: 'https://drive.example/thumb/fixture-file-existing-' + stamp },
  };
  const realFetch = global.fetch;
  global.fetch = async (url) => {
    const u = String(url);
    if (u.startsWith('https://oauth2.googleapis.com/token')) {
      return new Response(JSON.stringify({ access_token: 'fixture-token' }), { status: 200 });
    }
    if (u.includes('/drive/v3/files/')) {
      const fileId = decodeURIComponent(new URL(u).pathname.split('/drive/v3/files/')[1]);
      const file = DRIVE_FILE_FIXTURES[fileId];
      if (!file) return new Response(JSON.stringify({ error: 'not found' }), { status: 404 });
      return new Response(JSON.stringify(file), { status: 200 });
    }
    throw new Error('Unmocked fetch in test 18: ' + u);
  };
  process.env.ERP_GOOGLE_SERVICE_ACCOUNT = FAKE_SERVICE_ACCOUNT;

  try {
    const newImageRow = await importFile([
      tile({
        'Product Name': 'New Drive Image ' + stamp,
        'Drive URL': 'https://drive.google.com/file/d/fixture-file-new-' + stamp + '/view?usp=drivesdk',
      }),
    ]);
    await engine.confirm(newImageRow.batchId, {}, actor);
    const newImageProduct = await prisma.product.findFirstOrThrow({ where: { brand: { name: BRAND }, name: 'New Drive Image ' + stamp } });
    check('18a. a newly created product gets Drive\'s thumbnailLink, not the raw view link',
      newImageProduct.imageUrl === 'https://drive.example/thumb/fixture-file-new-' + stamp, newImageProduct.imageUrl);
    const galleryRow = await prisma.productImage.findFirst({ where: { productId: newImageProduct.id } });
    check('18b. the same resolved url also lands in the gallery, unapproved, with its catalogue provenance',
      galleryRow?.url === 'https://drive.example/thumb/fixture-file-new-' + stamp && galleryRow?.isApproved === false
      && galleryRow?.source === 'CATALOGUE_EXTRACTION' && galleryRow?.catalogueName === 'Adobe Collection'
      && galleryRow?.cataloguePage === 14, galleryRow);

    // An existing product (created directly, not through this
    // import) whose SKU matches the sheet's own -- the batch must
    // recognise it, never create a second, but still fill in an
    // image it does not have.
    const brandRow = await prisma.brand.findFirstOrThrow({ where: { name: BRAND } });
    const category = await prisma.productCategory.findFirstOrThrow();
    const existingSku = 'DRIVE-IMG-EXISTING-' + stamp;
    const existingProduct = await prisma.product.create({
      data: {
        sku: existingSku, name: 'Existing Drive Image', brandId: brandRow.id, categoryId: category.id,
        size: '600x600mm', purchasePrice: 0, sellingPrice: 100,
      },
    });
    const backfillRun = await importFile([
      tile({
        'Product Name': 'Existing Drive Image',
        'SKU / Product Code': existingSku,
        'Drive URL': 'https://drive.google.com/file/d/fixture-file-existing-' + stamp + '/view?usp=drivesdk',
      }),
    ]);
    const backfillPreview = await engine.preview(backfillRun.batchId);
    check('18c. the row is recognised as the EXISTING product by its SKU, not queued to create a second one',
      backfillPreview.rows[0].classification === 'EXISTING_RECORD', backfillPreview.rows[0]);
    const productCountBeforeBackfill = await prisma.product.count({ where: { sku: existingSku } });
    const backfillResult = await engine.confirm(backfillRun.batchId, {}, actor);
    check('18d. confirming creates no second product for the recognised SKU',
      (await prisma.product.count({ where: { sku: existingSku } })) === productCountBeforeBackfill);
    check('18e. the batch reports one existing image backfilled', backfillResult.imagesBackfilled === 1, backfillResult);
    const backfilledProduct = await prisma.product.findUniqueOrThrow({ where: { id: existingProduct.id } });
    check('18f. the existing product\'s missing image is now filled in from the sheet\'s own Drive URL',
      backfilledProduct.imageUrl === 'https://drive.example/thumb/fixture-file-existing-' + stamp, backfilledProduct.imageUrl);

    // Re-running the same recognition must never overwrite an image
    // a person (or this same backfill) already set.
    const secondBackfillRun = await importFile([
      tile({
        'Product Name': 'Existing Drive Image',
        'SKU / Product Code': existingSku,
        'Drive URL': 'https://drive.google.com/file/d/fixture-file-new-' + stamp + '/view?usp=drivesdk',
      }),
    ]);
    const secondBackfillResult = await engine.confirm(secondBackfillRun.batchId, {}, actor);
    check('18g. a product that already has an image is never overwritten by a later recognition',
      secondBackfillResult.imagesBackfilled === 0, secondBackfillResult);
    const unchangedProduct = await prisma.product.findUniqueOrThrow({ where: { id: existingProduct.id } });
    check('18h. ...its image is still the one from the first backfill, not the second',
      unchangedProduct.imageUrl === 'https://drive.example/thumb/fixture-file-existing-' + stamp, unchangedProduct.imageUrl);

    // Google's own .xlsx export of a Drive smart chip becomes an
    // Excel hyperlink cell -- display TEXT (the file's title, not a
    // URL) plus a separate link TARGET (the real Drive URL). Built
    // directly via ExcelJS's own hyperlink-cell shape, the same
    // shape a real export round-trips through xlsx as.
    DRIVE_FILE_FIXTURES['fixture-file-hyperlink-' + stamp] = { thumbnailLink: 'https://drive.example/thumb/fixture-file-hyperlink-' + stamp };
    const hyperlinkWorkbookRow = tile({
      'Product Name': 'Hyperlink Drive Image ' + stamp,
      'Drive URL': { text: 'Not a URL, just the file title.webp', hyperlink: 'https://drive.google.com/file/d/fixture-file-hyperlink-' + stamp + '/view?usp=drivesdk' },
    });
    const hyperlinkBuffer = await buildWorkbook([hyperlinkWorkbookRow]);
    const hyperlinkRead = await readUpload(hyperlinkBuffer, 'hyperlink.xlsx');
    check('18i. a hyperlink-shaped cell (Excel\'s export of a Drive smart chip) yields the link TARGET, not its display text',
      hyperlinkRead.rows[0].data['Drive URL'] === 'https://drive.google.com/file/d/fixture-file-hyperlink-' + stamp + '/view?usp=drivesdk',
      hyperlinkRead.rows[0].data['Drive URL']);

    const hyperlinkImport = await importFile([hyperlinkWorkbookRow]);
    await engine.confirm(hyperlinkImport.batchId, {}, actor);
    const hyperlinkProduct = await prisma.product.findFirstOrThrow({ where: { brand: { name: BRAND }, name: 'Hyperlink Drive Image ' + stamp } });
    check('18j. ...and the product built from it still gets the resolved thumbnail, never the chip\'s display text',
      hyperlinkProduct.imageUrl === 'https://drive.example/thumb/fixture-file-hyperlink-' + stamp, hyperlinkProduct.imageUrl);

    console.log('\n18k-18n. a row the sheet re-uploads unchanged is EXACT_DUPLICATE, not EXISTING_RECORD -- and still backfills');
    // By far the common real-world case: a sheet re-uploaded after
    // nothing about the product itself changed never even reaches
    // the SKU/EXISTING_RECORD branch -- every row matches on its own
    // identifying attributes instead (EXACT_DUPLICATE, duplicates.mjs
    // step 3). The backfill above must not be blind to that: it is
    // the only path most real re-uploads ever take, and the bug this
    // proves fixed is images (and catalog placement) never arriving
    // no matter how many times an already-imported sheet is re-sent.
    const dupeCollection = await prisma.collection.create({
      data: { brandId: archrockBrand.id, name: 'Backfill Collection ' + stamp, code: 'BKFL' + stamp },
    });
    const dupeSourceProduct = await prisma.product.create({
      data: {
        sku: 'DUPE-BACKFILL-' + stamp, name: 'Dupe Backfill', brandId: archrockBrand.id, categoryId: category.id,
        size: '600x1200mm', thicknessMm: 9, finish: 'Matte', colour: 'Charcoal',
        collectionId: null, purchasePrice: 0, sellingPrice: 100,
      },
    });
    DRIVE_FILE_FIXTURES['fixture-file-dupe-' + stamp] = { thumbnailLink: 'https://drive.example/thumb/fixture-file-dupe-' + stamp };
    const dupeRun = await importFile([
      tile({
        'Product Name': 'Dupe Backfill', 'AI Color': 'Charcoal', Catalog: 'Backfill Collection ' + stamp,
        'Drive URL': 'https://drive.google.com/file/d/fixture-file-dupe-' + stamp + '/view?usp=drivesdk',
      }),
    ]);
    const dupePreview = await engine.preview(dupeRun.batchId);
    check('18k. the row is recognised by its ATTRIBUTES, not its SKU -- EXACT_DUPLICATE, not EXISTING_RECORD',
      dupePreview.rows[0].classification === 'EXACT_DUPLICATE', dupePreview.rows[0]);
    const dupeResult = await engine.confirm(dupeRun.batchId, {}, actor);
    check('18l. the batch still reports it backfilled -- an image AND a catalog placement',
      dupeResult.imagesBackfilled === 1 && dupeResult.collectionsBackfilled === 1, dupeResult);
    const dupeBackfilled = await prisma.product.findUniqueOrThrow({ where: { id: dupeSourceProduct.id } });
    check('18m. its image came from the sheet\'s own Drive URL, even though recognised only by attributes',
      dupeBackfilled.imageUrl === 'https://drive.example/thumb/fixture-file-dupe-' + stamp, dupeBackfilled.imageUrl);
    check('18n. it was placed into the catalog its source row names, same as an EXISTING_RECORD row would be',
      dupeBackfilled.collectionId === dupeCollection.id, dupeBackfilled);

    /* ── the real production column name ──────────────────── */
    console.log('\n19. the production sheet\'s actual column, "Google Drive Image URL", resolves images too');
    // The brief's own "Drive URL" is the extraction pipeline's
    // documented name; the sheet actually in use today names the
    // same column "Google Drive Image URL". Both must work.
    DRIVE_FILE_FIXTURES['fixture-file-gdiu-' + stamp] = { thumbnailLink: 'https://drive.example/thumb/fixture-file-gdiu-' + stamp };
    const gdiuRow = masterRow({
      Brand: BRAND, 'Product Name': 'GDIU New ' + stamp, Dimensions: '600x1200mm',
      Thickness: '9', 'Finish Extracted': 'Matte', 'AI Color': 'Grey', 'Floor / Wall': 'FLOOR',
      Catalog: 'Adobe Collection', Page: '14',
    });
    delete gdiuRow['Drive URL'];
    gdiuRow['Google Drive Image URL'] = 'https://drive.google.com/file/d/fixture-file-gdiu-' + stamp + '/view?usp=drivesdk';
    const gdiuImport = await importFile([gdiuRow]);
    await engine.confirm(gdiuImport.batchId, {}, actor);
    const gdiuProduct = await prisma.product.findFirstOrThrow({ where: { brand: { name: BRAND }, name: 'GDIU New ' + stamp } });
    check('19a. a product created from "Google Drive Image URL" alone gets its thumbnail',
      gdiuProduct.imageUrl === 'https://drive.example/thumb/fixture-file-gdiu-' + stamp, gdiuProduct.imageUrl);

    // Same column, on a row that matches an existing product only
    // by its attributes (EXACT_DUPLICATE) -- the duplicate-backfill
    // rule must read this column name too, not just "Drive URL".
    const gdiuDupeProduct = await prisma.product.create({
      data: {
        sku: 'GDIU-DUPE-' + stamp, name: 'GDIU Dupe Backfill', brandId: archrockBrand.id, categoryId: category.id,
        size: '600x1200mm', thicknessMm: 9, finish: 'Matte', colour: 'Teal',
        collectionId: null, purchasePrice: 0, sellingPrice: 100,
      },
    });
    DRIVE_FILE_FIXTURES['fixture-file-gdiu-dupe-' + stamp] = { thumbnailLink: 'https://drive.example/thumb/fixture-file-gdiu-dupe-' + stamp };
    const gdiuDupeRow = masterRow({
      Brand: BRAND, 'Product Name': 'GDIU Dupe Backfill', Dimensions: '600x1200mm',
      Thickness: '9', 'Finish Extracted': 'Matte', 'AI Color': 'Teal', 'Floor / Wall': 'FLOOR',
      Catalog: 'Adobe Collection', Page: '14',
    });
    delete gdiuDupeRow['Drive URL'];
    gdiuDupeRow['Google Drive Image URL'] = 'https://drive.google.com/file/d/fixture-file-gdiu-dupe-' + stamp + '/view?usp=drivesdk';
    const gdiuDupeRun = await importFile([gdiuDupeRow]);
    const gdiuDupePreview = await engine.preview(gdiuDupeRun.batchId);
    check('19b. recognised as EXACT_DUPLICATE by attributes, same as any other re-sent row',
      gdiuDupePreview.rows[0].classification === 'EXACT_DUPLICATE', gdiuDupePreview.rows[0]);
    const gdiuDupeResult = await engine.confirm(gdiuDupeRun.batchId, {}, actor);
    check('19c. the duplicate row still backfills the missing image from "Google Drive Image URL"',
      gdiuDupeResult.imagesBackfilled === 1, gdiuDupeResult);
    const gdiuDupeBackfilled = await prisma.product.findUniqueOrThrow({ where: { id: gdiuDupeProduct.id } });
    check('19d. ...and the product now actually carries it',
      gdiuDupeBackfilled.imageUrl === 'https://drive.example/thumb/fixture-file-gdiu-dupe-' + stamp, gdiuDupeBackfilled.imageUrl);

    // The Unified Product Master tab (a newer tab, alongside MASTER)
    // uses its own names for three of these same columns -- tested
    // directly against mapMasterRow() itself, since buildWorkbook()
    // only ever writes the original MASTER_COLUMNS, not a second
    // tab's layout.
    console.log('\n19e-19g. the Unified Product Master tab\'s own column names -- "Drive Link", "Catalogue", "Catalogue Page" -- map the same as their older names');
    const unifiedMapped = mapMasterRow({
      Brand: BRAND, 'Product Name': 'Unified Tab Row', 'Drive Link': 'https://drive.google.com/file/d/zzz',
      Catalogue: 'Unified Catalogue Name', 'Catalogue Page': '21',
    });
    check('19e. "Drive Link" is read the same as "Drive URL" / "Google Drive Image URL"',
      unifiedMapped.imageUrl === 'https://drive.google.com/file/d/zzz', unifiedMapped.imageUrl);
    check('19f. "Catalogue" (the tab\'s own spelling) is read the same as "Catalog"',
      unifiedMapped.catalogueName === 'Unified Catalogue Name', unifiedMapped.catalogueName);
    check('19g. "Catalogue Page" is read the same as "Page"',
      unifiedMapped.cataloguePage === 21, unifiedMapped.cataloguePage);
  } finally {
    global.fetch = realFetch;
    delete process.env.ERP_GOOGLE_SERVICE_ACCOUNT;
  }

  /* ── the sheet's own Brand text, corrected, moves the product ── */
  console.log('\n20. a corrected Brand column on a re-upload moves the product it already matched');
  // The real-world case this exists for: a person reorganises Drive
  // (the same photographed tile, moved under the Brand folder it
  // actually belongs to) and corrects the sheet's Brand column to
  // match -- but the tile itself, and its Drive image, is the SAME
  // one. classify() recognises that through the Drive file id, not
  // through Brand or attributes (duplicates.mjs's own "2b" match),
  // which is what makes a Brand correction reach the row BELOW at
  // all instead of silently creating a second, duplicate product
  // under the corrected Brand while the original sits there,
  // unrecognised, forever.
  const brandFixFileId = 'brandfix-file-' + stamp;
  const brandFixDriveUrl = 'https://drive.google.com/file/d/' + brandFixFileId + '/view';

  const wrongBrandRow = await importFile([
    tile({ Brand: 'Wrong Brand ' + stamp, 'Product Name': 'Brand Fix Tile', 'AI Color': 'Amber', Catalog: 'Correct Catalog ' + stamp, 'Drive URL': brandFixDriveUrl }),
  ]);
  await engine.confirm(wrongBrandRow.batchId, {}, actor);
  const wrongBrand = await prisma.brand.findFirstOrThrow({ where: { name: 'Wrong Brand ' + stamp } });
  const brandFixProduct = await prisma.product.findFirstOrThrow({ where: { brandId: wrongBrand.id, name: 'Brand Fix Tile' } });
  check('20a. the row\'s own (wrong) Brand text created it there, same as any other new row', brandFixProduct.brandId === wrongBrand.id, brandFixProduct);
  check('20a2. its Drive file id was captured at creation, same as any other image reference', brandFixProduct.driveFileId === brandFixFileId, brandFixProduct);

  // The CORRECT brand already exists -- in real use this is the one
  // Drive sync itself created from the properly-organised folder;
  // here, created directly so this test needs no Drive fixture.
  const rightBrand = await prisma.brand.create({ data: { name: 'Right Brand ' + stamp, code: 'RBND' + stamp } });
  const rightCollection = await prisma.collection.create({
    data: { brandId: rightBrand.id, name: 'Correct Catalog ' + stamp, code: 'RCOL' + stamp },
  });

  const correctedRun = await importFile([
    tile({ Brand: 'Right Brand ' + stamp, 'Product Name': 'Brand Fix Tile', 'AI Color': 'Amber', Catalog: 'Correct Catalog ' + stamp, 'Drive URL': brandFixDriveUrl }),
  ]);
  const correctedPreview = await engine.preview(correctedRun.batchId);
  check('20b. still recognised as the SAME product by its Drive image, even though the Brand text now disagrees',
    correctedPreview.rows[0].classification === 'EXISTING_RECORD', correctedPreview.rows[0]);
  const correctedResult = await engine.confirm(correctedRun.batchId, {}, actor);
  check('20c. the batch reports exactly one Brand correction', correctedResult.brandsCorrected === 1, correctedResult);
  const movedProduct = await prisma.product.findUniqueOrThrow({ where: { id: brandFixProduct.id } });
  check('20d. the product itself now belongs to the Brand the sheet corrected it to', movedProduct.brandId === rightBrand.id, movedProduct);
  check('20e. ...and, on the very same pass, into the catalog that only resolves under the corrected Brand',
    movedProduct.collectionId === rightCollection.id, movedProduct);
  check('20f. the product count under the wrong Brand actually dropped to zero',
    (await prisma.product.count({ where: { brandId: wrongBrand.id } })) === 0);

  // Re-uploading again with the SAME (now correct) Brand must not
  // report a second correction -- it is already there.
  const sameAgainRun = await importFile([
    tile({ Brand: 'Right Brand ' + stamp, 'Product Name': 'Brand Fix Tile', 'AI Color': 'Amber', Catalog: 'Correct Catalog ' + stamp, 'Drive URL': brandFixDriveUrl }),
  ]);
  const sameAgainResult = await engine.confirm(sameAgainRun.batchId, {}, actor);
  check('20g. re-uploading the already-corrected Brand reports no further correction (idempotent)',
    sameAgainResult.brandsCorrected === 0, sameAgainResult);

  // A Brand name that matches nothing real (a typo, or a Brand that
  // genuinely does not exist yet) must never create one here, nor
  // move the product anywhere -- only MOVES to a Brand confirmed to
  // already exist, exactly like Drive sync never invents a Brand
  // from an ambiguous folder name either. Still the same Drive
  // image, so still recognised as the SAME product -- the typo is
  // only in what it is (wrongly) told to rename the Brand to.
  const typoRun = await importFile([
    tile({ Brand: 'Rihgt Brnad Typo ' + stamp, 'Product Name': 'Brand Fix Tile', 'AI Color': 'Amber', Catalog: 'Correct Catalog ' + stamp, 'Drive URL': brandFixDriveUrl }),
  ]);
  const brandCountBeforeTypo = await prisma.brand.count();
  const typoResult = await engine.confirm(typoRun.batchId, {}, actor);
  check('20h. a Brand name matching nothing real creates no new Brand', (await prisma.brand.count()) === brandCountBeforeTypo, typoResult);
  const unmovedProduct = await prisma.product.findUniqueOrThrow({ where: { id: brandFixProduct.id } });
  check('20i. ...and leaves the product exactly where it already correctly was', unmovedProduct.brandId === rightBrand.id, unmovedProduct);
  check('20j. ...reporting no correction either', typoResult.brandsCorrected === 0, typoResult);

  /* ── the sheet's own Product Name, corrected, renames the product ── */
  console.log('\n20k. a corrected Product Name on a re-upload renames the product it already matched by its Drive image');
  // The real-world case this exists for: a product was first
  // created by Drive-folder sync, which names a product after its
  // own folder -- not always a real product name -- and a later
  // Unified Product Master upload, naming the exact same Drive
  // photo, carries the real one. classify() recognises it as the
  // SAME product through the Drive file id (duplicates.mjs's own
  // "2b" match), exactly like the Brand case above, which is what
  // lets the correction reach it at all instead of creating a
  // second, correctly-named product while the original sits there,
  // wrongly named, forever.
  const nameFixCategory = await prisma.productCategory.findFirstOrThrow();
  const nameFixFileId = 'namefix-file-' + stamp;
  const nameFixDriveUrl = 'https://drive.google.com/file/d/' + nameFixFileId + '/view';
  const wrongNameProduct = await prisma.product.create({
    data: {
      sku: 'NAMEFIX-' + stamp, name: 'seron_80x160cm_carving_ecat_oct_26', brandId: archrockBrand.id, categoryId: nameFixCategory.id,
      size: '80x160cm', purchasePrice: 0, sellingPrice: 100, driveFileId: nameFixFileId,
    },
  });
  const nameFixRun = await importFile([
    tile({ Brand: BRAND, 'Product Name': 'Seron Carving 80x160 Natural', 'Drive URL': nameFixDriveUrl }),
  ]);
  const nameFixPreview = await engine.preview(nameFixRun.batchId);
  check('20k. still recognised as the SAME product by its Drive image, even though the name disagrees',
    nameFixPreview.rows[0].classification === 'EXISTING_RECORD', nameFixPreview.rows[0]);
  await engine.confirm(nameFixRun.batchId, {}, actor);
  const renamedProduct = await prisma.product.findUniqueOrThrow({ where: { id: wrongNameProduct.id } });
  check('20l. the product\'s wrong, folder-derived name is replaced by the sheet\'s real Product Name',
    renamedProduct.name === 'Seron Carving 80x160 Natural', renamedProduct.name);
  check('20m. no second product was created for the same Drive photo',
    (await prisma.product.count({ where: { driveFileId: nameFixFileId } })) === 1);

  // Re-uploading again with the SAME (now correct) name must not
  // report touching it a second time -- nothing left to correct.
  const nameFixAgainRun = await importFile([
    tile({ Brand: BRAND, 'Product Name': 'Seron Carving 80x160 Natural', 'Drive URL': nameFixDriveUrl }),
  ]);
  await engine.confirm(nameFixAgainRun.batchId, {}, actor);
  const stillSameName = await prisma.product.findUniqueOrThrow({ where: { id: wrongNameProduct.id } });
  check('20n. re-uploading the already-corrected name changes nothing further',
    stillSameName.name === 'Seron Carving 80x160 Natural', stillSameName.name);

  console.log('\n21. archiveCasaPushedProducts() removes only what the legacy CASA pipeline actually created');
  const casaCategory = await prisma.productCategory.findFirstOrThrow();
  const casaBrand = await prisma.brand.create({ data: { name: 'Casa Legacy Brand ' + stamp, code: 'CASB' + stamp } });
  const casaBatch = await prisma.importBatch.create({
    data: { batchNo: 'IMP-CASA-TEST-' + stamp, sourceType: 'CASA_PUSH', status: 'IMPORTING', sourceRef: 'legacy casa push' },
  });
  const casaCreatedProduct = await prisma.product.create({
    data: {
      sku: 'CASA-CREATED-' + stamp, name: 'Casa Created ' + stamp, brandId: casaBrand.id, categoryId: casaCategory.id,
      size: '600x600mm', purchasePrice: 0, sellingPrice: 100,
    },
  });
  const casaMatchedProduct = await prisma.product.create({
    data: {
      sku: 'CASA-MATCHED-' + stamp, name: 'Casa Matched ' + stamp, brandId: casaBrand.id, categoryId: casaCategory.id,
      size: '600x600mm', purchasePrice: 0, sellingPrice: 100,
    },
  });
  await prisma.importRow.create({
    data: {
      batchId: casaBatch.id, sourceRowNumber: 1, fingerprint: 'casa:created:' + stamp,
      rawData: {}, status: 'IMPORTED', classification: 'NEW_RECORD',
      createdProductId: casaCreatedProduct.id, processedAt: new Date(),
    },
  });
  await prisma.importRow.create({
    data: {
      batchId: casaBatch.id, sourceRowNumber: 2, fingerprint: 'casa:matched:' + stamp,
      rawData: {}, status: 'SKIPPED_EXISTING', classification: 'EXACT_DUPLICATE',
      matchedProductId: casaMatchedProduct.id, processedAt: new Date(),
    },
  });

  const cleanup1 = await products.archiveCasaPushedProducts(actor);
  check('21a. reports at least the one CASA batch this test just planted', cleanup1.batchesFound >= 1, cleanup1);
  check('21b. archived at least the one product that batch actually created', cleanup1.productsArchived >= 1, cleanup1);
  const createdAfterCleanup = await prisma.product.findUniqueOrThrow({ where: { id: casaCreatedProduct.id } });
  check('21c. the product the CASA row CREATED is archived', createdAfterCleanup.archivedAt !== null, createdAfterCleanup);
  const matchedAfterCleanup = await prisma.product.findUniqueOrThrow({ where: { id: casaMatchedProduct.id } });
  check('21d. the product a CASA row only MATCHED is left alone -- it is real catalogue data, not CASA\'s', matchedAfterCleanup.archivedAt === null, matchedAfterCleanup);

  const cleanup2 = await products.archiveCasaPushedProducts(actor);
  check('21e. re-running is safe -- the already-archived product is reported, not archived twice', cleanup2.alreadyArchived >= 1, cleanup2);
  const stillArchivedOnce = await prisma.auditLog.count({ where: { entityType: 'Product', entityId: casaCreatedProduct.id, action: 'DELETE' } });
  check('21f. ...confirmed: exactly one archive audit row, not two', stillArchivedOnce === 1, stillArchivedOnce);

  console.log('\n22. archiveSeedDemoProducts() removes only prisma/seed.mjs\'s own fixed sample SKUs');
  const seedCategory = await prisma.productCategory.findFirstOrThrow();
  const seedBrand = await prisma.brand.create({ data: { name: 'Seed Demo Brand ' + stamp, code: 'SDB' + stamp } });
  // prisma/seed.mjs (run by this suite's own setup, above) already
  // created DV-1001 -- that's the exact row this test exercises,
  // not a fresh one of its own, since the SKU is a fixed constant.
  const seedSampleProduct = await prisma.product.findUniqueOrThrow({ where: { sku: 'DV-1001' } });
  const realLookalikeProduct = await prisma.product.create({
    data: {
      sku: 'DV-1001-REAL-' + stamp, name: 'Not a seed SKU, just shares a prefix', brandId: seedBrand.id, categoryId: seedCategory.id,
      size: '600x600mm', purchasePrice: 0, sellingPrice: 100,
    },
  });

  const seedCleanup1 = await products.archiveSeedDemoProducts(actor);
  check('22a. finds the fixed seed SKU this test just planted', seedCleanup1.productsFound >= 1, seedCleanup1);
  check('22b. archives it', seedCleanup1.productsArchived >= 1, seedCleanup1);
  const seedAfterCleanup = await prisma.product.findUniqueOrThrow({ where: { id: seedSampleProduct.id } });
  check('22c. the exact seed SKU (DV-1001) is archived', seedAfterCleanup.archivedAt !== null, seedAfterCleanup);
  const lookalikeAfterCleanup = await prisma.product.findUniqueOrThrow({ where: { id: realLookalikeProduct.id } });
  check('22d. a product that only shares the "DV-1001" prefix, not the exact SKU, is left alone', lookalikeAfterCleanup.archivedAt === null, lookalikeAfterCleanup);
  const somanyBrandAfterCleanup = await prisma.brand.findUniqueOrThrow({ where: { id: seedAfterCleanup.brandId } });
  check('22e. the seed SKU\'s own brand (Somany) is never touched -- only the sample product', somanyBrandAfterCleanup.isActive === true, somanyBrandAfterCleanup);

  const seedCleanup2 = await products.archiveSeedDemoProducts(actor);
  check('22f. re-running is safe -- the already-archived product is reported, not archived twice', seedCleanup2.alreadyArchived >= 1, seedCleanup2);

  /* ── 23. rows and products are different counts ────────── */
  console.log('\n23. telling "the sheet says it twice" apart from "already imported"');

  /* A sheet with the same product on two rows, re-uploaded after
     the products were binned. Three things have to be true at
     once, and only one of them used to be visible: nothing is
     lost, the two reasons a row was skipped are told apart, and
     the number to compare Product Master against is the count of
     PRODUCTS, not of rows. */
  const twiceStamp = ' Repeat ' + Date.now();
  const twiceRow = (name) => tile({
    Brand: 'Somany', 'Product Name': name, Size: '600x600mm',
    Thickness: '9', 'Finish Extracted': 'Matte', 'AI Color': 'Grey',
  });
  /* THE LEADING WORD CARRIES THE DIFFERENCE. These three must be
     three genuinely different products, and the approved code
     takes three characters from the FRONT of the name -- so
     "Repeat Check A/B/C" would be one code and this section would
     be measuring a collision instead of the repeat it is about. */
  const twiceA = 'Alpha' + twiceStamp;
  const twiceB = 'Bravo' + twiceStamp;
  const twiceC = 'Charlie' + twiceStamp;
  const distinct = [twiceRow(twiceA), twiceRow(twiceB), twiceRow(twiceC)];
  // C appears a second and a third time -- the sheet repeating itself
  const sheetRows = [...distinct, twiceRow(twiceC), twiceRow(twiceC)];

  const firstUpload = await importFile(sheetRows);
  await engine.confirm(firstUpload.batchId, {}, actor);
  const firstView = await engine.preview(firstUpload.batchId, { pageSize: 200 });
  check('23a. the sheet repeating a product does not create it twice',
    firstView.summary.repeatedInFile === 2, firstView.summary);
  check('23b. five rows, but the sheet names only three products',
    firstView.summary.productsAccountedFor === 3, firstView.summary);

  const madeIds = (await prisma.importRow.findMany({
    where: { batchId: firstUpload.batchId, createdProductId: { not: null } },
    select: { createdProductId: true },
  })).map((r) => r.createdProductId);
  check('23c. ...and three is what really reached Product Master',
    madeIds.length === 3
    && (await prisma.product.count({ where: { id: { in: madeIds }, archivedAt: null } })) === 3);

  /* Now bin them, exactly as Control Panel's "Delete all
     products" does, and upload the same sheet again. */
  await prisma.product.updateMany({
    where: { id: { in: madeIds } },
    data: { archivedAt: new Date(), archivedById: actor.id },
  });

  const secondUpload = await importFile(sheetRows);
  const reImport = await engine.confirm(secondUpload.batchId, {}, actor);
  check('23d. a binned product the sheet still names is restored, not lost',
    (await prisma.product.count({ where: { id: { in: madeIds }, archivedAt: null } })) === 3,
    reImport.productsRestored);

  const secondView = await engine.preview(secondUpload.batchId, { pageSize: 200 });
  check('23e. the two reasons a row was skipped are counted apart',
    secondView.summary.repeatedInFile === 2 && secondView.summary.alreadyImported === 3,
    secondView.summary);
  check('23f. ...and together they still account for every skipped row',
    secondView.summary.repeatedInFile + secondView.summary.alreadyImported
      === secondView.summary.exactDuplicates);
  check('23g. the second upload still names the same three products, not five',
    secondView.summary.productsAccountedFor === 3, secondView.summary);

  const inFileOnly = await engine.preview(secondUpload.batchId, { pageSize: 200, duplicateKind: 'IN_FILE' });
  check('23h. the sheet-repeats filter shows only rows naming no product',
    inFileOnly.rows.length === 2 && inFileOnly.rows.every((r) => !r.matchedProduct),
    inFileOnly.rows.map((r) => r.sourceRowNumber));
  const alreadyOnly = await engine.preview(secondUpload.batchId, { pageSize: 200, duplicateKind: 'ALREADY_IMPORTED' });
  check('23i. ...and the already-imported filter shows only rows that name one',
    alreadyOnly.rows.length === 3 && alreadyOnly.rows.every((r) => r.matchedProduct),
    alreadyOnly.rows.map((r) => r.sourceRowNumber));

  /* ── 24. a catalogue name that matches two folders ──────── */
  console.log('\n24. placing a product when its catalogue name matches more than one folder');

  /* STRAIGHT FROM THE REAL DRIVE. One brand had both
     "800x2400mm Brillo Collection" and
     "Adicon_Brillo Collection_May-2025"; the sheet called both
     of them "Brillo Collection". Because two folders contained
     that text, the matcher refused to choose and left EVERY
     product in either one out of Catalogue Structure -- and
     nothing ever re-asked, so those folders read "0 product(s)"
     for good. The size each folder states in its own name is
     what tells them apart. */
  const amb = await prisma.brand.create({ data: { name: 'Ambiguous Catalogues', code: 'AMBCAT' } });
  for (const name of ['800x2400mm Brillo Collection', 'Adicon_Brillo Collection_May-2025']) {
    // eslint-disable-next-line no-await-in-loop
    await prisma.collection.create({
      data: { brandId: amb.id, name, code: name.replace(/[^A-Za-z0-9]/g, '').slice(0, 12).toUpperCase() },
    });
  }

  const ambBatch = await importFile([
    tile({
      Brand: 'Ambiguous Catalogues', 'Product Name': 'Zephyr Brillo Tile', Dimensions: '800x2400mm',
      Thickness: '9', 'Finish Extracted': 'Matte', 'AI Color': 'Ivory', Catalog: 'Brillo Collection',
    }),
    tile({
      Brand: 'Ambiguous Catalogues', 'Product Name': 'Quasar Brillo Tile', Dimensions: '1200x1800mm',
      Thickness: '9', 'Finish Extracted': 'Matte', 'AI Color': 'Ivory', Catalog: 'Brillo Collection',
    }),
  ]);
  const ambResult = await engine.confirm(ambBatch.batchId, {}, actor);
  check('24a. both rows import', ambResult.imported === 2, ambResult.imported);

  const zephyr = await prisma.product.findFirstOrThrow({
    where: { name: 'Zephyr Brillo Tile' }, include: { collection: { select: { name: true } } },
  });
  check('24b. the 800x2400mm product goes into the folder whose own name says 800x2400mm',
    zephyr.collection?.name === '800x2400mm Brillo Collection', zephyr.collection?.name ?? 'NOT PLACED');

  /* THE SIZE HAS TO ACTUALLY SETTLE IT. A product in a size
     neither folder names is still genuinely ambiguous, and
     guessing between them would put it in the wrong catalogue --
     worse than leaving it out, which is what still happens. */
  const quasar = await prisma.product.findFirstOrThrow({
    where: { name: 'Quasar Brillo Tile' }, include: { collection: { select: { name: true } } },
  });
  check('24c. a product whose size neither folder names is still left unplaced, not guessed at',
    quasar.collection === null, quasar.collection?.name ?? 'unplaced');

  /* AND THE RUN SAYS SO. Leaving a product unplaced is a
     decision; doing it silently is what made a catalogue full of
     tiles read "0 product(s)" with nowhere to look. */
  const ambRepeat = await importFile([
    tile({
      Brand: 'Ambiguous Catalogues', 'Product Name': 'Quasar Brillo Tile', Dimensions: '1200x1800mm',
      Thickness: '9', 'Finish Extracted': 'Matte', 'AI Color': 'Ivory', Catalog: 'Brillo Collection',
    }),
  ]);
  const ambAgain = await engine.confirm(ambRepeat.batchId, {}, actor);
  check('24d. re-running reports the product it could not place instead of saying nothing',
    (ambAgain.catalogueUnmatched ?? 0) === 1, ambAgain.catalogueUnmatched);

  /* A catalogue name matching exactly one folder never needed the
     size, and must not start needing it. */
  const soleBrand = await prisma.brand.create({ data: { name: 'Sole Catalogue', code: 'SOLECT' } });
  await prisma.collection.create({
    data: { brandId: soleBrand.id, name: 'Milagro Matt Collection', code: 'MILAGROM' },
  });
  const soleBatch = await importFile([
    tile({
      Brand: 'Sole Catalogue', 'Product Name': 'Helix Milagro Tile', Dimensions: '',
      Thickness: '9', 'Finish Extracted': 'Matte', 'AI Color': 'Ivory', Catalog: 'Milagro Matt Collection',
    }),
  ]);
  await engine.confirm(soleBatch.batchId, {}, actor);
  const helix = await prisma.product.findFirstOrThrow({
    where: { name: 'Helix Milagro Tile' }, include: { collection: { select: { name: true } } },
  });
  check('24e. one folder, one match -- still placed, with no size to help',
    helix.collection?.name === 'Milagro Matt Collection', helix.collection?.name ?? 'NOT PLACED');
} finally {
  console.log('\n' + passed + '/' + (passed + failures.length) + ' checks passed');
  if (failures.length) {
    console.log('failed:\n  ' + failures.join('\n  '));
    process.exitCode = 1;
  }
  await disconnect();
}
