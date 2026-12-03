import { Router } from 'express';
import { handler } from '../validate.mjs';
import { requirePermission } from '../services/permission.mjs';
import { googleSheetsConfig, listGoogleSheetTabs } from '../import/sources.mjs';
import { googleDriveConfig, discoverCatalogHierarchy } from '../import/googleDrive.mjs';
import { previewDriveSync, applyDriveSync } from '../import/catalogDriveSync.mjs';

const router = Router();

/* ============================================================
   GOOGLE SHEETS + GOOGLE DRIVE — THE API
   ============================================================
   /status is unguarded, same as /api/imports' own /sources: it
   only says what is CONFIGURED in this environment (two env
   vars set, nothing about this process's own actions), exactly
   the information the Import/Export screen needs to decide what
   to offer before anyone clicks anything.

   Everything that reads live from Google is gated by
   product:write, the same permission /imports/google-sheets
   already requires for exactly the same reason: it is a read
   against someone else's system, on this ERP's own credentials.

   Only /drive/sync is gated by the stronger catalog:drive_sync --
   it is the one call in this file that writes (Brand, Collection,
   Product.imageUrl), and it can touch a whole catalog's worth of
   them in one request, which is exactly catalog:bulk_update's own
   reasoning applied to a second bulk-write path.
   ============================================================ */

router.get('/status', handler(async (_req, res) => {
  const sheets = googleSheetsConfig();
  const drive = googleDriveConfig();
  res.json({
    sheets: {
      configured: sheets.configured,
      missing: sheets.missing,
      defaultTab: sheets.sheetName,
      note: sheets.configured
        ? 'Reads the configured spreadsheet live. Pick a tab from /google/sheets/tabs, or leave it at "' + sheets.sheetName + '".'
        : 'Not connected in this environment. Set ERP_GOOGLE_SHEET_ID and ERP_GOOGLE_SERVICE_ACCOUNT.',
    },
    drive: {
      configured: drive.configured,
      missing: drive.missing,
      rootFolderId: drive.rootFolderId,
      note: drive.configured
        ? 'Reads the folder tree under the configured root live, on every preview or sync.'
        : 'Not connected in this environment. Set ERP_GOOGLE_DRIVE_ROOT_FOLDER_ID (ERP_GOOGLE_SERVICE_ACCOUNT is shared with Sheets).',
    },
  });
}));

/** Every tab in the configured spreadsheet, so a person can pick
 *  one other than the default before importing -- the discovery
 *  step the brief asks for, never a hardcoded tab name. */
router.get('/sheets/tabs', requirePermission('product:write'), handler(async (_req, res) => {
  res.json(await listGoogleSheetTabs());
}));

/** The full Brand -> Catalog -> images tree, exactly as Drive
 *  holds it. Read-only: nothing here is matched against the
 *  Product Master yet -- see /drive/preview for that. */
router.get('/drive/hierarchy', requirePermission('product:write'), handler(async (_req, res) => {
  res.json(await discoverCatalogHierarchy());
}));

/** What a sync WOULD do -- which brands/catalogs would be
 *  created, matched or linked, which images would apply, which
 *  need a person to look. Writes nothing. */
router.get('/drive/preview', requirePermission('product:write'), handler(async (_req, res) => {
  res.json(await previewDriveSync());
}));

/** Actually write it: one ImportBatch, in the same history table
 *  as every Excel or Google Sheets import. */
router.post('/drive/sync', requirePermission('catalog:drive_sync'), handler(async (req, res) => {
  res.status(201).json(await applyDriveSync(req.actor));
}));

export default router;
