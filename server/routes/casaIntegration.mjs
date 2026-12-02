import { Router } from 'express';
import { createHash } from 'node:crypto';
import { requireCasaKey } from '../middleware/casaAuth.mjs';
import { handler } from '../validate.mjs';
import { getCasaCatalogFeed } from '../services/casaExport.service.mjs';
import { stockBySkus } from '../services/inventory.service.mjs';
import * as importEngine from '../import/engine.mjs';
import * as changeRequests from '../services/changeRequest.service.mjs';
import { prisma } from '../../db/client.mjs';
import { AppError } from '../errors.mjs';

/* ============================================================
   /api/v1/integrations/casa — THE ONE SURFACE CASA CALLS
   ============================================================
   New, v1-only, exactly like dashboard.mjs and parties.mjs were
   when step 8 added them -- there is no legacy /api equivalent to
   preserve, because nothing before this existed.

   Gated by requireCasaKey (x-casa-key / CASA_INTEGRATION_API_KEY),
   never by the x-erp-user placeholder or requirePermission(): the
   caller here is another SERVICE, not a person at a screen, and a
   shared secret is the whole of its identity. See
   server/middleware/casaAuth.mjs for why that is a separate secret
   from everything else in this file's sibling routes.
   ============================================================ */

const router = Router();

router.use(requireCasaKey);

router.get('/catalog-feed', handler(async (req, res) => {
  const q = req.query;
  res.json(await getCasaCatalogFeed({
    page: Number(q.page) || 1,
    pageSize: Number(q.pageSize) || 50,
    brandId: q.brandId || undefined,
    collectionId: q.collectionId || undefined,
  }));
}));

/*
 * Step 10: CASA's website stock display. Deliberately a batch of
 * SKUs, never a product name or a CASA id -- this ERP only knows
 * its own Products by sku, brandId etc., nothing about CASA's
 * Tile/Product rows. Read-only, same as every other route here:
 * it answers with current totals, it never adjusts anything.
 */
router.get('/stock', handler(async (req, res) => {
  const raw = req.query.skus;
  const skus = (Array.isArray(raw) ? raw : String(raw || '').split(','))
    .map((s) => s.trim())
    .filter(Boolean);
  res.json(await stockBySkus(skus));
}));

/* ============================================================
   POST /integrations/casa/product-import — THE ONE INBOUND ROUTE
   ============================================================
   The reverse of catalog-feed: CASA's backend, having read its
   own Google Sheets/Excel product master, sends the same workbook
   bytes here. It goes through the EXISTING Product Master import
   engine (server/import/engine.mjs) -- the same read/map/validate/
   classify/confirm/reconcile pipeline the ERP's own upload screen
   drives, not a second import path written for CASA. See that
   file for validation, duplicate detection and row-level error
   rules; nothing here duplicates them.

   ONE CALL DOES PREPARE + CONFIRM. A person reviews a preview
   before confirming because an import might need a judgement call
   (a possible duplicate, an undecidable category); a service feed
   has nobody to ask, so rows needing that judgement are left
   UNCONFIRMED (REVIEW_REQUIRED, same as a human-driven import) and
   reported back in `rowErrors` for someone to resolve in the ERP's
   own Import screen -- `includeReviewed` is never set here.

   IDEMPOTENT ON THE WHOLE FILE, not only on each row. The engine's
   own row fingerprinting already keeps two imports of the same
   sheet from creating a second copy of any product (see
   duplicates.mjs); this additionally recognises a retried request
   -- the same bytes, byte for byte -- and returns the ORIGINAL
   batch's result rather than spending a second pass re-reading and
   re-classifying nine hundred rows for an answer that cannot
   change.

   NO STOCK LEDGER ENTRY IS EVER POSTED HERE, same as every other
   caller of this engine: importOneRow() only reaches
   brand/productLine/product services, never inventory.service.mjs
   or db/stock.mjs.
   ============================================================ */
