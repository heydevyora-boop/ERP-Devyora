import { AppError } from '../errors.mjs';
import { parseServiceAccount, googleAccessToken } from './googleAuth.mjs';
import { normaliseName } from '../services/normalise.mjs';

/* ============================================================
   GOOGLE DRIVE — READ-ONLY FOLDER DISCOVERY
   ============================================================
   What it needs, exactly:
     ERP_GOOGLE_DRIVE_ROOT_FOLDER_ID   the folder to read under
     ERP_GOOGLE_SERVICE_ACCOUNT        the SAME key Sheets uses
                                        (see googleAuth.mjs)

   The hierarchy this reads is the one the catalogue pipeline
   itself already keeps on Drive (catalog_processor/app/
   drive_folders.py, Tile-Moodboard):

       ROOT/
         Brand/
           Catalog or Collection/
             image, image, image...

   No brand or catalog name is hardcoded here either -- every
   folder under ROOT is a brand candidate, every folder under a
   brand is a catalog candidate, and every image file under a
   catalog is a candidate cover or product photo. catalogDriveSync.mjs
   is what turns "candidate" into an actual Brand/Collection row;
   this file only reads Drive and says what is there.

   READ-ONLY, deliberately: the requested scope is
   drive.readonly, so this code cannot create, rename or delete a
   single file or folder even if the service account were
   mistakenly granted Editor access.
   ============================================================ */

const GOOGLE_DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
const DRIVE_FILES_URL = 'https://www.googleapis.com/drive/v3/files';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);

export function googleDriveConfig() {
  const rootFolderId = process.env.ERP_GOOGLE_DRIVE_ROOT_FOLDER_ID || null;
  const credentials = process.env.ERP_GOOGLE_SERVICE_ACCOUNT || null;
  const missing = [];
  if (!rootFolderId) missing.push('ERP_GOOGLE_DRIVE_ROOT_FOLDER_ID');
  if (!credentials) missing.push('ERP_GOOGLE_SERVICE_ACCOUNT');
  return { configured: missing.length === 0, missing, rootFolderId };
}

async function driveAccessToken() {
  const serviceAccount = parseServiceAccount(process.env.ERP_GOOGLE_SERVICE_ACCOUNT);
  const accessToken = await googleAccessToken(serviceAccount, GOOGLE_DRIVE_SCOPE);
  return { accessToken, clientEmail: serviceAccount.client_email };
}

/** One folder's direct children -- not recursive. Drive pages at
 *  1000 results; followed here so a catalog with more than a
 *  thousand photos is not silently truncated. */
