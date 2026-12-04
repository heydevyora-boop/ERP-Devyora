import { prisma, disconnect } from '../db/client.mjs';

/* ============================================================
   REMOVING SEED/DEMO DATA FROM A DATABASE THAT NOW HOLDS REAL
   IMPORTED CATALOGUE DATA
   ============================================================

   DRY RUN BY DEFAULT. Pass --commit to actually write.

     node scripts/remove-demo-data.mjs             # report only
     node scripts/remove-demo-data.mjs --commit     # write it

   WHAT COUNTS AS "DEMO DATA" HERE, read straight from
   prisma/seed.mjs's own natural keys -- nothing guessed:
     - the 14 seed products, sku DV-1001..DV-1014 (Verona,
       Statuario, Travertino, Heritage, Slate Form, Calacatta,
       Onyx Lustre, Terrazzo, Emperador, Lino Wood)
     - the 4 seed brands: SOM, MOR, SIM, VAR
     - the 5 seed suppliers: SUP-SOM, SUP-MOR, SUP-SIM, SUP-VAR, SUP-KIS
     - the 4 seed customers: CUS-0001..CUS-0004

   ALSO TREATED AS JUNK, per the studio's own direction: any OTHER
   product with sellingPrice = 0 and no thickness -- the leftovers
   of an old or incomplete import run, not the real catalogue.

   NOT touched, because real imported products rely on the exact
   same rows: roles/permissions, warehouses, product categories,
   application categories, document sequences, and the 4 seeded
   @devyora.local login accounts.

   HOW A PRODUCT IS REMOVED -- same rule the schema itself already
   enforces (see Product's own comment in schema.prisma: "A product
   with stock history cannot be deleted without orphaning the
   movements that explain where the stock went, and the database
   refuses. Archiving hides it and keeps the history."):
     - no stock ledger / order / invoice / etc. ever posted against
       it  -> deleted outright.
     - anything posted against it                -> ARCHIVED, not
       deleted. Archiving is what already hides a product from
       every list screen in the app (Product Master, Catalogue
       Structure counts, ...) via the same `archivedAt: null` filter
       those screens already use -- so this still satisfies "stop
       showing demo data everywhere", without destroying a real
       stock ledger.

   A brand/supplier/customer is deleted only when ABSOLUTELY
   NOTHING still points to it (checked fresh, after products are
   processed) -- active or archived. Anything still referenced is
   left alone and reported, never forced through.
   ============================================================ */

const COMMIT = process.argv.includes('--commit');

const SEED_PRODUCT_SKUS = Array.from({ length: 14 }, (_, i) => 'DV-' + (1001 + i));
const SEED_BRAND_CODES = ['SOM', 'MOR', 'SIM', 'VAR'];
const SEED_SUPPLIER_CODES = ['SUP-SOM', 'SUP-MOR', 'SUP-SIM', 'SUP-VAR', 'SUP-KIS'];
const SEED_CUSTOMER_CODES = ['CUS-0001', 'CUS-0002', 'CUS-0003', 'CUS-0004'];

// Every table that refuses the product's deletion while a row of
// its own still points there (Product's Restrict relations, minus
// ProductImage/ProductApplicationCategory, which cascade with the
// product, and minus ImportRow, handled separately below since its
// product reference is nullable rather than blocking).
const PRODUCT_DEPENDENTS = [
  'stockLedgerEntry', 'inventoryBalance', 'stockAdjustmentLine',
  'purchaseOrderLine', 'goodsReceiptNoteLine', 'purchaseReturnLine',
  'salesOrderLine', 'quotationLine', 'salesInvoiceLine',
  'deliveryChallanLine', 'salesReturnLine', 'warehouseTransferLine',
  'changeRequest',
];

async function removeOrArchiveProduct(product, tx, systemActorId) {
  const blocking = await (async () => {
    const found = [];
    for (const model of PRODUCT_DEPENDENTS) {
      const count = await tx[model].count({ where: { productId: product.id } });
      if (count > 0) found.push(model + ' (' + count + ')');
    }
    return found;
  })();

  if (blocking.length > 0) {
    if (COMMIT) {
      await tx.product.update({
        where: { id: product.id },
        data: { archivedAt: new Date(), archivedById: systemActorId },
      });
    }
    return { action: 'archived', blocking };
  }

  if (COMMIT) {
    await tx.importRow.updateMany({ where: { matchedProductId: product.id }, data: { matchedProductId: null } });
    await tx.importRow.updateMany({ where: { createdProductId: product.id }, data: { createdProductId: null } });
    await tx.websiteProductMapping.deleteMany({ where: { productId: product.id } });
    await tx.product.delete({ where: { id: product.id } }); // cascades images + application-category links
  }
  return { action: 'deleted', blocking: [] };
}

