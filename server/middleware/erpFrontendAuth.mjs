import { AppError } from '../errors.mjs';

/* ============================================================
   A LOCK FOR WHEN THIS API IS REACHABLE FROM THE INTERNET
   ============================================================
   server/index.mjs binds to 127.0.0.1 by default precisely
   because there is still no real sign-in (see app.mjs's own
   "WHO IS ASKING" placeholder) -- anyone who could reach this
   API could read or change the whole ERP. Deploying the API
   itself somewhere with a public URL removes that loopback
   protection, so this is the stopgap until real authentication
   exists: one shared secret, the same idea as requireCasaKey,
   but for the ERP's OWN frontend talking to its OWN backend.

   OPT-IN, NOT FAIL-CLOSED -- unlike requireCasaKey. Every local
   `npm run api` today runs with no such key configured, and
   failing closed by default would break that silently for
   everyone the moment this file was added. Set
   ERP_FRONTEND_API_KEY (and its frontend twin, VITE_ERP_API_KEY)
   ONLY when this API is reachable from somewhere other than your
   own machine -- otherwise this check is simply never enforced.

   Checked as a header for every normal request, OR a ?key=
   query parameter: an <img src> cannot send a custom header, and
   productImageUrl() (src/api/client.js) relies on the query
   parameter for exactly that one route.
   ============================================================ */
export function requireErpFrontendKey(req, _res, next) {
  const expected = process.env.ERP_FRONTEND_API_KEY;
  if (!expected) {
    next();
    return;
  }

  const provided = req.header('x-erp-api-key') || req.query.key;
  if (!provided || provided !== expected) {
    next(new AppError('Invalid or missing ERP API key.', { status: 401, code: 'UNAUTHORIZED' }));
    return;
  }

  next();
}
