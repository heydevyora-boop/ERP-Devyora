import { prisma, disconnect } from '../db/client.mjs';
import { normaliseName } from '../server/services/normalise.mjs';

/* ============================================================
   REMOVING SPECIFIC STALE BRAND ENTRIES FROM CATALOGUE STRUCTURE
   ============================================================

   DRY RUN BY DEFAULT. Pass --commit to actually write.

     node scripts/remove-named-brands.mjs                        # report only
     node scripts/remove-named-brands.mjs --commit                 # write (safe: archives, never touches real history)
     node scripts/remove-named-brands.mjs --commit --clear-stock-history   # also wipe these products' inventory/
                                                                            # purchase/sales LINE rows so the brand
                                                                            # can be fully removed

   These are brand-level tiles confirmed to be dead weight in
   Catalogue Structure: three are Drive folders/files that no
   longer exist, the studio has confirmed are gone; "Simpolo",
   "Somany" and "Varmora" are the four seed/demo brands from
   prisma/seed.mjs (Verona, Onyx Lustre, Emperador, ... -- all
   confirmed by the studio to be sample data, not real products).
   Named exactly as they appear in the app today, matched by
   normaliseName() -- exactly what the database's own unique index
   on Brand.name computes -- so a stray space does not hide a match.

   HOW A BRAND IS REMOVED. By default (plain --commit) a product
   with real stock/order/invoice history is ARCHIVED instead of
   deleted, same as scripts/remove-demo-data.mjs: the schema's own
   Restrict relations refuse to let it be deleted without orphaning
   that history. An archived product still exists and still points
   at its brand, so a brand with any such product left under it
   CANNOT be fully removed -- reported clearly, nothing forced
   through.

   --clear-stock-history is the explicit, opt-in exception, scoped
   ONLY to the confirmed-demo brands named above: it additionally
   deletes these products' own InventoryBalance / StockAdjustmentLine /
   PurchaseOrderLine / ... line rows before deleting the product, so
   the brand can be fully removed. TWO THINGS IT NEVER TOUCHES,
   flag or no flag:
     - StockLedgerEntry. Postgres itself enforces this table as
       append-only (migration 20261120161600_append_only_guards --
       triggers refuse UPDATE, DELETE *and* TRUNCATE, by deliberate
       accounting design: "a stock history that can be quietly
       edited is a stock history nobody can rely on in a dispute").
       A product with a ledger entry can never be hard-deleted by
       ANY script, this one included -- it is archived, permanently,
       same as --commit alone would do.
     - ImportRow. A product an ImportRow still names as what it
       matched or created is real import provenance; nulling that
       reference would violate the database's own check constraint
       (an IMPORTED row must still point at something it created),
       so this is archived too, same as --commit alone.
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

// StockLedgerEntry is deliberately absent: Postgres refuses to let
// it be deleted at all (see the file header), so it is checked and
// reported like any other blocker but is NEVER a candidate for
// --clear-stock-history to act on.
const CLEARABLE_MODELS = [
  'inventoryBalance', 'stockAdjustmentLine',
  'purchaseOrderLine', 'goodsReceiptNoteLine', 'purchaseReturnLine',
  'salesOrderLine', 'quotationLine', 'salesInvoiceLine',
  'deliveryChallanLine', 'salesReturnLine', 'warehouseTransferLine',
  'changeRequest',
];
const PERMANENT_MODELS = ['stockLedgerEntry'];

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
    + (COMMIT ? ' (COMMITTING' + (CLEAR_HISTORY ? ', CLEARING CLEARABLE HISTORY' : '') + ')' : ' -- DRY RUN (pass --commit to write)')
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

    const clearable = new Map();
    for (const model of CLEARABLE_MODELS) mergeInto(clearable, await referencedIds(model, ids));

    const permanent = new Map();
    for (const model of PERMANENT_MODELS) mergeInto(permanent, await referencedIds(model, ids));
    if (ids.length > 0) {
      const importRows = await prisma.importRow.findMany({
        where: { OR: [{ matchedProductId: { in: ids } }, { createdProductId: { in: ids } }] },
        select: { matchedProductId: true, createdProductId: true },
      });
      for (const row of importRows) {
        for (const id of [row.matchedProductId, row.createdProductId]) {
          if (id && ids.includes(id)) permanent.set(id, (permanent.get(id) ?? []).concat('importRow'));
        }
      }
    }

    // Three outcomes per product. permanent-blocked (StockLedgerEntry
    // or ImportRow) is ALWAYS archived, flag or no flag -- the
    // database itself refuses the first, and nulling the second
    // would break its own check constraint. clearable-blocked is
    // archived by default, deleted-with-cleanup only under
    // --clear-stock-history. Unblocked is deleted either way.
    const permanentBlocked = products.filter((p) => permanent.has(p.id));
    const rest = products.filter((p) => !permanent.has(p.id));
    const toDelete = rest.filter((p) => CLEAR_HISTORY || !clearable.has(p.id));
    const toArchive = rest.filter((p) => !CLEAR_HISTORY && clearable.has(p.id) && !p.archivedAt);
    const alreadyArchivedClearable = rest.filter((p) => !CLEAR_HISTORY && clearable.has(p.id) && p.archivedAt);
    const toArchivePermanent = permanentBlocked.filter((p) => !p.archivedAt);
    const alreadyArchivedPermanent = permanentBlocked.filter((p) => p.archivedAt);

    console.log('"' + brand.name + '": ' + products.length + ' product(s) under this brand');

    if (COMMIT) {
      const archiveNow = [...toArchive, ...toArchivePermanent];
      if (archiveNow.length > 0) {
        await prisma.product.updateMany({
          where: { id: { in: archiveNow.map((p) => p.id) } },
          data: { archivedAt: new Date(), archivedById: systemActorId },
        });
      }
      if (toDelete.length > 0) {
        const deleteIds = toDelete.map((p) => p.id);
        if (CLEAR_HISTORY) {
          for (const model of CLEARABLE_MODELS) await prisma[model].deleteMany({ where: { productId: { in: deleteIds } } });
        }
        await prisma.websiteProductMapping.deleteMany({ where: { productId: { in: deleteIds } } });
        await prisma.product.deleteMany({ where: { id: { in: deleteIds } } });
      }
    }

    for (const p of toDelete) {
      const hadHistory = clearable.has(p.id);
      console.log('  ' + p.sku + ' "' + p.name + '": ' + (COMMIT ? 'deleted' : 'WOULD DELETE')
        + (hadHistory ? ' (history cleared first: ' + [...new Set(clearable.get(p.id))].join(', ') + ')' : ''));
    }
    for (const p of toArchive) console.log('  ' + p.sku + ' "' + p.name + '": ' + (COMMIT ? 'archived' : 'WOULD ARCHIVE') + '  (real history: ' + [...new Set(clearable.get(p.id))].join(', ') + ')');
    for (const p of alreadyArchivedClearable) console.log('  ' + p.sku + ' "' + p.name + '": already archived -- still blocks full removal of this brand (real history: ' + [...new Set(clearable.get(p.id))].join(', ') + ')');
    for (const p of toArchivePermanent) console.log('  ' + p.sku + ' "' + p.name + '": ' + (COMMIT ? 'archived' : 'WOULD ARCHIVE') + '  (permanent: ' + [...new Set(permanent.get(p.id))].join(', ') + ' -- never cleared, flag or no flag)');
    for (const p of alreadyArchivedPermanent) console.log('  ' + p.sku + ' "' + p.name + '": already archived -- permanently blocks full removal (' + [...new Set(permanent.get(p.id))].join(', ') + ')');

    const remaining = toArchive.length + alreadyArchivedClearable.length + toArchivePermanent.length + alreadyArchivedPermanent.length;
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
