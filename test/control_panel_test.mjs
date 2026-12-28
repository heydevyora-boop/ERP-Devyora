import { useTestDatabase, resetTestDatabase, migrate, seed } from './helpers/testdb.mjs';

/* ============================================================
   THE CONTROL PANEL — DELETE (TO THE BIN) AND RESTORE
   ============================================================
   server/routes/controlPanel.mjs, plus the new archive()/restore()/
   archiveAll() on productHead.service.mjs and archiveAllProducts()
   on product.service.mjs. The one rule this suite exists to prove:
   nothing here ever runs a real SQL DELETE -- "delete" always means
   archivedAt gets set, which is exactly what already hides a row
   from every default list and from outbox.service.mjs's eligible-
   product queries. Deleting a catalog must cascade to its own
   products; restoring a catalog must NOT silently un-delete
   products that may have been archived for an unrelated reason.

   Run:  node test/control_panel_test.mjs
   ============================================================ */

const DB = 'devyora_erp_control_panel_test';

useTestDatabase(DB);
resetTestDatabase(DB);
migrate();
seed();

const { prisma, disconnect } = await import('../db/client.mjs');
const products = await import('../server/services/product.service.mjs');
const heads = await import('../server/services/productHead.service.mjs');
const brands = await import('../server/services/brand.service.mjs');
const outbox = await import('../server/services/outbox.service.mjs');
const findReplace = await import('../server/services/findReplace.service.mjs');

let passed = 0;
const failures = [];
function check(label, ok, extra) {
  if (ok) { passed += 1; console.log('  PASS  ' + label); return; }
  failures.push(label);
  console.log('  FAIL  ' + label + (extra === undefined ? '' : '  ' + JSON.stringify(extra).slice(0, 300)));
}

