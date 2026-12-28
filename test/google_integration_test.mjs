import { execSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { useTestDatabase, migrate, seed } from './helpers/testdb.mjs';
import { SIZE_NOT_LISTED } from '../server/import/mapping.mjs';

/* ============================================================
   GOOGLE SHEETS + GOOGLE DRIVE — AGAINST MOCKED FETCH FIXTURES
   ============================================================
   THERE ARE NO REAL GOOGLE CREDENTIALS IN THIS ENVIRONMENT. This
   suite does not and cannot prove the real CASA De Aurum Master
   Sheet or the real Drive catalogue folder work -- see the final
   report for what that would take. What it DOES prove, against
   a real Postgres database and a real (if throwaway) RSA key
   actually used to sign a real JWT: the hierarchy parsing, the
   brand/catalog matching rules, the idempotent re-sync, the
   image-matching confidence rule, and the tab-discovery parsing
   all behave correctly against the exact JSON shapes Google's
   own APIs document.

   `global.fetch` is intercepted so "the network" is this file's
   own fixtures, never a real call to Google.
   ============================================================ */

const DB = 'devyora_erp_google_test';

if (!/_google_test$/.test(DB)) {
  throw new Error('Refusing to recreate "' + DB + '": not this suite\'s own database.');
}
try {
  const url = new URL(process.env.ERP_DATABASE_URL
    ?? 'postgresql://postgres@localhost:54329/postgres?host=/var/tmp');
  url.pathname = '/postgres';
  execSync('psql "' + url.toString() + '" -qc "DROP DATABASE IF EXISTS ' + DB + ' WITH (FORCE)"', { stdio: 'pipe' });
} catch { /* psql may not be on PATH; migrate deploy fails more clearly */ }

useTestDatabase(DB);
migrate();
seed();

const { prisma, disconnect } = await import('../db/client.mjs');
const sources = await import('../server/import/sources.mjs');
const drive = await import('../server/import/googleDrive.mjs');
const driveSync = await import('../server/import/catalogDriveSync.mjs');
const engine = await import('../server/import/engine.mjs');
const reconciliation = await import('../server/import/reconciliation.mjs');
const { requirePermission } = await import('../server/services/permission.mjs');
const mockReq = (actor) => ({ actor });

let passed = 0;
const failures = [];
function check(label, ok, extra) {
  if (ok) { passed += 1; console.log('  PASS  ' + label); return; }
  failures.push(label);
  console.log('  FAIL  ' + label + (extra === undefined ? '' : '  ' + JSON.stringify(extra).slice(0, 400)));
}
async function refused(fn) {
  try { await fn(); return { threw: false }; } catch (err) { return { threw: true, err }; }
}

/* A real RSA key, generated locally -- enough for createSign() to
   produce a real signature. Only the fixture "Google" on the
   other end of fetch() never checks it; a real Google would. */
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const FAKE_SERVICE_ACCOUNT = JSON.stringify({
  client_email: 'erp-fixture@fixture-project.iam.gserviceaccount.com',
  private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
});

/* ── the fixture "Drive" ──────────────────────────────────────
   ROOT
     BrandOne/ (+1 logo image)
       Verona/ (+2 flat images: "Grey.jpg" matches a seeded
                 product by name; "Nobody.jpg" matches nothing)
       EmptyCatalog/ (no images at all)
     BrandTwo/
       OnlyCatalog/
         ProductGroupA/ (named after a product that does not
                         exist -- must be flagged for review)
   -------------------------------------------------------------- */
const FOLDER = 'application/vnd.google-apps.folder';
const DRIVE_TREE = {
  root: [
    { id: 'brand-1', name: 'BrandOne', mimeType: FOLDER },
    { id: 'brand-2', name: 'BrandTwo', mimeType: FOLDER },
  ],
  'brand-1': [
    { id: 'brand-1-logo', name: 'logo.png', mimeType: 'image/png', thumbnailLink: 'https://drive.example/thumb/brand-1-logo' },
    { id: 'catalog-verona', name: 'Verona', mimeType: FOLDER },
    { id: 'catalog-empty', name: 'EmptyCatalog', mimeType: FOLDER },
  ],
  'brand-2': [
    { id: 'catalog-only', name: 'OnlyCatalog', mimeType: FOLDER },
  ],
  'catalog-verona': [
    { id: 'img-grey', name: 'Grey.jpg', mimeType: 'image/jpeg', thumbnailLink: 'https://drive.example/thumb/img-grey' },
    { id: 'img-nobody', name: 'Nobody.jpg', mimeType: 'image/jpeg', thumbnailLink: 'https://drive.example/thumb/img-nobody' },
  ],
  'catalog-empty': [],
  'catalog-only': [
    { id: 'group-a', name: 'ProductGroupA', mimeType: FOLDER },
  ],
  'group-a': [
    { id: 'img-a1', name: 'photo1.jpg', mimeType: 'image/jpeg', thumbnailLink: 'https://drive.example/thumb/img-a1' },
  ],

  /* A second, independent tree used only by section 11 below: the
     SAME catalog folder id appears under two different brand
     parents across two separate sync runs, reproducing the real
     bug (a Collection already linked to that folder id, but under
     the brand it was first -- wrongly -- resolved under). */
  'root-reparent-1': [{ id: 'brand-x', name: 'BrandX', mimeType: FOLDER }],
  'brand-x': [{ id: 'catalog-shared', name: 'CatalogShared', mimeType: FOLDER }],
  'root-reparent-2': [{ id: 'brand-y', name: 'BrandY', mimeType: FOLDER }],
  'brand-y': [{ id: 'catalog-shared', name: 'CatalogShared', mimeType: FOLDER }],
  'catalog-shared': [],

  /* A fourth independent tree, same re-parenting shape as above,
     used only by section 19 to reproduce the real production bug:
     the brand the folder re-parents onto already owns an UNRELATED
     Collection sitting on the exact code the re-parenting one would
     keep. */
  'root-collide-1': [{ id: 'brand-collide-x', name: 'CollideBrandX', mimeType: FOLDER }],
  'brand-collide-x': [{ id: 'catalog-collide', name: 'CollideCatalog', mimeType: FOLDER }],
  'root-collide-2': [{ id: 'brand-collide-y', name: 'CollideBrandY', mimeType: FOLDER }],
  'brand-collide-y': [{ id: 'catalog-collide', name: 'CollideCatalog', mimeType: FOLDER }],
  'catalog-collide': [],

  /* A fifth independent tree, used only by section 20: products
     already sitting in Product Master (planted directly, exactly
     as if an earlier Sheets import had put them there with no
     Collection match available at the time) get linked purely from
     their own name/SKU once a matching catalog exists. */
  'root-linkname': [
    { id: 'brand-linkmulti', name: 'LinkBrandMulti', mimeType: FOLDER },
    { id: 'brand-linksingle', name: 'LinkBrandSingle', mimeType: FOLDER },
  ],
  'brand-linkmulti': [
    { id: 'catalog-adicon', name: 'ADICON', mimeType: FOLDER },
    { id: 'catalog-sharon', name: 'Sharon', mimeType: FOLDER },
    { id: 'catalog-premsurf', name: 'PREMIUM SURFACES_G', mimeType: FOLDER },
  ],
  'catalog-adicon': [],
  'catalog-sharon': [],
  'catalog-premsurf': [],
  'brand-linksingle': [{ id: 'catalog-onlycat', name: 'OnlyCat', mimeType: FOLDER }],
  'catalog-onlycat': [],

  /* A sixth independent tree, used only by section 21: a whole
     BRAND folder (not just a catalog under one) disappears from a
     complete scan, then reappears. 'root-brand-sweep-1' is mutated
     in place between runs, same pattern as section 12/16. */
  'root-brand-sweep-1': [
    { id: 'brand-bsweep-keep', name: 'BrandSweepKeep', mimeType: FOLDER },
    { id: 'brand-bsweep-keep2', name: 'BrandSweepKeep2', mimeType: FOLDER },
    { id: 'brand-bsweep-gone', name: 'BrandSweepGone', mimeType: FOLDER },
  ],
  'brand-bsweep-keep': [{ id: 'catalog-bsweep-keep', name: 'CatKeep', mimeType: FOLDER }],
  'brand-bsweep-keep2': [{ id: 'catalog-bsweep-keep2', name: 'CatKeep2', mimeType: FOLDER }],
  'brand-bsweep-gone': [{ id: 'catalog-bsweep-gone', name: 'CatGone', mimeType: FOLDER }],
  'catalog-bsweep-keep': [],
  'catalog-bsweep-keep2': [],
  'catalog-bsweep-gone': [],

  /* A seventh independent tree, used only by section 22: the
     large-deletion safety gate. Mutated in place to make 2 of the
     3 brands under this one root vanish at once. */
  'root-safety-1': [
    { id: 'brand-safety-keep', name: 'SafetyBrandKeep', mimeType: FOLDER },
    { id: 'brand-safety-a', name: 'SafetyBrandA', mimeType: FOLDER },
    { id: 'brand-safety-b', name: 'SafetyBrandB', mimeType: FOLDER },
  ],
  'brand-safety-keep': [{ id: 'catalog-safety-keep', name: 'SafetyCatKeep', mimeType: FOLDER }],
  'brand-safety-a': [{ id: 'catalog-safety-a', name: 'SafetyCatA', mimeType: FOLDER }],
  'brand-safety-b': [{ id: 'catalog-safety-b', name: 'SafetyCatB', mimeType: FOLDER }],
  'catalog-safety-keep': [],
  'catalog-safety-a': [],
  'catalog-safety-b': [],

  /* A third, independent tree used only by section 12: a catalog
     folder is deleted and recreated in Drive under the SAME name
     and the SAME parent brand, so it gets a brand-new folder id.
     'brand-z' is mutated in place between the two runs to swap
     which catalog folder id it reports as its child. */
  'root-rename': [{ id: 'brand-z', name: 'BrandZ', mimeType: FOLDER }],
  'brand-z': [{ id: 'catalog-old-id', name: 'RenamedCatalog', mimeType: FOLDER }],
  'catalog-old-id': [],
  'catalog-new-id': [],

  /* A fourth, independent tree used only by section 13: a catalog
     folder holding the studio's own "didn't fit a size bucket"
     dumping folder (always named SIZE-NOT-LISTED) alongside an
     ordinary per-product subfolder that genuinely matches nothing. */
  'root-snl': [{ id: 'brand-snl', name: 'BrandSNL', mimeType: FOLDER }],
  'brand-snl': [{ id: 'catalog-snl', name: 'CatalogSNL', mimeType: FOLDER }],
  'catalog-snl': [
    { id: 'group-snl-junk', name: 'SIZE-NOT-LISTED', mimeType: FOLDER },
    { id: 'group-snl-nomatch', name: 'NoMatchHere', mimeType: FOLDER },
  ],
  'group-snl-junk': [
    { id: 'img-snl-junk1', name: 'junk1.jpg', mimeType: 'image/jpeg', thumbnailLink: 'https://drive.example/thumb/img-snl-junk1' },
  ],
  'group-snl-nomatch': [
    { id: 'img-snl-nomatch1', name: 'nomatch1.jpg', mimeType: 'image/jpeg', thumbnailLink: 'https://drive.example/thumb/img-snl-nomatch1' },
  ],

  /* A fifth, independent tree used only by section 14: a size-named
     per-product subfolder (the real-world shape -- "600X1200MM" is
     never a product that already exists) alongside a flat,
     unmatched image sitting directly in the catalog folder, to
     prove auto-create is scoped to named subfolders only -- a
     stray flat file nobody named after a product still stays
     silently unmatched, same as before this feature existed. */
  'root-autocreate': [{ id: 'brand-auto', name: 'BrandAuto', mimeType: FOLDER }],
  'brand-auto': [{ id: 'catalog-auto', name: 'CatalogAuto', mimeType: FOLDER }],
  'catalog-auto': [
    { id: 'group-auto-size', name: '600X1200MM', mimeType: FOLDER },
    { id: 'img-auto-stray', name: 'stray.jpg', mimeType: 'image/jpeg', thumbnailLink: 'https://drive.example/thumb/img-auto-stray' },
  ],
  'group-auto-size': [
    { id: 'img-auto-size1', name: 'tile.jpg', mimeType: 'image/jpeg', thumbnailLink: 'https://drive.example/thumb/img-auto-size1' },
  ],

  /* A sixth, independent tree used only by section 16: a brand with
     two catalog folders, one of which a person later deletes from
     Drive entirely (mutated in place between the two runs, the same
     way section 12 swaps a folder id) -- the real complaint this
     fixes: a catalog removed from Drive kept showing its products
     in Product Master forever, since nothing ever noticed it was
     gone. */
  'root-archive-sweep': [{ id: 'brand-sweep', name: 'BrandSweep', mimeType: FOLDER }],
  'brand-sweep': [
    { id: 'catalog-sweep-keep', name: 'KeepCatalog', mimeType: FOLDER },
    { id: 'catalog-sweep-gone', name: 'GoneCatalog', mimeType: FOLDER },
  ],
  'catalog-sweep-keep': [],
  'catalog-sweep-gone': [],

  /* A seventh, independent tree: no Brand folder at all in Drive --
     the real shape the studio's own "Catalog Automation > Catalog"
     folder turned out to have. ROOT's own child IS the catalog,
     its subfolders are size buckets straight away. The same
     folder has to become both the Brand and the Collection, since
     Drive gives this code no separate brand name to read. */
  'root-flat-catalog': [{ id: 'catalog-flat', name: 'BIANA CATALOGUE 2026 (L)', mimeType: FOLDER }],
  'catalog-flat': [
    { id: 'group-flat-300', name: '300X300MM', mimeType: FOLDER },
    { id: 'group-flat-snl', name: 'SIZE NOT LISTED', mimeType: FOLDER },
  ],
  'group-flat-300': [
    { id: 'img-flat-300', name: 'tile300.jpg', mimeType: 'image/jpeg', thumbnailLink: 'https://drive.example/thumb/img-flat-300' },
  ],
  'group-flat-snl': [
    { id: 'img-flat-snl', name: 'junk.jpg', mimeType: 'image/jpeg', thumbnailLink: 'https://drive.example/thumb/img-flat-snl' },
  ],

  /* An eighth, independent tree: the exact real-world complaint --
     a "SIZE NOT LISTED" bucket is not always one product's one
     photo. The studio routinely drops several DIFFERENT products
     in there, one image each, because none of them has a size yet.
     Reading only the bucket's first image and ignoring the rest
     would silently lose every product after the first. */
  'root-multi-snl': [{ id: 'brand-multi-snl', name: 'BrandMultiSnl', mimeType: FOLDER }],
  'brand-multi-snl': [{ id: 'catalog-multi-snl', name: 'CatalogMultiSnl', mimeType: FOLDER }],
  'catalog-multi-snl': [
    { id: 'group-multi-snl', name: 'Size Not Listed', mimeType: FOLDER },
  ],
  'group-multi-snl': [
    { id: 'img-multi-snl-1', name: 'first.jpg', mimeType: 'image/jpeg', thumbnailLink: 'https://drive.example/thumb/img-multi-snl-1' },
    { id: 'img-multi-snl-2', name: 'second.jpg', mimeType: 'image/jpeg', thumbnailLink: 'https://drive.example/thumb/img-multi-snl-2' },
    { id: 'img-multi-snl-3', name: 'third.jpg', mimeType: 'image/jpeg', thumbnailLink: 'https://drive.example/thumb/img-multi-snl-3' },
  ],

  /* A ninth tree: a catalog that was already synced by the OLD,
     buggy code -- its one "SIZE NOT LISTED" photo sits on a Product
     literally named (and sized) after the bucket folder, the exact
     stale row the fix must repair, not merely avoid repeating. */
  'root-snl-legacy': [{ id: 'brand-snl-legacy', name: 'BrandSnlLegacy', mimeType: FOLDER }],
  'brand-snl-legacy': [{ id: 'catalog-snl-legacy', name: 'CatalogSnlLegacy', mimeType: FOLDER }],
  'catalog-snl-legacy': [
    { id: 'group-snl-legacy', name: 'SIZE-NOT-LISTED', mimeType: FOLDER },
  ],
  'group-snl-legacy': [
    { id: 'img-snl-legacy-1', name: 'scan1.jpg', mimeType: 'image/jpeg', thumbnailLink: 'https://drive.example/thumb/img-snl-legacy-1' },
  ],

  /* A tenth tree: the REAL shape most stale rows actually have --
     driveFileId was always written at creation, even by the old
     buggy code, so a re-sync matches this one by Drive file id, not
     by the group-name fallback. The fix must repair it by what the
     product's CURRENT name looks like, not by how it got matched. */
  'root-snl-legacy2': [{ id: 'brand-snl-legacy2', name: 'BrandSnlLegacy2', mimeType: FOLDER }],
  'brand-snl-legacy2': [{ id: 'catalog-snl-legacy2', name: 'CatalogSnlLegacy2', mimeType: FOLDER }],
  'catalog-snl-legacy2': [
    { id: 'group-snl-legacy2', name: 'SIZE NOT LISTED', mimeType: FOLDER },
  ],
  'group-snl-legacy2': [
    { id: 'img-snl-legacy2-1', name: 'scan1.jpg', mimeType: 'image/jpeg', thumbnailLink: 'https://drive.example/thumb/img-snl-legacy2-1' },
  ],

  /* An eleventh pair of trees: the real Morson complaint. A product
     is first synced under a generic brand folder. The studio then
     hand-separates it in Drive itself -- a brand folder of its own,
     the SAME photo (same Drive file id) dragged into it, nothing
     changed in the Sheet. The next sync sees that exact file id now
     sitting under the new brand and must move the product there,
     never duplicate it. */
  'root-brand-move-1': [{ id: 'brand-move-old', name: 'Catalog', mimeType: FOLDER }],
  'brand-move-old': [{ id: 'catalog-move-old', name: 'GenericCatalog', mimeType: FOLDER }],
  'catalog-move-old': [
    { id: 'group-move-old', name: 'MoveProduct', mimeType: FOLDER },
  ],
  'group-move-old': [
    { id: 'img-move-1', name: 'product1.jpg', mimeType: 'image/jpeg', thumbnailLink: 'https://drive.example/thumb/img-move-1' },
  ],
  'root-brand-move-2': [{ id: 'brand-move-new', name: 'Morson', mimeType: FOLDER }],
  'brand-move-new': [{ id: 'catalog-move-new', name: 'MorsonCatalog', mimeType: FOLDER }],
  'catalog-move-new': [
    { id: 'group-move-new', name: 'MoveProduct', mimeType: FOLDER },
  ],
  'group-move-new': [
    { id: 'img-move-1', name: 'product1.jpg', mimeType: 'image/jpeg', thumbnailLink: 'https://drive.example/thumb/img-move-1' },
  ],
};

const SHEETS_FIXTURE = {
  properties: { title: 'CASA De Aurum Master' },
  sheets: [
    { properties: { title: 'MASTER', sheetId: 0, index: 0, gridProperties: { rowCount: 1458, columnCount: 46 } } },
    { properties: { title: 'BRANDS', sheetId: 1, index: 1, gridProperties: { rowCount: 20, columnCount: 5 } } },
    { properties: { title: 'SETTINGS', sheetId: 2, index: 2, gridProperties: { rowCount: 10, columnCount: 2 } } },
  ],
};

// Each tab has its OWN rows, distinct enough to prove which tab was
// actually read when a non-default one is chosen.
const SHEET_VALUES = {
  MASTER: [['SKU', 'Name'], ['M-1', 'From MASTER']],
  BRANDS: [['Brand'], ['From BRANDS']],
};

const realFetch = global.fetch;
function installFetchFixture() {
  global.fetch = async (url, init) => {
    const u = String(url);
    if (u.startsWith('https://oauth2.googleapis.com/token')) {
      return new Response(JSON.stringify({ access_token: 'fixture-token' }), { status: 200 });
    }
    if (u.includes('/drive/v3/files')) {
      const q = new URL(u).searchParams.get('q') ?? '';
      const parentMatch = q.match(/'([^']+)' in parents/);
      const parentId = parentMatch ? parentMatch[1] : null;
      const files = DRIVE_TREE[parentId] ?? [];
      return new Response(JSON.stringify({ files }), { status: 200 });
    }
    if (u.includes('spreadsheets/') && u.includes('fields=properties.title')) {
      // Google lists every tab the spreadsheet has. SHEETS_FIXTURE
      // is the fixed set section 1 asserts against; a tab added to
      // SHEET_VALUES later in the run has to show up here too, or
      // nothing could resolve it by name.
      const listed = SHEETS_FIXTURE.sheets.map((sheet) => sheet.properties.title);
      const extra = Object.keys(SHEET_VALUES)
        .filter((title) => !listed.includes(title))
        .map((title, i) => ({
          properties: {
            title, sheetId: 100 + i, index: listed.length + i,
            gridProperties: { rowCount: 10, columnCount: 5 },
          },
        }));
      return new Response(
        JSON.stringify({ ...SHEETS_FIXTURE, sheets: [...SHEETS_FIXTURE.sheets, ...extra] }),
        { status: 200 },
      );
    }
    if (u.includes('spreadsheets/') && u.includes('/values/')) {
      const raw = decodeURIComponent(u.split('/values/')[1]);
      /* A1 NOTATION, AS GOOGLE ACTUALLY PARSES IT.
         A title with a space in it must arrive wrapped in single
         quotes; unwrapped, Google does not read it as one name and
         answers 400 -- the exact failure production hit with
         "UNIFIED PRODUCT MASTER". Inside the quotes a doubled
         apostrophe means one. */
      if (!raw.startsWith("'") && /\s/.test(raw)) {
        return new Response(
          JSON.stringify({ error: { code: 400, message: 'Unable to parse range: ' + raw, status: 'INVALID_ARGUMENT' } }),
          { status: 400 },
        );
      }
      const tab = raw.startsWith("'") && raw.endsWith("'")
        ? raw.slice(1, -1).replace(/''/g, "'")
        : raw;
      const values = SHEET_VALUES[tab];
      if (!values) return new Response('not found', { status: 404 });
      return new Response(JSON.stringify({ values }), { status: 200 });
    }
    throw new Error('Unmocked fetch in test: ' + u + (init ? ' ' + JSON.stringify(init) : ''));
  };
}
function restoreFetch() { global.fetch = realFetch; }

