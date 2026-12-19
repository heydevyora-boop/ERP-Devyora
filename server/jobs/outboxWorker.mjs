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
   ERP_OUTBOX_POLL_SECONDS    how often. Default: 30.
   ERP_OUTBOX_BATCH_SIZE      events per tick. Default: 25.
   ============================================================ */

const DEFAULT_POLL_SECONDS = 30;
const DEFAULT_BATCH_SIZE = 25;

let running = false;
let timer = null;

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

/** Start the recurring poller. Call once from server/index.mjs. */
export function startOutboxWorker() {
  if (String(process.env.ERP_OUTBOX_WORKER_ENABLED ?? 'true').toLowerCase() === 'false') {
    console.log('[outbox] worker disabled (ERP_OUTBOX_WORKER_ENABLED=false)');
    return null;
  }
  const seconds = Number(process.env.ERP_OUTBOX_POLL_SECONDS) > 0
    ? Number(process.env.ERP_OUTBOX_POLL_SECONDS)
    : DEFAULT_POLL_SECONDS;
  const intervalMs = seconds * 1000;

  console.log('[outbox] processing due integration events every ' + seconds + 's');
  runOutboxTick().catch((err) => console.error('[outbox] unexpected error:', err));
  timer = setInterval(() => {
    runOutboxTick().catch((err) => console.error('[outbox] unexpected error:', err));
  }, intervalMs);
  return timer;
}
