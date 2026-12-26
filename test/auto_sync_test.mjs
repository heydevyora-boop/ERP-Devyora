import { execSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { useTestDatabase, migrate, seed } from './helpers/testdb.mjs';

/* ============================================================
   BACKGROUND AUTO-SYNC TICK
   ============================================================
   runAutoSyncTick() is the testable half of server/jobs/autoSync.mjs
   -- the part startAutoSync() calls on a timer in the real server.
   Against mocked fetch, never real Google. Covers: both sources
   configured, each one configured alone, neither configured (a
   clean no-op, not an error), one half failing without blocking
   the other, and no two ticks running at once.
   ============================================================ */

const DB = 'devyora_erp_autosync_test';

if (!/_autosync_test$/.test(DB)) {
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
const autoSync = await import('../server/jobs/autoSync.mjs');

let passed = 0;
const failures = [];
function check(label, ok, extra) {
  if (ok) { passed += 1; console.log('  PASS  ' + label); return; }
  failures.push(label);
  console.log('  FAIL  ' + label + (extra === undefined ? '' : '  ' + JSON.stringify(extra).slice(0, 400)));
}

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const FAKE_SERVICE_ACCOUNT = JSON.stringify({
  client_email: 'erp-fixture@fixture-project.iam.gserviceaccount.com',
  private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
});

const FOLDER = 'application/vnd.google-apps.folder';
const DRIVE_TREE = {
  root: [{ id: 'brand-auto', name: 'BrandAuto', mimeType: FOLDER }],
  'brand-auto': [{ id: 'catalog-auto', name: 'CatalogAuto', mimeType: FOLDER }],
  'catalog-auto': [],
};

const SHEETS_FIXTURE = { properties: { title: 'Fixture' }, sheets: [
  { properties: { title: 'MASTER', sheetId: 0, index: 0, gridProperties: { rowCount: 10, columnCount: 2 } } },
] };
const SHEET_VALUES = { MASTER: [['SKU', 'Name']] }; // header only -- zero data rows, nothing to import

let driveCalls = 0;
let sheetsCalls = 0;
let failDrive = false;
let failSheets = false;

const realFetch = global.fetch;
function installFetchFixture() {
  global.fetch = async (url) => {
    const u = String(url);
    if (u.startsWith('https://oauth2.googleapis.com/token')) {
      return new Response(JSON.stringify({ access_token: 'fixture-token' }), { status: 200 });
    }
    if (u.includes('/drive/v3/files')) {
      driveCalls += 1;
      if (failDrive) return new Response('boom', { status: 500 });
      const q = new URL(u).searchParams.get('q') ?? '';
      const parentMatch = q.match(/'([^']+)' in parents/);
      const parentId = parentMatch ? parentMatch[1] : null;
      const files = DRIVE_TREE[parentId] ?? [];
      return new Response(JSON.stringify({ files }), { status: 200 });
    }
    if (u.includes('spreadsheets/') && u.includes('fields=properties.title')) {
      sheetsCalls += 1;
      if (failSheets) return new Response('boom', { status: 500 });
      return new Response(JSON.stringify(SHEETS_FIXTURE), { status: 200 });
    }
    if (u.includes('spreadsheets/') && u.includes('/values/')) {
      sheetsCalls += 1;
      if (failSheets) return new Response('boom', { status: 500 });
      /* A1 notation, as Google reads it: the single quotes that a
         tab name with a space has to be wrapped in are not part of
         the name, and a doubled apostrophe inside them is one. */
      const range = decodeURIComponent(u.split('/values/')[1]);
      const tab = range.startsWith("'") && range.endsWith("'")
        ? range.slice(1, -1).replace(/''/g, "'")
        : range;
      return new Response(JSON.stringify({ values: SHEET_VALUES[tab] }), { status: 200 });
    }
    throw new Error('Unmocked fetch in test: ' + u);
  };
}
function restoreFetch() { global.fetch = realFetch; }

function clearGoogleEnv() {
  delete process.env.ERP_GOOGLE_SERVICE_ACCOUNT;
  delete process.env.ERP_GOOGLE_SHEET_ID;
  delete process.env.ERP_GOOGLE_DRIVE_ROOT_FOLDER_ID;
}

async function main() {
  installFetchFixture();

  console.log('\n1. neither source configured -- a clean no-op, not an error');
  clearGoogleEnv();
  const noneResult = await autoSync.runAutoSyncTick();
  check('1a. drive is left untouched', noneResult.drive === null, noneResult);
  check('1b. sheets is left untouched', noneResult.sheets === null, noneResult);
  check('1c. neither fetch was ever called', driveCalls === 0 && sheetsCalls === 0, { driveCalls, sheetsCalls });

  console.log('\n2. only Drive configured');
  process.env.ERP_GOOGLE_SERVICE_ACCOUNT = FAKE_SERVICE_ACCOUNT;
  process.env.ERP_GOOGLE_DRIVE_ROOT_FOLDER_ID = 'root';
  const driveOnlyResult = await autoSync.runAutoSyncTick();
  check('2a. drive ran and reports success', driveOnlyResult.drive && driveOnlyResult.drive.status !== undefined, driveOnlyResult);
  check('2b. sheets was never touched (not configured)', driveOnlyResult.sheets === null, driveOnlyResult);
  check('2c. the system actor now exists for the audit trail', (
    await prisma.user.findUnique({ where: { email: 'automated-sync@devyora.internal' } })
  ) !== null);

  console.log('\n3. both Drive and Sheets configured');
  driveCalls = 0; sheetsCalls = 0;
  process.env.ERP_GOOGLE_SERVICE_ACCOUNT = FAKE_SERVICE_ACCOUNT;
  process.env.ERP_GOOGLE_SHEET_ID = 'fixture-spreadsheet-id';
  // Named rather than left to the default: these fixtures carry a
  // MASTER tab, and the default is the tab the real catalogue uses.
  process.env.ERP_GOOGLE_SHEET_TAB = 'MASTER';
  const bothResult = await autoSync.runAutoSyncTick();
  check('3a. drive ran', bothResult.drive && bothResult.drive.status !== undefined, bothResult);
  check('3b. sheets ran (prepare+confirm) and reports a result', bothResult.sheets && bothResult.sheets.status !== undefined, bothResult);
  check('3c. both fetch paths were actually exercised', driveCalls > 0 && sheetsCalls > 0, { driveCalls, sheetsCalls });

  console.log('\n4. Drive fails -- Sheets still runs, and the failure is reported, not thrown');
  failDrive = true;
  let threw4 = false;
  let result4;
  try { result4 = await autoSync.runAutoSyncTick(); } catch { threw4 = true; }
  check('4a. runAutoSyncTick never throws, even when a source errors', threw4 === false);
  check('4b. the Drive failure is reported on the result', result4 && result4.drive && result4.drive.error !== undefined, result4);
  check('4c. Sheets still ran despite the Drive failure', result4 && result4.sheets && result4.sheets.status !== undefined, result4);
  failDrive = false;

  console.log('\n5. Sheets fails -- Drive still runs');
  failSheets = true;
  const result5 = await autoSync.runAutoSyncTick();
  check('5a. the Sheets failure is reported on the result', result5.sheets && result5.sheets.error !== undefined, result5);
  check('5b. Drive still ran despite the Sheets failure', result5.drive && result5.drive.status !== undefined, result5);
  failSheets = false;

  console.log('\n6. two overlapping ticks never run at once');
  let inFlight = 0;
  let sawOverlap = false;
  const originalFetch = global.fetch;
  global.fetch = async (...args) => {
    inFlight += 1;
    if (inFlight > 1) sawOverlap = true;
    try { return await originalFetch(...args); } finally { inFlight -= 1; }
  };
  const [first, second] = await Promise.all([autoSync.runAutoSyncTick(), autoSync.runAutoSyncTick()]);
  global.fetch = originalFetch;
  check('6a. the overlapping call is turned away, not run concurrently', !sawOverlap);
  check('6b. exactly one of the two calls actually ran, the other was skipped',
    [first, second].filter((r) => r.skipped).length === 1, [first, second]);

  restoreFetch();
  clearGoogleEnv();
  await disconnect();

  console.log('\n' + passed + ' passed, ' + failures.length + ' failed.');
  if (failures.length > 0) {
    console.log('Failed: ' + failures.join(', '));
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