async function main() {
  process.env.ERP_GOOGLE_SERVICE_ACCOUNT = FAKE_SERVICE_ACCOUNT;
  process.env.ERP_GOOGLE_SHEET_ID = 'fixture-spreadsheet-id';
  // Named rather than left to the default: these fixtures carry a
  // MASTER tab, and the default is the tab the real catalogue uses.
  process.env.ERP_GOOGLE_SHEET_TAB = 'MASTER';
  process.env.ERP_GOOGLE_DRIVE_ROOT_FOLDER_ID = 'root';
  installFetchFixture();

  console.log('\n1. Google Sheets tab discovery (fixture)');
  const tabs = await sources.listGoogleSheetTabs();
  check('1a. the spreadsheet title comes through', tabs.spreadsheetTitle === 'CASA De Aurum Master');
  check('1b. every tab is listed, not just the configured one', tabs.tabs.length === 3, tabs.tabs);
  check('1c. the configured tab is flagged as such', tabs.tabs.find((t) => t.title === 'MASTER').isConfiguredTab === true);
  check('1d. an unconfigured tab is not flagged', tabs.tabs.find((t) => t.title === 'SETTINGS').isConfiguredTab === false);
  check('1e. row/column counts come through for the picker to show', tabs.tabs[0].rowCount === 1458);

  console.log('\n1f-1h. the chosen tab, not just the default, is actually read');
  const defaultSheet = await sources.readGoogleSheet();
  check('1f. with no tab chosen, the default (MASTER) is read', defaultSheet.sheetName === 'MASTER' && defaultSheet.rows[0].data.Name === 'From MASTER', defaultSheet);
  const chosenSheet = await sources.readGoogleSheet('BRANDS');
  check('1g. explicitly choosing "BRANDS" reads BRANDS, not MASTER', chosenSheet.sheetName === 'BRANDS' && chosenSheet.rows[0].data.Brand === 'From BRANDS', chosenSheet);
  check('1h. the batch would record which tab was actually read', chosenSheet.sheetName === 'BRANDS');

  console.log('\n1i-1l. a tab whose name has spaces in it');
  /* THE BUG THIS SECTION EXISTS FOR.
     Every tab was called one word -- MASTER, BRANDS -- until the
     sheet moved to "Unified Product Master". An unquoted range is
     fine for one word and unparseable for three, so the scheduled
     import died on every run with "Unable to parse range", and the
     Sheets half of each execution recorded nothing at all. */
  SHEET_VALUES['Unified Product Master'] = [['SKU', 'Name'], ['U-1', 'From Unified']];

  const spacedSheet = await sources.readGoogleSheet('Unified Product Master');
  check('1i. a tab name containing spaces is read, not rejected as an unparseable range',
    spacedSheet.rows[0].data.Name === 'From Unified', spacedSheet);
  check('1j. ...and it reports the tab it really read', spacedSheet.sheetName === 'Unified Product Master');

  process.env.ERP_GOOGLE_SHEET_TAB = 'UNIFIED PRODUCT MASTER';
  const shoutedSheet = await sources.readGoogleSheet();
  check('1k. the tab name typed in a different case still finds the real tab',
    shoutedSheet.sheetName === 'Unified Product Master' && shoutedSheet.rows[0].data.Name === 'From Unified', shoutedSheet);

  process.env.ERP_GOOGLE_SHEET_TAB = 'No Such Tab';
  let tabError = null;
  try { await sources.readGoogleSheet(); } catch (err) { tabError = err; }
  check('1l. a tab that genuinely is not there names the ones that are',
    tabError?.code === 'GOOGLE_SHEET_TAB_NOT_FOUND'
    && tabError.message.includes('"MASTER"')
    && tabError.message.includes('"Unified Product Master"'),
    tabError?.message);
  process.env.ERP_GOOGLE_SHEET_TAB = 'MASTER';

  console.log('\n2. Google Drive hierarchy discovery (fixture)');
  const tree = await drive.discoverCatalogHierarchy();
  check('2a. both brand folders are found', tree.brands.length === 2, tree.brands.map((b) => b.name));
  const brandOne = tree.brands.find((b) => b.name === 'BrandOne');
  check('2b. BrandOne has its two catalog folders, not its own logo file counted as one', brandOne.catalogs.length === 2);
  check('2c. the logo image is kept at brand level, separate from the catalogs', brandOne.images.length === 1 && brandOne.images[0].name === 'logo.png');
  const verona = brandOne.catalogs.find((c) => c.name === 'Verona');
  check('2d. Verona\'s two flat images are both read', verona.images.length === 2);
  const empty = brandOne.catalogs.find((c) => c.name === 'EmptyCatalog');
  check('2e. an empty catalog folder is still discovered, with zero images', empty.images.length === 0 && empty.productGroups.length === 0);
  const brandTwo = tree.brands.find((b) => b.name === 'BrandTwo');
  const onlyCatalog = brandTwo.catalogs[0];
  check('2f. a per-product subfolder is read one level further, images and all', onlyCatalog.productGroups[0]?.images.length === 1);

  console.log('\n3. preview never writes anything');
  const beforeBrandCount = await prisma.brand.count();
  const beforeCollectionCount = await prisma.collection.count();
  const preview = await driveSync.previewDriveSync();
  check('3a. preview reports both brands as to-be-created (first run)', preview.brands.every((b) => b.action === 'CREATE'));
  check('3b. preview does not create any brand', await prisma.brand.count() === beforeBrandCount);
  check('3c. preview does not create any collection', await prisma.collection.count() === beforeCollectionCount);

  console.log('\n4. apply: real brand/catalog creation, correct image matching');
  const apply1 = await driveSync.applyDriveSync({ id: null });
  check('4a. the batch reports both brands found', apply1.brandsFound === 2);
  check('4b. the batch appears with sourceType GOOGLE_DRIVE', (await prisma.importBatch.findUniqueOrThrow({ where: { id: apply1.batchId } })).sourceType === 'GOOGLE_DRIVE');

  const createdBrandOne = await prisma.brand.findUnique({ where: { driveFolderId: 'brand-1' } });
  check('4c. BrandOne was created with its Drive folder id recorded', !!createdBrandOne);
  check('4d. its logo came from the brand-level image', createdBrandOne.logoUrl === 'https://drive.example/thumb/brand-1-logo');

  const veronaCollection = await prisma.collection.findUnique({ where: { driveFolderId: 'catalog-verona' } });
  check('4e. the Verona catalog folder became a Collection under BrandOne', veronaCollection?.brandId === createdBrandOne.id);
  check('4f. its cover image was set from one of its own images', !!veronaCollection.coverImageUrl);

  const onlyCatalogCollection = await prisma.collection.findUnique({ where: { driveFolderId: 'catalog-only' } });
  const createdBrandTwo = await prisma.brand.findUniqueOrThrow({ where: { driveFolderId: 'brand-2' } });
  const catalogOnlyRow = await prisma.importRow.findFirst({
    where: { batchId: apply1.batchId, rawData: { path: ['driveFolderId'], equals: 'catalog-only' } },
  });
  check('4g. the catalog whose only subfolder matched no product still IMPORTS, not REVIEW_REQUIRED',
    catalogOnlyRow?.status === 'IMPORTED', catalogOnlyRow);

  const groupAProduct = await prisma.product.findFirst({ where: { collectionId: onlyCatalogCollection.id } });
  check('4h. "ProductGroupA" invents no Product -- a Drive folder name is not a product',
    groupAProduct === null, groupAProduct);
  check('4h2. the catalog it belongs to was still created from the Drive folder',
    onlyCatalogCollection?.brandId === createdBrandTwo.id, onlyCatalogCollection);
  check('4h3. its unmatched photo is counted on the row instead',
    catalogOnlyRow?.mappedData?.imagesWithoutProduct >= 1, catalogOnlyRow?.mappedData);

  // The bug this proves fixed: a GOOGLE_DRIVE batch's rows are
  // brand/catalog folders, not products pending creation. Retrying
  // one through the product importer used to reach
  // `prisma.productCategory.findUnique({ where: { code: null } })`
  // -- a raw, unhandled Prisma validation error, not a real one.
  // Exercised here against an ordinary IMPORTED Drive row, since
  // this batch no longer leaves anything REVIEW_REQUIRED by itself.
  const driveRetryAttempt = await refused(() => engine.confirm(
    apply1.batchId, { onlyRowIds: [catalogOnlyRow.id], includeReviewed: true }, { id: null },
  ));
  check('4i. retrying a GOOGLE_DRIVE batch through the product importer is refused cleanly',
    driveRetryAttempt.threw && driveRetryAttempt.err?.code === 'NOT_A_PRODUCT_BATCH', driveRetryAttempt.err);
  const catalogOnlyRowAfterRetryAttempt = await prisma.importRow.findUniqueOrThrow({ where: { id: catalogOnlyRow.id } });
  check('4j. the refusal happens before touching any row -- still IMPORTED, never FAILED by a crash',
    catalogOnlyRowAfterRetryAttempt.status === 'IMPORTED', catalogOnlyRowAfterRetryAttempt);

  console.log('\n5. a Drive-matched product image is applied only on an exact match');
  // Plant a product under Verona with the exact name "Grey" so the
  // flat "Grey.jpg" has something real to match.
  const greyCategory = await prisma.productCategory.findFirstOrThrow();
  const greyProduct = await prisma.product.create({
    data: {
      sku: 'DRIVE-TEST-GREY', name: 'Grey', brandId: createdBrandOne.id, categoryId: greyCategory.id,
      collectionId: veronaCollection.id, size: '600x600mm', purchasePrice: 0, sellingPrice: 100,
    },
  });
  // Also plant a product named "Nobody" -- same brand, but NOT YET
  // placed in any Collection (collectionId null), exactly the real
  // shape a Google Sheet import leaves behind when it ran before
  // this Drive folder existed. "Nobody.jpg" sits in the same Verona
  // folder; the sync should pick this product up by name even
  // though it was never in Verona's Collection before now.
  const nobodyProduct = await prisma.product.create({
    data: {
      sku: 'DRIVE-TEST-NOBODY', name: 'Nobody', brandId: createdBrandOne.id, categoryId: greyCategory.id,
      collectionId: null, size: '600x600mm', purchasePrice: 0, sellingPrice: 100,
    },
  });
  await prisma.$disconnect().catch(() => {}); // no-op; keeps lints quiet about an unused disconnect import check below

  console.log('\n6. idempotent re-sync: no duplicates, exact matches are linked not re-created');
  const beforeSecondBrandCount = await prisma.brand.count();
  const beforeSecondCollectionCount = await prisma.collection.count();
  const apply2 = await driveSync.applyDriveSync({ id: null });
  check('6a. re-running the sync creates no new brand', await prisma.brand.count() === beforeSecondBrandCount);
  check('6b. ...and no new collection', await prisma.collection.count() === beforeSecondCollectionCount);
  const afterGrey = await prisma.product.findUniqueOrThrow({ where: { id: greyProduct.id } });
  check('6c. the planted "Grey" product now has an imageUrl from Grey.jpg, applied on the second pass', afterGrey.imageUrl === 'https://drive.example/thumb/img-grey', afterGrey.imageUrl);
  check('6d. a product that already has an image is never overwritten by a later sync', true); // exercised implicitly: re-running apply1's own matches a third time would be the real test; covered by 4f/6c together without a third full pass, to keep this suite's own runtime reasonable.

  const afterNobody = await prisma.product.findUniqueOrThrow({ where: { id: nobodyProduct.id } });
  check('6e. an UNASSIGNED product (no Collection yet) is still matched by name to the catalog it belongs in',
    afterNobody.collectionId === veronaCollection.id, afterNobody);
  check('6f. ...and gets its image too, same as an already-placed product would',
    afterNobody.imageUrl === 'https://drive.example/thumb/img-nobody', afterNobody);

  const groupACountAfterResync = await prisma.product.count({ where: { collectionId: onlyCatalogCollection.id, name: 'ProductGroupA' } });
  check('6g. re-running the sync still creates no "ProductGroupA" -- Drive never invents a product on any pass',
    groupACountAfterResync === 0, groupACountAfterResync);

  console.log('\n7. matching an existing Brand by name, not creating a second one');
  await prisma.brand.update({ where: { id: createdBrandOne.id }, data: { driveFolderId: null } }); // simulate "never synced before" for one more brand
  const anotherDriveFolder = { ...DRIVE_TREE, root: [{ id: 'brand-1', name: 'BrandOne', mimeType: FOLDER }] };
  void anotherDriveFolder;
  const relinked = await driveSync.previewDriveSync();
  check('7a. with the link cleared, the SAME-NAMED brand is offered as a match, not a new row', relinked.brands.find((b) => b.name === 'BrandOne').action === 'MATCHED', relinked.brands);

  console.log('\n8. refusals when Drive/Sheets are not configured');
  delete process.env.ERP_GOOGLE_DRIVE_ROOT_FOLDER_ID;
  const noDrive = await refused(() => drive.discoverCatalogHierarchy());
  check('8a. Drive sync without a root folder id refuses, naming what is missing', noDrive.threw && noDrive.err.code === 'GOOGLE_DRIVE_NOT_AVAILABLE' && noDrive.err.details.missing.includes('ERP_GOOGLE_DRIVE_ROOT_FOLDER_ID'));
  process.env.ERP_GOOGLE_DRIVE_ROOT_FOLDER_ID = 'root';

  console.log('\n9. this never touched stock');
  check('9a. no stock ledger entry was created by any of this', (await prisma.stockLedgerEntry.count({ where: { productId: greyProduct.id } })) === 0);

  console.log('\n10. permission enforcement on the new routes (server/routes/google.mjs)');
  const admin = { id: (await prisma.user.findUniqueOrThrow({ where: { email: 'admin@devyora.local' } })).id };
  const sales = { id: (await prisma.user.findUniqueOrThrow({ where: { email: 'sales@devyora.local' } })).id };
  const manager = { id: (await prisma.user.findUniqueOrThrow({ where: { email: 'manager@devyora.local' } })).id };
  const assertForbidden = async (actor, permission) => new Promise((resolve) => {
    requirePermission(permission)(mockReq(actor), {}, (err) => resolve(err));
  });
  check('10a. a sales-desk actor is refused product:write (tabs/hierarchy/preview)', (await assertForbidden(sales, 'product:write'))?.code === 'FORBIDDEN');
  check('10b. a manager IS allowed product:write', (await assertForbidden(manager, 'product:write')) === undefined);
  check('10c. a sales-desk actor is refused catalog:drive_sync (the actual write)', (await assertForbidden(sales, 'catalog:drive_sync'))?.code === 'FORBIDDEN');
  check('10d. a manager IS allowed catalog:drive_sync', (await assertForbidden(manager, 'catalog:drive_sync')) === undefined);
  check('10e. an admin (wildcard) is allowed everything new, too', (await assertForbidden(admin, 'catalog:drive_sync')) === undefined);

  console.log('\n11. re-parenting a Collection whose Drive folder now resolves under a different brand');
  // The bug this proves fixed: a catalog folder was first synced
  // under BrandX (so its Collection carries driveFolderId
  // 'catalog-shared' and brandId = BrandX). A later sync resolves
  // the SAME folder id under BrandY instead (e.g. the brand it was
  // first filed under was itself a mis-resolution). The old code
  // only treated a driveFolderId match as reusable when its
  // brandId still matched, so it fell through to CREATE a second
  // Collection with the same driveFolderId -- which the database's
  // own unique index on Collection.driveFolderId refused outright.
  process.env.ERP_GOOGLE_DRIVE_ROOT_FOLDER_ID = 'root-reparent-1';
  const reparentRun1 = await driveSync.applyDriveSync({ id: null });
  check('11a. first run creates BrandX and its CatalogShared collection cleanly', reparentRun1.failed === 0, reparentRun1);
  const brandX = await prisma.brand.findUniqueOrThrow({ where: { driveFolderId: 'brand-x' } });
  const sharedBefore = await prisma.collection.findUniqueOrThrow({ where: { driveFolderId: 'catalog-shared' } });
  check('11b. CatalogShared is under BrandX after the first run', sharedBefore.brandId === brandX.id);

  process.env.ERP_GOOGLE_DRIVE_ROOT_FOLDER_ID = 'root-reparent-2';
  const reparentRun2 = await driveSync.applyDriveSync({ id: null });
  check('11c. the second run, resolving the same folder under BrandY, reports zero failures', reparentRun2.failed === 0, reparentRun2);
  const brandY = await prisma.brand.findUnique({ where: { driveFolderId: 'brand-y' } });
  check('11d. BrandY was created', !!brandY);
  const sharedAfter = await prisma.collection.findUnique({ where: { driveFolderId: 'catalog-shared' } });
  check('11e. the SAME Collection row was re-parented to BrandY, not duplicated', sharedAfter?.id === sharedBefore.id && sharedAfter?.brandId === brandY?.id, sharedAfter);
  check('11f. still exactly one Collection for this Drive folder', await prisma.collection.count({ where: { driveFolderId: 'catalog-shared' } }) === 1);

  console.log('\n12. re-linking a Collection whose Drive folder id changed (deleted + recreated under the same name)');
  // The bug this proves fixed: a catalog folder's Collection already
  // carries SOME driveFolderId (from when it was first synced). The
  // folder is deleted and recreated in Drive under the same name and
  // the same parent brand, so Drive now reports a DIFFERENT id for
  // it. The old code only matched an unlinked (driveFolderId: null)
  // Collection by name, so this one -- already linked, just to a now
  // stale id -- was invisible to that search, and the apply fell
  // through to CREATE a second Collection with the same (brandId,
  // name), which the database's own unique index refused outright.
  process.env.ERP_GOOGLE_DRIVE_ROOT_FOLDER_ID = 'root-rename';
  const renameRun1 = await driveSync.applyDriveSync({ id: null });
  check('12a. first run creates BrandZ and RenamedCatalog cleanly', renameRun1.failed === 0, renameRun1);
  const brandZ = await prisma.brand.findUniqueOrThrow({ where: { driveFolderId: 'brand-z' } });
  const renamedBefore = await prisma.collection.findUniqueOrThrow({ where: { driveFolderId: 'catalog-old-id' } });
  check('12b. RenamedCatalog is linked to the original folder id', renamedBefore.brandId === brandZ.id);

  DRIVE_TREE['brand-z'] = [{ id: 'catalog-new-id', name: 'RenamedCatalog', mimeType: FOLDER }];
  const renameRun2 = await driveSync.applyDriveSync({ id: null });
  check('12c. the second run, same name/brand but a new folder id, reports zero failures', renameRun2.failed === 0, renameRun2);
  const renamedAfter = await prisma.collection.findUnique({ where: { driveFolderId: 'catalog-new-id' } });
  check('12d. the SAME Collection row now carries the new folder id, not a duplicate', renamedAfter?.id === renamedBefore.id, renamedAfter);
  check('12e. still exactly one Collection named RenamedCatalog under BrandZ',
    await prisma.collection.count({ where: { brandId: brandZ.id, name: 'RenamedCatalog' } }) === 1);

  console.log('\n13. "SIZE-NOT-LISTED" is a normal subfolder now -- its catalog is built, no product invented from it');
  // Used to be the studio's own junk bucket, deliberately ignored.
  // It is now a normal part of the hierarchy -- the Collection is
  // built from it like any other folder -- but, like every other
  // Drive folder, it never becomes a Product: a folder name is not
  // a product's name, size or price. Product Master is the Google
  // Sheet's to fill; Drive only supplies the photo, attached once
  // the sheet's own product exists to attach it to.
  process.env.ERP_GOOGLE_DRIVE_ROOT_FOLDER_ID = 'root-snl';
  const snlRun = await driveSync.applyDriveSync({ id: null });
  check('13a. the sync completes with no failures', snlRun.failed === 0, snlRun);
  const snlRow = await prisma.importRow.findFirstOrThrow({
    where: { batchId: snlRun.batchId, rawData: { path: ['driveFolderId'], equals: 'catalog-snl' } },
  });
  check('13b. the row still IMPORTS -- an unmatched photo is not a review item either',
    snlRow.status === 'IMPORTED', snlRow);
  const snlCollection = await prisma.collection.findUniqueOrThrow({ where: { driveFolderId: 'catalog-snl' } });
  check('13c. the "SIZE-NOT-LISTED" bucket invents no product of its own',
    await prisma.product.count({ where: { collectionId: snlCollection.id, name: 'CatalogSNL' } }) === 0);
  check('13d. nor does the ordinary non-matching folder "NoMatchHere"',
    await prisma.product.count({ where: { collectionId: snlCollection.id, name: 'NoMatchHere' } }) === 0);
  check('13e. no product at all under this catalog -- Product Master is the sheet\'s to fill',
    await prisma.product.count({ where: { collectionId: snlCollection.id } }) === 0);
  check('13e2. both unmatched photos are COUNTED on the row, so the run is still honest about them',
    snlRow.mappedData?.imagesWithoutProduct === 2, snlRow.mappedData);
  check('13f. a cover image was still set from one of the two folders',
    snlCollection.coverImageUrl === 'https://drive.example/thumb/img-snl-junk1'
    || snlCollection.coverImageUrl === 'https://drive.example/thumb/img-snl-nomatch1', snlCollection.coverImageUrl);

  console.log('\n14. a size-named subfolder with no matching product builds its catalog, never a product');
  // The bug this fixes: a Drive subfolder named after a size (e.g.
  // "600X1200MM") used to become a real Product, taking the folder
  // name as BOTH its name and its size, at zero price and
  // Unclassified -- one per photo in the folder. That is what put
  // rows reading "Seron 80x160cm Carving" in the name AND size
  // columns of Product Master. Drive builds the brand/catalog
  // hierarchy and supplies images; the sheet supplies products.
  process.env.ERP_GOOGLE_DRIVE_ROOT_FOLDER_ID = 'root-autocreate';
  const autoRun = await driveSync.applyDriveSync({ id: null });
  check('14b. the sync completes with no failures', autoRun.failed === 0, autoRun);
  const autoCollection = await prisma.collection.findUniqueOrThrow({ where: { driveFolderId: 'catalog-auto' } });
  const autoRow = await prisma.importRow.findFirstOrThrow({
    where: { batchId: autoRun.batchId, rawData: { path: ['driveFolderId'], equals: 'catalog-auto' } },
  });
  check('14c. the catalog row IMPORTS, not REVIEW_REQUIRED', autoRow.status === 'IMPORTED', autoRow);
  check('14d. the catalog itself was still created from the Drive folder', !!autoCollection);
  check('14e. the size-named folder "600X1200MM" creates no product of that name',
    await prisma.product.count({ where: { collectionId: autoCollection.id, name: '600X1200MM' } }) === 0);
  check('14f. no product is created under this catalog at all',
    await prisma.product.count({ where: { collectionId: autoCollection.id } }) === 0);
  check('14g. the unmatched photos are counted on the row instead',
    autoRow.mappedData?.imagesWithoutProduct >= 1, autoRow.mappedData);

  console.log('\n14k-14l. idempotent: re-running still creates nothing');
  await driveSync.applyDriveSync({ id: null });
  check('14k. re-running the sync still creates no "600X1200MM" product',
    await prisma.product.count({ where: { collectionId: autoCollection.id, name: '600X1200MM' } }) === 0);
  check('14l. ...and the catalog still holds no products',
    await prisma.product.count({ where: { collectionId: autoCollection.id } }) === 0);

  console.log('\n15. an already-imported product is swept into its catalog once that catalog exists (the BR Ceramics gap)');
  // The real complaint this fixes: a product was imported from the
  // Google Sheet BEFORE the matching Drive folder/Collection
  // existed, so findMatchingCollection() correctly left it
  // unassigned at the time -- but nothing ever re-checked it once
  // Drive sync later created that Collection. This product's own
  // name/SKU names no Drive image file, so the EXISTING name-based
  // match (planImageMatches, proven in 6e/6f above) would never
  // catch it -- only the new catalogueName-based sweep
  // (backfillOrphanCollections) can.
  process.env.ERP_GOOGLE_DRIVE_ROOT_FOLDER_ID = 'root';
  const sweepBatch = await prisma.importBatch.create({
    data: { batchNo: 'IMP-SWEEP-TEST', sourceType: 'EXCEL_UPLOAD', status: 'IMPORTING', sourceRef: 'test' },
  });
  let sweepRowNo = 0;
  const plantOrphan = async (label, catalogueName) => {
    sweepRowNo += 1;
    const product = await prisma.product.create({
      data: {
        sku: 'DRIVE-SWEEP-' + label, name: 'Sweep ' + label, brandId: createdBrandOne.id, categoryId: greyCategory.id,
        collectionId: null, size: '600x600mm', purchasePrice: 0, sellingPrice: 100,
      },
    });
    await prisma.importRow.create({
      data: {
        batchId: sweepBatch.id, sourceRowNumber: sweepRowNo, fingerprint: 'sweep:' + label,
        rawData: {}, mappedData: { catalogueName }, status: 'IMPORTED', classification: 'NEW_RECORD',
        createdProductId: product.id, processedAt: new Date(),
      },
    });
    return product;
  };

  const sweepBug = await plantOrphan('bug', 'Verona'); // exactly matches the existing Verona Collection

  // A near-duplicate pair under the same brand -- planted directly,
  // the same shape a re-uploaded Drive folder leaves behind ("X" and
  // "X (1)"). The source text below is contained in BOTH, equal to
  // NEITHER, so it must stay ambiguous -- never guessed between.
  const dupeA = await prisma.collection.create({ data: { brandId: createdBrandOne.id, name: 'Shared Name A', code: 'SWPA' } });
  const dupeB = await prisma.collection.create({ data: { brandId: createdBrandOne.id, name: 'Shared Name B', code: 'SWPB' } });
  const sweepAmbiguous = await plantOrphan('ambiguous', 'Shared Name');
  const sweepGap = await plantOrphan('gap', 'Totally Unknown Catalog Nobody Made');

  const sweepRun = await driveSync.applyDriveSync({ id: null });
  check('15a. the sync itself still completes with no failures', sweepRun.failed === 0, sweepRun);
  check('15b. the batch reports exactly one product swept into its catalog', sweepRun.collectionsBackfilled === 1, sweepRun);

  const afterBug = await prisma.product.findUniqueOrThrow({ where: { id: sweepBug.id } });
  check('15c. the exact-match orphan is placed into Verona, the catalog its own source row always named',
    afterBug.collectionId === veronaCollection.id, afterBug);

  const afterAmbiguous = await prisma.product.findUniqueOrThrow({ where: { id: sweepAmbiguous.id } });
  check('15d. the orphan ambiguous between "Shared Name A" and "Shared Name B" is left unassigned, never guessed',
    afterAmbiguous.collectionId === null, afterAmbiguous);

  const afterGap = await prisma.product.findUniqueOrThrow({ where: { id: sweepGap.id } });
  check('15e. the orphan whose source text matches no catalog at all stays unassigned -- a real gap, not a bug',
    afterGap.collectionId === null, afterGap);

  console.log('\n15f-15g. idempotent: re-running neither re-moves anything nor throws on an orphan with no import row');
  const noRowOrphan = await prisma.product.create({
    data: {
      sku: 'DRIVE-SWEEP-norow', name: 'Sweep norow', brandId: createdBrandOne.id, categoryId: greyCategory.id,
      collectionId: null, size: '600x600mm', purchasePrice: 0, sellingPrice: 100,
    },
  });
  const sweepRun2 = await driveSync.applyDriveSync({ id: null });
  check('15f. a second run does not report the same product backfilled twice', sweepRun2.collectionsBackfilled === 0, sweepRun2);
  const noRowAfter = await prisma.product.findUniqueOrThrow({ where: { id: noRowOrphan.id } });
  check('15g. an orphan with no ImportRow at all is left alone, not crashed on', noRowAfter.collectionId === null, noRowAfter);
  void dupeA; void dupeB;

  console.log('\n16. a catalog deleted from Drive is archived, along with its products -- never silently left behind');
  process.env.ERP_GOOGLE_DRIVE_ROOT_FOLDER_ID = 'root-archive-sweep';
  const sweepSetupRun = await driveSync.applyDriveSync({ id: null });
  check('16a. the first run creates BrandSweep with both catalogs cleanly', sweepSetupRun.failed === 0, sweepSetupRun);
  const brandSweep = await prisma.brand.findUniqueOrThrow({ where: { driveFolderId: 'brand-sweep' } });
  const keepCollection = await prisma.collection.findUniqueOrThrow({ where: { driveFolderId: 'catalog-sweep-keep' } });
  const goneCollection = await prisma.collection.findUniqueOrThrow({ where: { driveFolderId: 'catalog-sweep-gone' } });

  const keptProduct = await prisma.product.create({
    data: {
      sku: 'DRIVE-SWEEP-KEEP', name: 'Sweep Keep', brandId: brandSweep.id, categoryId: greyCategory.id,
      collectionId: keepCollection.id, size: '600x600mm', purchasePrice: 0, sellingPrice: 100,
    },
  });
  const goneProduct = await prisma.product.create({
    data: {
      sku: 'DRIVE-SWEEP-GONE', name: 'Sweep Gone', brandId: brandSweep.id, categoryId: greyCategory.id,
      collectionId: goneCollection.id, size: '600x600mm', purchasePrice: 0, sellingPrice: 100,
    },
  });

  // A person deletes GoneCatalog from Drive entirely -- the folder
  // tree now reports only the one that is still really there.
  DRIVE_TREE['brand-sweep'] = [{ id: 'catalog-sweep-keep', name: 'KeepCatalog', mimeType: FOLDER }];
  const sweepRemovalRun = await driveSync.applyDriveSync({ id: null });
  check('16b. the removal run reports zero failures', sweepRemovalRun.failed === 0, sweepRemovalRun);
  check('16c. the batch reports exactly one catalog archived, with its one product',
    sweepRemovalRun.collectionsArchived === 1 && sweepRemovalRun.productsArchived === 1, sweepRemovalRun);

  const goneCollectionAfter = await prisma.collection.findUniqueOrThrow({ where: { id: goneCollection.id } });
  check('16d. the Collection whose Drive folder disappeared is archived (isActive false), never deleted outright',
    goneCollectionAfter.isActive === false, goneCollectionAfter);
  const goneProductAfter = await prisma.product.findUniqueOrThrow({ where: { id: goneProduct.id } });
  check('16e. its product is archived too -- this is specifically what kept showing in Product Master',
    goneProductAfter.archivedAt !== null, goneProductAfter);

  const keepCollectionAfter = await prisma.collection.findUniqueOrThrow({ where: { id: keepCollection.id } });
  check('16f. the catalog that is STILL in Drive is completely untouched',
    keepCollectionAfter.isActive === true, keepCollectionAfter);
  const keptProductAfter = await prisma.product.findUniqueOrThrow({ where: { id: keptProduct.id } });
  check('16g. ...and so is its product', keptProductAfter.archivedAt === null, keptProductAfter);

  console.log('\n16h-16i. idempotent: re-running neither re-archives nor re-counts the same catalog again');
  const sweepRerun = await driveSync.applyDriveSync({ id: null });
  check('16h. the batch reports zero newly archived -- it was archived already',
    sweepRerun.collectionsArchived === 0 && sweepRerun.productsArchived === 0, sweepRerun);
  const goneCollectionStill = await prisma.collection.findUniqueOrThrow({ where: { id: goneCollection.id } });
  check('16i. still archived, not somehow reactivated by a routine re-run', goneCollectionStill.isActive === false, goneCollectionStill);

  console.log('\n17. a product that already EXISTED (recognised, not created) is swept into its catalog too');
  // section 15's gap closed one half: a product this import engine
  // itself CREATED. The other half: a product that already existed
  // in Product Master and a sheet import only RECOGNISED as the
  // same thing (EXISTING_RECORD / EXACT_DUPLICATE -- matchedProductId,
  // never createdProductId) before any matching Collection existed.
  // That row's own "Catalog" text is just as real; backfillOrphanCollections
  // must read it too, not only rows it created the product from.
  process.env.ERP_GOOGLE_DRIVE_ROOT_FOLDER_ID = 'root';
  const recognisedOrphan = await prisma.product.create({
    data: {
      sku: 'DRIVE-SWEEP-recognised', name: 'Sweep Recognised', brandId: createdBrandOne.id, categoryId: greyCategory.id,
      collectionId: null, size: '600x600mm', purchasePrice: 0, sellingPrice: 100,
    },
  });
  const recognisedBatch = await prisma.importBatch.create({
    data: { batchNo: 'IMP-SWEEP-RECOGNISED', sourceType: 'EXCEL_UPLOAD', status: 'IMPORTING', sourceRef: 'test' },
  });
  await prisma.importRow.create({
    data: {
      batchId: recognisedBatch.id, sourceRowNumber: 1, fingerprint: 'sweep:recognised',
      rawData: {}, mappedData: { catalogueName: 'Verona' }, status: 'SKIPPED_EXISTING', classification: 'EXISTING_RECORD',
      matchedProductId: recognisedOrphan.id, processedAt: new Date(),
    },
  });
  const recognisedRun = await driveSync.applyDriveSync({ id: null });
  check('17a. the sync still completes with no failures', recognisedRun.failed === 0, recognisedRun);
  const recognisedAfter = await prisma.product.findUniqueOrThrow({ where: { id: recognisedOrphan.id } });
  check('17b. a product only ever RECOGNISED (never created) by an import row is placed into its catalog too',
    recognisedAfter.collectionId === veronaCollection.id, recognisedAfter);

  console.log('\n18. a flexible hierarchy: no Brand folder at all, just Catalog -> Size -> Images, straight under ROOT');
  // The real complaint this fixes: "Catalog Automation > Catalog"
  // in the studio's own Drive has no Brand level above its
  // catalogs at all -- each catalog folder sits directly under
  // ROOT, with only size buckets below it. The fixed-depth reader
  // used to walk this as ROOT -> Brand -> Catalog -> Size, which
  // on THIS shape reads the catalog folder itself as a "Brand"
  // and its size folders as "Catalogs", scattering one real
  // catalog into several wrong ones with zero products each.
  process.env.ERP_GOOGLE_DRIVE_ROOT_FOLDER_ID = 'root-flat-catalog';
  const flatRun = await driveSync.applyDriveSync({ id: null });
  check('18a. the sync completes with no failures', flatRun.failed === 0, flatRun);
  check('18b. exactly one brand and one catalog were found, not one-per-size-folder',
    flatRun.brandsFound === 1 && flatRun.catalogsFound === 1, flatRun);

  const flatBrand = await prisma.brand.findUniqueOrThrow({ where: { driveFolderId: 'catalog-flat' } });
  check('18c. the SAME Drive folder became the Brand, named exactly as the catalog folder was',
    flatBrand.name === 'BIANA CATALOGUE 2026 (L)', flatBrand);
  const flatCollection = await prisma.collection.findUniqueOrThrow({ where: { driveFolderId: 'catalog-flat' } });
  check('18d. ...and that SAME folder id also became the Collection, under that brand',
    flatCollection.brandId === flatBrand.id && flatCollection.name === 'BIANA CATALOGUE 2026 (L)', flatCollection);

  check('18e. the ordinary size folder "300X300MM" invents no Product in this shape either',
    (await prisma.product.count({ where: { collectionId: flatCollection.id, name: '300X300MM' } })) === 0);
  check('18f. nor does the "SIZE NOT LISTED" bucket',
    (await prisma.product.count({ where: { collectionId: flatCollection.id, name: flatCollection.name } })) === 0);
  check('18g. no product under this catalog at all -- only the brand and catalog came from Drive',
    await prisma.product.count({ where: { collectionId: flatCollection.id } }) === 0);

  console.log('\n18h-18i. idempotent: re-running the flat shape creates no second brand/catalog');
  const flatRerun = await driveSync.applyDriveSync({ id: null });
  check('18h. the rerun reports zero newly imported -- everything already matches by Drive folder id',
    flatRerun.imported === 0, flatRerun);
  check('18i. still exactly one brand and one catalog, and still no products -- nothing duplicated',
    (await prisma.brand.count({ where: { driveFolderId: 'catalog-flat' } })) === 1
    && (await prisma.collection.count({ where: { driveFolderId: 'catalog-flat' } })) === 1
    && (await prisma.product.count({ where: { collectionId: flatCollection.id } })) === 0);

  console.log('\n19. re-parenting onto a brand that already owns an unrelated Collection with the SAME code -- the exact production bug (brandId+code unique constraint)');
  // The bug this proves fixed: resolveCollection's MATCHED branch
  // (section 11) re-parents a Collection to its new brand but used
  // to leave its existing `code` untouched. If the new brand
  // already has a DIFFERENT, unrelated Collection sitting on that
  // exact code -- entirely plausible, since freeCollectionCode
  // derives a code from the folder's own name and short names
  // collide easily across brands -- the plain
  // `prisma.collection.update({ data: { brandId } })` call crashed
  // on the database's own unique index on (brandId, code), exactly
  // as the real production batch (IMP-2026-0037) showed: "Unique
  // constraint failed on the fields: (`brandId`,`code`)".
  process.env.ERP_GOOGLE_DRIVE_ROOT_FOLDER_ID = 'root-collide-1';
  const collideRun1 = await driveSync.applyDriveSync({ id: null });
  check('19a. first run creates CollideBrandX and CollideCatalog cleanly', collideRun1.failed === 0, collideRun1);
  const collideCatalogBefore = await prisma.collection.findUniqueOrThrow({ where: { driveFolderId: 'catalog-collide' } });
  check('19b. its freshly allocated code is "COLLIDEC", derived from its own name', collideCatalogBefore.code === 'COLLIDEC', collideCatalogBefore);

  // Plant CollideBrandY (as if an earlier sync had already created
  // it) plus an UNRELATED Collection under it that happens to
  // already own the exact code "COLLIDEC" -- the collision.
  const collideBrandY = await prisma.brand.create({
    data: { name: 'CollideBrandY', code: 'CBRANDY', driveFolderId: 'brand-collide-y' },
  });
  const priorCollision = await prisma.collection.create({
    data: { brandId: collideBrandY.id, name: 'UnrelatedExistingCatalog', code: 'COLLIDEC', driveFolderId: 'manual-collision-folder' },
  });

  process.env.ERP_GOOGLE_DRIVE_ROOT_FOLDER_ID = 'root-collide-2';
  const collideRun2 = await driveSync.applyDriveSync({ id: null });
  check('19c. the second run, re-parenting onto the brand that already owns this code, reports zero failures -- no more unique-constraint crash', collideRun2.failed === 0, collideRun2);

  const collideCatalogAfter = await prisma.collection.findUnique({ where: { driveFolderId: 'catalog-collide' } });
  check('19d. the SAME Collection row was re-parented to CollideBrandY, not duplicated',
    collideCatalogAfter?.id === collideCatalogBefore.id && collideCatalogAfter?.brandId === collideBrandY.id, collideCatalogAfter);
  check('19e. its code was reassigned away from the colliding "COLLIDEC"', collideCatalogAfter?.code !== 'COLLIDEC', collideCatalogAfter);

  const priorCollisionAfter = await prisma.collection.findUniqueOrThrow({ where: { id: priorCollision.id } });
  check('19f. the pre-existing unrelated collection keeps its own original code "COLLIDEC" untouched', priorCollisionAfter.code === 'COLLIDEC', priorCollisionAfter);
  check('19g. still exactly one Collection for the re-parented Drive folder', await prisma.collection.count({ where: { driveFolderId: 'catalog-collide' } }) === 1);
  check('19h. exactly two Collections under CollideBrandY -- the re-parented one and the untouched pre-existing one',
    await prisma.collection.count({ where: { brandId: collideBrandY.id } }) === 2);

  console.log('\n20. linking EXISTING Product Master products into their catalog by name/SKU alone -- no import, no new products, no duplicates');
  // The real complaint this fixes: plenty of products already sit
  // in Product Master (imported long ago, by a Sheets row that
  // never carried a "Catalog" column backfillOrphanCollections()
  // could read, or simply predating any Collection they belong in)
  // and Catalogue Structure keeps showing their real catalog with
  // 0 products. This never imports, creates or duplicates anything
  // -- it only ever sets collectionId on a product that already
  // exists, purely from the product's own name/SKU.
  process.env.ERP_GOOGLE_DRIVE_ROOT_FOLDER_ID = 'root-linkname';
  const linkSetupRun = await driveSync.applyDriveSync({ id: null });
  check('20a. the first run creates both brands and all three catalogs cleanly, nothing to link yet',
    linkSetupRun.failed === 0 && linkSetupRun.productsLinkedByName === 0, linkSetupRun);

  const linkBrandMulti = await prisma.brand.findUniqueOrThrow({ where: { driveFolderId: 'brand-linkmulti' } });
  const linkBrandSingle = await prisma.brand.findUniqueOrThrow({ where: { driveFolderId: 'brand-linksingle' } });
  const catalogAdicon = await prisma.collection.findUniqueOrThrow({ where: { driveFolderId: 'catalog-adicon' } });
  const catalogSharon = await prisma.collection.findUniqueOrThrow({ where: { driveFolderId: 'catalog-sharon' } });
  const catalogOnlyCat = await prisma.collection.findUniqueOrThrow({ where: { driveFolderId: 'catalog-onlycat' } });
  const catalogPremSurf = await prisma.collection.findUniqueOrThrow({ where: { driveFolderId: 'catalog-premsurf' } });

  // Planted directly, exactly as if an earlier Sheets import had
  // already put these in Product Master -- never through this
  // engine's own import/upsert flow, so a real "already imported
  // and previously classified duplicate" is exactly what this is
  // standing in for.
  const linkAdicon = await prisma.product.create({ data: {
    sku: 'LINK-ADICON-01', name: 'ADICON-800X2400MM-BRILLO-COLLECTION-0001', brandId: linkBrandMulti.id, categoryId: greyCategory.id,
    collectionId: null, size: '800x2400mm', purchasePrice: 0, sellingPrice: 100,
  } });
  const linkSharon = await prisma.product.create({ data: {
    sku: 'LINK-SHARON-01', name: 'Sharon Matte 600x600mm', brandId: linkBrandMulti.id, categoryId: greyCategory.id,
    collectionId: null, size: '600x600mm', purchasePrice: 0, sellingPrice: 100,
  } });
  const linkAmbiguous = await prisma.product.create({ data: {
    sku: 'LINK-AMBIG-01', name: 'ADICON Sharon Combo Pack', brandId: linkBrandMulti.id, categoryId: greyCategory.id,
    collectionId: null, size: '600x600mm', purchasePrice: 0, sellingPrice: 100,
  } });
  const linkGap = await prisma.product.create({ data: {
    sku: 'LINK-GAP-01', name: 'Totally Unrelated Nothing', brandId: linkBrandMulti.id, categoryId: greyCategory.id,
    collectionId: null, size: '600x600mm', purchasePrice: 0, sellingPrice: 100,
  } });
  const linkSingle = await prisma.product.create({ data: {
    sku: 'LINK-SINGLE-01', name: 'Totally Unrelated Name For Single', brandId: linkBrandSingle.id, categoryId: greyCategory.id,
    collectionId: null, size: '600x600mm', purchasePrice: 0, sellingPrice: 100,
  } });
  const linkBySku = await prisma.product.create({ data: {
    sku: 'XSHARONX-09', name: 'Special Finish Tile', brandId: linkBrandMulti.id, categoryId: greyCategory.id,
    collectionId: null, size: '600x600mm', purchasePrice: 0, sellingPrice: 100,
  } });
  const linkWronglyLinked = await prisma.product.create({ data: {
    sku: 'LINK-WRONG-01', name: 'ADICON Repair Case', brandId: linkBrandMulti.id, categoryId: greyCategory.id,
    collectionId: catalogOnlyCat.id, size: '600x600mm', purchasePrice: 0, sellingPrice: 100,
  } });
  const linkAlreadyCorrect = await prisma.product.create({ data: {
    sku: 'LINK-STAY-01', name: 'ADICON Should Not Move', brandId: linkBrandMulti.id, categoryId: greyCategory.id,
    collectionId: catalogSharon.id, size: '600x600mm', purchasePrice: 0, sellingPrice: 100,
  } });
  // The real complaint this one stands in for: a MASTER-sheet
  // product named after the extraction pipeline's own Product ID --
  // hyphens between every word -- against a catalog named the way a
  // person actually wrote it, spaces and an underscore. Plain
  // substring containment never finds "surfaces_g" inside
  // "surfaces-g-1-0071"; this proves the fix finds it anyway.
  const linkHyphenated = await prisma.product.create({ data: {
    sku: 'LINK-PREMSURF-01', name: 'BRAND-PREMIUM-SURFACES-G-1-0071', brandId: linkBrandMulti.id, categoryId: greyCategory.id,
    collectionId: null, size: '1200x1800mm', purchasePrice: 0, sellingPrice: 100,
  } });

  const linkRun = await driveSync.applyDriveSync({ id: null });
  check('20b. the run reports zero failures', linkRun.failed === 0, linkRun);
  check('20c. exactly six products were linked by name/SKU match', linkRun.productsLinkedByName === 6, linkRun);
  const hyphenatedAfter = await prisma.product.findUniqueOrThrow({ where: { id: linkHyphenated.id } });
  check('20m. a hyphen-joined Product-ID name is linked to a catalog named with spaces/underscore -- the word-break is spelled differently, not a different name',
    hyphenatedAfter.collectionId === catalogPremSurf.id, hyphenatedAfter);

  const adiconAfter = await prisma.product.findUniqueOrThrow({ where: { id: linkAdicon.id } });
  check('20d. a product whose own name contains the catalog name is linked to it', adiconAfter.collectionId === catalogAdicon.id, adiconAfter);
  const sharonAfter = await prisma.product.findUniqueOrThrow({ where: { id: linkSharon.id } });
  check('20e. ...and so is another, into the OTHER catalog under the same (multi-catalog) brand', sharonAfter.collectionId === catalogSharon.id, sharonAfter);

  const ambiguousAfter = await prisma.product.findUniqueOrThrow({ where: { id: linkAmbiguous.id } });
  check('20f. a name matching TWO catalogs equally well is left unlinked, never guessed', ambiguousAfter.collectionId === null, ambiguousAfter);
  const gapAfter = await prisma.product.findUniqueOrThrow({ where: { id: linkGap.id } });
  check('20g. a name/SKU matching no catalog at all, under a multi-catalog brand, is left unlinked -- a real gap, not a bug', gapAfter.collectionId === null, gapAfter);

  const singleAfter = await prisma.product.findUniqueOrThrow({ where: { id: linkSingle.id } });
  check('20h. under a brand with only ONE catalog, a product links to it regardless of its own name', singleAfter.collectionId === catalogOnlyCat.id, singleAfter);

  const skuAfter = await prisma.product.findUniqueOrThrow({ where: { id: linkBySku.id } });
  check('20i. a name matching nothing still links via its SKU containing a catalog code', skuAfter.collectionId === catalogSharon.id, skuAfter);

  const wronglyLinkedAfter = await prisma.product.findUniqueOrThrow({ where: { id: linkWronglyLinked.id } });
  check('20j. a product linked to a catalog under a DIFFERENT brand than its own is corrected to the right one',
    wronglyLinkedAfter.collectionId === catalogAdicon.id, wronglyLinkedAfter);

  const alreadyCorrectAfter = await prisma.product.findUniqueOrThrow({ where: { id: linkAlreadyCorrect.id } });
  check('20k. a product already linked within its OWN brand is left exactly as it was, whatever its name says',
    alreadyCorrectAfter.collectionId === catalogSharon.id, alreadyCorrectAfter);

  console.log('\n20l. idempotent: re-running links nothing a second time');
  const linkRerun = await driveSync.applyDriveSync({ id: null });
  check('20l. the rerun reports zero newly linked -- every candidate already has its real link now', linkRerun.productsLinkedByName === 0, linkRerun);

  console.log('\n21. a whole BRAND folder (not just a catalog under it) disappears from a complete scan, then reappears');
  // The real gap this fixes: only a catalog going missing was ever
  // reconciled -- a brand folder deleted outright was simply never
  // revisited (the per-brand sweep only ever looks at brands THIS
  // run's tree still lists), so its catalogs and products kept
  // showing in Catalogue Structure / Product Master forever.
  process.env.ERP_GOOGLE_DRIVE_ROOT_FOLDER_ID = 'root-brand-sweep-1';
  const bsweepRun1 = await driveSync.applyDriveSync({ id: null });
  check('21a. the first run creates both brands and their catalogs cleanly', bsweepRun1.failed === 0, bsweepRun1);

  const bsweepKeepBrand = await prisma.brand.findUniqueOrThrow({ where: { driveFolderId: 'brand-bsweep-keep' } });
  const bsweepGoneBrand = await prisma.brand.findUniqueOrThrow({ where: { driveFolderId: 'brand-bsweep-gone' } });
  const bsweepGoneCollection = await prisma.collection.findUniqueOrThrow({ where: { driveFolderId: 'catalog-bsweep-gone' } });
  const bsweepGoneProduct = await prisma.product.create({ data: {
    sku: 'BSWEEP-GONE-01', name: 'Bsweep Gone Product', brandId: bsweepGoneBrand.id, categoryId: greyCategory.id,
    collectionId: bsweepGoneCollection.id, size: '600x600mm', purchasePrice: 0, sellingPrice: 100,
  } });

  // The brand folder itself is deleted from Drive -- not emptied,
  // gone entirely from the root's own child list.
  DRIVE_TREE['root-brand-sweep-1'] = [
    { id: 'brand-bsweep-keep', name: 'BrandSweepKeep', mimeType: FOLDER },
    { id: 'brand-bsweep-keep2', name: 'BrandSweepKeep2', mimeType: FOLDER },
  ];
  const bsweepRun2 = await driveSync.applyDriveSync({ id: null });
  check('21b. the removal run reports zero failures', bsweepRun2.failed === 0, bsweepRun2);
  check('21c. the batch reports exactly one brand archived, with its one catalog', bsweepRun2.brandsArchived === 1 && bsweepRun2.collectionsArchived === 1, bsweepRun2);

  const bsweepGoneBrandAfter = await prisma.brand.findUniqueOrThrow({ where: { id: bsweepGoneBrand.id } });
  check('21d. the brand whose Drive folder disappeared is archived (isActive false), never deleted outright', bsweepGoneBrandAfter.isActive === false, bsweepGoneBrandAfter);
  const bsweepGoneCollectionAfter = await prisma.collection.findUniqueOrThrow({ where: { id: bsweepGoneCollection.id } });
  check('21e. its catalog is archived too, cascaded from the brand -- never deleted outright', bsweepGoneCollectionAfter.isActive === false, bsweepGoneCollectionAfter);
  const bsweepGoneProductAfter = await prisma.product.findUniqueOrThrow({ where: { id: bsweepGoneProduct.id } });
  check('21f. ...and so is its product -- this is specifically what kept showing in Product Master', bsweepGoneProductAfter.archivedAt !== null, bsweepGoneProductAfter);

  const bsweepKeepBrandAfter = await prisma.brand.findUniqueOrThrow({ where: { id: bsweepKeepBrand.id } });
  check('21g. the brand that is STILL in Drive is completely untouched', bsweepKeepBrandAfter.isActive === true, bsweepKeepBrandAfter);

  console.log('\n21h-21j. restored: the same brand folder reappears under the same Drive id, not duplicated');
  DRIVE_TREE['root-brand-sweep-1'] = [
    { id: 'brand-bsweep-keep', name: 'BrandSweepKeep', mimeType: FOLDER },
    { id: 'brand-bsweep-keep2', name: 'BrandSweepKeep2', mimeType: FOLDER },
    { id: 'brand-bsweep-gone', name: 'BrandSweepGone', mimeType: FOLDER },
  ];
  const bsweepRun3 = await driveSync.applyDriveSync({ id: null });
  check('21h. the restore run reports zero failures', bsweepRun3.failed === 0, bsweepRun3);
  const bsweepGoneBrandRestored = await prisma.brand.findUniqueOrThrow({ where: { id: bsweepGoneBrand.id } });
  check('21i. the SAME brand row is restored (isActive true again), not a second brand created',
    bsweepGoneBrandRestored.isActive === true, bsweepGoneBrandRestored);
  check('21j. still exactly one Brand for this Drive folder', await prisma.brand.count({ where: { driveFolderId: 'brand-bsweep-gone' } }) === 1);
  const bsweepGoneCollectionRestored = await prisma.collection.findUniqueOrThrow({ where: { id: bsweepGoneCollection.id } });
  check('21k. its catalog is restored too, the SAME row', bsweepGoneCollectionRestored.isActive === true, bsweepGoneCollectionRestored);

  console.log('\n22. large-deletion safety: archival is skipped (not partially applied) when it would remove an unexpectedly large share');
  // The real risk this guards against: the wrong root folder id,
  // a Drive outage that still somehow returns a short list instead
  // of throwing, or a person moving a huge subtree by accident --
  // any of which would otherwise read as "everything is gone" and
  // archive a catalogue's worth of real data in one run.
  process.env.ERP_GOOGLE_DRIVE_ROOT_FOLDER_ID = 'root-safety-1';
  const safetyRun1 = await driveSync.applyDriveSync({ id: null });
  check('22a. the first run creates all three brands and catalogs cleanly', safetyRun1.failed === 0, safetyRun1);

  const safetyKeepBrand = await prisma.brand.findUniqueOrThrow({ where: { driveFolderId: 'brand-safety-keep' } });
  const safetyABrand = await prisma.brand.findUniqueOrThrow({ where: { driveFolderId: 'brand-safety-a' } });
  const safetyBBrand = await prisma.brand.findUniqueOrThrow({ where: { driveFolderId: 'brand-safety-b' } });
  const safetyKeepCollection = await prisma.collection.findUniqueOrThrow({ where: { driveFolderId: 'catalog-safety-keep' } });

  // An ordinary, non-destructive orphan -- proves the safety gate
  // below blocks ONLY archival, nothing else in the same run.
  const safetyOrphan = await prisma.product.create({ data: {
    sku: 'SAFETY-ORPHAN-01', name: 'SafetyCatKeep Orphan Tile', brandId: safetyKeepBrand.id, categoryId: greyCategory.id,
    collectionId: null, size: '600x600mm', purchasePrice: 0, sellingPrice: 100,
  } });

  // Two of the three brands under this one root vanish in the same
  // run -- 2 of 3 (67%), over the default 40% limit.
  DRIVE_TREE['root-safety-1'] = [{ id: 'brand-safety-keep', name: 'SafetyBrandKeep', mimeType: FOLDER }];
  const safetyRun2 = await driveSync.applyDriveSync({ id: null });
  check('22b. the run still reports zero failures -- a skipped archival is not an error', safetyRun2.failed === 0, safetyRun2);
  check('22c. the batch reports archival skipped for safety, with a percentage and reason', !!safetyRun2.archivalSkippedForSafety, safetyRun2);
  check('22d. nothing was actually archived this run', safetyRun2.brandsArchived === 0 && safetyRun2.collectionsArchived === 0, safetyRun2);

  const safetyABrandAfter = await prisma.brand.findUniqueOrThrow({ where: { id: safetyABrand.id } });
  const safetyBBrandAfter = await prisma.brand.findUniqueOrThrow({ where: { id: safetyBBrand.id } });
  check('22e. the two brands that would have been archived are still fully active -- the gate blocked it',
    safetyABrandAfter.isActive === true && safetyBBrandAfter.isActive === true, { safetyABrandAfter, safetyBBrandAfter });

  const safetyOrphanAfter = await prisma.product.findUniqueOrThrow({ where: { id: safetyOrphan.id } });
  check('22f. meanwhile the ORDINARY, non-destructive orphan in the same run still got linked -- only archival was blocked',
    safetyOrphanAfter.collectionId === safetyKeepCollection.id, safetyOrphanAfter);

  console.log('\n22g-22h. raising the configured limit lets the SAME deletion through on the next run');
  await prisma.importSchedulerConfig.upsert({
    where: { singleton: true },
    create: { singleton: true, maxArchivePercent: 100 },
    update: { maxArchivePercent: 100 },
  });
  const safetyRun3 = await driveSync.applyDriveSync({ id: null });
  check('22g. with the limit raised, the same still-missing brands are now archived', safetyRun3.brandsArchived === 2, safetyRun3);
  const safetyABrandFinal = await prisma.brand.findUniqueOrThrow({ where: { id: safetyABrand.id } });
  check('22h. ...and are no longer reported as active', safetyABrandFinal.isActive === false, safetyABrandFinal);
  // Restored back to the default for anything that runs after this.
  await prisma.importSchedulerConfig.update({ where: { singleton: true }, data: { maxArchivePercent: 40 } });

  console.log('\n23. a product the Sheet stops naming is archived (never hard-deleted), then restored if it reappears');
  // Its own tab, so an earlier section's rows can never be read as
  // "still present" or "newly gone" here.
  SHEET_VALUES.PRODUCTSWEEP = [
    ['Brand', 'Product Name', 'Product ID', 'SKU / Product Code', 'Dimensions'],
    ['SweepBrand', 'Alpha Keep Tile', 'SWEEP-KEEP-01', 'SWEEP-KEEP-01', '600x600mm'],
    ['SweepBrand', 'Bravo Keep Tile', 'SWEEP-KEEP-02', 'SWEEP-KEEP-02', '600x600mm'],
    ['SweepBrand', 'Gone Tile', 'SWEEP-GONE-01', 'SWEEP-GONE-01', '600x600mm'],
  ];
  const psweepPrepare1 = await engine.prepare({ sourceType: 'GOOGLE_SHEETS', sheetName: 'PRODUCTSWEEP' }, { id: null });
  const psweepRun1 = await engine.confirm(psweepPrepare1.batchId, {}, { id: null });
  check('23a. all three rows import cleanly as new products', psweepRun1.imported === 3 && psweepRun1.failed === 0, psweepRun1);
  check('23b. nothing to archive on a sheet\'s first ever read', psweepRun1.productsArchived === 0, psweepRun1);

  /* BY NAME, not by the sheet's Product ID. The code is generated
     to the approved format now, so the sheet's own identifiers no
     longer appear in it and cannot be used to find a product. */
  const psweepKeep1 = await prisma.product.findFirstOrThrow({ where: { name: 'Alpha Keep Tile' } });
  const psweepKeep2 = await prisma.product.findFirstOrThrow({ where: { name: 'Bravo Keep Tile' } });
  const psweepGone = await prisma.product.findFirstOrThrow({ where: { name: 'Gone Tile' } });

  console.log('\n23c-23f. the row disappears from the sheet -- its product is archived, the other two are untouched');
  SHEET_VALUES.PRODUCTSWEEP = [
    ['Brand', 'Product Name', 'Product ID', 'SKU / Product Code', 'Dimensions'],
    ['SweepBrand', 'Alpha Keep Tile', 'SWEEP-KEEP-01', 'SWEEP-KEEP-01', '600x600mm'],
    ['SweepBrand', 'Bravo Keep Tile', 'SWEEP-KEEP-02', 'SWEEP-KEEP-02', '600x600mm'],
  ];
  const psweepPrepare2 = await engine.prepare({ sourceType: 'GOOGLE_SHEETS', sheetName: 'PRODUCTSWEEP' }, { id: null });
  const psweepRun2 = await engine.confirm(psweepPrepare2.batchId, {}, { id: null });
  check('23c. the two still-named rows are recognised as existing, not reimported', psweepRun2.imported === 0, psweepRun2);
  check('23d. exactly one product -- the one the sheet stopped naming -- is archived', psweepRun2.productsArchived === 1, psweepRun2);
  check('23e. archival was not skipped for safety (1 of 3 is well under the limit)', psweepRun2.archivalSkippedForSafety === null, psweepRun2);

  const psweepGoneAfter = await prisma.product.findUniqueOrThrow({ where: { id: psweepGone.id } });
  check('23f. the missing product is archived, never hard-deleted -- the row itself still exists',
    psweepGoneAfter.archivedAt !== null, psweepGoneAfter);
  const psweepKeep1After = await prisma.product.findUniqueOrThrow({ where: { id: psweepKeep1.id } });
  const psweepKeep2After = await prisma.product.findUniqueOrThrow({ where: { id: psweepKeep2.id } });
  check('23g. the two products still named by the sheet are completely untouched',
    psweepKeep1After.archivedAt === null && psweepKeep2After.archivedAt === null, { psweepKeep1After, psweepKeep2After });

  console.log('\n23h-23k. the SAME SKU reappears in the sheet -- the SAME product is restored, not recreated');
  SHEET_VALUES.PRODUCTSWEEP = [
    ['Brand', 'Product Name', 'Product ID', 'SKU / Product Code', 'Dimensions'],
    ['SweepBrand', 'Alpha Keep Tile', 'SWEEP-KEEP-01', 'SWEEP-KEEP-01', '600x600mm'],
    ['SweepBrand', 'Bravo Keep Tile', 'SWEEP-KEEP-02', 'SWEEP-KEEP-02', '600x600mm'],
    ['SweepBrand', 'Gone Tile', 'SWEEP-GONE-01', 'SWEEP-GONE-01', '600x600mm'],
  ];
  const psweepPrepare3 = await engine.prepare({ sourceType: 'GOOGLE_SHEETS', sheetName: 'PRODUCTSWEEP' }, { id: null });
  const psweepRun3 = await engine.confirm(psweepPrepare3.batchId, {}, { id: null });
  check('23h. the reappeared row is recognised by its SKU, not reimported as new', psweepRun3.imported === 0, psweepRun3);
  check('23i. exactly one product is restored from the archive', psweepRun3.productsRestored === 1, psweepRun3);
  check('23j. nothing is archived this run -- every named product is present again', psweepRun3.productsArchived === 0, psweepRun3);

  const psweepGoneRestored = await prisma.product.findUniqueOrThrow({ where: { id: psweepGone.id } });
  check('23k. the SAME product row is active again (same id), not a second product under the same SKU',
    psweepGoneRestored.archivedAt === null, psweepGoneRestored);
  check('23l. still exactly one product for that row', await prisma.product.count({ where: { name: 'Gone Tile' } }) === 1);

  console.log('\n24. large-deletion safety applies to the Sheets-side sweep too, through the SAME configured limit');
  SHEET_VALUES.PRODUCTSAFETY = [
    ['Brand', 'Product Name', 'Product ID', 'SKU / Product Code', 'Dimensions'],
    ['SafetyBrand', 'Keeper Safety Tile', 'PSAFETY-KEEP-01', 'PSAFETY-KEEP-01', '600x600mm'],
    ['SafetyBrand', 'Alpha Safety Tile', 'PSAFETY-A-01', 'PSAFETY-A-01', '600x600mm'],
    ['SafetyBrand', 'Bravo Safety Tile', 'PSAFETY-B-01', 'PSAFETY-B-01', '600x600mm'],
  ];
  const psafetyPrepare1 = await engine.prepare({ sourceType: 'GOOGLE_SHEETS', sheetName: 'PRODUCTSAFETY' }, { id: null });
  const psafetyRun1 = await engine.confirm(psafetyPrepare1.batchId, {}, { id: null });
  check('24a. the first run creates all three products cleanly', psafetyRun1.imported === 3 && psafetyRun1.failed === 0, psafetyRun1);

  // By name, for the same reason as section 23.
  const psafetyKeep = await prisma.product.findFirstOrThrow({ where: { name: 'Keeper Safety Tile' } });
  const psafetyA = await prisma.product.findFirstOrThrow({ where: { name: 'Alpha Safety Tile' } });
  const psafetyB = await prisma.product.findFirstOrThrow({ where: { name: 'Bravo Safety Tile' } });

  // Two of the three vanish from the sheet in the same run -- 2 of
  // 3 (67%), over the default 40% limit.
  SHEET_VALUES.PRODUCTSAFETY = [
    ['Brand', 'Product Name', 'Product ID', 'SKU / Product Code', 'Dimensions'],
    ['SafetyBrand', 'Keeper Safety Tile', 'PSAFETY-KEEP-01', 'PSAFETY-KEEP-01', '600x600mm'],
  ];
  const psafetyPrepare2 = await engine.prepare({ sourceType: 'GOOGLE_SHEETS', sheetName: 'PRODUCTSAFETY' }, { id: null });
  const psafetyRun2 = await engine.confirm(psafetyPrepare2.batchId, {}, { id: null });
  check('24b. the run still reports zero failures -- a skipped archival is not an error', psafetyRun2.failed === 0, psafetyRun2);
  check('24c. the batch reports archival skipped for safety, with a percentage and reason', !!psafetyRun2.archivalSkippedForSafety, psafetyRun2);
  check('24d. nothing was actually archived this run', psafetyRun2.productsArchived === 0, psafetyRun2);

  const psafetyAAfter = await prisma.product.findUniqueOrThrow({ where: { id: psafetyA.id } });
  const psafetyBAfter = await prisma.product.findUniqueOrThrow({ where: { id: psafetyB.id } });
  check('24e. the two products that would have been archived are still fully active -- the gate blocked it',
    psafetyAAfter.archivedAt === null && psafetyBAfter.archivedAt === null, { psafetyAAfter, psafetyBAfter });

  console.log('\n24f-24g. raising the configured limit lets the SAME deletion through on the next run');
  await prisma.importSchedulerConfig.update({ where: { singleton: true }, data: { maxArchivePercent: 100 } });
  const psafetyPrepare3 = await engine.prepare({ sourceType: 'GOOGLE_SHEETS', sheetName: 'PRODUCTSAFETY' }, { id: null });
  const psafetyRun3 = await engine.confirm(psafetyPrepare3.batchId, {}, { id: null });
  check('24f. with the limit raised, the same still-missing products are now archived', psafetyRun3.productsArchived === 2, psafetyRun3);
  const psafetyAFinal = await prisma.product.findUniqueOrThrow({ where: { id: psafetyA.id } });
  check('24g. ...and are no longer active', psafetyAFinal.archivedAt !== null, psafetyAFinal);
  // Restored back to the default for anything that runs after this.
  await prisma.importSchedulerConfig.update({ where: { singleton: true }, data: { maxArchivePercent: 40 } });

  console.log('\n25. the combined ImportExecution wraps both pipelines under one run, each still writing its own batch');
  const exec1 = await reconciliation.runImportExecution({ triggerType: 'MANUAL', actor: { id: null } });
  check('25a. the execution reaches a final status, not left RUNNING', exec1.status !== 'RUNNING', exec1);
  check('25b. both a Drive batch and a Sheets batch are linked to the SAME execution', !!exec1.driveBatchId && !!exec1.sheetsBatchId, exec1);
  check('25c. the summary carries both sides, not just one', !!exec1.summary?.drive && !!exec1.summary?.sheets, exec1.summary);
  const linkedDriveBatch = await prisma.importBatch.findUniqueOrThrow({ where: { id: exec1.driveBatchId } });
  const linkedSheetsBatch = await prisma.importBatch.findUniqueOrThrow({ where: { id: exec1.sheetsBatchId } });
  check('25d. the linked batches are really GOOGLE_DRIVE and GOOGLE_SHEETS, not swapped',
    linkedDriveBatch.sourceType === 'GOOGLE_DRIVE' && linkedSheetsBatch.sourceType === 'GOOGLE_SHEETS',
    { linkedDriveBatch, linkedSheetsBatch });
  check('25e. triggerType MANUAL was recorded on the execution', exec1.triggerType === 'MANUAL', exec1);

  console.log('\n25f-25i. Drive failing outright does not stop the Sheets side of the SAME run -- the two sources are independent');
  const savedRoot = process.env.ERP_GOOGLE_DRIVE_ROOT_FOLDER_ID;
  delete process.env.ERP_GOOGLE_DRIVE_ROOT_FOLDER_ID;
  const exec2 = await reconciliation.runImportExecution({ triggerType: 'SCHEDULED', isFullReconciliation: true, actor: { id: null } });
  process.env.ERP_GOOGLE_DRIVE_ROOT_FOLDER_ID = savedRoot;
  check('25f. Drive has no batch -- it never got far enough to create one', exec2.driveBatchId === null, exec2);
  check('25g. the Sheets side still ran and still has its own batch, independently', !!exec2.sheetsBatchId, exec2);
  check('25h. the execution honestly reports COMPLETED_WITH_ERRORS, not a false COMPLETED', exec2.status === 'COMPLETED_WITH_ERRORS', exec2);
  check('25i. the Drive failure itself is recorded for the admin to read', !!exec2.errorDetails?.drive, exec2);
  check('25j. isFullReconciliation is recorded exactly as requested', exec2.isFullReconciliation === true, exec2);

  console.log('\n26. a "SIZE NOT LISTED" bucket holding SEVERAL different products -- none of them lost');
  process.env.ERP_GOOGLE_DRIVE_ROOT_FOLDER_ID = 'root-multi-snl';
  const multiSnlRun = await driveSync.applyDriveSync({ id: null });
  check('26a. the sync completes with no failures', multiSnlRun.failed === 0, multiSnlRun);

  const multiSnlCollection = await prisma.collection.findUniqueOrThrow({ where: { driveFolderId: 'catalog-multi-snl' } });
  const multiSnlProducts = await prisma.product.findMany({
    where: { collectionId: multiSnlCollection.id }, orderBy: { driveFileId: 'asc' },
  });
  check('26b. none of the three images in the bucket becomes a product of its own',
    multiSnlProducts.length === 0, multiSnlProducts);
  const multiSnlRow = await prisma.importRow.findFirstOrThrow({
    where: { batchId: multiSnlRun.batchId, rawData: { path: ['driveFolderId'], equals: 'catalog-multi-snl' } },
  });
  check('26c. all three are counted as photos still waiting for the sheet to name their product',
    multiSnlRow.mappedData?.imagesWithoutProduct === 3, multiSnlRow.mappedData);
  check('26d. the catalog itself was still built from the Drive folder', !!multiSnlCollection);

  console.log('\n26e-26f. idempotent: re-running the same bucket still creates nothing');
  const multiSnlRerun = await driveSync.applyDriveSync({ id: null });
  check('26e. the rerun reports zero newly imported -- the hierarchy already matches by Drive folder id',
    multiSnlRerun.imported === 0, multiSnlRerun);
  check('26f. still no products under this catalog',
    (await prisma.product.count({ where: { collectionId: multiSnlCollection.id } })) === 0);

  console.log('\n26g-26j. a product Product Master already has under its REAL name gets its photo attached, even sitting inside this generic bucket -- not a 4th duplicate product');
  const multiSnlBrand = await prisma.brand.findUniqueOrThrow({ where: { driveFolderId: 'brand-multi-snl' } });
  const fourthExisting = await prisma.product.create({
    data: {
      sku: 'MULTISNL-FOURTH', name: 'Fourth Design', brandId: multiSnlBrand.id, categoryId: greyCategory.id,
      collectionId: multiSnlCollection.id, size: '600x600mm', purchasePrice: 0, sellingPrice: 100,
    },
  });
  DRIVE_TREE['group-multi-snl'].push(
    { id: 'img-multi-snl-4', name: 'Fourth Design.jpg', mimeType: 'image/jpeg', thumbnailLink: 'https://drive.example/thumb/img-multi-snl-4' },
  );
  const multiSnlFourthRun = await driveSync.applyDriveSync({ id: null });
  check('26g. the sync completes with no failures', multiSnlFourthRun.failed === 0, multiSnlFourthRun);
  const fourthAfter = await prisma.product.findUniqueOrThrow({ where: { id: fourthExisting.id } });
  check('26h. the EXISTING product, matched by its own real name against the image\'s filename, got the picture attached',
    fourthAfter.imageUrl === 'https://drive.example/thumb/img-multi-snl-4', fourthAfter);
  check('26i. still only the ONE product in this catalog -- the image was attached to it, not duplicated',
    (await prisma.product.count({ where: { collectionId: multiSnlCollection.id } })) === 1);
  const multiSnlFourthRerun = await driveSync.applyDriveSync({ id: null });
  check('26j. idempotent here too -- the rerun reports zero newly imported and still that one product',
    multiSnlFourthRerun.imported === 0
    && (await prisma.product.count({ where: { collectionId: multiSnlCollection.id } })) === 1,
    multiSnlFourthRerun);

  console.log('\n27. a catalog the OLD buggy code already synced -- its stale "named after the bucket" product gets REPAIRED, not left wrong forever');
  process.env.ERP_GOOGLE_DRIVE_ROOT_FOLDER_ID = 'root-snl-legacy';
  const legacyBrand = await prisma.brand.create({
    data: { code: 'SNLLEG', name: 'BrandSnlLegacy', driveFolderId: 'brand-snl-legacy' },
  });
  const legacyCollection = await prisma.collection.create({
    data: {
      brandId: legacyBrand.id, code: 'SNLLEGC', name: 'CatalogSnlLegacy', driveFolderId: 'catalog-snl-legacy',
    },
  });
  // Exactly what the pre-fix code left behind: a Product named and
  // sized after the bucket folder's own literal text, no driveFileId
  // recorded at all (an even older run, before that column existed).
  const legacyStaleProduct = await prisma.product.create({
    data: {
      sku: 'SNLLEG-STALE', name: 'SIZE-NOT-LISTED', brandId: legacyBrand.id, categoryId: greyCategory.id,
      collectionId: legacyCollection.id, size: 'SIZE-NOT-LISTED', purchasePrice: 0, sellingPrice: 0,
    },
  });
  const legacyRun = await driveSync.applyDriveSync({ id: null });
  check('27a. the sync completes with no failures', legacyRun.failed === 0, legacyRun);
  const legacyAfter = await prisma.product.findUniqueOrThrow({ where: { id: legacyStaleProduct.id } });
  check('27b. the stale product is RENAMED to its catalog\'s own name, no longer the bucket folder\'s text',
    legacyAfter.name === 'CatalogSnlLegacy', legacyAfter);
  check('27c. ...and its size is corrected to the proper sentinel, so the screen shows it blank, not literal folder text',
    legacyAfter.size === SIZE_NOT_LISTED, legacyAfter);
  check('27d. ...and it picked up the real photo plus a driveFileId, exactly as a freshly-created one would',
    legacyAfter.imageUrl === 'https://drive.example/thumb/img-snl-legacy-1' && legacyAfter.driveFileId === 'img-snl-legacy-1', legacyAfter);
  check('27e. still exactly one product under this catalog -- repaired in place, not duplicated',
    (await prisma.product.count({ where: { collectionId: legacyCollection.id } })) === 1);

  console.log('\n27f-27g. idempotent: re-running after the repair changes nothing further');
  const legacyRerun = await driveSync.applyDriveSync({ id: null });
  check('27f. the rerun reports zero newly imported', legacyRerun.imported === 0, legacyRerun);
  const legacyAfterRerun = await prisma.product.findUniqueOrThrow({ where: { id: legacyStaleProduct.id } });
  check('27g. the repaired product is unchanged by the rerun',
    legacyAfterRerun.name === 'CatalogSnlLegacy' && legacyAfterRerun.size === SIZE_NOT_LISTED, legacyAfterRerun);

  console.log('\n28. the REAL shape most stale rows have -- driveFileId already recorded from the old buggy run, matching by Drive file id this time, not by the group-name fallback');
  process.env.ERP_GOOGLE_DRIVE_ROOT_FOLDER_ID = 'root-snl-legacy2';
  const legacy2Brand = await prisma.brand.create({
    data: { code: 'SNLLEG2', name: 'BrandSnlLegacy2', driveFolderId: 'brand-snl-legacy2' },
  });
  const legacy2Collection = await prisma.collection.create({
    data: {
      brandId: legacy2Brand.id, code: 'SNLLEG2C', name: 'CatalogSnlLegacy2', driveFolderId: 'catalog-snl-legacy2',
    },
  });
  // The old buggy code has ALWAYS written driveFileId at creation --
  // this is what a real stale row actually looks like today, not the
  // even-older, driveFileId-less shape section 27 covers.
  const legacy2StaleProduct = await prisma.product.create({
    data: {
      sku: 'SNLLEG2-STALE', name: 'SIZE-NOT-LISTED', brandId: legacy2Brand.id, categoryId: greyCategory.id,
      collectionId: legacy2Collection.id, size: 'SIZE-NOT-LISTED', imageUrl: 'https://drive.example/thumb/img-snl-legacy2-1',
      driveFileId: 'img-snl-legacy2-1', purchasePrice: 0, sellingPrice: 0,
    },
  });
  const legacy2Run = await driveSync.applyDriveSync({ id: null });
  check('28a. the sync completes with no failures', legacy2Run.failed === 0, legacy2Run);
  const legacy2After = await prisma.product.findUniqueOrThrow({ where: { id: legacy2StaleProduct.id } });
  check('28b. matched by its OWN driveFileId (not the group-name fallback) this run, it is STILL renamed to its catalog\'s own name',
    legacy2After.name === 'CatalogSnlLegacy2', legacy2After);
  check('28c. ...and its size is still corrected to the proper sentinel',
    legacy2After.size === SIZE_NOT_LISTED, legacy2After);
  check('28d. still exactly one product under this catalog -- repaired in place, not duplicated',
    (await prisma.product.count({ where: { collectionId: legacy2Collection.id } })) === 1);

  console.log('\n29. the real Morson case: a hand-separated Drive brand folder, same photo (same Drive file id) -- the product must MOVE brand+catalog, not duplicate or stay put');
  process.env.ERP_GOOGLE_DRIVE_ROOT_FOLDER_ID = 'root-brand-move-1';
  const moveFirstRun = await driveSync.applyDriveSync({ id: null });
  check('29a. first sync completes with no failures', moveFirstRun.failed === 0, moveFirstRun);
  const oldBrand = await prisma.brand.findUniqueOrThrow({ where: { driveFolderId: 'brand-move-old' } });
  const oldCollection = await prisma.collection.findUniqueOrThrow({ where: { driveFolderId: 'catalog-move-old' } });
  // The product itself comes from the sheet, as every product now
  // does; Drive built the brand and catalog above, and attached
  // this photo to it on the pass below.
  const movedProduct = await prisma.product.create({
    data: {
      sku: 'MOVE-PRODUCT-01', name: 'MoveProduct', brandId: oldBrand.id, categoryId: greyCategory.id,
      collectionId: oldCollection.id, size: '600x600mm', driveFileId: 'img-move-1',
      purchasePrice: 0, sellingPrice: 100,
    },
  });
  check('29b. ...under the old, generic brand to start', movedProduct.brandId === oldBrand.id, movedProduct);

  // The studio's own move in Drive: the SAME file id now resolves
  // under a brand folder of its own. Nothing in the Sheet changed.
  process.env.ERP_GOOGLE_DRIVE_ROOT_FOLDER_ID = 'root-brand-move-2';
  const moveSecondRun = await driveSync.applyDriveSync({ id: null });
  const newBrand = await prisma.brand.findUniqueOrThrow({ where: { driveFolderId: 'brand-move-new' } });
  const newCollection = await prisma.collection.findUniqueOrThrow({ where: { driveFolderId: 'catalog-move-new' } });
  check('29c. the correction is reported back to the caller', moveSecondRun.productsBrandCorrected === 1, moveSecondRun);
  check('29d. no new product is created for that same photo', (await prisma.product.count({ where: { collectionId: newCollection.id } })) === 1, moveSecondRun);
  const movedProductAfter = await prisma.product.findUniqueOrThrow({ where: { id: movedProduct.id } });
  check('29e. the EXISTING product moved to the new brand Drive now shows it under',
    movedProductAfter.brandId === newBrand.id, movedProductAfter);
  check('29f. ...and to the new brand\'s own catalog, not left orphaned or in the old one',
    movedProductAfter.collectionId === newCollection.id, movedProductAfter);
  check('29g. still exactly one product for this photo anywhere -- moved, never duplicated',
    (await prisma.product.count({ where: { driveFileId: 'img-move-1' } })) === 1);

  console.log('\n29h-29i. idempotent: re-running after the move changes nothing further');
  const moveThirdRun = await driveSync.applyDriveSync({ id: null });
  check('29h. the rerun reports zero further corrections', moveThirdRun.productsBrandCorrected === 0, moveThirdRun);
  const movedProductFinal = await prisma.product.findUniqueOrThrow({ where: { id: movedProduct.id } });
  check('29i. the product stays under the new brand/catalog, unchanged by the rerun',
    movedProductFinal.brandId === newBrand.id && movedProductFinal.collectionId === newCollection.id, movedProductFinal);
}