async function main() {
  console.log('\nRemoving seed/demo data' + (COMMIT ? ' (COMMITTING)' : ' -- DRY RUN (pass --commit to write)') + '\n');

  // Archiving a product requires an actor on record (the database
  // itself enforces this -- archivedById and archivedAt are set
  // together or not at all). Nobody is clicking "archive" here, so
  // this picks the same account the seed itself uses as ADMIN; it
  // is kept infrastructure either way.
  let systemActorId = null;
  if (COMMIT) {
    const admin = await prisma.user.findFirst({
      where: { roles: { some: { role: { code: 'ADMIN' } } } },
      select: { id: true },
      orderBy: { createdAt: 'asc' },
    });
    if (!admin) throw new Error('No ADMIN user found -- cannot archive products without an actor to record. Aborting without writing anything.');
    systemActorId = admin.id;
  }

  const seedProducts = await prisma.product.findMany({
    where: { sku: { in: SEED_PRODUCT_SKUS } },
    select: { id: true, sku: true, name: true, archivedAt: true },
  });
  const junkProducts = await prisma.product.findMany({
    where: {
      sku: { notIn: SEED_PRODUCT_SKUS },
      archivedAt: null,
      sellingPrice: 0,
      OR: [{ thicknessMm: null }, { thicknessMm: 0 }],
    },
    select: { id: true, sku: true, name: true, archivedAt: true },
  });

  console.log(seedProducts.length + ' seed product(s) found (of ' + SEED_PRODUCT_SKUS.length + ' seed SKUs).');
  console.log(junkProducts.length + ' other product(s) look like leftover/incomplete-import junk (sellingPrice=0, no thickness).\n');

  const results = [];
  await prisma.$transaction(async (tx) => {
    for (const p of [...seedProducts, ...junkProducts]) {
      const r = await removeOrArchiveProduct(p, tx, systemActorId);
      results.push({ sku: p.sku, name: p.name, ...r });
    }
  }, { timeout: 60000 });

  for (const r of results) {
    const label = COMMIT
      ? (r.action === 'deleted' ? 'deleted' : 'archived')
      : (r.action === 'deleted' ? 'WOULD DELETE' : 'WOULD ARCHIVE');
    const why = r.blocking.length ? '  (real history: ' + r.blocking.join(', ') + ')' : '';
    console.log('  ' + r.sku + ' "' + r.name + '": ' + label + why);
  }

  // ── brands, suppliers, customers: only when NOTHING references them anymore ──
  console.log('\nSeed brands/suppliers/customers:');

  for (const code of SEED_BRAND_CODES) {
    const brand = await prisma.brand.findUnique({ where: { code }, select: { id: true, name: true } });
    if (!brand) { console.log('  brand ' + code + ': not found, nothing to do'); continue; }
    const [productCount, lineCount] = await Promise.all([
      prisma.product.count({ where: { brandId: brand.id } }),
      prisma.productLine.count({ where: { brandId: brand.id } }),
    ]);
    if (productCount > 0 || lineCount > 0) {
      console.log('  brand ' + code + ' "' + brand.name + '": KEPT -- still referenced by '
        + productCount + ' product(s) and ' + lineCount + ' product line(s) (archived ones included)');
      continue;
    }
    if (COMMIT) {
      await prisma.collection.deleteMany({ where: { brandId: brand.id } });
      await prisma.brand.delete({ where: { id: brand.id } });
    }
    console.log('  brand ' + code + ' "' + brand.name + '": ' + (COMMIT ? 'deleted (with its collections)' : 'WOULD DELETE (with its collections)'));
  }

  for (const code of SEED_SUPPLIER_CODES) {
    const supplier = await prisma.supplier.findUnique({ where: { code }, select: { id: true, name: true } });
    if (!supplier) { console.log('  supplier ' + code + ': not found, nothing to do'); continue; }
    const counts = await Promise.all([
      prisma.purchaseOrder.count({ where: { supplierId: supplier.id } }),
      prisma.goodsReceiptNote.count({ where: { supplierId: supplier.id } }),
      prisma.purchaseReturn.count({ where: { supplierId: supplier.id } }),
      prisma.supplierInvoice.count({ where: { supplierId: supplier.id } }),
    ]);
    const total = counts.reduce((a, b) => a + b, 0);
    if (total > 0) {
      console.log('  supplier ' + code + ' "' + supplier.name + '": KEPT -- ' + total + ' real purchase document(s) reference it');
      continue;
    }
    if (COMMIT) await prisma.supplier.delete({ where: { id: supplier.id } });
    console.log('  supplier ' + code + ' "' + supplier.name + '": ' + (COMMIT ? 'deleted' : 'WOULD DELETE'));
  }

  for (const code of SEED_CUSTOMER_CODES) {
    const customer = await prisma.customer.findUnique({ where: { code }, select: { id: true, name: true } });
    if (!customer) { console.log('  customer ' + code + ': not found, nothing to do'); continue; }
    const counts = await Promise.all([
      prisma.salesOrder.count({ where: { customerId: customer.id } }),
      prisma.quotation.count({ where: { customerId: customer.id } }),
      prisma.salesInvoice.count({ where: { customerId: customer.id } }),
      prisma.deliveryChallan.count({ where: { customerId: customer.id } }),
      prisma.salesReturn.count({ where: { customerId: customer.id } }),
      prisma.customerPayment.count({ where: { customerId: customer.id } }),
    ]);
    const total = counts.reduce((a, b) => a + b, 0);
    if (total > 0) {
      console.log('  customer ' + code + ' "' + customer.name + '": KEPT -- ' + total + ' real sales document(s) reference it');
      continue;
    }
    if (COMMIT) await prisma.customer.delete({ where: { id: customer.id } });
    console.log('  customer ' + code + ' "' + customer.name + '": ' + (COMMIT ? 'deleted' : 'WOULD DELETE'));
  }

  console.log('\n' + (COMMIT ? 'Done.' : 'Nothing was written. Review the above, then re-run with --commit.') + '\n');
}

main()
  .catch((err) => { console.error(err); process.exitCode = 1; })
  .finally(() => disconnect());
