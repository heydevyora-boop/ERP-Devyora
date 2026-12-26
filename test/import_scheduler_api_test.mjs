import { execSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { useTestDatabase, migrate, seed } from './helpers/testdb.mjs';

/* ============================================================
   /api/v1/import-scheduler -- THE ADMIN SCREEN'S API, OVER REAL HTTP
   ============================================================
   Same approach as api_v1_test.mjs: a real Express app on an
   ephemeral port, real fetch() calls, the real permission
   middleware (x-erp-user). Google itself is mocked (as in
   google_integration_test.mjs) so /run, /preview and
   /full-reconciliation exercise the real combined pipeline rather
   than always hitting the "not configured" path.
   ============================================================ */

const DB = 'devyora_erp_scheduler_api_test';

if (!/_scheduler_api_test$/.test(DB)) {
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

async function call(method, path, { body, actor, v = 'v1' } = {}) {
  const res = await fetch(BASE + (v === 'v1' ? '/api/v1' : '/api') + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(actor ? { 'x-erp-user': actor } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

const ADMIN = 'admin@devyora.local';
const MANAGER = 'manager@devyora.local';
const SALES = 'sales@devyora.local';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const FAKE_SERVICE_ACCOUNT = JSON.stringify({
  client_email: 'scheduler-api-fixture@fixture-project.iam.gserviceaccount.com',
  private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
});
const FOLDER = 'application/vnd.google-apps.folder';
const DRIVE_TREE = { root: [{ id: 'brand-sapi', name: 'BrandSApi', mimeType: FOLDER }], 'brand-sapi': [] };
const SHEETS_FIXTURE = { properties: { title: 'Fixture' }, sheets: [
  { properties: { title: 'MASTER', sheetId: 0, index: 0, gridProperties: { rowCount: 1, columnCount: 2 } } },
] };
const SHEET_VALUES = { MASTER: [['SKU', 'Name']] };

const realFetch = global.fetch;
function installFetchFixture() {
  global.fetch = async (url, init) => {
    const u = String(url);
    if (u.startsWith('https://oauth2.googleapis.com/token')) {
      return new Response(JSON.stringify({ access_token: 'fixture-token' }), { status: 200 });
    }
    if (u.includes('/drive/v3/files')) {
      const q = new URL(u).searchParams.get('q') ?? '';
      const parentMatch = q.match(/'([^']+)' in parents/);
      const parentId = parentMatch ? parentMatch[1] : null;
      return new Response(JSON.stringify({ files: DRIVE_TREE[parentId] ?? [] }), { status: 200 });
    }
    if (u.includes('spreadsheets/') && u.includes('fields=properties.title')) {
      return new Response(JSON.stringify(SHEETS_FIXTURE), { status: 200 });
    }
    if (u.includes('spreadsheets/') && u.includes('/values/')) {
      /* A1 notation, as Google reads it: the single quotes that a
         tab name with a space has to be wrapped in are not part of
         the name, and a doubled apostrophe inside them is one. */
      const range = decodeURIComponent(u.split('/values/')[1]);
      const tab = range.startsWith("'") && range.endsWith("'")
        ? range.slice(1, -1).replace(/''/g, "'")
        : range;
      return new Response(JSON.stringify({ values: SHEET_VALUES[tab] ?? null }), { status: 200 });
    }
    // Anything else -- in particular, this suite's OWN calls to its
    // test server at BASE -- goes through untouched. Only requests
    // that look like real Google API calls are intercepted.
    return realFetch(url, init);
  };
}

async function main() {
  console.log('\n1. GET /config before anything has ever configured it -- sensible defaults, Asia/Kolkata displayed');
  const config1 = await call('GET', '/import-scheduler/config', { actor: MANAGER });
  check('1a. 200, enabled by default', config1.status === 200 && config1.json.data.enabled === true, config1.json);
  check('1b. the default interval and safety limit match the schema defaults', config1.json.data.intervalMinutes === 30 && config1.json.data.maxArchivePercent === 40, config1.json);
  check('1c. displayTimezone is Asia/Kolkata', config1.json.data.displayTimezone === 'Asia/Kolkata', config1.json);

  console.log('\n2. permission enforcement: import:configure is required to CHANGE the schedule, not just view it');
  const patchForbidden = await call('PATCH', '/import-scheduler/config', { actor: SALES, body: { intervalMinutes: 15 } });
  check('2a. a sales-desk actor is refused (403)', patchForbidden.status === 403, patchForbidden);
  const patchAllowed = await call('PATCH', '/import-scheduler/config', { actor: MANAGER, body: { intervalMinutes: 15, maxArchivePercent: 55 } });
  check('2b. a manager (import:configure) can change it', patchAllowed.status === 200 && patchAllowed.json.data.intervalMinutes === 15, patchAllowed.json);
  check('2c. the safety limit change took too', patchAllowed.json.data.maxArchivePercent === 55, patchAllowed.json);
  const viewForbidden = await call('GET', '/import-scheduler/config', { actor: SALES });
  check('2d. a sales-desk actor cannot even VIEW the config (catalog:drive_sync)', viewForbidden.status === 403, viewForbidden);

  console.log('\n3. GET /source-status -- nothing configured yet');
  const sourceStatus1 = await call('GET', '/import-scheduler/source-status', { actor: ADMIN });
  check('3a. both report not configured', sourceStatus1.json.data.sheets.configured === false && sourceStatus1.json.data.drive.configured === false, sourceStatus1.json);

  console.log('\n4. POST /preview writes nothing to the Product Master');
  installFetchFixture();
  process.env.ERP_GOOGLE_SERVICE_ACCOUNT = FAKE_SERVICE_ACCOUNT;
  process.env.ERP_GOOGLE_DRIVE_ROOT_FOLDER_ID = 'root';
  process.env.ERP_GOOGLE_SHEET_ID = 'fixture-spreadsheet-id';
  // Named rather than left to the default: these fixtures carry a
  // MASTER tab, and the default is the tab the real catalogue uses.
  process.env.ERP_GOOGLE_SHEET_TAB = 'MASTER';
  const beforeBrandCount = await prisma.brand.count();
  const preview = await call('POST', '/import-scheduler/preview', { actor: MANAGER });
  check('4a. 200, carries both sides', preview.status === 200 && !!preview.json.data.drive && !!preview.json.data.sheets, preview.json);
  check('4b. preview creates no Brand', await prisma.brand.count() === beforeBrandCount);

  console.log('\n5. POST /run -- a real MANUAL combined execution, over HTTP');
  const run = await call('POST', '/import-scheduler/run', { actor: MANAGER });
  check('5a. 201', run.status === 201, run);
  check('5b. triggerType MANUAL, both batches linked', run.json.data.triggerType === 'MANUAL' && !!run.json.data.driveBatchId && !!run.json.data.sheetsBatchId, run.json);
  const executionId = run.json.data.id;

  console.log('\n6. GET /executions and /executions/:id see the SAME run just created');
  const list = await call('GET', '/import-scheduler/executions', { actor: MANAGER });
  check('6a. the just-created execution is in the list', list.json.data.rows.some((r) => r.id === executionId), list.json);
  const one = await call('GET', '/import-scheduler/executions/' + executionId, { actor: MANAGER });
  check('6b. fetching it directly returns the same execution, with its linked batches', one.json.data.id === executionId && !!one.json.data.driveBatch && !!one.json.data.sheetsBatch, one.json);
  const missing = await call('GET', '/import-scheduler/executions/00000000-0000-0000-0000-000000000000', { actor: MANAGER });
  check('6c. a nonexistent execution id is a clean 404', missing.status === 404, missing);

  console.log('\n7. POST /full-reconciliation -- same pipeline, flagged as the deliberate full pass');
  const full = await call('POST', '/import-scheduler/full-reconciliation', { actor: MANAGER });
  check('7a. 201, isFullReconciliation true', full.status === 201 && full.json.data.isFullReconciliation === true, full.json);

  console.log('\n8. GET /status -- nothing left running after a completed call');
  const status = await call('GET', '/import-scheduler/status', { actor: MANAGER });
  check('8a. isCurrentlyRunning is false once the HTTP call has returned', status.json.data.isCurrentlyRunning === false, status.json);

  console.log('\n9. POST /run and /preview are refused for a sales-desk actor (catalog:drive_sync required)');
  const runForbidden = await call('POST', '/import-scheduler/run', { actor: SALES });
  check('9a. 403', runForbidden.status === 403, runForbidden);

  delete process.env.ERP_GOOGLE_SERVICE_ACCOUNT;
  delete process.env.ERP_GOOGLE_SHEET_ID;
  delete process.env.ERP_GOOGLE_DRIVE_ROOT_FOLDER_ID;
  global.fetch = realFetch;
  server.close();
  await disconnect();

  console.log('\n' + passed + ' passed, ' + failures.length + ' failed.');
  if (failures.length > 0) {
    console.log('failed:\n  ' + failures.join('\n  '));
    process.exit(1);
  }
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