async function listChildren(folderId, accessToken, clientEmail) {
  const children = [];
  let pageToken;
  do {
    const url = new URL(DRIVE_FILES_URL);
    url.searchParams.set('q', "'" + folderId.replace(/'/g, "\\'") + "' in parents and trashed = false");
    url.searchParams.set('fields', 'nextPageToken, files(id,name,mimeType,thumbnailLink,webViewLink,modifiedTime,size)');
    url.searchParams.set('pageSize', '1000');
    url.searchParams.set('supportsAllDrives', 'true');
    url.searchParams.set('includeItemsFromAllDrives', 'true');
    if (pageToken) url.searchParams.set('pageToken', pageToken);

    // eslint-disable-next-line no-await-in-loop
    let response;
    try {
      // eslint-disable-next-line no-await-in-loop
      response = await fetch(url, { headers: { Authorization: 'Bearer ' + accessToken } });
    } catch (cause) {
      throw new AppError('Could not reach the Google Drive API (' + cause.message + ').', { status: 502, code: 'GOOGLE_DRIVE_UNREACHABLE' });
    }

    if (response.status === 403) {
      throw new AppError(
        'Google denied access to Drive folder ' + folderId + '. Open it, click Share, and add '
        + clientEmail + ' as at least a Viewer.',
        { status: 502, code: 'GOOGLE_DRIVE_ACCESS_DENIED' },
      );
    }
    if (response.status === 404) {
      throw new AppError('No Drive folder ' + folderId + '. Check the folder id and that it has not been trashed.', { status: 502, code: 'GOOGLE_DRIVE_FOLDER_NOT_FOUND' });
    }
    if (!response.ok) {
      // eslint-disable-next-line no-await-in-loop
      const body = await response.text().catch(() => '');
      throw new AppError('Google Drive API error ' + response.status + ': ' + body.slice(0, 300), { status: 502, code: 'GOOGLE_DRIVE_API_ERROR' });
    }

    // eslint-disable-next-line no-await-in-loop
    const body = await response.json();
    children.push(...(body.files ?? []));
    pageToken = body.nextPageToken;
  } while (pageToken);

  return children;
}

/** How deep a "this is a Brand, not yet a Catalog" grouping is
 *  allowed to go before this just gives up classifying it and
 *  treats whatever is there as catalog-shaped anyway. Real trees
 *  never need more than one or two; this exists only so a
 *  pathological or accidentally-deep Drive folder cannot turn one
 *  sync run into an unbounded number of API calls. */
const MAX_GROUPING_DEPTH = 4;

/** Is this folder Drive's own "nobody has sized these yet" dumping
 *  ground -- "SIZE NOT LISTED", "SIZE-NOT-LISTED", "size_not_listed",
 *  however it was typed or renamed by hand? Exported because the
 *  folder is never itself a product's identity -- catalogDriveSync.mjs
 *  uses this to give a product created or found from such a bucket
 *  the CATALOG's own name and the proper SIZE_NOT_LISTED sentinel,
 *  never the bucket folder's literal text. */
export function isSizeNotListedFolderName(name) {
  const text = String(name ?? '').trim();
  return normaliseName(text).replace(/[\s_-]+/g, ' ').trim() === 'size not listed';
}

/** Does this folder name look like a SIZE, not a catalog or a
 *  brand -- "600X1200MM", "1200 by 600", "300X300", or the
 *  studio's own sentinel "SIZE NOT LISTED"? Used only to settle
 *  the one genuinely ambiguous call this file has to make (see
 *  below): a top-level Drive folder whose own subfolders are all
 *  flat, images-only leaves could be a Brand whose catalogs happen
 *  to hold flat images with no size level of their own (e.g. a
 *  catalog named "Verona"), or it could BE a catalog whose
 *  subfolders are its size buckets. Both look identical in raw
 *  shape; the folder NAMES are the only real difference, and a
 *  size genuinely does look like this everywhere this codebase has
 *  ever seen one. */
function looksLikeSizeFolderName(name) {
  if (isSizeNotListedFolderName(name)) return true;
  return /\d+\s*(x|×|by)\s*\d+/i.test(String(name ?? '').trim());
}

/**
 * Is this folder shaped like a CATALOG -- something that maps
 * directly to one Collection -- or like a BRAND/grouping folder
 * that holds catalogs underneath it?
 *
 * THE RULE, not a fixed depth: a folder is catalog-shaped if
 * either (a) it holds images directly, or (b) every one of its
 * subfolders is itself a plain, images-only leaf (a size/product
 * bucket like "600X1200MM" or "SIZE NOT LISTED" -- never further
 * folders inside it). The moment even one subfolder has its OWN
 * subfolders, this folder is not the catalog -- it is a grouping
 * level above one, and the caller is the one who decides what that
 * means (a Brand at the top, or another grouping level to walk
 * through first).
 *
 * This is the one piece of code in this file that decides
 * structure rather than just reading it, so it is deliberately a
 * single, named rule rather than scattered depth assumptions --
 * the real Drive trees this reads are not all the same shape
 * ("Catalog/Size/Images" with no Brand folder at all is just as
 * real as "Brand/Catalog/Size/Images"), and guessing a FIXED depth
 * is what silently left most of a tree unread before.
 */
async function classifyFolder(folderId, accessToken, clientEmail, { requireSizeLikeNames = false } = {}) {
  const children = await listChildren(folderId, accessToken, clientEmail);
  const images = children.filter((f) => IMAGE_MIMES.has(f.mimeType));
  const subfolders = children.filter((f) => f.mimeType === FOLDER_MIME);

  if (subfolders.length === 0) {
    return { catalogShaped: true, images, productGroups: [] };
  }

  /* THE ONE GENUINELY AMBIGUOUS CALL THIS FILE MAKES: a folder
     whose subfolders are all flat, images-only leaves could BE a
     catalog (its subfolders are its size buckets), or it could be
     a BRAND whose catalogs just happen to hold flat images with no
     size level at all (e.g. a catalog plainly named "Verona").
     Both look identical by shape alone. Only requested for a
     top-level folder, where that ambiguity is real -- once a
     folder is already known to sit INSIDE a confirmed catalog
     (every other call site), there is nothing to disambiguate: its
     leaf children are that catalog's size or per-product groups
     whatever they are named, same as this code has always assumed. */
  if (requireSizeLikeNames && !subfolders.every((sf) => looksLikeSizeFolderName(sf.name))) {
    return { catalogShaped: false, images, subfolders };
  }

  // Peek one level into every subfolder, in parallel -- the exact
  // information needed both to decide (are they all leaves?) and,
  // if so, to build the productGroups directly from what was just
  // read, with no second fetch of the same folder.
  const subfolderChildren = await Promise.all(
    subfolders.map((sf) => listChildren(sf.id, accessToken, clientEmail)),
  );
  const allLeaves = subfolderChildren.every((kids) => !kids.some((k) => k.mimeType === FOLDER_MIME));

  if (allLeaves) {
    const productGroups = subfolders.map((sf, i) => ({
      id: sf.id,
      name: sf.name,
      images: subfolderChildren[i].filter((f) => IMAGE_MIMES.has(f.mimeType)),
    }));
    return { catalogShaped: true, images, productGroups };
  }

  return { catalogShaped: false, images, subfolders };
}

/** Everything catalog-shaped found under one folder, however many
 *  grouping levels stand between it and them. Depth-bounded (see
 *  MAX_GROUPING_DEPTH); at the limit, whatever remains is read as
 *  catalog-shaped rather than explored further or dropped. */
async function collectCatalogs(folder, accessToken, clientEmail, depth, onCatalog) {
  let result;
  if (depth >= MAX_GROUPING_DEPTH) {
    console.log('[drive-sync] "' + folder.name + '" is nested deeper than expected -- reading it as a catalog rather than exploring further.');
    const kids = await listChildren(folder.id, accessToken, clientEmail);
    result = {
      catalogShaped: true,
      images: kids.filter((f) => IMAGE_MIMES.has(f.mimeType)),
      productGroups: kids.filter((f) => f.mimeType === FOLDER_MIME).map((f) => ({ id: f.id, name: f.name, images: [] })),
    };
  } else {
    result = await classifyFolder(folder.id, accessToken, clientEmail);
  }

  if (result.catalogShaped) {
    onCatalog({ id: folder.id, name: folder.name, modifiedTime: folder.modifiedTime, images: result.images, productGroups: result.productGroups });
    return;
  }

  for (const sub of result.subfolders) {
    // eslint-disable-next-line no-await-in-loop
    await collectCatalogs(sub, accessToken, clientEmail, depth + 1, onCatalog);
  }
}

/**
 * Walk ROOT -> (any number of grouping levels) -> catalog folders
 * -> size/product folders -> images -- the shape discovered per
 * folder, not assumed up front. Two real shapes this has to get
 * right at once: "Brand/Catalog/Size/Images" (a grouping folder
 * above the catalog) and "Catalog/Size/Images" (no Brand folder in
 * Drive at all -- the catalog folder sits directly under ROOT).
 *
 * THE SECOND SHAPE HAS NO BRAND TO READ. The ERP's own schema
 * still needs one (every Product/Collection requires a brandId),
 * so a ROOT child that is already catalog-shaped becomes its own
 * single-catalog Brand -- same name, same Drive folder id used for
 * both (Brand.driveFolderId and Collection.driveFolderId are
 * unique within their own tables, never against each other, so
 * nothing stops one real folder being both). This is not a guess
 * at what the brand "really" is; it is the only reading of
 * "Drive gives no separate Brand folder" that invents no name and
 * loses no data.
 *
 * Returns the SAME shape as before ({ rootFolderId, brands:
 * [{ id, name, modifiedTime, images, catalogs: [{ id, name,
 * modifiedTime, images, productGroups }] }] }), so catalogDriveSync.mjs
 * and everything downstream needs no change at all for this.
 */
export async function discoverCatalogHierarchy({ maxBrands, maxCatalogsPerBrand } = {}) {
  const config = googleDriveConfig();
  if (!config.configured) {
    throw new AppError(
      'Google Drive sync is not configured. Missing: ' + config.missing.join(', ') + '.',
      { status: 501, code: 'GOOGLE_DRIVE_NOT_AVAILABLE', details: { missing: config.missing } },
    );
  }

  const { accessToken, clientEmail } = await driveAccessToken();
  const topFolders = (await listChildren(config.rootFolderId, accessToken, clientEmail))
    .filter((f) => f.mimeType === FOLDER_MIME)
    .slice(0, maxBrands ?? 500);

  const brands = [];
  for (const topFolder of topFolders) {
    // eslint-disable-next-line no-await-in-loop
    const classified = await classifyFolder(topFolder.id, accessToken, clientEmail, { requireSizeLikeNames: true });

    if (classified.catalogShaped) {
      console.log('[drive-sync] "' + topFolder.name + '" has no separate Brand folder in Drive -- treated as its own single-catalog brand.');
      brands.push({
        id: topFolder.id,
        name: topFolder.name,
        modifiedTime: topFolder.modifiedTime,
        images: [],
        catalogs: [{
          id: topFolder.id,
          name: topFolder.name,
          modifiedTime: topFolder.modifiedTime,
          images: classified.images,
          productGroups: classified.productGroups,
        }],
      });
      continue;
    }

    const catalogs = [];
    for (const sub of classified.subfolders) {
      // eslint-disable-next-line no-await-in-loop
      await collectCatalogs(sub, accessToken, clientEmail, 1, (catalog) => catalogs.push(catalog));
    }
    console.log('[drive-sync] Brand "' + topFolder.name + '": ' + catalogs.length + ' catalog(s) found ('
      + catalogs.map((c) => c.productGroups.length + ' group(s) under "' + c.name + '"').join(', ') + ').');

    brands.push({
      id: topFolder.id,
      name: topFolder.name,
      modifiedTime: topFolder.modifiedTime,
      images: classified.images,
      catalogs: catalogs.slice(0, maxCatalogsPerBrand ?? 500),
    });
  }

  return { rootFolderId: config.rootFolderId, brands };
}

/** The one image-serving URL this codebase can use directly in an
 *  <img> tag without a Drive-specific viewer: `thumbnailLink` is
 *  already a signed, time-limited URL Drive itself issues, scoped
 *  to the file's own sharing permissions -- never the raw Drive
 *  "view" link, which opens an HTML page, not image bytes. */
export function driveImageUrl(file) {
  return file.thumbnailLink ?? null;
}

/** Pull a Drive file id out of whatever shape a person's sheet
 *  actually holds -- a "/file/d/ID/view" link, an "open?id=ID" or
 *  "uc?id=ID" link, or (rare, but seen) the bare id with nothing
 *  around it. Anything else is not a Drive file reference. */
export function extractDriveFileId(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  const byPath = text.match(/\/file\/d\/([a-zA-Z0-9_-]{10,})/);
  if (byPath) return byPath[1];
  const byQuery = text.match(/[?&]id=([a-zA-Z0-9_-]{10,})/);
  if (byQuery) return byQuery[1];
  if (/^[a-zA-Z0-9_-]{10,}$/.test(text)) return text;
  return null;
}

/* thumbnailLink is itself a signed, time-limited URL (see
   driveImageUrl() above) -- fine to store as a one-time fallback,
   never fine to treat as permanent. Cached briefly so a product
   list rendering fifty rows does not ask Google for the same file
   fifty times a minute, but short enough that a stale cache entry
   is never the reason an image stays broken for long. */
const THUMBNAIL_CACHE_MS = 45 * 60 * 1000;
const thumbnailCache = new Map();

/** A FRESH thumbnailLink for a Drive file id, straight from Google
 *  -- never the one stored on a row, because that one is exactly
 *  what goes stale. Best-effort and silent on anything that stops
 *  it (not configured, the file no longer exists, no network):
 *  a thumbnail Drive cannot supply right now is not a reason to
 *  break the page asking for it. */
export async function fetchThumbnailLink(fileId) {
  if (!fileId || !process.env.ERP_GOOGLE_SERVICE_ACCOUNT) return null;

  const cached = thumbnailCache.get(fileId);
  if (cached && cached.expiresAt > Date.now()) return cached.url;

  let accessToken;
  try {
    ({ accessToken } = await driveAccessToken());
  } catch {
    return null;
  }

  const url = new URL(DRIVE_FILES_URL + '/' + encodeURIComponent(fileId));
  url.searchParams.set('fields', 'thumbnailLink');
  url.searchParams.set('supportsAllDrives', 'true');

  let response;
  try {
    response = await fetch(url, { headers: { Authorization: 'Bearer ' + accessToken } });
  } catch {
    return null;
  }
  if (!response.ok) return null;

  const body = await response.json().catch(() => null);
  const thumbnailLink = body?.thumbnailLink ?? null;
  if (thumbnailLink) thumbnailCache.set(fileId, { url: thumbnailLink, expiresAt: Date.now() + THUMBNAIL_CACHE_MS });
  return thumbnailLink;
}

/** THE MASTER SHEET'S OWN "Drive URL" COLUMN, resolved to a
 *  renderable image -- not discovered by walking a folder, just a
 *  single file id this one row already names. Best-effort and
 *  silent on anything that stops it (not configured, not a Drive
 *  link, the file no longer exists): an image the sheet cannot
 *  supply is not a reason to fail the row it is attached to. */
export async function resolveDriveFileThumbnail(rawLink) {
  const fileId = extractDriveFileId(rawLink);
  if (!fileId) return null;
  return fetchThumbnailLink(fileId);
}
