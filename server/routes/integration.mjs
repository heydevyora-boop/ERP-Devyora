import { Router } from 'express';
import { z } from 'zod';
import { parse, handler } from '../validate.mjs';
import { requirePermission } from '../services/permission.mjs';
import { prisma } from '../../db/client.mjs';
import * as outbox from '../services/outbox.service.mjs';
import * as changeRequests from '../services/changeRequest.service.mjs';
import { NotFoundError } from '../errors.mjs';

/* ============================================================
   THE INTEGRATION DASHBOARD'S API
   ============================================================
   Everything a person needs to see what has gone out, retry what
   failed, run the one-time initial sync, and decide on a request
   CASA raised. Nothing here calls a real external system -- see
   server/services/integrationAdapter.mjs's own header for why.
   ============================================================ */

const router = Router();

router.get('/status', requirePermission('integration:view'), handler(async (req, res) => {
  const [byMappingStatus, byEventStatus, pendingRequests, totalProducts] = await Promise.all([
    prisma.websiteProductMapping.groupBy({ by: ['syncStatus'], _count: { _all: true } }),
    prisma.integrationEvent.groupBy({ by: ['status'], _count: { _all: true } }),
    prisma.changeRequest.count({ where: { status: 'PENDING' } }),
    prisma.product.count({ where: { archivedAt: null } }),
  ]);
  res.json({
    totalProducts,
    mappedProducts: byMappingStatus.reduce((s, r) => s + r._count._all, 0),
    syncStatus: Object.fromEntries(byMappingStatus.map((r) => [r.syncStatus, r._count._all])),
    events: Object.fromEntries(byEventStatus.map((r) => [r.status, r._count._all])),
    pendingChangeRequests: pendingRequests,
  });
}));

router.get('/events', requirePermission('integration:view'), handler(async (req, res) => {
  const page = Number(req.query.page) || 1;
  const pageSize = Math.min(Number(req.query.pageSize) || 25, 200);
  const where = req.query.status ? { status: req.query.status } : {};
  const [rows, total] = await Promise.all([
    prisma.integrationEvent.findMany({
      where, orderBy: { createdAt: 'desc' }, skip: (page - 1) * pageSize, take: pageSize,
    }),
    prisma.integrationEvent.count({ where }),
  ]);
  res.json({ rows, page, pageSize, total, pageCount: Math.max(1, Math.ceil(total / pageSize)) });
}));

router.post('/events/:id/retry', requirePermission('integration:retry'), handler(async (req, res) => {
  const updated = await outbox.retry(req.params.id);
  if (!updated) throw new NotFoundError('Integration event');
  res.json(updated);
}));

/** Process everything due right now. `simulate` lets a test force
 *  a specific adapter failure on this batch; never set in normal
 *  use, where it is simply absent. */
router.post('/events/process', requirePermission('integration:sync'), handler(async (req, res) => {
  res.json({ results: await outbox.processPending({ simulate: req.body?.simulate }) });
}));

const FullSync = z.object({ confirm: z.literal(true, { errorMap: () => ({ message: 'confirm: true is required to run the initial full sync.' }) }) });

router.post('/sync/full', requirePermission('integration:manage'), handler(async (req, res) => {
  parse(FullSync, req.body ?? {});
  res.json(await outbox.queueInitialFullSync(req.actor));
}));

/** Re-queues every eligible product so the CRM also gets the image
 *  field, including ones already SENT before that field existed --
 *  see outbox.service.mjs's queueImageResync for why that is safe
 *  to re-run. Same confirm gate and permission as the full sync;
 *  never touches stock. */
router.post('/sync/images', requirePermission('integration:manage'), handler(async (req, res) => {
  parse(FullSync, req.body ?? {});
  res.json(await outbox.queueImageResync());
}));

/** Clears this ERP's own outbound sync history (IntegrationEvent +
 *  WebsiteProductMapping) so the next full sync re-sends every
 *  product fresh, image field included, in one push. Never touches
 *  Product or stock. Same confirm gate and permission as the other
 *  sync actions. */
router.post('/sync/reset', requirePermission('integration:manage'), handler(async (req, res) => {
  parse(FullSync, req.body ?? {});
  res.json(await outbox.resetSyncState());
}));

router.get('/change-requests', requirePermission('integration:request:view'), handler(async (req, res) => {
  res.json(await changeRequests.list({ status: req.query.status || undefined }));
}));

router.get('/change-requests/:id', requirePermission('integration:request:view'), handler(async (req, res) => {
  res.json(await changeRequests.get(req.params.id));
}));

const Decision = z.object({ note: z.string().max(2000).optional() });

router.post('/change-requests/:id/approve', requirePermission('integration:request:approve'), handler(async (req, res) => {
  const { note } = parse(Decision, req.body ?? {});
  res.json(await changeRequests.approve(req.params.id, req.actor, note));
}));

router.post('/change-requests/:id/reject', requirePermission('integration:request:reject'), handler(async (req, res) => {
  const { note } = parse(Decision.extend({ note: z.string().min(1, 'A reason is required.').max(2000) }), req.body ?? {});
  res.json(await changeRequests.reject(req.params.id, req.actor, note));
}));

export default router;
