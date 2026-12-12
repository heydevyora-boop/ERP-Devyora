import { googleSheetsConfig } from '../import/sources.mjs';
import { googleDriveConfig } from '../import/googleDrive.mjs';
import { applyDriveSync } from '../import/catalogDriveSync.mjs';
import * as engine from '../import/engine.mjs';
import { ensureSystemActor } from '../import/engine.mjs';

/* ============================================================
   DRIVE AND SHEET CHANGES, WITHOUT A PERSON CLICKING IMPORT
   ============================================================

   Everything this touches already existed as a manual action
   ("Run sync" / "Import" in Import/Export) -- this only presses
   those same buttons on a timer, with the SAME actor-less-run
   identity (ensureSystemActor()) Drive sync's own stale-catalog
   archiving already uses. Nothing here loosens any safety rule:
   confirm() still never auto-resolves an ambiguous or incomplete
   row, and applyDriveSync() still never deletes anything outright.

   ERP_AUTO_SYNC_ENABLED        "false" turns this off entirely.
                                 Default: on.
   ERP_AUTO_SYNC_INTERVAL_MINUTES  how often. Default: 20.

   Skips a source silently (not an error) when it is not
   configured -- same as a person opening Import/Export and simply
   not seeing that card offered.
   ============================================================ */

const DEFAULT_INTERVAL_MINUTES = 20;

let running = false;

/** One pass: Drive, then the configured Google Sheet. Exported on
 *  its own so it can be run directly (a test, a "sync now" route)
 *  without waiting on a timer. Never throws -- a failed source is
 *  logged and the other one is still tried, same as a person
 *  manually retrying only the part that failed. */
export async function runAutoSyncTick() {
  if (running) {
    return { skipped: 'already running' };
  }
  running = true;
  const result = { drive: null, sheets: null };
  try {
    const driveConfig = googleDriveConfig();
    if (driveConfig.configured) {
      try {
        const actor = await ensureSystemActor();
        result.drive = await applyDriveSync(actor);
      } catch (err) {
        result.drive = { error: String(err.message ?? err) };
        console.error('[auto-sync] Drive sync failed:', err.message ?? err);
      }
    }

    const sheetsConfig = googleSheetsConfig();
    if (sheetsConfig.configured) {
      try {
        const actor = await ensureSystemActor();
        const prepared = await engine.prepare({ sourceType: 'GOOGLE_SHEETS' }, actor);
        result.sheets = await engine.confirm(prepared.batchId, {}, actor);
      } catch (err) {
        result.sheets = { error: String(err.message ?? err) };
        console.error('[auto-sync] Google Sheets import failed:', err.message ?? err);
      }
    }
  } finally {
    running = false;
  }
  return result;
}

/** Starts the recurring tick. Call once, from the real server
 *  entrypoint only (server/index.mjs) -- never from app.mjs, which
 *  every test imports directly and must not acquire a background
 *  timer hitting real Google APIs just by being imported. Returns
 *  the interval handle so the caller COULD stop it, though nothing
 *  currently does. */
export function startAutoSync() {
  if (String(process.env.ERP_AUTO_SYNC_ENABLED ?? 'true').toLowerCase() === 'false') {
    console.log('[auto-sync] disabled (ERP_AUTO_SYNC_ENABLED=false)');
    return null;
  }
  const minutes = Number(process.env.ERP_AUTO_SYNC_INTERVAL_MINUTES) > 0
    ? Number(process.env.ERP_AUTO_SYNC_INTERVAL_MINUTES)
    : DEFAULT_INTERVAL_MINUTES;
  const intervalMs = minutes * 60 * 1000;

  console.log('[auto-sync] checking Drive + Google Sheets every ' + minutes + ' minute(s)');
  runAutoSyncTick().catch((err) => console.error('[auto-sync] unexpected error:', err));
  return setInterval(() => {
    runAutoSyncTick().catch((err) => console.error('[auto-sync] unexpected error:', err));
  }, intervalMs);
}
