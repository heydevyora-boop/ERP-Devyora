import { createApp } from './app.mjs';
import { startScheduler } from './jobs/scheduler.mjs';

const port = Number(process.env.ERP_API_PORT) || 4310;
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
startScheduler();
