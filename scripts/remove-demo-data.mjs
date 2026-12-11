import { prisma, disconnect } from '../db/client.mjs';

/* ============================================================
   REMOVING SEED/DEMO DATA FROM A DATABASE THAT NOW HOLDS REAL
   IMPORTED CATALOGUE DATA
   ============================================================

   DRY RUN BY DEFAULT. Pass --commit to actually write.

     node scripts/remove-demo-data.mjs                               # report only
     node scripts/remove-demo-data.mjs --commit                       # write the unambiguous seed rows
     node scripts/remove-demo-data.mjs --commit --include-price-gaps  # also act on the price-gap sample below

   WHAT COUNTS AS "DEMO DATA" HERE, read straight from
   prisma/seed.mjs's own natural keys -- nothing guessed:
     - the 14 seed products, sku DV-1001..DV-1014 (Verona,
       Statuario, Travertino, Heritage, Slate Form, Calacatta,
       Onyx Lustre, Terrazzo, Emperador, Lino Wood)
     - the 4 seed brands: SOM, MOR, SIM, VAR
     - the 5 seed suppliers: SUP-SOM, SUP-MOR, SUP-SIM, SUP-VAR, SUP-KIS
     - the 4 seed customers: CUS-0001..CUS-0004
   This list is always acted on when --commit is passed.

   A SEPARATE, OPT-IN diagnostic: any OTHER product with
   sellingPrice = 0 and no thickness. On a small, fresh database
   this is "leftover junk from an old import run". On a database
   with a large real catalogue, missing price/thickness almost
   always means "a real product the import never finished
   enriching" (the exact same symptom as the blank-image issue),
   NOT demo data -- deleting it would destroy real catalogue rows.
   So this always prints its count and a SAMPLE, every run, but is
   only ever acted on with --include-price-gaps explicitly passed.
   Look at the sample before ever passing that flag.

   NOT touched, because real imported products rely on the exact
   same rows: roles/permissions, warehouses, product categories,
   application categories, document sequences, and the 4 seeded
   @devyora.local login accounts.

   HOW A PRODUCT IS REMOVED -- same rule the schema itself already
   enforces (see Product's own comment in schema.prisma: "A product
   with stock history cannot be deleted without orphaning the
   movements that explain where the stock went, and the database
   refuses. Archiving hides it and keeps the history."):
     - nothing real ever posted against it, and it was never
       itself the product an import created or matched -> deleted
       outright.
     - stock/orders/invoices/etc. posted against it, OR an import
       row's own audit trail still names it            -> ARCHIVED,
       not deleted. Archiving is what already hides a product from
       every list screen in the app (Product Master, Catalogue
       Structure counts, ...) via the same `archivedAt: null` filter
       those screens already use -- so this still satisfies "stop
       showing demo data everywhere", without destroying real
       history.

   A brand/supplier/customer is deleted only when ABSOLUTELY
   NOTHING still points to it (checked fresh, after products are
   processed) -- active or archived. Anything still referenced is
   left alone and reported, never forced through.
   ============================================================ */

const COMMIT = process.argv.includes('--commit');
const INCLUDE_PRICE_GAPS = process.argv.includes('--include-price-gaps');

const SEED_PRODUCT_SKUS = Array.from({ length: 14 }, (_, i) => 'DV-' + (1001 + i));
const SEED_BRAND_CODES = ['SOM', 'MOR', 'SIM', 'VAR'];
const SEED_SUPPLIER_CODES = ['SUP-SOM', 'SUP-MOR', 'SUP-SIM', 'SUP-VAR', 'SUP-KIS'];
const SEED_CUSTOMER_CODES = ['CUS-0001', 'CUS-0002', 'CUS-0003', 'CUS-0004'];

// The collections seed.mjs creates under each seed brand, (brandCode, code)
// -- `code` computed exactly the way seed.mjs computes it (upper-cased,
// letters only, first 8 chars) so these match without importing seed.mjs
// itself. Needed separately from SEED_BRAND_CODES above: when a seed brand
// is KEPT because it also holds real imported products (e.g. "Morson"),
// the brand-deletion branch below never runs, so its own seed collections
// (e.g. "Heritage", "Slate Form", "Calacatta") would otherwise be left
// behind as empty demo catalogues forever.
const SEED_COLLECTIONS = [
  ['SOM', 'VERONA'], ['SOM', 'STATUARI'], ['SOM', 'TRAVERTI'],
  ['MOR', 'HERITAGE'], ['MOR', 'SLATEFOR'], ['MOR', 'CALACATT'],
  ['SIM', 'ONYXLUST'], ['SIM', 'TERRAZZO'],
  ['VAR', 'EMPERADO'], ['VAR', 'LINOWOOD'],
];

// Every table that refuses the product's deletion while a row of
// its own still points there (Product's Restrict relations, minus
// ProductImage/ProductApplicationCategory, which cascade with the
// product). Checked in bulk -- one query per table for every
// candidate product at once, not one query per product.
const PRODUCT_DEPENDENT_MODELS = [
  'stockLedgerEntry', 'inventoryBalance', 'stockAdjustmentLine',
  'purchaseOrderLine', 'goodsReceiptNoteLine', 'purchaseReturnLine',
  'salesOrderLine', 'quotationLine', 'salesInvoiceLine',
  'deliveryChallanLine', 'salesReturnLine', 'warehouseTransferLine',
  'changeRequest',
];

// product ids that ANY row in `model` points at, among `ids`.
async function referencedIds(model, ids) {
  if (ids.length === 0) return new Map();
  const rows = await prisma[model].groupBy({ by: ['productId'], where: { productId: { in: ids } } });
  const found = new Map();
  for (const row of rows) found.set(row.productId, (found.get(row.productId) ?? []).concat(model));
  return found;
}

