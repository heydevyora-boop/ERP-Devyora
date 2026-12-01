import { prisma, disconnect } from './db/client.mjs';
import fs from 'node:fs';

const DEMO_BRANDS = ['Somany', 'Morson', 'Simpolo', 'Varmora'];
const DRY_RUN = process.env.DRY_RUN !== 'false'; // default: dry run

const brands = await prisma.brand.findMany({
  where: { name: { in: DEMO_BRANDS } },
  include: {
    products: { include: { images: true, inventory: true, stockEntries: true } },
    productLines: true,
    collections: true,
  },
});

fs.writeFileSync('./demo-data-backup.json', JSON.stringify(brands, null, 2));
console.log('Backup saved: demo-data-backup.json');
for (const b of brands) console.log(' -', b.name, '->', b.products.length, 'products');

if (DRY_RUN) {
  console.log('\nDRY RUN -- nothing deleted. Review demo-data-backup.json, then re-run with DRY_RUN=false to actually delete.');
  await disconnect();
  process.exit(0);
}

const productIds = brands.flatMap((b) => b.products.map((p) => p.id));
const lineIds = brands.flatMap((b) => b.productLines.map((l) => l.id));
const collectionIds = brands.flatMap((b) => b.collections.map((c) => c.id));
const brandIds = brands.map((b) => b.id);

await prisma.$transaction(async (tx) => {
  await tx.stockLedgerEntry.deleteMany({ where: { productId: { in: productIds } } });
  await tx.inventoryBalance.deleteMany({ where: { productId: { in: productIds } } });
  await tx.productImage.deleteMany({ where: { productId: { in: productIds } } });
  await tx.product.deleteMany({ where: { id: { in: productIds } } });
  await tx.productLine.deleteMany({ where: { id: { in: lineIds } } });
  await tx.collection.deleteMany({ where: { id: { in: collectionIds } } });
  await tx.brand.deleteMany({ where: { id: { in: brandIds } } });
});

console.log('Deleted:', productIds.length, 'products,', lineIds.length, 'lines,', collectionIds.length, 'collections,', brandIds.length, 'brands.');
await disconnect();