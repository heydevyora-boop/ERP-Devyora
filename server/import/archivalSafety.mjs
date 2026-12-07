import { prisma } from '../../db/client.mjs';

/* ============================================================
   THE ONE RULE EVERY ARCHIVAL SWEEP IN THIS CODEBASE SHARES
   ============================================================
   Drive-sourced Brands/Collections and Sheets-sourced Products are
   each archived by their OWN sweep (catalogDriveSync.mjs,
   engine.mjs), on their own schedule, for their own reasons -- but
   "is this suddenly archiving an unbelievable share of what used
   to be there?" is the SAME question every time, so it is answered
   once, here, rather than three slightly different ways.

   maxArchivePercent lives on ImportSchedulerConfig (one row, shared
   by every sweep) so an administrator changes it once and every
   sweep honours the new number immediately -- no restart, no
   per-source setting to remember to update twice. Before that row
   exists (a brand-new environment, nobody has opened the scheduler
   settings yet), 40% is the same sensible default the schema
   itself declares, so a sweep run before anyone configures anything
   is exactly as safe as one run after.
   ============================================================ */

const DEFAULT_MAX_ARCHIVE_PERCENT = 40;

export async function maxArchivePercent() {
  const config = await prisma.importSchedulerConfig.findFirst({ select: { maxArchivePercent: true } });
  return config?.maxArchivePercent ?? DEFAULT_MAX_ARCHIVE_PERCENT;
}

/**
 * Would archiving `totalGone` out of `totalConsidered` previously-
 * active records exceed the configured safety threshold?
 *
 * `totalConsidered` is EVERY record this sweep could have decided
 * was still there, whether or not it turned out to be gone -- never
 * just the ones found missing. Zero considered (nothing to compare
 * against, e.g. the first ever run) always allows: there is no
 * "suddenly" without a prior state to measure against.
 */
export async function checkArchivalSafety({ totalConsidered, totalGone, kind }) {
  if (totalConsidered <= 0 || totalGone <= 0) {
    return { allowed: true, percent: 0, maxPercent: await maxArchivePercent() };
  }
  const maxPercent = await maxArchivePercent();
  const percent = (totalGone / totalConsidered) * 100;
  if (percent > maxPercent) {
    return {
      allowed: false,
      percent,
      maxPercent,
      reason: 'This run would archive ' + totalGone + ' of ' + totalConsidered + ' previously-active '
        + kind + ' (' + percent.toFixed(1) + '%), over the configured safety limit of ' + maxPercent
        + '%. Archival was skipped for this run -- every other change still applied. Review manually, or '
        + 'raise the limit in Import Scheduler settings if this is genuinely expected.',
    };
  }
  return { allowed: true, percent, maxPercent };
}
