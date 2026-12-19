import { Router } from 'express';
import * as dashboardController from '../controllers/dashboard.controller.mjs';
import * as overview from '../services/dashboardOverview.service.mjs';
import { handler } from '../validate.mjs';

/* ============================================================
   THE COMBINED DASHBOARD — NEW IN STEP 8
   ============================================================
   /api/v1 only: there is no legacy equivalent to preserve, so
   this is mounted once, not twice like the modules step 8 is
   standardizing. See server/services/dashboard.service.mjs for
   what it actually composes.

   NOT at the bare path `/dashboard` -- purchase.mjs already owns
   that (reused unchanged under v1, see routes/v1.mjs), and it
   answers a narrower question, "how is purchasing doing", that
   its own screen already depends on. `/dashboard/summary` is the
   combined, cross-module one this step adds; `/dashboard`
   (purchase) and `/sales-dashboard` (sales) are unchanged and
   still answer their own module's question exactly as before.
   ============================================================ */

const router = Router();

router.get('/dashboard/summary', dashboardController.getSummary);

/** The handful of figures /dashboard/summary does not already
 *  answer -- see dashboardOverview.service.mjs's own header for
 *  exactly what and why. Its own route, not folded into summary(),
 *  so a page that only needs the cross-module summary is never
 *  made to pay for a six-month trend query it did not ask for. */
router.get('/dashboard/overview', handler(async (req, res) => {
  res.json(await overview.overview());
}));

export default router;
