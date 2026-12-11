import { createApp } from './app.mjs';
import { startScheduler } from './jobs/scheduler.mjs';
import { reapOrphanedExecutions } from './import/reconciliation.mjs';

/* PORT, not just ERP_API_PORT, because most hosting platforms
   (Railway, Render, ...) assign their own port and expect the app
   to read it from PORT -- ERP_API_PORT still wins if both are set,
   for a host that lets you choose. */
const port = Number(process.env.PORT || process.env.ERP_API_PORT) || 4310;
const host = process.env.ERP_API_HOST || '127.0.0.1';

/* Bound to the loopback interface by default. The ERP API is for
   the ERP frontend; it has no authentication yet and must not be
   reachable from the network until it does. */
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
  .finally(startScheduler);
