import * as outbox from '../services/outbox.service.mjs';

/* ============================================================
   OUTBOX POLLER — PUSHES QUEUED INTEGRATION EVENTS
   ============================================================
   IntegrationEvent rows are written inside the same transaction
   as the product change (or by the initial full-sync route).
   Nothing ever called processPending() on a timer before this
   file, so a full-sync that queued hundreds of products only got
   the first page processed if the UI happened to stay open long
   enough for one POST /integration/events/process. Everything
   else sat PENDING forever, and FAILED rows only moved again
   when someone clicked Retry.

   This poller is the missing half: every OUTBOX_POLL_INTERVAL_MS
   it drains a batch of due PENDING/FAILED events through the
   same processPending() the UI already uses. Safe to start from
   server/index.mjs only (never from app.mjs — tests import that
   and must not open a background timer against a real adapter).

   ERP_OUTBOX_WORKER_ENABLED  "false" turns this off. Default: on.
   ERP_OUTBOX_POLL_SECONDS    how often when IDLE. Default: 30.
   ERP_OUTBOX_BUSY_MS         how soon after a tick that sent
                              something. Default: 1000.
   ERP_OUTBOX_BATCH_SIZE      events per tick. Default: 25.
   ============================================================ */

const DEFAULT_POLL_SECONDS = 30;
const DEFAULT_BATCH_SIZE = 25;
/* How soon to look again after a tick that actually sent
   something. Short enough that a person editing Product Master
   sees the other ERP keep up; long enough that draining a bulk
   correction does not become a tight loop. */
const DEFAULT_BUSY_MS = 1000;
/* A beat, not zero: several writes usually arrive together (a
   bulk correction is one request, but a person saving a form can
   be two or three), and one wake-up should carry all of them. */
const KICK_DELAY_MS = 150;

let running = false;
let timer = null;
/* Set by startOutboxWorker(); how the kick below reaches the
   running poller's own scheduling. Null when no poller is running
   (every test that imports this file, and a deployment with
   ERP_OUTBOX_WORKER_ENABLED=false), which is what makes the kick
   a no-op there rather than an accidental second worker. */
let scheduleNext = null;

export async function runOutboxTick() {
  if (running) return { skipped: 'already running' };
  running = true;
  try {
    const limit = Number(process.env.ERP_OUTBOX_BATCH_SIZE) > 0
      ? Number(process.env.ERP_OUTBOX_BATCH_SIZE)
      : DEFAULT_BATCH_SIZE;
    const results = await outbox.processPending({ limit });
    const sent = results.filter((r) => r.status === 'SENT').length;
    const failed = results.filter((r) => r.status === 'FAILED').length;
    const skipped = results.filter((r) => r.status === 'SKIPPED').length;
    if (results.length) {
      console.log(
        '[outbox] processed ' + results.length
        + ' (sent=' + sent + ' failed=' + failed + ' skipped=' + skipped + ')',
      );
    }
    return { processed: results.length, sent, failed, skipped };
  } catch (err) {
    console.error('[outbox] tick failed:', err?.message ?? err);
    return { error: String(err?.message ?? err) };
  } finally {
    running = false;
  }
}

/**
 * Start the poller. Call once from server/index.mjs.
 *
 * IT PACES ITSELF. A fixed 30-second interval meant a correction
 * made in Product Master sat for up to half a minute before the
 * other ERP heard about it, and a bulk correction over a real
 * catalogue -- now that every write queues, not just two code
 * paths -- drained 25 events every 30 seconds, which is half an
 * hour for 1,500 products. Neither is "live".
 *
 * Polling every second instead would fix the delay and spend the
 * whole day asking an empty queue whether anything had happened,
 * on a free-tier database where that cost is real and was already
 * once a reason to switch this worker off entirely.
 *
 * So the gap depends on whether there is work. A tick that found
 * events looks again almost immediately -- a change usually
 * arrives with others, and the queue is rarely one deep. A tick
 * that found nothing waits the full idle interval. An edit made
 * while the queue is quiet therefore goes out within about a
 * second of the previous tick, and a quiet catalogue is as cheap
 * as it was before.
 */
export function startOutboxWorker() {
  if (String(process.env.ERP_OUTBOX_WORKER_ENABLED ?? 'true').toLowerCase() === 'false') {
    console.log('[outbox] worker disabled (ERP_OUTBOX_WORKER_ENABLED=false)');
    return null;
  }
  const idleSeconds = Number(process.env.ERP_OUTBOX_POLL_SECONDS) > 0
    ? Number(process.env.ERP_OUTBOX_POLL_SECONDS)
    : DEFAULT_POLL_SECONDS;
  const busyMs = Number(process.env.ERP_OUTBOX_BUSY_MS) > 0
    ? Number(process.env.ERP_OUTBOX_BUSY_MS)
    : DEFAULT_BUSY_MS;

  console.log(
    '[outbox] processing due integration events: every ' + busyMs + 'ms while there is work, '
    + 'every ' + idleSeconds + 's when idle',
  );

  const schedule = (ms) => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      runOutboxTick()
        .then((result) => {
          /* MORE WHERE THAT CAME FROM. A tick that processed a
             full batch almost certainly left some behind, and one
             that processed any at all means somebody is editing
             right now. Either way, look again soon. */
          schedule(result?.processed > 0 ? busyMs : idleSeconds * 1000);
        })
        .catch((err) => {
          console.error('[outbox] unexpected error:', err);
          schedule(idleSeconds * 1000);
        });
    }, ms);
    if (typeof timer.unref === 'function') timer.unref();
  };

  scheduleNext = schedule;
  schedule(0);
  return { stop: () => { scheduleNext = null; clearTimeout(timer); } };
}

/**
 * Look at the queue NOW, instead of waiting out the idle gap.
 *
 * Polling alone cannot be live for the case that matters most:
 * somebody corrects one product in Product Master while the queue
 * is otherwise quiet. The poller has just found nothing and gone
 * to sleep, so that single correction waits out the whole idle
 * interval -- measured at 10.4 seconds on a 30-second gap, which
 * is not what "the other ERP updates live" means to anyone.
 *
 * Shortening the idle gap instead would mean asking an empty
 * queue every second or two all day, on a free-tier database
 * where that cost was already once a reason to switch this worker
 * off entirely.
 *
 * So the poller keeps its lazy idle gap, and anything that writes
 * tells it to wake up. server/index.mjs calls this after every
 * request that changed something; the database trigger has
 * already queued whatever that request touched by then.
 *
 * Safe to call freely: a tick already in flight is left to finish
 * (it re-reads the queue when it does, so the new work is in that
 * read), and a burst of writes collapses into one wake-up.
 */
export function kickOutboxWorker() {
  if (!scheduleNext || running) return false;
  scheduleNext(KICK_DELAY_MS);
  return true;
}
