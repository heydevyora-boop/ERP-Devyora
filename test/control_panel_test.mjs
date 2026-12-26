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
