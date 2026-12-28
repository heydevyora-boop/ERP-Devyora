import { randomUUID } from 'node:crypto';
import { prisma } from '../../db/client.mjs';
import { ensureSystemActor } from '../import/engine.mjs';
import { runImportExecution } from '../import/reconciliation.mjs';
import { kickOutboxWorker } from './outboxWorker.mjs';

/* ============================================================
   THE PERSISTENT, DB-BACKED SCHEDULER
   ============================================================
   REPLACES server/jobs/autoSync.mjs's setInterval-in-Express-
   process approach. setInterval still appears below, but only as
   a cheap in-process POLLER that asks the database "is anything
   due yet?" every minute -- it holds no state of its own. The
   real schedule -- nextRunAt, nextFullReconciliationAt, who (if
   anyone) is currently running a pass, how many times it has
   failed in a row -- lives entirely on the ImportSchedulerConfig
   singleton row. A restart just re-reads that same row: nothing
   is lost, nothing double-fires, and a pass that was already
   overdue when the process came back up runs on the very first
   poll.

   LOCKING. Before running anything, an instance must WIN the lock
   with a single conditional UPDATE (lockedAt/lockedBy, guarded by
   its own instance id on release) -- the same "the status move IS
   the lock" pattern engine.mjs's confirm() already uses for one
   import batch, here guarding one scheduler tick across however
   many app instances are running. A lock older than
   LOCK_TIMEOUT_MINUTES is treated as abandoned (the instance
   holding it crashed mid-run) and may be taken over.

   RETRIES. A failed pass backs off exponentially
   (2^consecutiveFailures minutes, capped) up to MAX_RETRY_ATTEMPTS
   in a row; past that it stops trying to catch up early and simply
   waits for the next ordinary interval, so a genuinely broken
   source cannot turn into a tight failure loop.

   WHAT COUNTS AS "DUE" NEVER CHANGES WHAT EITHER PIPELINE DOES.
   Drive and Sheets each already read their COMPLETE source on
   every run (see reconciliation.mjs) -- isFullReconciliation is
   bookkeeping for the admin screen and this scheduler's own 24h
   timer, not a different, deeper scan.
   ============================================================ */

const POLL_INTERVAL_MS = 60_000;
const LOCK_TIMEOUT_MINUTES = 15;
const MAX_RETRY_ATTEMPTS = 5;
const MAX_BACKOFF_MINUTES = 120;

const INSTANCE_ID = randomUUID();

function addMinutes(date, minutes) {
  return new Date(date.getTime() + minutes * 60 * 1000);
}
function addHours(date, hours) {
  return new Date(date.getTime() + hours * 60 * 60 * 1000);
}
function backoffMinutes(consecutiveFailures) {
  return Math.min(2 ** consecutiveFailures, MAX_BACKOFF_MINUTES);
}

/** Get-or-create the one configuration row. Every field a caller
 *  does not set gets the schema's own sensible default, so a
 *  scheduler tick (or the settings screen) run before anyone has
 *  ever configured anything is exactly as safe as one run after. */
export async function ensureSchedulerConfig() {
  return prisma.importSchedulerConfig.upsert({
    where: { singleton: true },
    create: { singleton: true },
    update: {},
  });
}

/** Asia/Kolkata is the DISPLAYED timezone for schedule info -- the
 *  database itself stores plain UTC instants, as every other
 *  timestamp in this schema does. Formats null through untouched,
 *  so a screen can show "not yet scheduled" itself. */
export function toDisplayTimezone(date) {
  if (!date) return null;
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    dateStyle: 'medium',
    timeStyle: 'medium',
  }).format(date);
}

/**
 * Claim the lock AND confirm something is actually due, in the
 * SAME atomic UPDATE.
 *
 * Checking "is it due?" and then separately claiming the lock --
 * as two awaited steps -- leaves a real gap between them: a second
 * instance can finish its own entire claim-run-release cycle
 * inside that gap (especially on a fast failure, like Google not
 * being configured at all) and then claim the now-released lock
 * for a run that is no longer actually due. Folding the due-check
 * into the lock claim's own WHERE clause closes that gap: nothing
 * in between the read and the write can happen, because there is
 * nothing in between -- it is one statement.
 */
async function claimLockIfDue(now) {
  const cutoff = new Date(now.getTime() - LOCK_TIMEOUT_MINUTES * 60 * 1000);
  const claimed = await prisma.importSchedulerConfig.updateMany({
    where: {
      singleton: true,
      enabled: true,
      AND: [
        { OR: [{ lockedAt: null }, { lockedAt: { lt: cutoff } }] },
        { OR: [
          { nextRunAt: null }, { nextRunAt: { lte: now } },
          { nextFullReconciliationAt: null }, { nextFullReconciliationAt: { lte: now } },
        ] },
      ],
    },
    data: { lockedAt: now, lockedBy: INSTANCE_ID },
  });
  return claimed.count === 1;
}

/** Only releases a lock THIS instance actually holds -- an
 *  instance that took over an abandoned lock while this one was
 *  still (very slowly) finishing must never have its own, newer
 *  claim cleared out from under it. */
async function releaseLock() {
  await prisma.importSchedulerConfig.updateMany({
    where: { singleton: true, lockedBy: INSTANCE_ID },
    data: { lockedAt: null, lockedBy: null },
  });
}

