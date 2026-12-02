import { execSync } from 'node:child_process';
import { useTestDatabase, migrate, seed } from './helpers/testdb.mjs';

/* ============================================================
   THE REUSABLE BULK-UPDATE ENGINE
   ============================================================
   Thickness, MRP, Selling, Size and Category all go through
   server/services/catalogBulkUpdate.mjs. This suite proves the
   one rule the whole feature exists for: a Complete Catalog
   Update changes every variant still following the catalog's
   default, and skips (never silently overwrites) a variant a
   person has set by hand -- unless they explicitly ask to replace
   those too, in which case it is shown exactly which ones before
   anything happens.

   Run:  node test/catalog_bulk_test.mjs
   ============================================================ */

const DB = 'devyora_erp_bulk_test';

if (!/_bulk_test$/.test(DB)) {
  throw new Error('Refusing to recreate "' + DB + '": not this suite\'s own database.');
}
try {
  const url = new URL(process.env.ERP_DATABASE_URL
    ?? 'postgresql://postgres@localhost:54329/postgres?host=/var/tmp');
  url.pathname = '/postgres';
  execSync('psql "' + url.toString() + '" -qc "DROP DATABASE IF EXISTS ' + DB + ' WITH (FORCE)"',
    { stdio: 'pipe' });
} catch { /* psql may not be on PATH; migrate deploy fails more clearly */ }

useTestDatabase(DB);
migrate();
seed();

const { prisma, disconnect } = await import('../db/client.mjs');
const bulk = await import('../server/services/catalogBulkUpdate.mjs');

let passed = 0;
const failures = [];
function check(label, ok, extra) {
  if (ok) { passed += 1; console.log('  PASS  ' + label); return; }
  failures.push(label);
  console.log('  FAIL  ' + label + (extra === undefined ? '' : '  ' + JSON.stringify(extra).slice(0, 300)));
}

async function refused(fn) {
  try { await fn(); return { threw: false }; } catch (err) { return { threw: true, err }; }
}