function mergeInto(target, source) {
  for (const [id, reasons] of source) target.set(id, (target.get(id) ?? []).concat(reasons));
}

async function main() {
  console.log('\nRemoving seed/demo data' + (COMMIT ? ' (COMMITTING)' : ' -- DRY RUN (pass --commit to write)') + '\n');

  let systemActorId = null;
  if (COMMIT) {
    // Archiving a product requires an actor on record (the database
    // itself enforces this -- archivedById and archivedAt are set
    // together or not at all). Nobody is clicking "archive" here, so
    // this picks the same account the seed itself uses as ADMIN; it
    // is kept infrastructure either way.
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
    select: { id: true, sku: true, name: true },
  });

  const priceGapProducts = await prisma.product.findMany({
    where: {
      sku: { notIn: SEED_PRODUCT_SKUS },
      archivedAt: null,
      sellingPrice: 0,
      OR: [{ thicknessMm: null }, { thicknessMm: 0 }],
    },
    select: { id: true, sku: true, name: true, brand: { select: { name: true } }, size: true },
  });

  console.log(seedProducts.length + ' seed product(s) found (of ' + SEED_PRODUCT_SKUS.length + ' seed SKUs) -- always acted on.\n');

  console.log(priceGapProducts.length + ' OTHER product(s) have sellingPrice=0 and no thickness.');
  if (priceGapProducts.length > 0) {
    console.log('  Sample (first 15) -- LOOK AT THIS before ever passing --include-price-gaps:');
    for (const p of priceGapProducts.slice(0, 15)) {
      console.log('    ' + p.sku + '  "' + p.name + '"  brand=' + p.brand.name + '  size=' + (p.size ?? '—'));
    }
    console.log('  ' + (INCLUDE_PRICE_GAPS
      ? 'Included this run (--include-price-gaps was passed).'
      : 'NOT included this run. These look like real products missing enrichment unless the sample above says otherwise.'));
  }
  console.log('');

  const candidates = INCLUDE_PRICE_GAPS ? [...seedProducts, ...priceGapProducts] : seedProducts;
  const ids = candidates.map((p) => p.id);

  const blocking = new Map();
  for (const model of PRODUCT_DEPENDENT_MODELS) mergeInto(blocking, await referencedIds(model, ids));
  // An import row's own audit trail still naming this product --
  // matched OR created -- is real provenance, kept the same way
  // stock history is: archived, not deleted.
  if (ids.length > 0) {
    const importRows = await prisma.importRow.findMany({
      where: { OR: [{ matchedProductId: { in: ids } }, { createdProductId: { in: ids } }] },
      select: { matchedProductId: true, createdProductId: true },
    });
    for (const row of importRows) {
      for (const id of [row.matchedProductId, row.createdProductId]) {
        if (id && ids.includes(id)) blocking.set(id, (blocking.get(id) ?? []).concat('importRow'));
      }
    }
  }

  const toArchive = candidates.filter((p) => blocking.has(p.id));
  const toDelete = candidates.filter((p) => !blocking.has(p.id));

  if (COMMIT) {
    await prisma.$transaction([
      prisma.product.updateMany({
        where: { id: { in: toArchive.map((p) => p.id) } },
        data: { archivedAt: new Date(), archivedById: systemActorId },
      }),
      prisma.websiteProductMapping.deleteMany({ where: { productId: { in: toDelete.map((p) => p.id) } } }),
      prisma.product.deleteMany({ where: { id: { in: toDelete.map((p) => p.id) } } }),
    ]);
  }

  for (const p of toArchive) {
    console.log('  ' + p.sku + ' "' + p.name + '": ' + (COMMIT ? 'archived' : 'WOULD ARCHIVE')
      + '  (real history: ' + [...new Set(blocking.get(p.id))].join(', ') + ')');
  }
  for (const p of toDelete) {
    console.log('  ' + p.sku + ' "' + p.name + '": ' + (COMMIT ? 'deleted' : 'WOULD DELETE'));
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
      // The brand survives (real products live under it, e.g. Morson), so
      // its own seed collections are never reached by the deleteMany below.
      // Each one is still a demo leftover unless something real has since
      // claimed it (a real Drive sync sets driveFolderId) or now holds a
      // real product/line -- check each on its own merits.
      for (const [brandCode, collectionCode] of SEED_COLLECTIONS) {
        if (brandCode !== code) continue;
        const collection = await prisma.collection.findUnique({
          where: { brandId_code: { brandId: brand.id, code: collectionCode } },
          select: { id: true, name: true, driveFolderId: true },
        });
        if (!collection) continue;
        if (collection.driveFolderId) {
          console.log('    collection ' + collectionCode + ' "' + collection.name + '": KEPT -- claimed by a real Drive sync');
          continue;
        }
        const [collProductCount, collLineCount] = await Promise.all([
          prisma.product.count({ where: { collectionId: collection.id } }),
          prisma.productLine.count({ where: { collectionId: collection.id } }),
        ]);
        if (collProductCount > 0 || collLineCount > 0) {
          console.log('    collection ' + collectionCode + ' "' + collection.name + '": KEPT -- still referenced by '
            + collProductCount + ' product(s) and ' + collLineCount + ' product line(s) (archived ones included)');
          continue;
        }
        if (COMMIT) await prisma.collection.delete({ where: { id: collection.id } });
        console.log('    collection ' + collectionCode + ' "' + collection.name + '": ' + (COMMIT ? 'deleted' : 'WOULD DELETE'));
      }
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