async function main() {
  const admin = { id: (await prisma.user.findUniqueOrThrow({ where: { email: 'admin@devyora.local' } })).id };

  console.log('\n1. deleting a single product');
  const someCollection = await prisma.collection.findFirstOrThrow({ include: { products: true } });
  const [p1] = someCollection.products;

  await products.archive(p1.id, admin, 'Control Panel test');
  const listDefault1 = await products.list({ pageSize: 500 });
  check('1a. the deleted product no longer appears in the default list', !listDefault1.rows.some((r) => r.id === p1.id));
  const listBin1 = await products.list({ archivedOnly: true, pageSize: 500 });
  check('1b. ...but it does appear in the Bin (archivedOnly)', listBin1.rows.some((r) => r.id === p1.id));

  console.log('\n2. deleting a whole catalog cascades to its own products');
  const target = await prisma.collection.findFirstOrThrow({
    where: { id: { not: someCollection.id } },
    include: { products: { where: { archivedAt: null } } },
  });
  const activeBefore = target.products.length;
  const result = await heads.archive(target.id, admin, 'Control Panel test');
  check('2a. reports archiving every product that was still active under it', result.productsArchived === activeBefore, result);

  const catalogAfter = await prisma.collection.findUniqueOrThrow({ where: { id: target.id } });
  check('2b. the catalog itself is archived', catalogAfter.archivedAt !== null);
  const stillActiveUnderIt = await prisma.product.count({ where: { collectionId: target.id, archivedAt: null } });
  check('2c. none of its own products are still active', stillActiveUnderIt === 0);

  const headsDefault = await heads.list({ pageSize: 500 });
  check('2d. the deleted catalog no longer appears in the default Catalogue Structure list', !headsDefault.rows.some((r) => r.id === target.id));
  const headsBin = await heads.list({ archivedOnly: true, pageSize: 500 });
  check('2e. ...but it does appear in the Bin', headsBin.rows.some((r) => r.id === target.id));

  const activeCollectionsForBrand = await prisma.collection.count({ where: { brandId: target.brandId, archivedAt: null } });
  const brandAfterDelete = await brands.get(target.brandId);
  check('2f. a deleted catalog also stops counting toward its brand\'s own catalog count in Catalogue Structure',
    brandAfterDelete.productHeadCount === activeCollectionsForBrand,
    { productHeadCount: brandAfterDelete.productHeadCount, actualActiveCollections: activeCollectionsForBrand });

  console.log('\n3. restoring a catalog restores only the catalog row, not its products');
  await heads.restore(target.id, admin);
  const catalogRestored = await prisma.collection.findUniqueOrThrow({ where: { id: target.id } });
  check('3a. the catalog is no longer archived', catalogRestored.archivedAt === null);
  const stillArchivedProducts = await prisma.product.count({ where: { collectionId: target.id, archivedAt: { not: null } } });
  check('3b. its products were archived by the delete and stay archived until restored on their own', stillArchivedProducts === activeBefore);

  console.log('\n4. deleted data is never eligible for a future CRM push');
  const fullSync = await outbox.queueInitialFullSync(admin);
  const pushedIds = (await prisma.integrationEvent.findMany({
    where: { eventType: 'product.initial_sync' },
    select: { entityId: true },
  })).map((e) => e.entityId);
  check('4a. the product deleted in step 1 was never queued', !pushedIds.includes(p1.id), fullSync.queued);
  check('4b. a product whose catalog was deleted (now restored, product still archived) was never queued either',
    !pushedIds.includes(target.products[0]?.id));

  console.log('\n5. permanently deleting from the Bin -- a real SQL delete, refused where it would orphan something');

  // Neither a product nor a catalog can be permanently deleted
  // before it has been archived -- "delete" (to the Bin) always
  // comes first.
  const notYetArchived = await prisma.product.findFirstOrThrow({ where: { archivedAt: null } });
  let refusedNotArchived = null;
  try { await products.deletePermanently(notYetArchived.id, admin); } catch (err) { refusedNotArchived = err; }
  check('5a. refuses to permanently delete a product that is not already in the Bin', refusedNotArchived?.status === 409);

  // A product with real history (the seed's own opening stock
  // movements) cannot be permanently deleted -- the database
  // itself refuses, and the row is left exactly as it was.
  const withHistory = await prisma.product.findUniqueOrThrow({ where: { sku: 'DV-1001' } });
  if (!withHistory.archivedAt) await products.archive(withHistory.id, admin, 'test setup');
  let blockedErr = null;
  try { await products.deletePermanently(withHistory.id, admin); } catch (err) { blockedErr = err; }
  check('5b. a product with stock history refuses a real delete', blockedErr !== null && blockedErr.status === 409, blockedErr?.message);
  const stillThere = await prisma.product.findUnique({ where: { id: withHistory.id } });
  check('5c. ...and the row is untouched -- still safely archived, not deleted', stillThere !== null && stillThere.archivedAt !== null);

  // A brand-new product with no history at all CAN be permanently
  // deleted, once it is archived.
  const homeCollection = await prisma.collection.findFirstOrThrow({ where: { archivedAt: null } });
  const anyCategory = await prisma.productCategory.findFirstOrThrow();
  const freshProduct = await products.create({
    name: 'Control Panel permanent-delete fixture', brandId: homeCollection.brandId, headId: homeCollection.id,
    categoryId: anyCategory.id,
    size: '300x300mm', finish: 'Matte', thicknessMm: 8, colour: 'Test', purchasePrice: 50, sellingPrice: 70,
  }, admin);
  await products.archive(freshProduct.id, admin, 'test setup');
  const deleted = await products.deletePermanently(freshProduct.id, admin);
  check('5d. a history-free product is permanently deleted', deleted.id === freshProduct.id);
  const reallyGone = await prisma.product.findUnique({ where: { id: freshProduct.id } });
  check('5e. ...and the row is actually gone from the database, not just archived', reallyGone === null);

  // A catalog cannot be permanently deleted while any product (or
  // product line) still points to it -- its own products must be
  // permanently deleted first. Using withHistory's own catalog
  // means this one can never be fully cleared (its product never
  // can be, deliberately), which section 6 below relies on too.
  const catalogWithProducts = await prisma.collection.findUniqueOrThrow({ where: { id: withHistory.collectionId } });
  await heads.archive(catalogWithProducts.id, admin, 'test setup');
  let blockedCatalog = null;
  try { await heads.deletePermanently(catalogWithProducts.id, admin); } catch (err) { blockedCatalog = err; }
  check('5f. a catalog still carrying products refuses a real delete', blockedCatalog !== null && blockedCatalog.status === 409, blockedCatalog?.message);
  const catalogStillThere = await prisma.collection.findUnique({ where: { id: catalogWithProducts.id } });
  check('5g. ...and the catalog row is untouched -- still safely archived', catalogStillThere !== null && catalogStillThere.archivedAt !== null);

  // An empty catalog (no products, no product lines) CAN be
  // permanently deleted, once it is archived.
  const emptyCollection = await heads.create({ name: 'Empty for permanent delete', brandId: homeCollection.brandId, confirmDistinct: true }, admin);
  await heads.archive(emptyCollection.id, admin, 'test setup');
  const deletedCatalog = await heads.deletePermanently(emptyCollection.id, admin);
  check('5h. an empty, archived catalog is permanently deleted', deletedCatalog.id === emptyCollection.id);
  const catalogReallyGone = await prisma.collection.findUnique({ where: { id: emptyCollection.id } });
  check('5i. ...and the row is actually gone from the database', catalogReallyGone === null);

  console.log('\n6. bulk permanently deleting everything in the Bin, per module');

  // A clean catalog holding a clean product -- a cascade case:
  // bulk-deleting the catalog must take its own product with it,
  // since that product is also in the Bin.
  const bulkCollection = await heads.create({ name: 'Bulk permanent delete fixture', brandId: homeCollection.brandId, confirmDistinct: true }, admin);
  const bulkProduct = await products.create({
    name: 'Bulk permanent delete fixture product', brandId: homeCollection.brandId, headId: bulkCollection.id, categoryId: anyCategory.id,
    size: '300x300mm', finish: 'Matte', thicknessMm: 8, colour: 'Test', purchasePrice: 50, sellingPrice: 70,
  }, admin);
  await heads.archive(bulkCollection.id, admin, 'test setup');
  check('6a. archiving the fixture catalog cascaded to archive its own product too',
    (await prisma.product.findUniqueOrThrow({ where: { id: bulkProduct.id } })).archivedAt !== null);

  const bulkProductsResult = await products.deleteAllPermanently(admin);
  check('6b. the history-free fixture product is permanently deleted in bulk', !(await prisma.product.findUnique({ where: { id: bulkProduct.id } })));
  check('6c. the product with real stock history is reported as blocked, not deleted',
    bulkProductsResult.blocked.some((b) => b.id === withHistory.id), bulkProductsResult.blocked);
  const historyStillThere = await prisma.product.findUnique({ where: { id: withHistory.id } });
  check('6d. ...and it is still safely in the Bin, untouched', historyStillThere !== null && historyStillThere.archivedAt !== null);

  const rerunProducts = await products.deleteAllPermanently(admin);
  check('6e. running the bulk product delete again is safe -- nothing new to delete', rerunProducts.deleted === 0, rerunProducts);

  const bulkCollectionsResult = await heads.deleteAllPermanently(admin);
  check('6f. the fixture catalog (now empty, after its own product went in 6b) is permanently deleted',
    !(await prisma.collection.findUnique({ where: { id: bulkCollection.id } })));
  check('6g. a catalog still carrying a product with real history is reported as blocked, not deleted',
    bulkCollectionsResult.blocked.some((b) => b.id === catalogWithProducts.id), bulkCollectionsResult.blocked);
  const catalogStillThereAfterBulk = await prisma.collection.findUnique({ where: { id: catalogWithProducts.id } });
  check('6h. ...and it is still safely in the Bin, untouched', catalogStillThereAfterBulk !== null && catalogStillThereAfterBulk.archivedAt !== null);

  console.log('\n7. delete-all for Product Master');
  const beforeAllProducts = await prisma.product.count({ where: { archivedAt: null } });
  const allProductsResult = await products.archiveAllProducts(admin);
  check('7a. reports archiving exactly the products that were still active', allProductsResult.productsArchived === beforeAllProducts, allProductsResult);
  const stillActiveProducts = await prisma.product.count({ where: { archivedAt: null } });
  check('7b. nothing active is left in Product Master', stillActiveProducts === 0);
  const rerun = await products.archiveAllProducts(admin);
  check('7c. running it again is safe -- nothing left to archive', rerun.productsArchived === 0, rerun);

  console.log('\n8. delete-all for Catalogue Structure');
  const beforeAllCollections = await prisma.collection.count({ where: { archivedAt: null } });
  const allCollectionsResult = await heads.archiveAll(admin);
  check('8a. reports archiving exactly the catalogs that were still active', allCollectionsResult.catalogsArchived === beforeAllCollections, allCollectionsResult);
  const stillActiveCollections = await prisma.collection.count({ where: { archivedAt: null } });
  check('8b. nothing active is left in Catalogue Structure', stillActiveCollections === 0);
  const rerunCollections = await heads.archiveAll(admin);
  check('8c. running it again is safe -- nothing left to archive', rerunCollections.catalogsArchived === 0, rerunCollections);

  console.log('\n9. a Bin holding more than one chunk');
  /* THE BUG THIS SECTION EXISTS FOR.
     Emptying the Bin used to hand every row to ONE interactive
     transaction, and Prisma allows such a transaction five seconds
     unless told otherwise. Thousands of rows, each checked against
     the fourteen relations the database refuses to orphan, runs
     past that from a hosted app talking to a hosted database --
     and Prisma then abandons the transaction (P2028) having
     deleted nothing. Emptying a full Bin was a long wait that
     ended in a server error and removed not one row. No single
     transaction may be handed more than a chunk. */
  const CHUNK = 500;
  const PLANTED = 1250; // two full chunks and part of a third
  const chunkBrand = await prisma.brand.create({ data: { name: 'Chunk Brand', code: 'CHNKB' } });
  const chunkCategory = await prisma.productCategory.findFirstOrThrow();
  await prisma.product.createMany({
    data: Array.from({ length: PLANTED }, (_, i) => ({
      sku: 'CHUNKED-' + i, name: 'Chunked ' + i,
      brandId: chunkBrand.id, categoryId: chunkCategory.id,
      size: '600x600mm', purchasePrice: 0, sellingPrice: 100,
      archivedAt: new Date(), archivedById: admin.id,
    })),
  });

  const auditsBefore = await prisma.auditLog.count({ where: { entityType: 'Product', action: 'DELETE' } });
  const chunkResult = await products.deleteAllPermanently(admin);
  check('9a. every row of a Bin bigger than one chunk really is gone',
    (await prisma.product.count({ where: { sku: { startsWith: 'CHUNKED-' } } })) === 0);
  check('9b. ...and the count it reports covers all of them', chunkResult.deleted >= PLANTED, chunkResult.deleted);

  const newAudits = await prisma.auditLog.findMany({
    where: { entityType: 'Product', action: 'DELETE' },
    orderBy: { createdAt: 'desc' },
    take: await prisma.auditLog.count({ where: { entityType: 'Product', action: 'DELETE' } }) - auditsBefore,
    select: { summary: true },
  });
  const perTransaction = newAudits.map((row) => Number(/(\d+) product/.exec(row.summary ?? '')?.[1] ?? 0));
  check('9c. it took more than one transaction, so nothing was deleted in a single unbounded one',
    perTransaction.length >= Math.ceil(PLANTED / CHUNK), perTransaction);
  check('9d. and no one transaction was handed more than a chunk',
    perTransaction.length > 0 && perTransaction.every((n) => n > 0 && n <= CHUNK), perTransaction);

  console.log('\n10. emptying the whole catalogue');
  /* WHY THIS EXISTS.
     The Bin cleared products and catalogs; nothing cleared brands
     or product lines at all. So after emptying the Bin the company
     list still stood there in full -- every brand the sheet and
     Drive had ever named, plus the sample brands a new install
     plants -- and re-importing on top of that is where duplicates
     came from. */
  const wipeBrand = await prisma.brand.create({ data: { name: 'Wipe Brand', code: 'WIPEB' } });
  const wipeCategory = await prisma.productCategory.findFirstOrThrow();
  const wipeCollection = await prisma.collection.create({
    data: { brandId: wipeBrand.id, code: 'WIPEC', name: 'Wipe Catalog' },
  });
  const wipeLine = await prisma.productLine.create({
    data: { brandId: wipeBrand.id, collectionId: wipeCollection.id, code: 'WIPEL', name: 'Wipe Line' },
  });
  await prisma.product.create({
    data: {
      sku: 'WIPE-ACTIVE-01', name: 'Still active', brandId: wipeBrand.id, categoryId: wipeCategory.id,
      collectionId: wipeCollection.id, productLineId: wipeLine.id,
      size: '600x600mm', purchasePrice: 0, sellingPrice: 100,
    },
  });

  const brandsBefore = await prisma.brand.count();
  check('10a. there are brands to clear in the first place', brandsBefore > 0, brandsBefore);

  const wipe = await brands.wipeCatalogue(admin);

  check('10b. the brand that was never archived is gone all the same',
    !(await prisma.brand.findUnique({ where: { id: wipeBrand.id } })));
  check('10c. its catalog is gone', !(await prisma.collection.findUnique({ where: { id: wipeCollection.id } })));
  check('10d. its product line is gone', !(await prisma.productLine.findUnique({ where: { id: wipeLine.id } })));
  check('10e. its still-active product is gone',
    !(await prisma.product.findUnique({ where: { sku: 'WIPE-ACTIVE-01' } })));

  /* The one thing that must NOT go: a product the database refuses
     to orphan, and the brand still holding it. */
  const keptProducts = await prisma.product.findMany({ select: { id: true, sku: true } });
  check('10f. a product with real stock history survives, as the database insists',
    keptProducts.some((p) => p.id === withHistory.id), keptProducts.map((p) => p.sku));
  check('10g. ...and its own brand survives with it, not orphaned',
    (await prisma.brand.count({ where: { products: { some: {} } } })) > 0);
  check('10h. everything else is gone -- the catalogue is as empty as the blockers allow',
    (await prisma.collection.count({ where: { products: { none: {} }, productLines: { none: {} } } })) === 0);
  check('10i. the result says what it kept and why', wipe.kept.products === keptProducts.length, wipe);

  check('10j. running it again is safe -- nothing new to remove',
    (await brands.wipeCatalogue(admin)).brands === 0);

  /* ----------------------------------------------------------
     11. A PRODUCT THAT CAME FROM AN IMPORT CAN STILL BE DELETED
     ----------------------------------------------------------
     Every check above this one plants products with
     createMany(), which is not how a single product in the real
     catalogue got there: they came from Google Sheets and Drive,
     through the import engine, and the engine writes an ImportRow
     pointing back at each product it made. Both of ImportRow's
     product columns are onDelete: Restrict, so Postgres refuses
     the DELETE with P2003 -- and because the fixtures here never
     had an ImportRow, every test passed while emptying the real
     Bin returned a 500.

     So this section plants a product the way an import does, and
     deletes it. An import row is a record of a SPREADSHEET, so it
     must survive the product it once made, holding on to
     everything the sheet said and nothing that no longer exists.
     ---------------------------------------------------------- */
  const importedBrand = await prisma.brand.create({ data: { name: 'Imported Brand', code: 'IMPB' } });
  const category = await prisma.productCategory.findFirstOrThrow();
  const makeImported = async (sku) => prisma.product.create({
    data: {
      sku, name: sku, brandId: importedBrand.id, categoryId: category.id,
      size: '600x600mm', purchasePrice: 0, sellingPrice: 100,
      archivedAt: new Date(), archivedById: admin.id,
    },
  });
  const created = await makeImported('IMP-CREATED-01');
  const matched = await makeImported('IMP-MATCHED-01');

  const batch = await prisma.importBatch.create({
    data: { batchNo: 'IMP-TEST-1', sourceType: 'GOOGLE_SHEETS', sourceRef: 'unified-product-master' },
  });
  /* status IMPORTED, exactly as the engine writes it (engine.mjs
     sets status IMPORTED + createdProductId and nothing else).
     This is the whole point of the fixture: the check constraint
     import_row_imported_has_a_product only bites on IMPORTED, so
     a row left at the default PENDING would let a broken fix
     through. */
  const rowFor = async (n, data) => prisma.importRow.create({
    data: {
      batchId: batch.id, sourceRowNumber: n, fingerprint: 'fp-' + n, rawData: { sku: 'x' },
      status: 'IMPORTED', classification: 'NEW_RECORD', ...data,
    },
  });
  const createdRow = await rowFor(1, { createdProductId: created.id });
  // A row that only RECOGNISED a product is never IMPORTED -- the
  // engine writes SKIPPED_DUPLICATE for it, which is also what
  // keeps it the right side of the check constraint.
  const matchedRow = await rowFor(2, {
    matchedProductId: matched.id, status: 'SKIPPED_DUPLICATE', classification: 'EXACT_DUPLICATE',
  });

  const importedResult = await products.deleteAllPermanently(admin);
  const goneNow = async (id) => (await prisma.product.findUnique({ where: { id } })) === null;

  check('11a. a product an import CREATED is permanently deleted, not refused with P2003',
    await goneNow(created.id), importedResult);
  check('11b. a product an import MATCHED is permanently deleted too',
    await goneNow(matched.id), importedResult);
  check('11c. neither is reported as blocked -- an import row is not a reason to refuse',
    !importedResult.blocked.some((b) => b.id === created.id || b.id === matched.id),
    importedResult.blocked);

  const createdAfter = await prisma.importRow.findUnique({ where: { id: createdRow.id } });
  const matchedAfter = await prisma.importRow.findUnique({ where: { id: matchedRow.id } });
  check('11d. the row that CREATED the product goes with it -- its whole subject is gone',
    createdAfter === null, createdAfter);
  check('11e. the row that only MATCHED a product stays on record',
    matchedAfter !== null);
  check('11f. ...having simply let go of the product that no longer exists',
    matchedAfter.matchedProductId === null, matchedAfter.matchedProductId);
  check('11g. what the sheet said is untouched -- the surviving row still knows where it came from',
    matchedAfter.batchId === batch.id && matchedAfter.sourceRowNumber === 2
    && JSON.stringify(matchedAfter.rawData) === JSON.stringify({ sku: 'x' }),
    matchedAfter);
  check('11h. no IMPORTED row is left naming nothing -- the check constraint still holds',
    (await prisma.importRow.count({
      where: { status: 'IMPORTED', createdProductId: null, createdBrandId: null, createdHeadId: null },
    })) === 0);

  /* The single-row "Delete permanently" button goes through a
     different function, and used to refuse the same way. */
  const single = await makeImported('IMP-SINGLE-01');
  await rowFor(3, { createdProductId: single.id });
  await products.deletePermanently(single.id, admin);
  check('11i. the single-product Delete permanently button works on an imported product too',
    await goneNow(single.id));

  /* And real business history must STILL refuse, import or not --
     releasing an import link is not a licence to orphan a ledger. */
  const withStock = await makeImported('IMP-STOCK-01');
  await rowFor(4, { createdProductId: withStock.id });
  await prisma.inventoryBalance.create({
    data: { productId: withStock.id, warehouseId: (await prisma.warehouse.findFirstOrThrow()).id },
  });
  const stockResult = await products.deleteAllPermanently(admin);
  check('11j. a product with real stock is still refused, even though an import made it',
    !(await goneNow(withStock.id)) && stockResult.blocked.some((b) => b.id === withStock.id),
    stockResult.blocked);

  /* ----------------------------------------------------------
     12. FIND AND REPLACE ACROSS PRODUCT MASTER
     ----------------------------------------------------------
     One correction applied everywhere it is wrong -- a brand
     typed three ways, a finish misspelled on hundreds of rows.
     Preview must write nothing and must describe exactly what
     apply then does.
     ---------------------------------------------------------- */
  const frCategory = await prisma.productCategory.findFirstOrThrow();
  const frBrand = await prisma.brand.create({ data: { name: 'Seron', code: 'SRN1' } });
  const frTypo = await prisma.brand.create({ data: { name: 'Seron Ceramicss', code: 'SRN2' } });
  const frTarget = await prisma.brand.create({ data: { name: 'Adicon', code: 'ADC1' } });

  const makeFR = async (sku, data) => prisma.product.create({
    data: {
      sku, name: sku, brandId: frBrand.id, categoryId: frCategory.id,
      size: '600X1200mm', purchasePrice: 0, sellingPrice: 100, ...data,
    },
  });
  const a = await makeFR('FR-001', { name: 'Seron Carvng Grey', finish: 'Carvng' });
  const b = await makeFR('FR-002', { name: 'seron Carvng White', finish: 'carvng' });
  const c = await makeFR('FR-003', { name: 'Nothing To Do', finish: 'Matte' });
  const archived = await makeFR('FR-ARCHIVED', {
    name: 'Seron Carvng Archived', finish: 'Carvng',
    archivedAt: new Date(), archivedById: admin.id,
  });

  const peek = async (id) => prisma.product.findUniqueOrThrow({ where: { id } });

  const previewFinish = await findReplace.preview({ field: 'finish', find: 'Carvng', replace: 'Carving' });
  check('12a. preview matches both spellings, ignoring case',
    previewFinish.matched === 2, previewFinish);
  check('12b. ...and shows exactly what each value would become',
    previewFinish.changes.every((ch) => ch.after === 'Carving'), previewFinish.changes);
  check('12c. preview writes nothing at all',
    (await peek(a.id)).finish === 'Carvng');

  const appliedFinish = await findReplace.apply({ field: 'finish', find: 'Carvng', replace: 'Carving' }, admin);
  check('12d. apply changes exactly what the preview described',
    appliedFinish.updated === 2
    && (await peek(a.id)).finish === 'Carving' && (await peek(b.id)).finish === 'Carving',
    appliedFinish);
  check('12e. a product that never matched is left alone',
    (await peek(c.id)).finish === 'Matte');
  check('12f. the Bin is not touched -- an archived product keeps its old value',
    (await peek(archived.id)).finish === 'Carvng');

  await findReplace.apply({ field: 'name', find: 'Seron', replace: 'SERON' }, admin);
  check('12g. contains rewrites only the matched part, leaving the rest of the value',
    (await peek(a.id)).name === 'SERON Carvng Grey' && (await peek(b.id)).name === 'SERON Carvng White',
    [(await peek(a.id)).name, (await peek(b.id)).name]);

  await findReplace.apply({ field: 'size', find: '600X1200mm', replace: '600x1200mm', mode: 'exact' }, admin);
  check('12h. exact replaces the whole value, and only when the whole value matched',
    (await peek(a.id)).size === '600x1200mm');

  const exactMiss = await findReplace.preview({ field: 'name', find: 'SERON', replace: 'X', mode: 'exact' });
  check('12i. exact does not match a value that merely contains the text',
    exactMiss.matched === 0, exactMiss);

  /* SKU is unique: a replace that would collide is reported, not
     left for the database to refuse halfway through. */
  const collidePreview = await findReplace.preview({ field: 'sku', find: 'FR-002', replace: 'FR-001' });
  check('12j. a SKU change that would collide with an existing product is blocked, not applied',
    collidePreview.matched === 0 && collidePreview.blocked.length === 1
    && collidePreview.blocked[0].reason.includes('already uses the SKU'),
    collidePreview);
  await findReplace.apply({ field: 'sku', find: 'FR-002', replace: 'FR-001' }, admin);
  check('12k. ...and applying it really does leave the SKU alone',
    (await peek(b.id)).sku === 'FR-002');

  await findReplace.apply({ field: 'sku', find: 'FR-00', replace: 'SKU-' }, admin);
  check('12l. a SKU replace that collides with nothing goes through',
    (await peek(a.id)).sku === 'SKU-1' && (await peek(b.id)).sku === 'SKU-2');

  /* Brand is a row, not a column. A name nothing else answers to
     is a rename; a name another brand already has is the same
     company typed twice, so the products move to it. */
  const renamePreview = await findReplace.preview({ field: 'brand', find: 'Ceramicss', replace: 'Ceramics' });
  check('12m. a brand whose new name is free is reported as a rename',
    renamePreview.changes.some((ch) => ch.action === 'RENAME' && ch.after === 'Seron Ceramics'),
    renamePreview.changes);
  await findReplace.apply({ field: 'brand', find: 'Ceramicss', replace: 'Ceramics' }, admin);
  check('12n. ...and the brand really is renamed, keeping its own row',
    (await prisma.brand.findUniqueOrThrow({ where: { id: frTypo.id } })).name === 'Seron Ceramics');

  const mergePreview = await findReplace.preview({ field: 'brand', find: 'Seron', replace: 'Adicon', mode: 'exact' });
  check('12o. a brand whose new name another brand already has is reported as a merge',
    mergePreview.changes.some((ch) => ch.action === 'MERGE' && ch.mergeIntoId === frTarget.id),
    mergePreview.changes);

  const mergeResult = await findReplace.apply({ field: 'brand', find: 'Seron', replace: 'Adicon', mode: 'exact' }, admin);
  check('12p. the products move to the brand that already had that name',
    (await peek(a.id)).brandId === frTarget.id && (await peek(b.id)).brandId === frTarget.id,
    mergeResult);
  check('12q. the emptied brand is left standing, not deleted behind the person\'s back',
    (await prisma.brand.findUnique({ where: { id: frBrand.id } })) !== null);
  check('12r. an archived product is not dragged along by a brand merge',
    (await peek(archived.id)).brandId === frBrand.id);

  const scoped = await findReplace.preview({
    field: 'finish', find: 'Carving', replace: 'Polished', productIds: [a.id],
  });
  check('12s. a hand-picked set of products limits what matches',
    scoped.matched === 1 && scoped.changes[0].id === a.id, scoped);

  let rejected = null;
  try {
    await findReplace.preview({ field: 'imageUrl', find: 'x', replace: 'y' });
  } catch (err) { rejected = err; }
  check('12t. a field this must never rewrite is refused by name',
    rejected?.code === 'FIELD_NOT_REPLACEABLE', rejected?.message);

  let emptyFind = null;
  try {
    await findReplace.preview({ field: 'name', find: '   ', replace: 'y' });
  } catch (err) { emptyFind = err; }
  check('12u. searching for nothing is refused rather than rewriting everything',
    emptyFind?.code === 'FIND_REQUIRED', emptyFind?.message);

  /* The column path writes through raw SQL for speed, which means
     Prisma's own @updatedAt and the actor stamp do NOT come for
     free -- the statement has to set them itself. Pinned here so a
     later rewrite cannot quietly drop them. */
  const beforeStamp = await peek(a.id);
  await new Promise((resolve) => { setTimeout(resolve, 10); });
  await findReplace.apply({ field: 'colour', find: '', replace: '', mode: 'exact' }, admin).catch(() => {});
  await prisma.product.update({ where: { id: a.id }, data: { colour: 'Beige' } });
  const stampReset = await peek(a.id);
  await new Promise((resolve) => { setTimeout(resolve, 10); });
  await findReplace.apply({ field: 'colour', find: 'Beige', replace: 'Cream' }, admin);
  const afterStamp = await peek(a.id);
  check('12v. a raw-SQL replace still moves updatedAt, as any other edit would',
    afterStamp.updatedAt > stampReset.updatedAt,
    [stampReset.updatedAt, afterStamp.updatedAt]);
  check('12w. ...and still records who made the change',
    afterStamp.updatedById === admin.id, afterStamp.updatedById);
  check('12x. ...and really wrote the new value',
    afterStamp.colour === 'Cream' && beforeStamp.id === afterStamp.id);

  /* The single-product edit route refuses a SKU change outright,
     because stock movements and order lines quote the code. That
     reason does not disappear here, so a product carrying real
     history must keep its SKU even in a bulk replace -- while one
     freshly imported with the code typed wrong can still be
     corrected. Both halves checked, on the same replace. */
  const frWithHistory = await makeFR('HIST-001', { name: 'Has history' });
  const noHistory = await makeFR('HIST-002', { name: 'No history' });
  const frWarehouse = await prisma.warehouse.findFirstOrThrow();
  await prisma.inventoryBalance.create({
    data: { productId: frWithHistory.id, warehouseId: frWarehouse.id },
  });

  const histPreview = await findReplace.preview({ field: 'sku', find: 'HIST-', replace: 'CODE-' });
  check('12y. a SKU whose product carries stock is blocked, with the reason named',
    histPreview.blocked.some((bl) => bl.id === frWithHistory.id && bl.reason.includes('inventory balances')),
    histPreview.blocked);
  check('12z. ...while one with no history is still free to be corrected',
    histPreview.changes.some((ch) => ch.id === noHistory.id && ch.after === 'CODE-002'),
    histPreview.changes);

  await findReplace.apply({ field: 'sku', find: 'HIST-', replace: 'CODE-' }, admin);
  check('12aa. and applying it really does leave the quoted SKU alone',
    (await peek(frWithHistory.id)).sku === 'HIST-001' && (await peek(noHistory.id)).sku === 'CODE-002',
    [(await peek(frWithHistory.id)).sku, (await peek(noHistory.id)).sku]);

  /* ----------------------------------------------------------
     13. MOVING A PRODUCT TO ANOTHER BRAND
     ----------------------------------------------------------
     brandId was accepted by the update route, used to validate
     the patch, and then never written -- so the caller was told
     "Updated successfully" and the brand did not move. Pinned
     here because a silent no-op is worse than a refusal.
     ---------------------------------------------------------- */
  const moveFrom = await prisma.brand.create({ data: { name: 'Move From', code: 'MVF' } });
  const moveTo = await prisma.brand.create({ data: { name: 'Move To', code: 'MVT' } });
  const oldCatalog = await prisma.collection.create({
    data: { brandId: moveFrom.id, name: 'Old Catalog', code: 'OLDC' },
  });
  const mover = await prisma.product.create({
    data: {
      sku: 'MOVE-001', name: 'Mover', brandId: moveFrom.id, categoryId: frCategory.id,
      collectionId: oldCatalog.id, size: '600x600mm', purchasePrice: 0, sellingPrice: 10,
      thicknessMm: 9, finish: 'Matte', colour: 'Grey',
    },
  });

  await products.update(mover.id, { brandId: moveTo.id }, admin);
  const moved = await peek(mover.id);
  check('13a. a product really does move to the brand it was given',
    moved.brandId === moveTo.id, moved.brandId);
  check('13b. ...and does not keep a catalog belonging to the brand it left',
    moved.collectionId === null, moved.collectionId);

  const stayer = await prisma.product.create({
    data: {
      sku: 'MOVE-002', name: 'Stayer', brandId: moveFrom.id, categoryId: frCategory.id,
      collectionId: oldCatalog.id, size: '600x600mm', purchasePrice: 0, sellingPrice: 10,
      thicknessMm: 9, finish: 'Matte', colour: 'Grey',
    },
  });
  await products.update(stayer.id, { name: 'Renamed only' }, admin);
  check('13c. an edit that does not touch the brand leaves the catalog where it was',
    (await peek(stayer.id)).collectionId === oldCatalog.id);

  let badBrand = null;
  try {
    await products.update(stayer.id, { brandId: '00000000-0000-0000-0000-000000000000' }, admin);
  } catch (err) { badBrand = err; }
  check('13d. a brand that does not exist is refused by name, not left to the database',
    badBrand !== null && JSON.stringify(badBrand.details ?? badBrand.message).includes('brandId'),
    badBrand?.message);

  /* ── 14. THE APPROVED PRODUCT CODE ─────────────────────────
     BRAND2-PRODUCT3-COLLECTION2-SIZE-FINISH-COLOUR, e.g.
     SE-ORA-UN-1200X1800-MAT-CRM. The nine cases the brief asks
     for, in its own order.
     ---------------------------------------------------------- */
  const sku = await import('../server/services/sku.mjs');
  const productCode = await import('../server/services/productCode.service.mjs');

  const seron = await prisma.brand.create({ data: { name: 'Seron Format', code: 'SRNFMT' } });
  const universal = await prisma.collection.create({
    data: { brandId: seron.id, name: 'Universal Collection', code: 'UNIV2' },
  });

  const fullSpec = {
    brandName: 'Seron', productName: 'Orafina', collectionName: 'Universal Collection',
    size: '1200x1800mm', finish: 'Matt', colour: 'Cream',
  };

  // 1. COMPLETE METADATA
  check('14a. complete metadata produces every segment, in the approved order',
    sku.candidateSku(fullSpec) === 'SE-ORA-UN-1200X1800-MAT-CRE',
    sku.candidateSku(fullSpec));

  // 2. MISSING COLOUR -- still a code, and a note, never an invention
  const noColour = { ...fullSpec, colour: null };
  check('14b. a missing colour drops the colour segment and invents nothing',
    sku.candidateSku(noColour) === 'SE-ORA-UN-1200X1800-MAT',
    sku.candidateSku(noColour));
  check('14c. ...and says so, naming colour, so a person can fill it in',
    sku.skuReviewNotes(noColour).some((n) => n.startsWith('Colour is missing')),
    sku.skuReviewNotes(noColour));
  check('14d. complete metadata raises nothing to review',
    sku.skuReviewNotes(fullSpec).length === 0, sku.skuReviewNotes(fullSpec));

  // 3. MISSING FINISH
  check('14e. a missing finish drops only the finish segment',
    sku.candidateSku({ ...fullSpec, finish: '' }) === 'SE-ORA-UN-1200X1800-CRE',
    sku.candidateSku({ ...fullSpec, finish: '' }));

  // 4. MISSING COLLECTION
  check('14f. a missing collection drops only the collection segment',
    sku.candidateSku({ ...fullSpec, collectionName: null }) === 'SE-ORA-1200X1800-MAT-CRE',
    sku.candidateSku({ ...fullSpec, collectionName: null }));

  // 7. REPEATED RUNS (asserted on the pure function before any
  //    database is involved -- determinism is a property of the
  //    format, not of what happens to be stored)
  check('14g. the same metadata gives the same code every time',
    sku.candidateSku(fullSpec) === sku.candidateSku({ ...fullSpec }),
    'not deterministic');

  /* A real product, created through the service, so the code the
     format produces is the code that actually lands in the
     column. (9: publishing and read-back.) */
  const made = await products.create({
    name: 'Orafina', brandId: seron.id, categoryId: frCategory.id, headId: universal.id,
    size: '1200x1800mm', finish: 'Matt', colour: 'Cream',
    purchasePrice: 0, sellingPrice: 10, thicknessMm: 9, confirmDistinct: true,
  }, admin);
  const readBack = await prisma.product.findUnique({ where: { id: made.id }, select: { sku: true } });
  check('14h. a product created through the service is stored under that exact code',
    readBack.sku === 'SE-ORA-UN-1200X1800-MAT-CRE', readBack.sku);
  check('14i. ...and Product Master reads back the same code it was given',
    (await products.list({ search: 'SE-ORA-UN' })).rows.some((r) => r.sku === readBack.sku),
    readBack.sku);

  // 5. DUPLICATE COLLISION -- refused and named, never numbered
  let collision = null;
  try {
    await products.create({
      name: 'Orafina', brandId: seron.id, categoryId: frCategory.id, headId: universal.id,
      size: '1200x1800mm', finish: 'Matt', colour: 'Cream',
      purchasePrice: 0, sellingPrice: 10, thicknessMm: 9, confirmDistinct: true,
    }, admin);
  } catch (err) { collision = err; }
  check('14j. a second product with identical metadata is refused, not given a -2',
    collision !== null && collision.code === 'NEEDS_HUMAN_REVIEW', collision?.code);
  check('14k. ...and the refusal names the product already holding the code',
    String(collision?.message ?? '').includes('Orafina'), collision?.message);
  check('14l. ...and no numbered variant of the code was created',
    (await prisma.product.count({ where: { sku: { startsWith: 'SE-ORA-UN-1200X1800-MAT-CRE-' } } })) === 0);

  // 6. DIFFERENT PRODUCTS, SIMILAR NAMES -- the format cannot
  //    separate them, so it must say so rather than pretend
  const craftA = { ...fullSpec, productName: 'Craft Satvario' };
  const craftB = { ...fullSpec, productName: 'Craft Bottochino' };
  check('14m. two different products whose names share three letters produce one code',
    sku.candidateSku(craftA) === sku.candidateSku(craftB),
    [sku.candidateSku(craftA), sku.candidateSku(craftB)]);

  const craftCat = await prisma.collection.create({
    data: { brandId: seron.id, name: 'Craft Collection', code: 'CRFT2' },
  });
  const craftOne = await prisma.product.create({
    data: {
      sku: 'OLD-CRAFT-1', name: 'Craft Satvario', brandId: seron.id, categoryId: frCategory.id,
      collectionId: craftCat.id, size: '800x1600mm', purchasePrice: 0, sellingPrice: 10,
      thicknessMm: 9, finish: 'Matt', colour: null,
    },
  });
  const craftTwo = await prisma.product.create({
    data: {
      sku: 'OLD-CRAFT-2', name: 'Craft Bottochino', brandId: seron.id, categoryId: frCategory.id,
      collectionId: craftCat.id, size: '800x1600mm', purchasePrice: 0, sellingPrice: 10,
      thicknessMm: 9, finish: 'Matt', colour: null,
    },
  });

  const craftPlan = await productCode.plan({ productIds: [craftOne.id, craftTwo.id] });
  check('14n. a rebuild gives the code to one of them and flags the other, naming it',
    craftPlan.filter((i) => i.outcome === 'CHANGE').length === 1
    && craftPlan.filter((i) => i.outcome === 'COLLISION').length === 1
    && craftPlan.find((i) => i.outcome === 'COLLISION').reason.includes('Craft'),
    craftPlan.map((i) => [i.before, i.outcome]));

  // 8. EXISTING CODE PRESERVED where real history quotes it
  const quotedProduct = await prisma.product.create({
    data: {
      sku: 'QUOTED-001', name: 'Quoted Tile', brandId: seron.id, categoryId: frCategory.id,
      collectionId: universal.id, size: '600x600mm', purchasePrice: 0, sellingPrice: 10,
      thicknessMm: 9, finish: 'Gloss', colour: 'Ivory',
    },
  });
  const warehouse = await prisma.warehouse.findFirstOrThrow();
  await prisma.inventoryBalance.create({
    data: { productId: quotedProduct.id, warehouseId: warehouse.id },
  });

  const quotedPlan = await productCode.plan({ productIds: [quotedProduct.id] });
  check('14o. a code real stock history quotes is left exactly as it is',
    quotedPlan[0].outcome === 'IN_USE' && quotedPlan[0].before === 'QUOTED-001',
    quotedPlan[0]);

  await productCode.apply({ productIds: [quotedProduct.id] }, admin);
  check('14p. ...and apply() really does not move it',
    (await peek(quotedProduct.id)).sku === 'QUOTED-001');

  // 9. APPLY, then READ BACK -- and run it twice
  const plainProduct = await prisma.product.create({
    data: {
      sku: 'OLD-PLAIN-1', name: 'Plain Tile', brandId: seron.id, categoryId: frCategory.id,
      collectionId: universal.id, size: '300x300mm', purchasePrice: 0, sellingPrice: 10,
      thicknessMm: 9, finish: 'Satin', colour: 'Beige',
    },
  });
  const firstRun = await productCode.apply({ productIds: [plainProduct.id] }, admin);
  check('14q. an old-format code is rebuilt to the approved format',
    (await peek(plainProduct.id)).sku === 'SE-PLA-UN-300X300-SAT-BEI',
    (await peek(plainProduct.id)).sku);
  check('14r. ...and apply() reports what it changed',
    firstRun.updated === 1 && firstRun.changing === 1, firstRun);

  const secondRun = await productCode.apply({ productIds: [plainProduct.id] }, admin);
  check('14s. running the rebuild again changes nothing and reports it as already correct',
    secondRun.updated === 0 && secondRun.alreadyCorrect === 1 && secondRun.changing === 0,
    secondRun);
  check('14t. ...and the code is still the one the first run issued',
    (await peek(plainProduct.id)).sku === 'SE-PLA-UN-300X300-SAT-BEI');

  check('14u. preview() writes nothing',
    (await productCode.preview({ productIds: [plainProduct.id] })).alreadyCorrect === 1
    && (await peek(plainProduct.id)).sku === 'SE-PLA-UN-300X300-SAT-BEI');

  /* A PERSON'S EDIT MOVES THE CODE; nothing else does. */
  await products.update(plainProduct.id, { colour: 'Charcoal' }, admin);
  check('14v. correcting a colour by hand rebuilds the code to match',
    (await peek(plainProduct.id)).sku === 'SE-PLA-UN-300X300-SAT-CHA',
    (await peek(plainProduct.id)).sku);

  const quotedEdit = await products.update(quotedProduct.id, { colour: 'Charcoal' }, admin);
  check('14w. the same edit on a product with stock history saves the colour but keeps the code',
    (await peek(quotedProduct.id)).sku === 'QUOTED-001'
    && (await peek(quotedProduct.id)).colour === 'Charcoal',
    (await peek(quotedProduct.id)).sku);
  check('14x. ...and says why, rather than failing the edit',
    (quotedEdit.warnings ?? []).some((w) => w.includes('QUOTED-001')),
    quotedEdit.warnings);

  /* The import and the Drive sync write through prisma directly
     and never reach products.update(), which is what keeps a
     scheduled run from renumbering the catalogue. Asserted as the
     property that matters: a direct write leaves the code alone. */
  await prisma.product.update({ where: { id: plainProduct.id }, data: { colour: 'Ivory' } });
  check('14y. a background write (how the import and Drive sync both work) leaves the code alone',
    (await peek(plainProduct.id)).sku === 'SE-PLA-UN-300X300-SAT-CHA',
    (await peek(plainProduct.id)).sku);
}

main()
  .then(async () => {
    console.log('\n' + '='.repeat(58));
    console.log(passed + ' passed, ' + failures.length + ' failed, ' + (passed + failures.length) + ' checks');
    if (failures.length) console.log('\nfailed:\n  ' + failures.join('\n  '));
    console.log('='.repeat(58));
    await disconnect();
    process.exit(failures.length ? 1 : 0);
  })
  .catch(async (err) => {
    console.error(err);
    await disconnect();
    process.exit(1);
  });
