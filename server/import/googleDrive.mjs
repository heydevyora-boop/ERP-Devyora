import { AppError } from '../errors.mjs';
import { parseServiceAccount, googleAccessToken } from './googleAuth.mjs';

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

/**
 * Walk ROOT -> brand folders -> catalog folders -> images.
 *
 * Exactly three levels deep, matching the pipeline's own
 * convention; a catalog folder's own subfolders (if any) are
 * read one level further for per-product images, but nothing
 * past that -- a hierarchy this discovers blind has to stop
 * somewhere, and four levels is already more than the pipeline
 * itself nests.
 *
 * Returns a plain tree; nothing here touches the database.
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
  const brandFolders = (await listChildren(config.rootFolderId, accessToken, clientEmail))
    .filter((f) => f.mimeType === FOLDER_MIME)
    .slice(0, maxBrands ?? 500);

  const brands = [];
  for (const brandFolder of brandFolders) {
    // eslint-disable-next-line no-await-in-loop
    const brandChildren = await listChildren(brandFolder.id, accessToken, clientEmail);
    const catalogFolders = brandChildren.filter((f) => f.mimeType === FOLDER_MIME).slice(0, maxCatalogsPerBrand ?? 500);
    const brandLevelImages = brandChildren.filter((f) => IMAGE_MIMES.has(f.mimeType));

    const catalogs = [];
    for (const catalogFolder of catalogFolders) {
      // eslint-disable-next-line no-await-in-loop
      const catalogChildren = await listChildren(catalogFolder.id, accessToken, clientEmail);
      const images = catalogChildren.filter((f) => IMAGE_MIMES.has(f.mimeType));
      const productFolders = catalogChildren.filter((f) => f.mimeType === FOLDER_MIME);

      // One level further, for per-product subfolders of images --
      // a catalog folder that holds "Grey/", "Brown/" rather than
      // flat files. Each one's images are kept under its own name
      // so the matcher (catalogDriveSync.mjs) has that name to go on.
      const productGroups = [];
      for (const productFolder of productFolders) {
        // eslint-disable-next-line no-await-in-loop
        const productImages = (await listChildren(productFolder.id, accessToken, clientEmail))
          .filter((f) => IMAGE_MIMES.has(f.mimeType));
        productGroups.push({ id: productFolder.id, name: productFolder.name, images: productImages });
      }

      catalogs.push({
        id: catalogFolder.id,
        name: catalogFolder.name,
        modifiedTime: catalogFolder.modifiedTime,
        images,
        productGroups,
      });
    }

    brands.push({
      id: brandFolder.id,
      name: brandFolder.name,
      modifiedTime: brandFolder.modifiedTime,
      images: brandLevelImages,
      catalogs,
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
function extractDriveFileId(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  const byPath = text.match(/\/file\/d\/([a-zA-Z0-9_-]{10,})/);
  if (byPath) return byPath[1];
  const byQuery = text.match(/[?&]id=([a-zA-Z0-9_-]{10,})/);
  if (byQuery) return byQuery[1];
  if (/^[a-zA-Z0-9_-]{10,}$/.test(text)) return text;
  return null;
}

/** THE MASTER SHEET'S OWN "Drive URL" COLUMN, resolved to a
 *  renderable image -- not discovered by walking a folder, just a
 *  single file id this one row already names. Best-effort and
 *  silent on anything that stops it (not configured, not a Drive
 *  link, the file no longer exists): an image the sheet cannot
 *  supply is not a reason to fail the row it is attached to. */
export async function resolveDriveFileThumbnail(rawLink) {
  const fileId = extractDriveFileId(rawLink);
  if (!fileId || !process.env.ERP_GOOGLE_SERVICE_ACCOUNT) return null;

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
  return body?.thumbnailLink ?? null;
}