router.post(
  '/product-import',
  // Raw bytes, not JSON: one spreadsheet, no multipart boundary to
  // parse. Mirrors server/routes/imports.mjs's own /upload route
  // exactly, so there is one way this API accepts a workbook, not
  // two. The 20 MB ceiling here is the parser-level backstop;
  // sources.mjs's own 15 MB business limit is checked after.
  (req, res, next) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 20 * 1024 * 1024) {
        req.destroy();
        next(new AppError('That upload is too large.', { status: 413, code: 'FILE_TOO_LARGE' }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => { req.fileBuffer = Buffer.concat(chunks); next(); });
    req.on('error', next);
  },
  handler(async (req, res) => {
    const filename = req.header('x-filename');
    if (!filename) {
      throw new AppError('Send the file name in an x-filename header.', { status: 400, code: 'NO_FILENAME' });
    }
    if (!Buffer.isBuffer(req.fileBuffer) || req.fileBuffer.length === 0) {
      throw new AppError('The uploaded file is empty.', { status: 400, code: 'EMPTY_FILE' });
    }

    // ── idempotency on the whole request ─────────────────────
    const fileFingerprint = createHash('sha256').update(req.fileBuffer).digest('hex');
    const earlier = await prisma.importBatch.findFirst({
      where: {
        sourceFingerprint: fileFingerprint,
        status: { in: ['COMPLETED', 'COMPLETED_WITH_ERRORS'] },
      },
      orderBy: { startedAt: 'desc' },
      select: { id: true },
    });
    if (earlier) {
      const result = await importEngine.getBatch(earlier.id);
      const shaped = await shapeImportResult(result);
      res.status(200).json({ ...shaped, idempotent: true });
      return;
    }

    // ── read, map, validate, classify (writes nothing to the Product Master yet) ──
    const prepared = await importEngine.prepare({
      sourceType: 'EXCEL_UPLOAD',
      buffer: req.fileBuffer,
      filename,
      sheetName: req.header('x-sheet') || undefined,
    }, req.actor);

    // ── import everything the preview marked importable ──────
    // includeReviewed is deliberately omitted (defaults to false):
    // a possible duplicate or an undecidable category is exactly
    // the judgement call this automated feed cannot make.
    const confirmed = await importEngine.confirm(prepared.batchId, {}, req.actor);

    const rowErrors = await prisma.importRow.findMany({
      where: {
        batchId: prepared.batchId,
        status: { not: 'IMPORTED' },
      },
      orderBy: { sourceRowNumber: 'asc' },
      take: 500,
      select: { sourceRowNumber: true, status: true, classification: true, errors: true, mappedData: true },
    });

    res.status(201).json({
      batchId: prepared.batchId,
      batchNo: prepared.batchNo,
      headerReport: prepared.headerReport,
      status: confirmed.status,
      reconciliation: confirmed.reconciliation,
      reconciliationNote: confirmed.note,
      imported: confirmed.imported,
      failed: confirmed.failed,
      counters: confirmed.counters,
      rowErrors: rowErrors.map(shapeRowError),
      idempotent: false,
    });
  }),
);

function shapeRowError(r) {
  return {
    sourceRowNumber: r.sourceRowNumber,
    status: r.status,
    classification: r.classification,
    errors: r.errors ?? [],
    brand: r.mappedData?.brandName ?? null,
    name: r.mappedData?.name ?? null,
    sourceSku: r.mappedData?.sourceSku ?? null,
  };
}

/** Re-shape a previously completed batch (engine.getBatch's own
 *  shape) into this route's response contract, for the idempotent
 *  replay path. */
async function shapeImportResult(batch) {
  const rows = await prisma.importRow.findMany({
    where: { batchId: batch.id, status: { not: 'IMPORTED' } },
    orderBy: { sourceRowNumber: 'asc' },
    take: 500,
    select: { sourceRowNumber: true, status: true, classification: true, errors: true, mappedData: true },
  });
  return {
    batchId: batch.id,
    batchNo: batch.batchNo,
    status: batch.status,
    reconciliation: batch.reconciliation,
    reconciliationNote: batch.reconciliationNote,
    imported: batch.counts.imported,
    failed: batch.counts.failed,
    counters: {
      rowsValid: batch.counts.valid,
      rowsImported: batch.counts.imported,
      rowsDuplicate: batch.counts.duplicate,
      rowsExisting: batch.counts.existing,
      rowsIncomplete: batch.counts.incomplete,
      rowsReview: batch.counts.review,
      rowsRejected: batch.counts.rejected,
      rowsFailed: batch.counts.failed,
      rowsPending: batch.counts.pending,
    },
    rowErrors: rows.map(shapeRowError),
  };
}

/**
 * Part 2: CASA asks for a field to change on a SKU it knows about.
 * This NEVER writes the Product Master -- it only files a request
 * a person with integration:request:approve decides on, through
 * changeRequest.service.mjs#approve(), which is the exact function
 * a person approving one by hand uses.
 */
router.post('/change-requests', handler(async (req, res) => {
  const body = req.body ?? {};
  const created = await changeRequests.create({
    sourceSystem: body.sourceSystem ?? 'CASA',
    correlationId: body.correlationId,
    sku: body.sku,
    field: body.field,
    requestedValue: body.requestedValue,
    reason: body.reason,
    requestedByExternalUser: body.requestedByExternalUser,
  });
  res.status(201).json(created);
}));

export default router;
