import { prisma, disconnect } from '../db/client.mjs';
import { normaliseName } from '../server/services/normalise.mjs';

/* ============================================================
   REMOVING SPECIFIC STALE BRAND ENTRIES FROM CATALOGUE STRUCTURE
   ============================================================

   DRY RUN BY DEFAULT. Pass --commit to actually write.

     node scripts/remove-named-brands.mjs                        # report only
     node scripts/remove-named-brands.mjs --commit                 # write (safe: archives, never touches stock)
     node scripts/remove-named-brands.mjs --commit --clear-stock-history   # also wipe these products' stock/order
                                                                            # history so the brand can be fully removed

   These are brand-level tiles confirmed to be dead weight in
   Catalogue Structure: three are Drive folders/files that no
   longer exist, the studio has confirmed are gone; "Simpolo",
   "Somany" and "Varmora" are the four seed/demo brands from
   prisma/seed.mjs (Verona, Onyx Lustre, Emperador, ... -- all
   confirmed by the studio to be sample data, not real products).
   Named exactly as they appear in the app today, matched by
   normaliseName() -- exactly what the database's own unique index
   on Brand.name computes -- so a stray space does not hide a match.

   HOW A BRAND IS REMOVED. The schema itself refuses to let a
   product with real stock/order/invoice history be deleted,
   because that would orphan the movements that explain where the
   stock went (see Product's own comment in schema.prisma) -- so by
   default (plain --commit) such a product is ARCHIVED instead,
   same as scripts/remove-demo-data.mjs. An archived product still
   exists and still points at its brand (Restrict), so a brand with
   any such product left under it CANNOT be fully removed -- this is
   reported clearly, nothing forced through.

   --clear-stock-history is the explicit, opt-in exception: ONLY for
   the brands named above, and ONLY confirmed by the studio as
   sample data, it additionally deletes these products' own stock
   ledger / inventory / purchase / sales line rows (the demo
   movements seed.mjs itself created) before deleting the products,
   so the brand can be fully removed rather than left half-empty.
   This never touches a product an ImportRow still names as what it
   matched or created -- that is real import provenance and stays
   archived exactly as before, flag or no flag, because
   ImportRow.createdProductId cannot simply be nulled (the database's
   own check constraint requires an IMPORTED row to still point at
   something it created).
   ============================================================ */

const COMMIT = process.argv.includes('--commit');
const CLEAR_HISTORY = process.argv.includes('--clear-stock-history');

const STALE_BRAND_NAMES = [
  'Morson Photoframe 600x1200 Catalogue.pdf',
  'Morson Picket Series Luxotic+ 600X1200 Catalogue.pdf',
  'Morson Pigmenti Catalouge.pdf',
  'Simpolo',
  'Somany',
  'Varmora',
];

