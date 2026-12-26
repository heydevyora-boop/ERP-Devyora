import { execSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { useTestDatabase, migrate, seed } from './helpers/testdb.mjs';

/* ============================================================
   THE PERSISTENT SCHEDULER
   ============================================================
   runSchedulerTickOnce() is the testable half of
   server/jobs/scheduler.mjs -- the part startScheduler() calls on
   a timer in the real server. Covers: due/not-due, the enabled
   flag, distributed locking (held by another instance, and taken
   over once abandoned), exponential backoff on failure, recovery
   back to success, and the full-reconciliation flag.

   Most of this suite deliberately runs with Google NOT configured
   -- runImportExecution() then reports a real FAILED execution
   (both sources error out) without a single network call, which
   is exactly the controlled failure this suite needs to drive
   the scheduler's own backoff/locking logic. One section near the
   end configures a minimal fixture to prove the success path
   (and the resulting reset back to zero failures) too.
   ============================================================ */

const DB = 'devyora_erp_scheduler_test';

if (!/_scheduler_test$/.test(DB)) {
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
const scheduler = await import('../server/jobs/scheduler.mjs');

let passed = 0;
const failures = [];
function check(label, ok, extra) {
  if (ok) { passed += 1; console.log('  PASS  ' + label); return; }
  failures.push(label);
  console.log('  FAIL  ' + label + (extra === undefined ? '' : '  ' + JSON.stringify(extra).slice(0, 400)));
}

function clearGoogleEnv() {
  delete process.env.ERP_GOOGLE_SERVICE_ACCOUNT;
  delete process.env.ERP_GOOGLE_SHEET_ID;
  delete process.env.ERP_GOOGLE_DRIVE_ROOT_FOLDER_ID;
}

async function main() {
  clearGoogleEnv();

  console.log('\n1. the very first ever tick runs immediately -- nothing configured yet is not "not due"');
  const tick1 = await scheduler.runSchedulerTickOnce();
  check('1a. the tick actually ran', tick1.ran === true, tick1);
  check('1b. with nothing configured, both sources fail -- a real, honest FAILED execution', tick1.result?.status === 'FAILED', tick1);
  const configAfter1 = await prisma.importSchedulerConfig.findFirstOrThrow();
  check('1c. the failure is recorded with a reason', !!configAfter1.lastFailureReason, configAfter1);
  check('1d. consecutiveFailures is now 1', configAfter1.consecutiveFailures === 1, configAfter1);
  check('1e. nextRunAt was pushed into the future (backoff), not left due again immediately',
    configAfter1.nextRunAt > new Date(), configAfter1);
  check('1f. the lock was released -- not left held after the run', configAfter1.lockedAt === null, configAfter1);

  console.log('\n2. immediately after, nothing is due yet -- the backoff is honoured');
  const tick2 = await scheduler.runSchedulerTickOnce();
  check('2a. the tick declines to run', tick2.ran === false && tick2.reason === 'not due', tick2);

  console.log('\n3. forcing it due again escalates the backoff further');
  await prisma.importSchedulerConfig.update({ where: { singleton: true }, data: { nextRunAt: new Date(Date.now() - 1000) } });
  const tick3 = await scheduler.runSchedulerTickOnce();
  check('3a. the tick ran', tick3.ran === true, tick3);
  const configAfter3 = await prisma.importSchedulerConfig.findFirstOrThrow();
  check('3b. consecutiveFailures escalated to 2', configAfter3.consecutiveFailures === 2, configAfter3);
  check('3c. the second backoff is longer than the first',
    (configAfter3.nextRunAt.getTime() - configAfter3.lastRunAt.getTime())
      > (configAfter1.nextRunAt.getTime() - configAfter1.lastRunAt.getTime()),
    { configAfter1, configAfter3 });

  console.log('\n4. disabling the scheduler blocks the automatic tick entirely');
  await prisma.importSchedulerConfig.update({
    where: { singleton: true },
    data: { enabled: false, nextRunAt: new Date(Date.now() - 1000) },
  });
  const tick4 = await scheduler.runSchedulerTickOnce();
  check('4a. the tick declines, reporting disabled', tick4.ran === false && tick4.reason === 'disabled', tick4);
  await prisma.importSchedulerConfig.update({ where: { singleton: true }, data: { enabled: true } });

  console.log('\n5. a lock genuinely held by another (live) instance blocks this one');
  await prisma.importSchedulerConfig.update({
    where: { singleton: true },
    data: { nextRunAt: new Date(Date.now() - 1000), lockedAt: new Date(), lockedBy: 'some-other-live-instance' },
  });
  const tick5 = await scheduler.runSchedulerTickOnce();
  check('5a. the tick declines, reporting the lock', tick5.ran === false && tick5.reason === 'locked by another instance', tick5);
  const configAfter5 = await prisma.importSchedulerConfig.findFirstOrThrow();
  check('5b. the other instance\'s lock is left completely untouched', configAfter5.lockedBy === 'some-other-live-instance', configAfter5);

  console.log('\n6. an ABANDONED lock (older than the timeout) is taken over, not honoured forever');
  await prisma.importSchedulerConfig.update({
    where: { singleton: true },
    data: {
      nextRunAt: new Date(Date.now() - 1000),
      lockedAt: new Date(Date.now() - 20 * 60 * 1000), // 20 minutes ago, over the 15-minute timeout
      lockedBy: 'some-crashed-instance',
    },
  });
  const tick6 = await scheduler.runSchedulerTickOnce();
  check('6a. the tick ran -- the abandoned lock did not block it forever', tick6.ran === true, tick6);
  const configAfter6 = await prisma.importSchedulerConfig.findFirstOrThrow();
  check('6b. the lock is released again afterwards, not left held by the new instance', configAfter6.lockedAt === null, configAfter6);

  console.log('\n7. two overlapping ticks never both claim the run');
  await prisma.importSchedulerConfig.update({ where: { singleton: true }, data: { nextRunAt: new Date(Date.now() - 1000) } });
  const [r1, r2] = await Promise.all([scheduler.runSchedulerTickOnce(), scheduler.runSchedulerTickOnce()]);
  check('7a. exactly one of the two actually ran', [r1, r2].filter((r) => r.ran && !r.threw).length === 1, [r1, r2]);
  // Which exact reason the loser gets (locked vs. no-longer-due,
  // once the winner has already advanced nextRunAt) depends on
  // event-loop timing, not on anything this suite should pin down
  // -- the one guarantee that matters, that it never ran, is 7a.
  check('7b. the other was turned away cleanly, not run concurrently',
    [r1, r2].some((r) => r.ran === false), [r1, r2]);

  console.log('\n8. a genuine success resets the failure streak and advances both timers normally');
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  process.env.ERP_GOOGLE_SERVICE_ACCOUNT = JSON.stringify({
    client_email: 'scheduler-fixture@fixture-project.iam.gserviceaccount.com',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  });
  process.env.ERP_GOOGLE_DRIVE_ROOT_FOLDER_ID = 'root';
  process.env.ERP_GOOGLE_SHEET_ID = 'fixture-spreadsheet-id';
  // Named rather than left to the default: these fixtures carry a
  // MASTER tab, and the default is the tab the real catalogue uses.
  process.env.ERP_GOOGLE_SHEET_TAB = 'MASTER';
  const FOLDER = 'application/vnd.google-apps.folder';
  const DRIVE_TREE = { root: [] }; // an empty, but successfully-read, tree
  const SHEETS_FIXTURE = { properties: { title: 'Fixture' }, sheets: [
    { properties: { title: 'MASTER', sheetId: 0, index: 0, gridProperties: { rowCount: 1, columnCount: 2 } } },
  ] };
  const SHEET_VALUES = { MASTER: [['SKU', 'Name']] }; // header only, zero data rows
  const realFetch = global.fetch;
  global.fetch = async (url) => {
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
    throw new Error('Unmocked fetch in test: ' + u);
  };

  await prisma.importSchedulerConfig.update({
    where: { singleton: true },
    data: { nextRunAt: new Date(Date.now() - 1000), nextFullReconciliationAt: new Date(Date.now() - 1000) },
  });
  const tick8 = await scheduler.runSchedulerTickOnce();
  global.fetch = realFetch;
  check('8a. the tick ran and this time genuinely completed', tick8.ran === true && tick8.result?.status !== 'FAILED', tick8);
  check('8b. the full-reconciliation flag was passed through, since it was due', tick8.result?.isFullReconciliation === true, tick8);
  const configAfter8 = await prisma.importSchedulerConfig.findFirstOrThrow();
  check('8c. consecutiveFailures resets to zero on success', configAfter8.consecutiveFailures === 0, configAfter8);
  check('8d. lastSuccessAt is now set', configAfter8.lastSuccessAt !== null, configAfter8);
  check('8e. nextFullReconciliationAt was pushed forward by the configured hours, not left due',
    configAfter8.nextFullReconciliationAt > new Date(), configAfter8);
  check('8f. nextRunAt was advanced by the ordinary interval, not the backoff curve',
    Math.abs(configAfter8.nextRunAt.getTime() - (Date.now() + configAfter8.intervalMinutes * 60 * 1000)) < 5000,
    configAfter8);

  clearGoogleEnv();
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