async function main() {
  const admin = { id: (await prisma.user.findUniqueOrThrow({ where: { email: 'admin@devyora.local' } })).id };
  const collection = await prisma.collection.findFirstOrThrow({ include: { products: true } });
  const [a, b, c] = collection.products;

  console.log('\n1. the first-ever catalog update: nothing to have diverged from yet');
  const preview1 = await bulk.preview({ field: 'thicknessMm', value: 9, collectionId: collection.id });
  check('1a. every variant under the catalog is affected', preview1.affectedCount === collection.products.length && preview1.excludedCount === 0, preview1);
  check('1b. the current default is read as unset', preview1.currentDefault === null);

  const apply1 = await bulk.apply({ field: 'thicknessMm', value: 9, collectionId: collection.id }, admin);
  check('1c. apply() updates every variant and writes the catalog default', apply1.updated === collection.products.length && apply1.skipped === 0, apply1);
  const stored = await prisma.collection.findUniqueOrThrow({ where: { id: collection.id } });
  check('1d. the catalog itself now carries the new default', Number(stored.defaultThicknessMm) === 9);
  const variantA = await prisma.product.findUniqueOrThrow({ where: { id: a.id } });
  check('1e. a variant picked up the default and is marked as following it', Number(variantA.thicknessMm) === 9 && variantA.thicknessOverride === false);

  console.log('\n2. a manual exception on one SKU');
  await prisma.product.update({ where: { id: a.id }, data: { thicknessMm: 12, thicknessOverride: true } });

  const preview2 = await bulk.preview({ field: 'thicknessMm', value: 10, collectionId: collection.id });
  check('2a. the overridden variant is listed as excluded, not affected',
    preview2.excluded.some((r) => r.id === a.id) && !preview2.affected.some((r) => r.id === a.id));
  check('2b. the other variants are still affected', preview2.affectedCount === collection.products.length - 1);

  const apply2 = await bulk.apply({ field: 'thicknessMm', value: 10, collectionId: collection.id }, admin);
  check('2c. the catalog update skipped exactly the one manual exception', apply2.skipped === 1 && apply2.skippedProducts[0].id === a.id);
  const untouchedA = await prisma.product.findUniqueOrThrow({ where: { id: a.id } });
  check('2d. the manual exception was NOT silently overwritten', Number(untouchedA.thicknessMm) === 12 && untouchedA.thicknessOverride === true);
  const movedB = await prisma.product.findUniqueOrThrow({ where: { id: b.id } });
  check('2e. the variant that was following the default moved to the new one', Number(movedB.thicknessMm) === 10);

  console.log('\n3. explicitly replacing a manual exception too');
  const preview3 = await bulk.preview({ field: 'thicknessMm', value: 11, collectionId: collection.id, overwriteOverrides: true });
  check('3a. with overwriteOverrides, the preview shows the exception as affected, not excluded',
    preview3.affected.some((r) => r.id === a.id) && preview3.excludedCount === 0);

  const apply3 = await bulk.apply({ field: 'thicknessMm', value: 11, collectionId: collection.id, overwriteOverrides: true }, admin);
  check('3b. nothing is skipped once the caller asked to replace exceptions too', apply3.skipped === 0);
  const forcedA = await prisma.product.findUniqueOrThrow({ where: { id: a.id } });
  check('3c. the formerly-overridden variant now carries the new value and is following the catalog again',
    Number(forcedA.thicknessMm) === 11 && forcedA.thicknessOverride === false);

  console.log('\n4. picking individual SKUs by hand is always a manual override');
  const indiv = await bulk.apply({ field: 'mrp', value: 199.5, productIds: [c.id] }, admin);
  check('4a. the one chosen SKU was updated', indiv.updated === 1 && indiv.mode === 'individual');
  const afterIndiv = await prisma.product.findUniqueOrThrow({ where: { id: c.id } });
  check('4b. it is marked as a manual override even with no catalog default conflict', Number(afterIndiv.mrp) === 199.5 && afterIndiv.mrpOverride === true);

  console.log('\n5. category: the same inheritance rule, detected by comparison (no override column)');
  const floor = await prisma.productCategory.findFirstOrThrow({ where: { code: 'FLOOR' } });
  const wall = await prisma.productCategory.findFirstOrThrow({ where: { code: 'WALL' } });
  await prisma.collection.update({ where: { id: collection.id }, data: { categoryId: floor.id } });
  await prisma.product.updateMany({ where: { collectionId: collection.id }, data: { categoryId: floor.id } });
  // Give every variant what WALL requires too, so the category
  // move itself is the only thing being tested.
  await prisma.product.updateMany({
    where: { collectionId: collection.id },
    data: { finish: 'Matte', colour: 'Grey', thicknessMm: 9 },
  });
  await prisma.product.update({ where: { id: a.id }, data: { categoryId: wall.id } }); // a manual exception

  const preview5 = await bulk.preview({ field: 'categoryId', value: wall.id, collectionId: collection.id });
  check('5a. the variant already on a different category is excluded', preview5.excluded.some((r) => r.id === a.id));
  check('5b. the variants still on the catalog\'s category are affected', preview5.affected.some((r) => r.id === b.id));

  const apply5 = await bulk.apply({ field: 'categoryId', value: wall.id, collectionId: collection.id }, admin);
  check('5c. the catalog\'s category changed', apply5.updated >= 1);
  const movedBCat = await prisma.product.findUniqueOrThrow({ where: { id: b.id } });
  check('5d. a following variant moved to the new category', movedBCat.categoryId === wall.id);

  console.log('\n6. refusals');
  const noTarget = await refused(() => bulk.preview({ field: 'thicknessMm', value: 1 }));
  check('6a. neither a catalog nor a product list is refused', noTarget.threw && noTarget.err.code === 'VALIDATION_FAILED');
  const badField = await refused(() => bulk.preview({ field: 'notAField', value: 1, collectionId: collection.id }));
  check('6b. an unsupported field is refused', badField.threw);
  const badCategory = await refused(() => bulk.apply({ field: 'categoryId', value: '00000000-0000-0000-0000-000000000000', collectionId: collection.id }, admin));
  check('6c. a category that does not exist is refused', badCategory.threw);

  console.log('\n7. every change left an audit trail');
  const auditRows = await prisma.auditLog.count({ where: { entityType: 'Product', summary: { contains: 'Catalog-wide' } } });
  check('7a. catalog-wide updates wrote per-product audit rows', auditRows > 0, auditRows);
  const headAuditRows = await prisma.auditLog.count({ where: { entityType: 'ProductHead', summary: { contains: 'catalog default' } } });
  check('7b. ...and one naming the new catalog default each time', headAuditRows > 0, headAuditRows);
}

try {
  await main();
} catch (err) {
  failures.push('the suite itself threw: ' + err.message);
  console.error('\n' + err.stack);
}

console.log('\n' + '='.repeat(58));
console.log(passed + ' passed, ' + failures.length + ' failed, ' + (passed + failures.length) + ' checks');
if (failures.length) console.log('\nfailed:\n  ' + failures.join('\n  '));
console.log('='.repeat(58));

await disconnect();
process.exit(failures.length ? 1 : 0);
