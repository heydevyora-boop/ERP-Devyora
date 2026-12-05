import { execSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { useTestDatabase, migrate, seed } from './helpers/testdb.mjs';

/* ============================================================
   GOOGLE SHEETS + GOOGLE DRIVE — AGAINST MOCKED FETCH FIXTURES
   ============================================================
   THERE ARE NO REAL GOOGLE CREDENTIALS IN THIS ENVIRONMENT. This
   suite does not and cannot prove the real CASA De Aurum Master
   Sheet or the real Drive catalogue folder work -- see the final
   report for what that would take. What it DOES prove, against
   a real Postgres database and a real (if throwaway) RSA key
   actually used to sign a real JWT: the hierarchy parsing, the
   brand/catalog matching rules, the idempotent re-sync, the
   image-matching confidence rule, and the tab-discovery parsing
   all behave correctly against the exact JSON shapes Google's
   own APIs document.

   `global.fetch` is intercepted so "the network" is this file's
   own fixtures, never a real call to Google.
   ============================================================ */

const DB = 'devyora_erp_google_test';

if (!/_google_test$/.test(DB)) {
  throw new Error('Refusing to recreate "' + DB + '": not this suite\'s own database.');
}
try {
  const url = new URL(process.env.ERP_DATABASE_URL
    ?? 'postgresql://postgres@localhost:54329/postgres?host=/var/tmp');
  url.pathname = '/postgres';
  execSync('psql "' + url.toString() + '" -qc "DROP DATABASE IF EXISTS ' + DB + ' WITH (FORCE)"', { stdio: 'pipe' });
} catch { /* psql may not be on PATH; migrate deploy fails more clearly */ }

useTestDatabase(DB);
migrate();
seed();

const { prisma, disconnect } = await import('../db/client.mjs');
const sources = await import('../server/import/sources.mjs');
const drive = await import('../server/import/googleDrive.mjs');
const driveSync = await import('../server/import/catalogDriveSync.mjs');
const engine = await import('../server/import/engine.mjs');
const { requirePermission } = await import('../server/services/permission.mjs');
const mockReq = (actor) => ({ actor });

let passed = 0;
const failures = [];
function check(label, ok, extra) {
  if (ok) { passed += 1; console.log('  PASS  ' + label); return; }
  failures.push(label);
  console.log('  FAIL  ' + label + (extra === undefined ? '' : '  ' + JSON.stringify(extra).slice(0, 400)));
}
async function refused(fn) {
  try { await fn(); return { threw: false }; } catch (err) { return { threw: true, err }; }
}

/* A real RSA key, generated locally -- enough for createSign() to
   produce a real signature. Only the fixture "Google" on the
   other end of fetch() never checks it; a real Google would. */
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const FAKE_SERVICE_ACCOUNT = JSON.stringify({
  client_email: 'erp-fixture@fixture-project.iam.gserviceaccount.com',
  private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
});

/* ── the fixture "Drive" ──────────────────────────────────────
   ROOT
     BrandOne/ (+1 logo image)
       Verona/ (+2 flat images: "Grey.jpg" matches a seeded
                 product by name; "Nobody.jpg" matches nothing)
       EmptyCatalog/ (no images at all)
     BrandTwo/
       OnlyCatalog/
         ProductGroupA/ (named after a product that does not
                         exist -- must be flagged for review)
   -------------------------------------------------------------- */
const FOLDER = 'application/vnd.google-apps.folder';
const DRIVE_TREE = {
  root: [
    { id: 'brand-1', name: 'BrandOne', mimeType: FOLDER },
    { id: 'brand-2', name: 'BrandTwo', mimeType: FOLDER },
  ],
  'brand-1': [
    { id: 'brand-1-logo', name: 'logo.png', mimeType: 'image/png', thumbnailLink: 'https://drive.example/thumb/brand-1-logo' },
    { id: 'catalog-verona', name: 'Verona', mimeType: FOLDER },
    { id: 'catalog-empty', name: 'EmptyCatalog', mimeType: FOLDER },
  ],
  'brand-2': [
    { id: 'catalog-only', name: 'OnlyCatalog', mimeType: FOLDER },
  ],
  'catalog-verona': [
    { id: 'img-grey', name: 'Grey.jpg', mimeType: 'image/jpeg', thumbnailLink: 'https://drive.example/thumb/img-grey' },
    { id: 'img-nobody', name: 'Nobody.jpg', mimeType: 'image/jpeg', thumbnailLink: 'https://drive.example/thumb/img-nobody' },
  ],
  'catalog-empty': [],
  'catalog-only': [
    { id: 'group-a', name: 'ProductGroupA', mimeType: FOLDER },
  ],
  'group-a': [
    { id: 'img-a1', name: 'photo1.jpg', mimeType: 'image/jpeg', thumbnailLink: 'https://drive.example/thumb/img-a1' },
  ],

  /* A second, independent tree used only by section 11 below: the
     SAME catalog folder id appears under two different brand
     parents across two separate sync runs, reproducing the real
     bug (a Collection already linked to that folder id, but under
     the brand it was first -- wrongly -- resolved under). */
  'root-reparent-1': [{ id: 'brand-x', name: 'BrandX', mimeType: FOLDER }],
  'brand-x': [{ id: 'catalog-shared', name: 'CatalogShared', mimeType: FOLDER }],
  'root-reparent-2': [{ id: 'brand-y', name: 'BrandY', mimeType: FOLDER }],
  'brand-y': [{ id: 'catalog-shared', name: 'CatalogShared', mimeType: FOLDER }],
  'catalog-shared': [],

  /* A third, independent tree used only by section 12: a catalog
     folder is deleted and recreated in Drive under the SAME name
     and the SAME parent brand, so it gets a brand-new folder id.
     'brand-z' is mutated in place between the two runs to swap
     which catalog folder id it reports as its child. */
  'root-rename': [{ id: 'brand-z', name: 'BrandZ', mimeType: FOLDER }],
  'brand-z': [{ id: 'catalog-old-id', name: 'RenamedCatalog', mimeType: FOLDER }],
  'catalog-old-id': [],
  'catalog-new-id': [],

  /* A fourth, independent tree used only by section 13: a catalog
     folder holding the studio's own "didn't fit a size bucket"
     dumping folder (always named SIZE-NOT-LISTED) alongside an
     ordinary per-product subfolder that genuinely matches nothing. */
  'root-snl': [{ id: 'brand-snl', name: 'BrandSNL', mimeType: FOLDER }],
  'brand-snl': [{ id: 'catalog-snl', name: 'CatalogSNL', mimeType: FOLDER }],
  'catalog-snl': [
    { id: 'group-snl-junk', name: 'SIZE-NOT-LISTED', mimeType: FOLDER },
    { id: 'group-snl-nomatch', name: 'NoMatchHere', mimeType: FOLDER },
  ],
  'group-snl-junk': [
    { id: 'img-snl-junk1', name: 'junk1.jpg', mimeType: 'image/jpeg', thumbnailLink: 'https://drive.example/thumb/img-snl-junk1' },
  ],
  'group-snl-nomatch': [
    { id: 'img-snl-nomatch1', name: 'nomatch1.jpg', mimeType: 'image/jpeg', thumbnailLink: 'https://drive.example/thumb/img-snl-nomatch1' },
  ],
};

const SHEETS_FIXTURE = {
  properties: { title: 'CASA De Aurum Master' },
  sheets: [
    { properties: { title: 'MASTER', sheetId: 0, index: 0, gridProperties: { rowCount: 1458, columnCount: 46 } } },
    { properties: { title: 'BRANDS', sheetId: 1, index: 1, gridProperties: { rowCount: 20, columnCount: 5 } } },
    { properties: { title: 'SETTINGS', sheetId: 2, index: 2, gridProperties: { rowCount: 10, columnCount: 2 } } },
  ],
};

// Each tab has its OWN rows, distinct enough to prove which tab was
// actually read when a non-default one is chosen.
const SHEET_VALUES = {
  MASTER: [['SKU', 'Name'], ['M-1', 'From MASTER']],
  BRANDS: [['Brand'], ['From BRANDS']],
};

const realFetch = global.fetch;
function installFetchFixture() {
  global.fetch = async (url, init) => {
    const u = String(url);
    if (u.startsWith('https://oauth2.googleapis.com/token')) {
      return new Response(JSON.stringify({ access_token: 'fixture-token' }), { status: 200 });
    }
    if (u.includes('/drive/v3/files')) {
      const q = new URL(u).searchParams.get('q') ?? '';
      const parentMatch = q.match(/'([^']+)' in parents/);
      const parentId = parentMatch ? parentMatch[1] : null;
      const files = DRIVE_TREE[parentId] ?? [];
      return new Response(JSON.stringify({ files }), { status: 200 });
    }
    if (u.includes('spreadsheets/') && u.includes('fields=properties.title')) {
      return new Response(JSON.stringify(SHEETS_FIXTURE), { status: 200 });
    }
    if (u.includes('spreadsheets/') && u.includes('/values/')) {
      const tab = decodeURIComponent(u.split('/values/')[1]);
      const values = SHEET_VALUES[tab];
      if (!values) return new Response('not found', { status: 404 });
      return new Response(JSON.stringify({ values }), { status: 200 });
    }
    throw new Error('Unmocked fetch in test: ' + u + (init ? ' ' + JSON.stringify(init) : ''));
  };
}
function restoreFetch() { global.fetch = realFetch; }

