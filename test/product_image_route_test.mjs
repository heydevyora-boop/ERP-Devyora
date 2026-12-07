import { execSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { useTestDatabase, migrate, seed } from './helpers/testdb.mjs';

/* ============================================================
   GET /api/v1/products/:id/image -- NEVER A STALE DRIVE LINK
   ============================================================
   Google's own thumbnailLink is signed and time-limited (see
   server/import/googleDrive.mjs's own doc comment on it): a
   product whose imageUrl stored that link directly eventually
   shows nothing, with no error anywhere a person would see it --
   exactly what happened in production. This route exists so an
   <img src> never points at that link directly: it always asks
   this endpoint, which asks Google for a FRESH thumbnail right
   now (driveFileId present), falls back to whatever is already
   on file (an older product not yet backfilled), or 404s.
   ============================================================ */

const DB = 'devyora_erp_product_image_test';

if (!/_product_image_test$/.test(DB)) {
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

const { createApp } = await import('../server/app.mjs');
const { prisma, disconnect } = await import('../db/client.mjs');

const app = createApp();
const server = await new Promise((resolve) => {
  const s = app.listen(0, '127.0.0.1', () => resolve(s));
});
const PORT = server.address().port;
const BASE = 'http://127.0.0.1:' + PORT;

let passed = 0;
const failures = [];
function check(label, ok, extra) {
  if (ok) { passed += 1; console.log('  PASS  ' + label); return; }
  failures.push(label);
  console.log('  FAIL  ' + label + (extra === undefined ? '' : '  ' + JSON.stringify(extra).slice(0, 400)));
}

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const FAKE_SERVICE_ACCOUNT = JSON.stringify({
  client_email: 'image-route-fixture@fixture-project.iam.gserviceaccount.com',
  private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
});

// How many times Drive's own single-file endpoint was actually hit --
// proves the in-memory cache really avoids repeat network calls.
let driveFileFetches = 0;
const DRIVE_FILES = {
  'file-fresh': { thumbnailLink: 'https://drive.example/FRESH/file-fresh?token=live-right-now' },
};

const realFetch = global.fetch;
global.fetch = async (url, init) => {
  const u = String(url);
  if (u.startsWith('https://oauth2.googleapis.com/token')) {
    return new Response(JSON.stringify({ access_token: 'fixture-token' }), { status: 200 });
  }
  if (u.includes('/drive/v3/files/')) {
    driveFileFetches += 1;
    const fileId = decodeURIComponent(new URL(u).pathname.split('/drive/v3/files/')[1]);
    const file = DRIVE_FILES[fileId];
    if (!file) return new Response(JSON.stringify({ error: 'not found' }), { status: 404 });
    return new Response(JSON.stringify(file), { status: 200 });
  }
  // Anything else (including this file's own calls to its ephemeral
  // test server) goes through to the real network, same rule
  // import_scheduler_api_test.mjs uses for the same reason.
  return realFetch(url, init);
};
process.env.ERP_GOOGLE_SERVICE_ACCOUNT = FAKE_SERVICE_ACCOUNT;

try {
  const brand = await prisma.brand.create({ data: { code: 'IMGB', name: 'Image Route Brand' } });
  const category = await prisma.productCategory.create({ data: { code: 'IMGC', name: 'Image Route Category' } });
  const base = { brandId: brand.id, categoryId: category.id, size: '600x600mm', purchasePrice: 0, sellingPrice: 100 };

  const withDriveFileId = await prisma.product.create({
    data: { ...base, sku: 'IMG-FRESH', name: 'Fresh', imageUrl: 'https://drive.example/STALE/old-link-from-last-week', driveFileId: 'file-fresh' },
  });
  const legacyOnly = await prisma.product.create({
    data: { ...base, sku: 'IMG-LEGACY', name: 'Legacy', imageUrl: 'https://drive.example/STALE/legacy-link', driveFileId: null },
  });
  const noImage = await prisma.product.create({ data: { ...base, sku: 'IMG-NONE', name: 'No image' } });

  async function imageResponse(id) {
    return fetch(BASE + '/api/v1/products/' + id + '/image', { redirect: 'manual' });
  }

  const freshRes = await imageResponse(withDriveFileId.id);
  check('1a. a product with a known Drive file redirects to a FRESH thumbnail, not the stale one stored on it',
    freshRes.status === 302 && freshRes.headers.get('location') === DRIVE_FILES['file-fresh'].thumbnailLink,
    { status: freshRes.status, location: freshRes.headers.get('location') });

  const fetchesAfterFirst = driveFileFetches;
  await imageResponse(withDriveFileId.id);
  check('1b. a second request for the same file reuses the cached thumbnail -- no second call to Drive',
    driveFileFetches === fetchesAfterFirst, { before: fetchesAfterFirst, after: driveFileFetches });

  const legacyRes = await imageResponse(legacyOnly.id);
  check('2a. a product imported before this existed (no driveFileId) falls back to whatever imageUrl is already on file',
    legacyRes.status === 302 && legacyRes.headers.get('location') === 'https://drive.example/STALE/legacy-link',
    { status: legacyRes.status, location: legacyRes.headers.get('location') });

  const noneRes = await imageResponse(noImage.id);
  check('3a. a product with neither driveFileId nor imageUrl 404s, rather than redirecting anywhere',
    noneRes.status === 404, noneRes.status);

  const missingRes = await imageResponse('00000000-0000-0000-0000-000000000000');
  check('4a. a product id that does not exist also 404s', missingRes.status === 404, missingRes.status);
} finally {
  global.fetch = realFetch;
  delete process.env.ERP_GOOGLE_SERVICE_ACCOUNT;
  server.close();
  console.log('\n' + passed + '/' + (passed + failures.length) + ' checks passed');
  if (failures.length) {
    console.log('failed:\n  ' + failures.join('\n  '));
    process.exitCode = 1;
  }
  await disconnect();
}