const PRODUCT_DEPENDENT_MODELS = [
  'stockLedgerEntry', 'inventoryBalance', 'stockAdjustmentLine',
  'purchaseOrderLine', 'goodsReceiptNoteLine', 'purchaseReturnLine',
  'salesOrderLine', 'quotationLine', 'salesInvoiceLine',
  'deliveryChallanLine', 'salesReturnLine', 'warehouseTransferLine',
  'changeRequest',
];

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
  console.log('\nRemoving named stale brands'
    + (COMMIT ? ' (COMMITTING' + (CLEAR_HISTORY ? ', CLEARING STOCK HISTORY' : '') + ')' : ' -- DRY RUN (pass --commit to write)')
    + '\n');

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

  const allBrands = await prisma.brand.findMany({ select: { id: true, name: true } });

  for (const wanted of STALE_BRAND_NAMES) {
    const needle = normaliseName(wanted);
    const brand = allBrands.find((b) => normaliseName(b.name) === needle);

    if (!brand) {
      console.log('"' + wanted + '": not found, nothing to do\n');
      continue;
    }

    const products = await prisma.product.findMany({
      where: { brandId: brand.id },
      select: { id: true, sku: true, name: true, archivedAt: true },
    });
    const ids = products.map((p) => p.id);

    const operational = new Map();
    for (const model of PRODUCT_DEPENDENT_MODELS) mergeInto(operational, await referencedIds(model, ids));

    const importBlocking = new Map();
    if (ids.length > 0) {
      const importRows = await prisma.importRow.findMany({
        where: { OR: [{ matchedProductId: { in: ids } }, { createdProductId: { in: ids } }] },
        select: { matchedProductId: true, createdProductId: true },
      });
      for (const row of importRows) {
        for (const id of [row.matchedProductId, row.createdProductId]) {
          if (id && ids.includes(id)) importBlocking.set(id, (importBlocking.get(id) ?? []).concat('importRow'));
        }
      }
    }

    // Three outcomes per product, never overridden by the flag for
    // the first one: import-blocked (always archived, real
    // provenance); operationally-blocked (archived unless
    // --clear-stock-history says to wipe the history and delete);
    // clear (deleted either way).
    const importBlocked = products.filter((p) => importBlocking.has(p.id));
    const rest = products.filter((p) => !importBlocking.has(p.id));
    const toDelete = rest.filter((p) => CLEAR_HISTORY || !operational.has(p.id));
    const toArchive = rest.filter((p) => !CLEAR_HISTORY && operational.has(p.id) && !p.archivedAt);
    const alreadyArchivedOperational = rest.filter((p) => !CLEAR_HISTORY && operational.has(p.id) && p.archivedAt);
    const toArchiveImport = importBlocked.filter((p) => !p.archivedAt);
    const alreadyArchivedImport = importBlocked.filter((p) => p.archivedAt);

    console.log('"' + brand.name + '": ' + products.length + ' product(s) under this brand');

    if (COMMIT) {
      const archiveNow = [...toArchive, ...toArchiveImport];
      if (archiveNow.length > 0) {
        await prisma.product.updateMany({
          where: { id: { in: archiveNow.map((p) => p.id) } },
          data: { archivedAt: new Date(), archivedById: systemActorId },
        });
      }
      if (toDelete.length > 0) {
        const deleteIds = toDelete.map((p) => p.id);
        if (CLEAR_HISTORY) {
          for (const model of PRODUCT_DEPENDENT_MODELS) await prisma[model].deleteMany({ where: { productId: { in: deleteIds } } });
        }
        await prisma.websiteProductMapping.deleteMany({ where: { productId: { in: deleteIds } } });
        await prisma.product.deleteMany({ where: { id: { in: deleteIds } } });
      }
    }

    for (const p of toDelete) {
      const hadHistory = operational.has(p.id);
      console.log('  ' + p.sku + ' "' + p.name + '": ' + (COMMIT ? 'deleted' : 'WOULD DELETE')
        + (hadHistory ? ' (stock/order history cleared first: ' + [...new Set(operational.get(p.id))].join(', ') + ')' : ''));
    }
    for (const p of toArchive) console.log('  ' + p.sku + ' "' + p.name + '": ' + (COMMIT ? 'archived' : 'WOULD ARCHIVE') + '  (real history: ' + [...new Set(operational.get(p.id))].join(', ') + ')');
    for (const p of alreadyArchivedOperational) console.log('  ' + p.sku + ' "' + p.name + '": already archived -- still blocks full removal of this brand (real history: ' + [...new Set(operational.get(p.id))].join(', ') + ')');
    for (const p of toArchiveImport) console.log('  ' + p.sku + ' "' + p.name + '": ' + (COMMIT ? 'archived' : 'WOULD ARCHIVE') + '  (named by an import record -- kept regardless of --clear-stock-history)');
    for (const p of alreadyArchivedImport) console.log('  ' + p.sku + ' "' + p.name + '": already archived -- still blocks full removal (named by an import record)');

    const remaining = toArchive.length + alreadyArchivedOperational.length + toArchiveImport.length + alreadyArchivedImport.length;
    if (remaining > 0) {
      console.log('  Brand KEPT -- ' + remaining + ' product(s) still cannot be deleted, so the brand/catalogs stay in place.\n');
      continue;
    }

    if (COMMIT) {
      await prisma.productLine.deleteMany({ where: { brandId: brand.id } });
      await prisma.collection.deleteMany({ where: { brandId: brand.id } });
      await prisma.brand.delete({ where: { id: brand.id } });
    }
    console.log('  Brand ' + (COMMIT ? 'removed completely' : 'WOULD BE REMOVED completely') + ' (with its catalogs).\n');
  }

  console.log(COMMIT ? 'Done.' : 'Nothing was written. Review the above, then re-run with --commit.');
}

main()
  .catch((err) => { console.error(err); process.exitCode = 1; })
  .finally(() => disconnect());