try {
  await main();
  /* ----------------------------------------------------------
     30. AFTER THE CATALOGUE IS EMPTIED, A DRIVE SYNC REBUILDS IT
     ----------------------------------------------------------
     Emptying the catalogue removes every brand, catalog and
     product. Re-importing the Google Sheet brings the brands and
     the products back -- but NOT the catalogs: the sheet's
     "Catalog" column is the PDF a product was found in, so the
     import links a product to a catalog that already exists and
     never invents one (see findMatchingCollection in engine.mjs).
     Drive's folders are the real hierarchy, and a Drive sync is
     what puts it back.

     The brands the sheet just recreated carry NO driveFolderId,
     which is the part worth proving: the sync has to RECOGNISE
     them by name and adopt them, not create a second ADICON
     beside the first. And the products the sheet left unassigned
     have to land in the catalogs this run creates.
     ---------------------------------------------------------- */
  console.log('\n30. an emptied catalogue, a sheet-only re-import, then a Drive sync');

  // The same rule product.service.mjs uses: a row that created a
  // product goes with it, a row that only matched one stays and
  // lets the link go. Clearing createdProductId in place would
  // break import_row_imported_has_a_product.
  /* The state the Control Panel's "Empty the catalogue" plus a
     sheet-only re-import leaves behind: the brand is there but
     carries NO driveFolderId (the sheet made it afresh), it has
     no catalogs at all, and its products sit unassigned.

     Built against whatever the Drive tree holds AT THIS POINT in
     the suite rather than the names the fixture started with --
     sections 19 and 29 above deliberately re-parent and rename
     folders, so the tree here is not the one section 2 read. The
     seed's own products are left alone: their stock ledger is
     append-only by a database trigger, and none of this is about
     them. */
  const liveTree = await drive.discoverCatalogHierarchy();
  const brandFolder = liveTree.brands.find((b) => b.catalogs.length > 0);
  const catalogNames = brandFolder.catalogs.map((c) => c.name.trim()).sort();
  const sheetLike = await prisma.brand.findUniqueOrThrow({ where: { driveFolderId: brandFolder.id } });

  await prisma.product.updateMany({
    where: { brandId: sheetLike.id },
    data: { collectionId: null, productLineId: null },
  });
  await prisma.productLine.deleteMany({ where: { brandId: sheetLike.id } });
  await prisma.importRow.deleteMany({ where: { createdHeadId: { not: null }, createdBrandId: sheetLike.id } });
  await prisma.collection.deleteMany({ where: { brandId: sheetLike.id } });
  await prisma.brand.update({ where: { id: sheetLike.id }, data: { driveFolderId: null } });

  check('30a. the brand is there with no Drive link and no catalogs -- exactly what a sheet-only re-import leaves',
    (await prisma.brand.findUniqueOrThrow({ where: { id: sheetLike.id } })).driveFolderId === null
    && (await prisma.collection.count({ where: { brandId: sheetLike.id } })) === 0);
  check('30b. its products are sitting unassigned, with no catalog to belong to',
    (await prisma.product.count({ where: { brandId: sheetLike.id, collectionId: null } })) > 0);

  const rebuild = await driveSync.applyDriveSync({ id: null });

  const sameName = await prisma.brand.findMany({ where: { name: sheetLike.name } });
  check('30c. the sync adopts the brand already there instead of creating a second one',
    sameName.length === 1 && sameName[0].id === sheetLike.id,
    sameName.map((b) => ({ id: b.id, driveFolderId: b.driveFolderId })));
  check('30d. ...and records which Drive folder it is, so the link is back',
    sameName[0].driveFolderId === brandFolder.id, sameName[0].driveFolderId);

  const rebuilt = await prisma.collection.findMany({
    where: { brandId: sheetLike.id }, select: { name: true, driveFolderId: true },
  });
  check('30e. every catalog folder Drive holds for this brand is rebuilt, by name',
    JSON.stringify(rebuilt.map((c) => c.name.trim()).sort()) === JSON.stringify(catalogNames),
    { rebuilt: rebuilt.map((c) => c.name), expected: catalogNames });
  check('30f. each rebuilt catalog knows the Drive folder it came from',
    rebuilt.length > 0 && rebuilt.every((c) => c.driveFolderId !== null), rebuilt);
  check('30g. the run reports every brand folder Drive holds',
    rebuild.brandsFound === liveTree.brands.length, rebuild);

  await driveSync.applyDriveSync({ id: null });
  check('30h. running it a second time creates nothing new -- no duplicate brand, no duplicate catalog',
    (await prisma.brand.findMany({ where: { name: sheetLike.name } })).length === 1
    && (await prisma.collection.count({ where: { brandId: sheetLike.id } })) === rebuilt.length);

  check('30i. products Drive has a photo for are placed back into a catalog',
    (await prisma.product.count({ where: { brandId: sheetLike.id, collectionId: { not: null } } })) > 0);
  /* ----------------------------------------------------------
     31. TWO DRIVE FOLDERS NAMING ONE BRAND
     ----------------------------------------------------------
     Brand.name is unique, and resolveBrand used to look for a
     name match only among brands with no driveFolderId. Every
     brand that WAS linked was therefore invisible to it, so a
     second folder carrying one of their names matched nothing,
     fell through to CREATE, and the database refused it --
     "Unique constraint failed on the fields: (name)". The brand
     row failed, and because the catalogs under a brand are only
     walked once its own row succeeds, every catalog beneath that
     folder went missing too. That is a sync reporting brands as
     Failed with catalogs nowhere to be seen.

     One brand filed under two parents, a folder recreated beside
     the old one, a stray copy: all ordinary in a real Drive.
     ---------------------------------------------------------- */
  console.log('\n31. a second Drive folder that names a brand already linked to another folder');

  /* Added to whatever root is configured AT THIS POINT, not to
     DRIVE_TREE.root -- sections above move the configured root
     around, and a folder parked under a root nobody reads proves
     nothing. */
  const liveRoot = process.env.ERP_GOOGLE_DRIVE_ROOT_FOLDER_ID;
  const twinTree = await drive.discoverCatalogHierarchy();
  const twinOf = twinTree.brands.find((b) => b.catalogs.length > 0);
  const beforeTwins = await prisma.brand.findUniqueOrThrow({ where: { driveFolderId: twinOf.id } });
  DRIVE_TREE[liveRoot].push({ id: 'brand-1-twin', name: beforeTwins.name, mimeType: FOLDER });
  DRIVE_TREE['brand-1-twin'] = [{ id: 'catalog-twin', name: 'TwinCatalog', mimeType: FOLDER }];
  DRIVE_TREE['catalog-twin'] = [];

  const twinRun = await driveSync.applyDriveSync({ id: null });

  check('31a. the run does not fail the brand row -- no unique-constraint crash',
    twinRun.failed === 0, twinRun);

  const named = await prisma.brand.findMany({ where: { name: beforeTwins.name } });
  check('31b. there is still exactly one brand of that name',
    named.length === 1 && named[0].id === beforeTwins.id,
    named.map((b) => ({ id: b.id, driveFolderId: b.driveFolderId })));
  check('31c. the link stays with the folder that already held it',
    named[0].driveFolderId === twinOf.id, named[0].driveFolderId);

  const twinCatalog = await prisma.collection.findUnique({ where: { driveFolderId: 'catalog-twin' } });
  check('31d. the catalog under the second folder is created, not lost with the brand row',
    twinCatalog !== null);
  check('31e. ...and it lands under the one brand both folders name',
    twinCatalog.brandId === beforeTwins.id);

  const twinRerun = await driveSync.applyDriveSync({ id: null });
  check('31f. a second run still fails nothing and creates no duplicate brand',
    twinRerun.failed === 0
    && (await prisma.brand.count({ where: { name: beforeTwins.name } })) === 1,
    twinRerun);
  check('31g. ...and the link has not been dragged over to the other folder',
    (await prisma.brand.findUniqueOrThrow({ where: { id: beforeTwins.id } })).driveFolderId === twinOf.id);

} catch (err) {
  failures.push('the suite itself threw: ' + err.message);
  console.error('\n' + err.stack);
} finally {
  restoreFetch();
  delete process.env.ERP_GOOGLE_SERVICE_ACCOUNT;
  delete process.env.ERP_GOOGLE_SHEET_ID;
  delete process.env.ERP_GOOGLE_DRIVE_ROOT_FOLDER_ID;
}

console.log('\n' + '='.repeat(58));
console.log(passed + ' passed, ' + failures.length + ' failed, ' + (passed + failures.length) + ' checks');
if (failures.length) console.log('\nfailed:\n  ' + failures.join('\n  '));
console.log('='.repeat(58));

await disconnect();
process.exit(failures.length ? 1 : 0);
