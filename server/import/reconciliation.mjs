import { prisma } from '../../db/client.mjs';
import { applyDriveSync } from './catalogDriveSync.mjs';
import { prepare as prepareImport, confirm as confirmImport, ensureSystemActor } from './engine.mjs';
import { record } from '../services/audit.mjs';

/* ============================================================
   ONE COMBINED RUN, ONE ImportExecution ROW
   ============================================================
   Google Drive (brand/catalog hierarchy) and Google Sheets
   (product data) are each their OWN, independently battle-tested
   pipeline -- applyDriveSync() and prepare()/confirm() -- each
   still writing its own ImportBatch/ImportRow tree exactly as it
   always has. This does not merge them or rewrite either one; it
   is a thin wrapper that runs both under one banner so a scheduled
   or manual "import" has a single execution to show, approve or
   inspect, per the admin screen's Import History.

   EACH SOURCE'S FAILURE IS ITS OWN. A Drive outage must never
   stop the Sheets read, and a malformed sheet must never stop
   Drive reconciliation -- that is the whole point of Drive and
   Sheets being independent sources of truth. Both are tried, both
   failures (if any) are recorded, and the execution's own status
   says honestly how much of the run actually completed.
   ============================================================ */

function summariseDrive(result) {
  if (!result) return null;
  return {
    brandsFound: result.brandsFound,
    catalogsFound: result.catalogsFound,
    imported: result.imported,
    reviewCount: result.reviewCount,
    failed: result.failed,
    brandsArchived: result.brandsArchived,
    collectionsArchived: result.collectionsArchived,
    productsArchived: result.productsArchived,
    productsLinkedByName: result.productsLinkedByName,
    productsBrandCorrected: result.productsBrandCorrected,
    collectionsBackfilled: result.collectionsBackfilled,
    archivalSkippedForSafety: result.archivalSkippedForSafety ?? null,
  };
}

function summariseSheets(result) {
  if (!result) return null;
  return {
    imported: result.imported,
    failed: result.failed,
    imagesBackfilled: result.imagesBackfilled,
    collectionsBackfilled: result.collectionsBackfilled,
    productsRestored: result.productsRestored,
    productsArchived: result.productsArchived,
    reconciliation: result.reconciliation,
    archivalSkippedForSafety: result.archivalSkippedForSafety ?? null,
  };
}

/**
 * Run one combined Drive + Sheets pass and record it as a single
 * ImportExecution.
 *
 * `isFullReconciliation` does not change WHAT either pipeline
 * does -- both already read their whole source on every run, Drive
 * by walking the complete tree and Sheets by reading the whole
 * tab -- it only records, for the admin screen and the scheduler's
 * own 24h timer, that this particular pass was the deliberate full
 * one rather than an ordinary scheduled interval.
 */
export async function runImportExecution({ triggerType, isFullReconciliation = false, actor } = {}) {
  if (triggerType !== 'MANUAL' && triggerType !== 'SCHEDULED') {
    throw new Error('runImportExecution requires triggerType MANUAL or SCHEDULED.');
  }

  const resolvedActor = actor?.id ? actor : await ensureSystemActor();

  const execution = await prisma.importExecution.create({
    data: {
      triggerType,
      isFullReconciliation,
      status: 'RUNNING',
      startedById: resolvedActor.id,
    },
  });

  const errorDetails = {};
  let driveResult = null;
  let sheetsResult = null;
  let sheetsBatchId = null;

  try {
    driveResult = await applyDriveSync(resolvedActor);
  } catch (err) {
    errorDetails.drive = String(err.message ?? err);
  }

  try {
    const prepared = await prepareImport({ sourceType: 'GOOGLE_SHEETS' }, resolvedActor);
    sheetsBatchId = prepared.batchId;
    sheetsResult = await confirmImport(prepared.batchId, {}, resolvedActor);
  } catch (err) {
    errorDetails.sheets = String(err.message ?? err);
  }

  const abortedForSafety = Boolean(driveResult?.archivalSkippedForSafety || sheetsResult?.archivalSkippedForSafety);
  const abortReason = [driveResult?.archivalSkippedForSafety?.reason, sheetsResult?.archivalSkippedForSafety?.reason]
    .filter(Boolean)
    .join(' ') || null;

  const status = (!driveResult && !sheetsResult) ? 'FAILED'
    : abortedForSafety ? 'ABORTED_FOR_SAFETY'
      : (!driveResult || !sheetsResult || driveResult.failed > 0 || sheetsResult.failed > 0) ? 'COMPLETED_WITH_ERRORS'
        : 'COMPLETED';

  const updated = await prisma.importExecution.update({
    where: { id: execution.id },
    data: {
      status,
      driveBatchId: driveResult?.batchId ?? null,
      sheetsBatchId,
      summary: { drive: summariseDrive(driveResult), sheets: summariseSheets(sheetsResult) },
      abortedForSafety,
      abortReason,
      errorDetails: Object.keys(errorDetails).length ? errorDetails : null,
      completedAt: new Date(),
    },
  });

  await record(prisma, {
    entityType: 'ImportExecution',
    entityId: execution.id,
    action: 'IMPORT',
    actorUserId: actor?.id,
    summary: 'Import execution (' + triggerType + (isFullReconciliation ? ', full reconciliation' : '') + '): ' + status
      + (abortReason ? '. ' + abortReason : '')
      + (errorDetails.drive ? '. Drive failed: ' + errorDetails.drive : '')
      + (errorDetails.sheets ? '. Sheets failed: ' + errorDetails.sheets : ''),
  });

  return updated;
}

