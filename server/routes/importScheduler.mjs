import { Router } from 'express';
import { z } from 'zod';
import { parse, handler } from '../validate.mjs';
import { requirePermission } from '../services/permission.mjs';
import { prisma } from '../../db/client.mjs';
import { googleSheetsConfig } from '../import/sources.mjs';
import { googleDriveConfig } from '../import/googleDrive.mjs';
import { previewDriveSync } from '../import/catalogDriveSync.mjs';
import * as engine from '../import/engine.mjs';
import { runImportExecution, listExecutions, getExecution } from '../import/reconciliation.mjs';
import { ensureSchedulerConfig, toDisplayTimezone } from '../jobs/scheduler.mjs';
import { NotFoundError } from '../errors.mjs';

const router = Router();

/* ============================================================
   THE ADMIN IMPORT MANAGEMENT SCREEN -- THE API
   ============================================================
   Everything here is either a read of the ONE ImportSchedulerConfig
   row and the ImportExecution history, or a call straight through
   to runImportExecution() / previewDriveSync() / engine.prepare() --
   the exact same functions the scheduler itself calls on its own
   timer. "Import Now" on this screen and a scheduled tick run
   IDENTICAL code, differing only in triggerType.

   Changing the SCHEDULE (on/off, interval, the safety limit) needs
   import:configure -- it changes every future automatic run, not
   just the one request in front of whoever clicks. INITIATING a
   run (manual import, preview, full reconciliation) needs
   catalog:drive_sync, the same authority /api/google's own
   POST /drive/sync already requires for a manual Drive write.
   ============================================================ */

function shapeConfig(config) {
  return {
    enabled: config.enabled,
    intervalMinutes: config.intervalMinutes,
    fullReconciliationIntervalHours: config.fullReconciliationIntervalHours,
    maxArchivePercent: config.maxArchivePercent,
    nextRunAt: config.nextRunAt,
    nextRunAtDisplay: toDisplayTimezone(config.nextRunAt),
    nextFullReconciliationAt: config.nextFullReconciliationAt,
    nextFullReconciliationAtDisplay: toDisplayTimezone(config.nextFullReconciliationAt),
    lastRunAt: config.lastRunAt,
    lastRunAtDisplay: toDisplayTimezone(config.lastRunAt),
    lastSuccessAt: config.lastSuccessAt,
    lastFailureAt: config.lastFailureAt,
    lastFailureReason: config.lastFailureReason,
    consecutiveFailures: config.consecutiveFailures,
    isCurrentlyRunning: config.lockedAt !== null,
    // Asia/Kolkata is this screen's DISPLAYED timezone, per the
    // brief -- the stored instants above stay plain UTC.
    displayTimezone: 'Asia/Kolkata',
  };
}

router.get('/config', requirePermission('catalog:drive_sync'), handler(async (_req, res) => {
  res.json(shapeConfig(await ensureSchedulerConfig()));
}));

const ConfigPatch = z.object({
  enabled: z.boolean().optional(),
  intervalMinutes: z.number().int().min(1).max(1440).optional(),
  fullReconciliationIntervalHours: z.number().int().min(1).max(168).optional(),
  maxArchivePercent: z.number().int().min(0).max(100).optional(),
}).refine((v) => Object.keys(v).length > 0, { message: 'Nothing to update.' });

router.patch('/config', requirePermission('import:configure'), handler(async (req, res) => {
  const data = parse(ConfigPatch, req.body ?? {});
  await ensureSchedulerConfig();
  const updated = await prisma.importSchedulerConfig.update({
    where: { singleton: true },
    data: { ...data, updatedById: req.actor?.id ?? null },
  });
  res.json(shapeConfig(updated));
}));

/** Both sources' own connection status -- what /api/google/status
 *  already reports, repeated here so this one screen does not
 *  need a second call to assemble it. */
router.get('/source-status', requirePermission('catalog:drive_sync'), handler(async (_req, res) => {
  const sheets = googleSheetsConfig();
  const drive = googleDriveConfig();
  res.json({
    sheets: { configured: sheets.configured, missing: sheets.missing, defaultTab: sheets.sheetName },
    drive: { configured: drive.configured, missing: drive.missing, rootFolderId: drive.rootFolderId },
  });
}));

/** Whether a pass is running right now, and the config that
 *  decides when the next one is. Cheap and safe to poll. */
router.get('/status', requirePermission('catalog:drive_sync'), handler(async (_req, res) => {
  const config = await ensureSchedulerConfig();
  res.json(shapeConfig(config));
}));

/**
 * The detailed PREVIEW the brief asks for before a manual import
 * applies anything: Drive's own preview (read-only, nothing
 * written) plus a Sheets batch read and classified -- rows, not
 * yet confirmed into the Product Master. Nothing here archives,
 * creates a Brand/Collection, or writes a Product.
 */
router.post('/preview', requirePermission('catalog:drive_sync'), handler(async (req, res) => {
  const drivePreview = await previewDriveSync().catch((err) => ({ error: String(err.message ?? err) }));

  let sheetsPreview;
  try {
    const prepared = await engine.prepare({ sourceType: 'GOOGLE_SHEETS' }, req.actor);
    sheetsPreview = await engine.preview(prepared.batchId, { pageSize: 200 });
  } catch (err) {
    sheetsPreview = { error: String(err.message ?? err) };
  }

  res.json({ drive: drivePreview, sheets: sheetsPreview });
}));

/** "Import Now" -- a manual, immediate combined run, outside the
 *  schedule. Identical pipeline to a scheduled tick. */
router.post('/run', requirePermission('catalog:drive_sync'), handler(async (req, res) => {
  const execution = await runImportExecution({ triggerType: 'MANUAL', isFullReconciliation: false, actor: req.actor });
  res.status(201).json(execution);
}));

/** The deliberate, forced full reconciliation -- same pipeline,
 *  recorded as such for the admin screen and its own 24h timer. */
router.post('/full-reconciliation', requirePermission('catalog:drive_sync'), handler(async (req, res) => {
  const execution = await runImportExecution({ triggerType: 'MANUAL', isFullReconciliation: true, actor: req.actor });
  res.status(201).json(execution);
}));

router.get('/executions', requirePermission('catalog:drive_sync'), handler(async (req, res) => {
  res.json(await listExecutions({
    page: Number(req.query.page) || 1,
    pageSize: Math.min(Number(req.query.pageSize) || 25, 100),
  }));
}));

router.get('/executions/:id', requirePermission('catalog:drive_sync'), handler(async (req, res) => {
  const execution = await getExecution(req.params.id);
  if (!execution) throw new NotFoundError('Import execution');
  res.json(execution);
}));

export default router;
