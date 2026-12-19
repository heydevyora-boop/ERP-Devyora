import { createApp } from './app.mjs';
import { startScheduler } from './jobs/scheduler.mjs';
import { startOutboxWorker } from './jobs/outboxWorker.mjs';
import { reapOrphanedExecutions } from './import/reconciliation.mjs';

/* PORT, not just ERP_API_PORT, because most hosting platforms
   (Railway, Render, ...) assign their own port and expect the app
   to read it from PORT -- ERP_API_PORT still wins if both are set,
   for a host that lets you choose. */
const port = Number(process.env.PORT || process.env.ERP_API_PORT) || 4310;

/* Render (and most hosting platforms) always set PORT for a web
   service -- a reliable signal this process is running behind
   their own public load balancer/health checker, which connects
   from OUTSIDE the container and can never reach a server bound to
   the loopback interface only. Bind to every interface there.
   RENDER is checked too: Render documents it as always set to
   "true" on every service it runs, regardless of whether a custom
   PORT override (e.g. a manually-added PORT/ERP_API_PORT env var)
   makes the PORT check above unreliable on its own.
   Plain local `npm run api` (neither set) stays on the loopback
   interface instead: the ERP API has no authentication of its own
   yet (see server/middleware/erpFrontendAuth.mjs), so it must not
   be reachable from the local network until a shared key is set.
   ERP_API_HOST overrides either default explicitly, for any other
   hosting shape. */
const host = process.env.ERP_API_HOST || ((process.env.PORT || process.env.RENDER) ? '0.0.0.0' : '127.0.0.1');

createApp().listen(port, host, () => {
  console.log('ERP Product Master API on http://' + host + ':' + port);
});

/* Only here, never from app.mjs -- test/api_v1_test.mjs imports
   createApp directly and must not acquire a background timer that
   hits real Google APIs just by being imported. The persistent,
   DB-backed scheduler (server/jobs/scheduler.mjs) is what actually
   decides WHEN to run -- this merely starts its in-process poller;
   see that file for why this setInterval is never itself the
   scheduler. */
/* Before the poller starts looking for NEW work: any run still
   RUNNING from whatever process existed before this one started
   is definitely not still running -- make the history honest
   about that before the next tick adds to it. */
reapOrphanedExecutions()
  .then(({ reaped }) => { if (reaped) console.log('[startup] marked ' + reaped + ' orphaned import execution(s) FAILED'); })
  .catch((err) => console.error('[startup] reapOrphanedExecutions failed:', err))
  .finally(() => {
    startScheduler();
    // Outbox is independent of the import scheduler: product push
    // events must drain even when Drive/Sheets is not configured.
    startOutboxWorker();
  });