function summariseFailure(result) {
  const errors = [];
  if (result.errorDetails?.drive) errors.push('Drive: ' + result.errorDetails.drive);
  if (result.errorDetails?.sheets) errors.push('Sheets: ' + result.errorDetails.sheets);
  return errors.join(' | ').slice(0, 1000) || ('Execution ended ' + result.status + '.');
}

async function recordOutcome(result, ranFullReconciliation) {
  const config = await prisma.importSchedulerConfig.findFirstOrThrow();
  const now = new Date();
  const failed = result.status === 'FAILED';

  const data = {
    lastRunAt: now,
    nextRunAt: addMinutes(now, config.intervalMinutes),
  };
  if (ranFullReconciliation) {
    data.nextFullReconciliationAt = addHours(now, config.fullReconciliationIntervalHours);
  }

  if (failed) {
    const consecutiveFailures = config.consecutiveFailures + 1;
    data.lastFailureAt = now;
    data.lastFailureReason = summariseFailure(result);
    data.consecutiveFailures = consecutiveFailures;
    // Past MAX_RETRY_ATTEMPTS in a row, stop trying to catch up
    // early -- just wait for the next ordinary interval, same as
    // nextRunAt was already set to above.
    if (consecutiveFailures <= MAX_RETRY_ATTEMPTS) {
      data.nextRunAt = addMinutes(now, backoffMinutes(consecutiveFailures));
    }
  } else {
    data.lastSuccessAt = now;
    data.consecutiveFailures = 0;
  }

  await prisma.importSchedulerConfig.update({ where: { singleton: true }, data });
}

/** A thrown exception here is NOT the same as runImportExecution
 *  reporting its own FAILED status -- that one already caught and
 *  recorded both sources' own errors without throwing. Reaching
 *  this handler means something broke around the execution itself
 *  (e.g. the database was briefly unreachable), so it gets the
 *  same backoff treatment, recorded honestly as a scheduler-level
 *  failure rather than attributed to either source. */
async function recordSchedulerFailure(err) {
  const config = await prisma.importSchedulerConfig.findFirstOrThrow();
  const now = new Date();
  const consecutiveFailures = config.consecutiveFailures + 1;
  await prisma.importSchedulerConfig.update({
    where: { singleton: true },
    data: {
      lastRunAt: now,
      lastFailureAt: now,
      lastFailureReason: String(err.message ?? err).slice(0, 1000),
      consecutiveFailures,
      nextRunAt: addMinutes(now, consecutiveFailures <= MAX_RETRY_ATTEMPTS
        ? backoffMinutes(consecutiveFailures)
        : config.intervalMinutes),
    },
  });
}

/**
 * One poll: claim the lock only if something is actually due, run
 * it, record the outcome, release the lock. Exported so a test (or
 * an admin "run now" acting through the scheduler rather than
 * bypassing it) can call exactly what the timer below calls,
 * without waiting on the timer itself.
 */
export async function runSchedulerTickOnce() {
  await ensureSchedulerConfig();
  const now = new Date();

  const claimed = await claimLockIfDue(now);
  if (!claimed) {
    // Lost the race, or genuinely nothing to do -- read back to
    // report WHY honestly. Diagnostic only: correctness never
    // depends on this second read, only the atomic claim above.
    const config = await prisma.importSchedulerConfig.findFirstOrThrow();
    if (!config.enabled) return { ran: false, reason: 'disabled' };
    const runDue = !config.nextRunAt || config.nextRunAt <= now;
    const fullDue = !config.nextFullReconciliationAt || config.nextFullReconciliationAt <= now;
    if (!runDue && !fullDue) return { ran: false, reason: 'not due' };
    return { ran: false, reason: 'locked by another instance' };
  }

  // Now holding the lock exclusively -- read the reason it was
  // due, fixed at the moment of the claim above.
  const config = await prisma.importSchedulerConfig.findFirstOrThrow();
  const fullDue = !config.nextFullReconciliationAt || config.nextFullReconciliationAt <= now;

  try {
    const actor = await ensureSystemActor();
    const result = await runImportExecution({ triggerType: 'SCHEDULED', isFullReconciliation: fullDue, actor });
    await recordOutcome(result, fullDue);
    /* A scheduled run corrects products without any request being
       made, so nothing else tells the outbound queue to look. The
       database trigger has queued whatever this run changed; this
       is what stops it waiting out the poller's idle gap before
       the other ERP hears about it. */
    kickOutboxWorker();
    return { ran: true, result };
  } catch (err) {
    await recordSchedulerFailure(err);
    return { ran: true, threw: true, error: err };
  } finally {
    await releaseLock();
  }
}

let pollHandle = null;

/** Starts the recurring poll. Call once, from the real server
 *  entrypoint only (server/index.mjs) -- never from app.mjs, which
 *  every test imports directly and must not acquire a background
 *  timer hitting real Google APIs just by being imported. */
export function startScheduler() {
  if (pollHandle) return pollHandle;
  console.log('[scheduler] polling every ' + (POLL_INTERVAL_MS / 1000) + 's for a due Drive/Sheets pass');
  runSchedulerTickOnce().catch((err) => console.error('[scheduler] tick failed:', err));
  pollHandle = setInterval(() => {
    runSchedulerTickOnce().catch((err) => console.error('[scheduler] tick failed:', err));
  }, POLL_INTERVAL_MS);
  return pollHandle;
}

/** Stops the recurring poll. Exported for tests; nothing in the
 *  real server currently calls this. */
export function stopScheduler() {
  if (pollHandle) {
    clearInterval(pollHandle);
    pollHandle = null;
  }
}