/**
 * Call ONCE, at server startup, before the scheduler's own poller
 * starts. A row still RUNNING (or an ImportBatch still CREATED/
 * READING/VALIDATING/PREVIEW_READY/IMPORTING) can only mean the
 * PREVIOUS process died partway through it -- runImportExecution's
 * own try/catch always reaches a terminal status otherwise, and
 * nothing else ever leaves one short of that. Left alone, Import
 * History shows that run as "still going" indefinitely, which reads
 * as the scheduler being stuck rather than what actually happened:
 * the process it ran in is simply gone. This does not retry
 * anything -- the next scheduled tick already does that on its own
 * -- it only makes the history honest about runs that never finished.
 */
export async function reapOrphanedExecutions() {
  const orphanedExecutions = await prisma.importExecution.findMany({
    where: { status: 'RUNNING' },
    select: { id: true, driveBatchId: true, sheetsBatchId: true },
  });
  if (orphanedExecutions.length === 0) return { reaped: 0 };

  const batchIds = orphanedExecutions
    .flatMap((e) => [e.driveBatchId, e.sheetsBatchId])
    .filter(Boolean);

  await prisma.$transaction([
    prisma.importExecution.updateMany({
      where: { id: { in: orphanedExecutions.map((e) => e.id) } },
      data: {
        status: 'FAILED',
        completedAt: new Date(),
        errorDetails: { interrupted: 'The server stopped running before this pass finished (process restarted).' },
      },
    }),
    ...(batchIds.length ? [prisma.importBatch.updateMany({
      where: {
        id: { in: batchIds },
        status: { notIn: ['COMPLETED', 'COMPLETED_WITH_ERRORS', 'FAILED', 'CANCELLED'] },
      },
      data: { status: 'FAILED' },
    })] : []),
  ]);

  await record(prisma, {
    entityType: 'ImportExecution',
    entityId: orphanedExecutions[0].id,
    action: 'IMPORT',
    summary: orphanedExecutions.length + ' import execution(s) left RUNNING by a previous server process '
      + 'were marked FAILED on startup (interrupted, not actually still running).',
  });

  return { reaped: orphanedExecutions.length };
}

export async function listExecutions({ page = 1, pageSize = 25 } = {}) {
  const skip = (page - 1) * pageSize;
  const [total, rows] = await Promise.all([
    prisma.importExecution.count(),
    prisma.importExecution.findMany({
      orderBy: { startedAt: 'desc' },
      skip,
      take: pageSize,
      include: {
        driveBatch: { select: { id: true, batchNo: true, status: true, reconciliation: true } },
        sheetsBatch: { select: { id: true, batchNo: true, status: true, reconciliation: true } },
        startedBy: { select: { id: true, name: true, email: true } },
      },
    }),
  ]);
  return { total, page, pageSize, rows };
}

export async function getExecution(id) {
  return prisma.importExecution.findUnique({
    where: { id },
    include: {
      driveBatch: { select: { id: true, batchNo: true, status: true, reconciliation: true, reconciliationNote: true } },
      sheetsBatch: { select: { id: true, batchNo: true, status: true, reconciliation: true, reconciliationNote: true } },
      startedBy: { select: { id: true, name: true, email: true } },
    },
  });
}
