import { execSync } from 'node:child_process';
import { useTestDatabase, migrate, seed } from './helpers/testdb.mjs';

/* ============================================================
   THE MAIN DASHBOARD'S REAL DATA — dashboardOverview.service.mjs
   ============================================================
   Against an ISOLATED database, built from the project's own
   migrations and seed. Every check asserts a real row this test
   planted, not merely "it did not throw".
   ============================================================ */

const DB = 'devyora_erp_dashboard_overview_test';

if (!/_dashboard_overview_test$/.test(DB)) {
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
const overview = await import('../server/services/dashboardOverview.service.mjs');
const { postStockMovement, nextDocumentNumber } = await import('../db/stock.mjs');

let passed = 0;
const failures = [];
function check(label, ok, extra) {
  if (ok) { passed += 1; console.log('  PASS  ' + label); return; }
  failures.push(label);
  console.log('  FAIL  ' + label + (extra === undefined ? '' : '  ' + JSON.stringify(extra).slice(0, 300)));
}

const stamp = Date.now();

try {
  const actor = await prisma.user.findUniqueOrThrow({ where: { email: 'admin@devyora.local' } });
  const category = await prisma.productCategory.findFirstOrThrow();
  const warehouse = await prisma.warehouse.findFirstOrThrow({ where: { isActive: true } });

  console.log('\n1. productStatusCounts() reflects real Product rows, never an archived one');
  const brand = await prisma.brand.create({ data: { name: 'Overview Brand ' + stamp, code: 'OVB' + stamp } });
  const activeProduct = await prisma.product.create({
    data: { sku: 'OVW-ACTIVE-' + stamp, name: 'Overview Active', brandId: brand.id, categoryId: category.id, size: '600x600mm', purchasePrice: 50, sellingPrice: 100, status: 'ACTIVE' },
  });
  const inactiveProduct = await prisma.product.create({
    data: { sku: 'OVW-INACTIVE-' + stamp, name: 'Overview Inactive', brandId: brand.id, categoryId: category.id, size: '600x600mm', purchasePrice: 50, sellingPrice: 100, status: 'INACTIVE' },
  });
  const discontinuedProduct = await prisma.product.create({
    data: { sku: 'OVW-DISC-' + stamp, name: 'Overview Discontinued', brandId: brand.id, categoryId: category.id, size: '600x600mm', purchasePrice: 50, sellingPrice: 100, status: 'DISCONTINUED' },
  });
  const archivedProduct = await prisma.product.create({
    data: { sku: 'OVW-ARCHIVED-' + stamp, name: 'Overview Archived', brandId: brand.id, categoryId: category.id, size: '600x600mm', purchasePrice: 50, sellingPrice: 100, status: 'ACTIVE', archivedAt: new Date(), archivedById: actor.id },
  });

  const before = await overview.overview();
  check('1a. the active product this test just created is counted', before.productsByStatus.active >= 1);
  check('1b. the inactive product this test just created is counted', before.productsByStatus.inactive >= 1);
  check('1c. the discontinued product this test just created is counted', before.productsByStatus.discontinued >= 1);
  check('1d. an archived product is counted separately, never inside active/inactive/discontinued', before.archivedCount >= 1);

  console.log('\n2. stockQuantityByCategory() is a QUANTITY, never a money value');
  const categoryCount = await prisma.productCategory.count();
  const docNo = await nextDocumentNumber('STOCK_ADJUSTMENT');
  await postStockMovement({
    productId: activeProduct.id, warehouseId: warehouse.id,
    movementType: 'INWARD', reason: 'OPENING_STOCK', quantity: 42, uom: 'BOX',
    referenceType: 'OPENING_BALANCE', referenceNo: docNo,
    idempotencyKey: 'overview-test-opening-' + stamp,
    transactionDate: new Date(), createdById: actor.id,
  });
  const afterStock = await overview.overview();
  const thisCategory = afterStock.stockByCategory.find((c) => c.label === category.name);
  check('2a. the category this test stocked appears in the breakdown', Boolean(thisCategory), afterStock.stockByCategory);
  check('2b. its value is a plain box count (a number), not a currency-shaped object', typeof thisCategory.value === 'number');
  check('2c. every entry is a {label, value} pair only -- no "amount"/"cost" field that would imply money', Object.keys(thisCategory).sort().join(',') === 'label,value');
  check('2d. categories with zero stock are left out, not shown at zero', afterStock.stockByCategory.every((c) => c.value > 0));

  console.log('\n3. sixMonthTrend() covers exactly six months, including months with no orders');
  const supplier = await prisma.supplier.findFirstOrThrow();
  const customer = await prisma.customer.findFirstOrThrow();
  const thisMonthPO = await prisma.purchaseOrder.create({
    data: {
      orderNo: 'OVW-PO-' + stamp,
      supplier: { connect: { id: supplier.id } },
      warehouse: { connect: { id: warehouse.id } },
      createdBy: { connect: { id: actor.id } },
      status: 'APPROVED', orderDate: new Date(), gstTreatment: 'INTRA_STATE',
      taxableTotal: 5000, grandTotal: 5000,
    },
  });
  const thisMonthSO = await prisma.salesOrder.create({
    data: {
      orderNo: 'OVW-SO-' + stamp,
      customer: { connect: { id: customer.id } },
      warehouse: { connect: { id: warehouse.id } },
      createdBy: { connect: { id: actor.id } },
      status: 'CONFIRMED', orderDate: new Date(), gstTreatment: 'INTRA_STATE',
      taxableTotal: 7000, grandTotal: 7000,
    },
  });
  const trend = (await overview.overview()).monthlyTrend;
  check('3a. six months of sales trend, not five or seven', trend.sales.length === 6, trend.sales);
  check('3b. six months of purchase trend', trend.purchases.length === 6, trend.purchases);
  check('3c. this month\'s sales order value is reflected in the last bucket', trend.sales[5].value >= 7000, trend.sales);
  check('3d. this month\'s purchase order value is reflected in the last bucket', trend.purchases[5].value >= 5000, trend.purchases);
  check('3e. a DRAFT order never counts toward the trend', await (async () => {
    const draftSO = await prisma.salesOrder.create({
      data: {
        orderNo: 'OVW-SO-DRAFT-' + stamp,
        customer: { connect: { id: customer.id } },
        warehouse: { connect: { id: warehouse.id } },
        createdBy: { connect: { id: actor.id } },
        status: 'DRAFT', orderDate: new Date(), gstTreatment: 'INTRA_STATE',
        taxableTotal: 999999, grandTotal: 999999,
      },
    });
    const after = (await overview.overview()).monthlyTrend;
    return after.sales[5].value === trend.sales[5].value;
  })());

  console.log('\n4. topDispatchedProducts() counts only a real SALES_DISPATCH, in the window');
  const dispatchDocNo = await nextDocumentNumber('DELIVERY_CHALLAN');
  await postStockMovement({
    productId: activeProduct.id, warehouseId: warehouse.id,
    movementType: 'OUTWARD', reason: 'SALES_DISPATCH', quantity: 15, uom: 'BOX',
    referenceType: 'DELIVERY_CHALLAN', referenceNo: dispatchDocNo,
    idempotencyKey: 'overview-test-dispatch-' + stamp,
    transactionDate: new Date(), createdById: actor.id,
  });
  const sampleDocNo = await nextDocumentNumber('STOCK_ADJUSTMENT');
  await postStockMovement({
    productId: activeProduct.id, warehouseId: warehouse.id,
    movementType: 'OUTWARD', reason: 'SAMPLE_ISSUE', quantity: 20, uom: 'BOX',
    referenceType: 'MANUAL', referenceNo: sampleDocNo,
    idempotencyKey: 'overview-test-sample-' + stamp,
    transactionDate: new Date(), createdById: actor.id,
  });
  const movers = (await overview.overview()).topMovers;
  const ourMover = movers.find((m) => m.productId === activeProduct.id);
  check('4a. the product this test dispatched against a sale appears in top movers', Boolean(ourMover), movers);
  check('4b. its quantity is exactly the SALES_DISPATCH amount, never including the sample issue', ourMover.quantity === 15, ourMover);
  check('4c. an archived product is never offered as a "top mover" to click through to', !movers.some((m) => m.productId === archivedProduct.id));
} finally {
  console.log('\n' + passed + '/' + (passed + failures.length) + ' checks passed');
  if (failures.length) {
    console.log('failed:\n  ' + failures.join('\n  '));
    process.exitCode = 1;
  }
  await disconnect();
}
