/* ============================================================
   THE EXACT, NAMED LIST OF STALE BRANDS -- NEVER A HEURISTIC
   ============================================================
   Three are Drive folders/files that no longer exist, confirmed
   gone by the studio; "Simpolo", "Somany" and "Varmora" are the
   seed/demo brands from prisma/seed.mjs, confirmed as sample data.

   This is the ONE list: scripts/remove-named-brands.mjs (what gets
   archived/deleted) and the Catalogue Structure "Pick a company"
   screen (what gets hidden from it) both import it from here, so
   the two can never drift apart -- hiding a brand here never means
   guessing at "anything fully archived looks stale", only ever
   these exact names the studio named.
   ============================================================ */

import { normaliseName } from './normalise.mjs';

export const KNOWN_STALE_BRAND_NAMES = [
  'Morson Photoframe 600x1200 Catalogue.pdf',
  'Morson Picket Series Luxotic+ 600X1200 Catalogue.pdf',
  'Morson Pigmenti Catalouge.pdf',
  'Simpolo',
  'Somany',
  'Varmora',
];

export function isKnownStaleBrandName(name) {
  const needle = normaliseName(name);
  return KNOWN_STALE_BRAND_NAMES.some((n) => normaliseName(n) === needle);
}