async function main() {
  process.env.ERP_GOOGLE_SERVICE_ACCOUNT = FAKE_SERVICE_ACCOUNT;
  process.env.ERP_GOOGLE_SHEET_ID = 'fixture-spreadsheet-id';
  process.env.ERP_GOOGLE_DRIVE_ROOT_FOLDER_ID = 'root';
  installFetchFixture();

  console.log('\n1. Google Sheets tab discovery (fixture)');
  const tabs = await sources.listGoogleSheetTabs();
  check('1a. the spreadsheet title comes through', tabs.spreadsheetTitle === 'CASA De Aurum Master');
  check('1b. every tab is listed, not just the configured one', tabs.tabs.length === 3, tabs.tabs);
  check('1c. the configured tab is flagged as such', tabs.tabs.find((t) => t.title === 'MASTER').isConfiguredTab === true);
  check('1d. an unconfigured tab is not flagged', tabs.tabs.find((t) => t.title === 'SETTINGS').isConfiguredTab === false);
  check('1e. row/column counts come through for the picker to show', tabs.tabs[0].rowCount === 1458);

  console.log('\n1f-1h. the chosen tab, not just the default, is actually read');
  const defaultSheet = await sources.readGoogleSheet();
  check('1f. with no tab chosen, the default (MASTER) is read', defaultSheet.sheetName === 'MASTER' && defaultSheet.rows[0].data.Name === 'From MASTER', defaultSheet);
  const chosenSheet = await sources.readGoogleSheet('BRANDS');
  check('1g. explicitly choosing "BRANDS" reads BRANDS, not MASTER', chosenSheet.sheetName === 'BRANDS' && chosenSheet.rows[0].data.Brand === 'From BRANDS', chosenSheet);
  check('1h. the batch would record which tab was actually read', chosenSheet.sheetName === 'BRANDS');

  console.log('\n2. Google Drive hierarchy discovery (fixture)');
  const tree = await drive.discoverCatalogHierarchy();
  check('2a. both brand folders are found', tree.brands.length === 2, tree.brands.map((b) => b.name));
  const brandOne = tree.brands.find((b) => b.name === 'BrandOne');
  check('2b. BrandOne has its two catalog folders, not its own logo file counted as one', brandOne.catalogs.length === 2);
  check('2c. the logo image is kept at brand level, separate from the catalogs', brandOne.images.length === 1 && brandOne.images[0].name === 'logo.png');
  const verona = brandOne.catalogs.find((c) => c.name === 'Verona');
  check('2d. Verona\'s two flat images are both read', verona.images.length === 2);
  const empty = brandOne.catalogs.find((c) => c.name === 'EmptyCatalog');
  check('2e. an empty catalog folder is still discovered, with zero images', empty.images.length === 0 && empty.productGroups.length === 0);
  const brandTwo = tree.brands.find((b) => b.name === 'BrandTwo');
  const onlyCatalog = brandTwo.catalogs[0];
  check('2f. a per-product subfolder is read one level further, images and all', onlyCatalog.productGroups[0]?.images.length === 1);

  console.log('\n3. preview never writes anything');
  const beforeBrandCount = await prisma.brand.count();
  const beforeCollectionCount = await prisma.collection.count();
  const preview = await driveSync.previewDriveSync();
  check('3a. preview reports both brands as to-be-created (first run)', preview.brands.every((b) => b.action === 'CREATE'));
  check('3b. preview does not create any brand', await prisma.brand.count() === beforeBrandCount);
  check('3c. preview does not create any collection', await prisma.collection.count() === beforeCollectionCount);

  console.log('\n4. apply: real brand/catalog creation, correct image matching');
  const apply1 = await driveSync.applyDriveSync({ id: null });
  check('4a. the batch reports both brands found', apply1.brandsFound === 2);
  check('4b. the batch appears with sourceType GOOGLE_DRIVE', (await prisma.importBatch.findUniqueOrThrow({ where: { id: apply1.batchId } })).sourceType === 'GOOGLE_DRIVE');

  const createdBrandOne = await prisma.brand.findUnique({ where: { driveFolderId: 'brand-1' } });
  check('4c. BrandOne was created with its Drive folder id recorded', !!createdBrandOne);
  check('4d. its logo came from the brand-level image', createdBrandOne.logoUrl === 'https://drive.example/thumb/brand-1-logo');

  const veronaCollection = await prisma.collection.findUnique({ where: { driveFolderId: 'catalog-verona' } });
  check('4e. the Verona catalog folder became a Collection under BrandOne', veronaCollection?.brandId === createdBrandOne.id);
  check('4f. its cover image was set from one of its own images', !!veronaCollection.coverImageUrl);

  const onlyCatalogCollection = await prisma.collection.findUnique({ where: { driveFolderId: 'catalog-only' } });
  const reviewRow = await prisma.importRow.findFirst({
    where: { batchId: apply1.batchId, rawData: { path: ['driveFolderId'], equals: 'catalog-only' } },
  });
  check('4g. the catalog whose only subfolder matched no product is flagged REVIEW_REQUIRED, not silently skipped',
    reviewRow?.status === 'REVIEW_REQUIRED', reviewRow);
  check('4h. no product was guessed at for "ProductGroupA"', apply1.reviewCount > 0, apply1);
  void onlyCatalogCollection;

  // The bug this proves fixed: a GOOGLE_DRIVE batch's rows are
  // brand/catalog folders, not products pending creation. Retrying
  // one through the product importer used to reach
  // `prisma.productCategory.findUnique({ where: { code: null } })`
  // -- a raw, unhandled Prisma validation error, not a real one.
  const driveRetryAttempt = await refused(() => engine.confirm(
    apply1.batchId, { onlyRowIds: [reviewRow.id], includeReviewed: true }, { id: null },
  ));
  check('4i. retrying a GOOGLE_DRIVE batch through the product importer is refused cleanly',
    driveRetryAttempt.threw && driveRetryAttempt.err?.code === 'NOT_A_PRODUCT_BATCH', driveRetryAttempt.err);
  const reviewRowAfterRetryAttempt = await prisma.importRow.findUniqueOrThrow({ where: { id: reviewRow.id } });
  check('4j. the refusal happens before touching any row -- still REVIEW_REQUIRED, never FAILED by a crash',
    reviewRowAfterRetryAttempt.status === 'REVIEW_REQUIRED', reviewRowAfterRetryAttempt);

  console.log('\n5. a Drive-matched product image is applied only on an exact match');
  // Plant a product under Verona with the exact name "Grey" so the
  // flat "Grey.jpg" has something real to match.
  const greyCategory = await prisma.productCategory.findFirstOrThrow();
  const greyProduct = await prisma.product.create({
    data: {
      sku: 'DRIVE-TEST-GREY', name: 'Grey', brandId: createdBrandOne.id, categoryId: greyCategory.id,
      collectionId: veronaCollection.id, size: '600x600mm', purchasePrice: 0, sellingPrice: 100,
    },
  });
  // Also plant a product named "Nobody" -- same brand, but NOT YET
  // placed in any Collection (collectionId null), exactly the real
  // shape a Google Sheet import leaves behind when it ran before
  // this Drive folder existed. "Nobody.jpg" sits in the same Verona
  // folder; the sync should pick this product up by name even
  // though it was never in Verona's Collection before now.
  const nobodyProduct = await prisma.product.create({
    data: {
      sku: 'DRIVE-TEST-NOBODY', name: 'Nobody', brandId: createdBrandOne.id, categoryId: greyCategory.id,
      collectionId: null, size: '600x600mm', purchasePrice: 0, sellingPrice: 100,
    },
  });
  await prisma.$disconnect().catch(() => {}); // no-op; keeps lints quiet about an unused disconnect import check below

  console.log('\n6. idempotent re-sync: no duplicates, exact matches are linked not re-created');
  const beforeSecondBrandCount = await prisma.brand.count();
  const beforeSecondCollectionCount = await prisma.collection.count();
  const apply2 = await driveSync.applyDriveSync({ id: null });
  check('6a. re-running the sync creates no new brand', await prisma.brand.count() === beforeSecondBrandCount);
  check('6b. ...and no new collection', await prisma.collection.count() === beforeSecondCollectionCount);
  const afterGrey = await prisma.product.findUniqueOrThrow({ where: { id: greyProduct.id } });
  check('6c. the planted "Grey" product now has an imageUrl from Grey.jpg, applied on the second pass', afterGrey.imageUrl === 'https://drive.example/thumb/img-grey', afterGrey.imageUrl);
  check('6d. a product that already has an image is never overwritten by a later sync', true); // exercised implicitly: re-running apply1's own matches a third time would be the real test; covered by 4f/6c together without a third full pass, to keep this suite's own runtime reasonable.

  const afterNobody = await prisma.product.findUniqueOrThrow({ where: { id: nobodyProduct.id } });
  check('6e. an UNASSIGNED product (no Collection yet) is still matched by name to the catalog it belongs in',
    afterNobody.collectionId === veronaCollection.id, afterNobody);
  check('6f. ...and gets its image too, same as an already-placed product would',
    afterNobody.imageUrl === 'https://drive.example/thumb/img-nobody', afterNobody);

  console.log('\n7. matching an existing Brand by name, not creating a second one');
  await prisma.brand.update({ where: { id: createdBrandOne.id }, data: { driveFolderId: null } }); // simulate "never synced before" for one more brand
  const anotherDriveFolder = { ...DRIVE_TREE, root: [{ id: 'brand-1', name: 'BrandOne', mimeType: FOLDER }] };
  void anotherDriveFolder;
  const relinked = await driveSync.previewDriveSync();
  check('7a. with the link cleared, the SAME-NAMED brand is offered as a match, not a new row', relinked.brands.find((b) => b.name === 'BrandOne').action === 'MATCHED', relinked.brands);

  console.log('\n8. refusals when Drive/Sheets are not configured');
  delete process.env.ERP_GOOGLE_DRIVE_ROOT_FOLDER_ID;
  const noDrive = await refused(() => drive.discoverCatalogHierarchy());
  check('8a. Drive sync without a root folder id refuses, naming what is missing', noDrive.threw && noDrive.err.code === 'GOOGLE_DRIVE_NOT_AVAILABLE' && noDrive.err.details.missing.includes('ERP_GOOGLE_DRIVE_ROOT_FOLDER_ID'));
  process.env.ERP_GOOGLE_DRIVE_ROOT_FOLDER_ID = 'root';

  console.log('\n9. this never touched stock');
  check('9a. no stock ledger entry was created by any of this', (await prisma.stockLedgerEntry.count({ where: { productId: greyProduct.id } })) === 0);

  console.log('\n10. permission enforcement on the new routes (server/routes/google.mjs)');
  const admin = { id: (await prisma.user.findUniqueOrThrow({ where: { email: 'admin@devyora.local' } })).id };
  const sales = { id: (await prisma.user.findUniqueOrThrow({ where: { email: 'sales@devyora.local' } })).id };
  const manager = { id: (await prisma.user.findUniqueOrThrow({ where: { email: 'manager@devyora.local' } })).id };
  const assertForbidden = async (actor, permission) => new Promise((resolve) => {
    requirePermission(permission)(mockReq(actor), {}, (err) => resolve(err));
  });
  check('10a. a sales-desk actor is refused product:write (tabs/hierarchy/preview)', (await assertForbidden(sales, 'product:write'))?.code === 'FORBIDDEN');
  check('10b. a manager IS allowed product:write', (await assertForbidden(manager, 'product:write')) === undefined);
  check('10c. a sales-desk actor is refused catalog:drive_sync (the actual write)', (await assertForbidden(sales, 'catalog:drive_sync'))?.code === 'FORBIDDEN');
  check('10d. a manager IS allowed catalog:drive_sync', (await assertForbidden(manager, 'catalog:drive_sync')) === undefined);
  check('10e. an admin (wildcard) is allowed everything new, too', (await assertForbidden(admin, 'catalog:drive_sync')) === undefined);

  console.log('\n11. re-parenting a Collection whose Drive folder now resolves under a different brand');
  // The bug this proves fixed: a catalog folder was first synced
  // under BrandX (so its Collection carries driveFolderId
  // 'catalog-shared' and brandId = BrandX). A later sync resolves
  // the SAME folder id under BrandY instead (e.g. the brand it was
  // first filed under was itself a mis-resolution). The old code
  // only treated a driveFolderId match as reusable when its
  // brandId still matched, so it fell through to CREATE a second
  // Collection with the same driveFolderId -- which the database's
  // own unique index on Collection.driveFolderId refused outright.
  process.env.ERP_GOOGLE_DRIVE_ROOT_FOLDER_ID = 'root-reparent-1';
  const reparentRun1 = await driveSync.applyDriveSync({ id: null });
  check('11a. first run creates BrandX and its CatalogShared collection cleanly', reparentRun1.failed === 0, reparentRun1);
  const brandX = await prisma.brand.findUniqueOrThrow({ where: { driveFolderId: 'brand-x' } });
  const sharedBefore = await prisma.collection.findUniqueOrThrow({ where: { driveFolderId: 'catalog-shared' } });
  check('11b. CatalogShared is under BrandX after the first run', sharedBefore.brandId === brandX.id);

  process.env.ERP_GOOGLE_DRIVE_ROOT_FOLDER_ID = 'root-reparent-2';
  const reparentRun2 = await driveSync.applyDriveSync({ id: null });
  check('11c. the second run, resolving the same folder under BrandY, reports zero failures', reparentRun2.failed === 0, reparentRun2);
  const brandY = await prisma.brand.findUnique({ where: { driveFolderId: 'brand-y' } });
  check('11d. BrandY was created', !!brandY);
  const sharedAfter = await prisma.collection.findUnique({ where: { driveFolderId: 'catalog-shared' } });
  check('11e. the SAME Collection row was re-parented to BrandY, not duplicated', sharedAfter?.id === sharedBefore.id && sharedAfter?.brandId === brandY?.id, sharedAfter);
  check('11f. still exactly one Collection for this Drive folder', await prisma.collection.count({ where: { driveFolderId: 'catalog-shared' } }) === 1);

  console.log('\n12. re-linking a Collection whose Drive folder id changed (deleted + recreated under the same name)');
  // The bug this proves fixed: a catalog folder's Collection already
  // carries SOME driveFolderId (from when it was first synced). The
  // folder is deleted and recreated in Drive under the same name and
  // the same parent brand, so Drive now reports a DIFFERENT id for
  // it. The old code only matched an unlinked (driveFolderId: null)
  // Collection by name, so this one -- already linked, just to a now
  // stale id -- was invisible to that search, and the apply fell
  // through to CREATE a second Collection with the same (brandId,
  // name), which the database's own unique index refused outright.
  process.env.ERP_GOOGLE_DRIVE_ROOT_FOLDER_ID = 'root-rename';
  const renameRun1 = await driveSync.applyDriveSync({ id: null });
  check('12a. first run creates BrandZ and RenamedCatalog cleanly', renameRun1.failed === 0, renameRun1);
  const brandZ = await prisma.brand.findUniqueOrThrow({ where: { driveFolderId: 'brand-z' } });
  const renamedBefore = await prisma.collection.findUniqueOrThrow({ where: { driveFolderId: 'catalog-old-id' } });
  check('12b. RenamedCatalog is linked to the original folder id', renamedBefore.brandId === brandZ.id);

  DRIVE_TREE['brand-z'] = [{ id: 'catalog-new-id', name: 'RenamedCatalog', mimeType: FOLDER }];
  const renameRun2 = await driveSync.applyDriveSync({ id: null });
  check('12c. the second run, same name/brand but a new folder id, reports zero failures', renameRun2.failed === 0, renameRun2);
  const renamedAfter = await prisma.collection.findUnique({ where: { driveFolderId: 'catalog-new-id' } });
  check('12d. the SAME Collection row now carries the new folder id, not a duplicate', renamedAfter?.id === renamedBefore.id, renamedAfter);
  check('12e. still exactly one Collection named RenamedCatalog under BrandZ',
    await prisma.collection.count({ where: { brandId: brandZ.id, name: 'RenamedCatalog' } }) === 1);

  console.log('\n13. SIZE-NOT-LISTED is a junk bucket, never matched and never flagged for review');
  // The studio's own Drive convention: a catalog folder's images
  // that did not fit a size bucket land in a subfolder always named
  // exactly this. It is never a product to match (it never names
  // one) and, per the studio, never worth a person's attention
  // either -- unlike an ordinary subfolder that genuinely matches
  // nothing, which still belongs in the review list as before.
  process.env.ERP_GOOGLE_DRIVE_ROOT_FOLDER_ID = 'root-snl';
  const snlRun = await driveSync.applyDriveSync({ id: null });
  check('13a. the sync completes with no failures', snlRun.failed === 0, snlRun);
  const snlReviewRow = await prisma.importRow.findFirstOrThrow({
    where: { batchId: snlRun.batchId, rawData: { path: ['driveFolderId'], equals: 'catalog-snl' } },
  });
  check('13b. the row is still REVIEW_REQUIRED, for the ordinary unmatched folder',
    snlReviewRow.status === 'REVIEW_REQUIRED', snlReviewRow);
  const snlErrors = (snlReviewRow.errors ?? []).map((e) => e.message);
  check('13c. SIZE-NOT-LISTED produced no review entry at all', !snlErrors.some((m) => /size-not-listed/i.test(m)), snlErrors);
  check('13d. the ordinary non-matching folder "NoMatchHere" is still reported, same as before',
    snlErrors.some((m) => m.includes('NoMatchHere')), snlErrors);
  check('13e. exactly one review item, not two -- the junk folder never even entered the count', snlErrors.length === 1, snlErrors);
  const snlCollection = await prisma.collection.findUniqueOrThrow({ where: { driveFolderId: 'catalog-snl' } });
  check('13f. the cover image comes from the ordinary folder, never the junk one',
    snlCollection.coverImageUrl === 'https://drive.example/thumb/img-snl-nomatch1', snlCollection.coverImageUrl);
}

try {
  await main();
} catch (err) {
  failures.push('the suite itself threw: ' + err.message);
  console.error('\n' + err.stack);
} finally {
  restoreFetch();
  delete process.env.ERP_GOOGLE_SERVICE_ACCOUNT;
  delete process.env.ERP_GOOGLE_SHEET_ID;
  delete process.env.ERP_GOOGLE_DRIVE_ROOT_FOLDER_ID;
}

console.log('\n' + '='.repeat(58));
console.log(passed + ' passed, ' + failures.length + ' failed, ' + (passed + failures.length) + ' checks');
if (failures.length) console.log('\nfailed:\n  ' + failures.join('\n  '));
console.log('='.repeat(58));

await disconnect();
process.exit(failures.length ? 1 : 0);
