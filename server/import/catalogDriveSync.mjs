import { prisma } from '../../db/client.mjs';
import { normaliseName, normaliseCode } from '../services/normalise.mjs';
import { record } from '../services/audit.mjs';
import { nextDocumentNumber } from '../../db/stock.mjs';
import { discoverCatalogHierarchy, driveImageUrl, isSizeNotListedFolderName } from './googleDrive.mjs';
import { backfillOrphanCollections, linkProductsToCatalogsByName, ensureSystemActor } from './engine.mjs';
import { checkArchivalSafety } from './archivalSafety.mjs';
import { SIZE_NOT_LISTED } from './mapping.mjs';

/* ============================================================
   GOOGLE DRIVE -> CATALOG STRUCTURE
   ============================================================
   Reconciles discoverCatalogHierarchy()'s tree into real Brand
   and Collection rows, through the SAME ImportBatch/ImportRow
   tables every other import already uses -- not a parallel
   history, not a parallel "sync log". A brand folder becomes one
   row with createdBrandId/matchedProductId set however it was
   resolved; a catalog folder becomes one row the same way; a
   product-image match attempt becomes one row per group.

   WHAT THIS NEVER DOES: write MRP, Selling, thickness or any
   other specification from a Drive folder or file name. Drive
   gives the hierarchy and the pictures; numbers come only from
   the Product Master itself or the Google Sheet import.

   MATCHING, IN ORDER:
     1. driveFolderId already recorded on a Brand/Collection ->
        that exact row, every time, even if the folder has since
        been renamed.
     2. No driveFolderId yet, but the folder's name normalises to
        an EXISTING Brand/Collection's name -> link it (write the
        driveFolderId onto that row), never a second one.
     3. No match at all -> create a new Brand/Collection, with
        this folder's name and a freshly allocated code.

   A product's image AND its Collection membership are applied
   ONLY on an exact, unambiguous name match (the image file's own
   name, or its parent subfolder's name, equals the name or SKU of
   a product under this Brand that is unplaced or already here,
   case-insensitively) -- anything less certain is reported for a
   person to confirm, never guessed. Never moves a product that is
   already in a DIFFERENT Collection, and never overwrites an
   image a person or another import already set.
   ============================================================ */

function stripExtension(filename) {
  return String(filename ?? '').replace(/\.[a-z0-9]{2,5}$/i, '');
}

async function freeBrandCode(wanted) {
  let code = wanted || 'BRAND';
  for (let n = 2; n < 50; n += 1) {
    // eslint-disable-next-line no-await-in-loop
    const taken = await prisma.brand.findUnique({ where: { code }, select: { id: true } });
    if (!taken) return code;
    code = (wanted || 'BRAND').slice(0, 5) + n;
  }
  throw new Error('Could not allocate a brand code for "' + wanted + '".');
}

async function freeCollectionCode(brandId, wanted) {
  let code = wanted || 'CATALOG';
  for (let n = 2; n < 50; n += 1) {
    // eslint-disable-next-line no-await-in-loop
    const taken = await prisma.collection.findUnique({ where: { brandId_code: { brandId, code } }, select: { id: true } });
    if (!taken) return code;
    code = (wanted || 'CATALOG').slice(0, 6) + n;
  }
  throw new Error('Could not allocate a catalog code for "' + wanted + '" under this brand.');
}

/** Resolve one Drive folder to a Brand row: linked, matched, or
 *  to be created. Never writes anything; `apply` decides that.
 *
 *  THE NAME MATCH USES normaliseName() -- EXACTLY what the
 *  database's own unique index on Brand.name computes (collapse
 *  whitespace, trim, lowercase), not Prisma's plain case-insensitive
 *  `equals`. A real Drive folder name routinely carries a stray
 *  leading/trailing space or a doubled space from being renamed by
 *  hand; `equals` sees that as a different name and tries to
 *  CREATE a second Brand, which the database's own index then
 *  refuses -- the exact crash this was built to never let happen
 *  (see normalise.mjs's own warning: "the service says 'fine' and
 *  the database says 'no'"). */
async function resolveBrand(folder) {
  const linked = await prisma.brand.findUnique({ where: { driveFolderId: folder.id } });
  if (linked) return { action: 'LINKED', brand: linked };

  /* MATCHED BY NAME ACROSS EVERY BRAND, not only ones never yet
     linked to a Drive folder -- the same rule resolveCollection()
     below already uses, and for the same reason.

     Brand.name is unique. Looking only at brands with no
     driveFolderId hides every brand that IS linked, so a second
     Drive folder whose name resolves to one of them finds nothing,
     falls through to CREATE, and the database refuses it: "Unique
     constraint failed on the fields: (name)". The brand row fails,
     and with it every catalog folder underneath it -- which is how
     a sync reports brands as Failed and leaves their catalogs
     missing entirely.

     Two folders can carry one brand's name quite normally: the
     same brand filed under two parents, a folder recreated beside
     the old one, a stray copy. Brand.driveFolderId is unique, so
     only one of them can hold the link, and the first to claim it
     keeps it -- SHARED resolves to the same brand and leaves the
     link alone rather than dragging it back and forth between two
     folders on every run. Either way the catalogs underneath both
     folders land under the one brand they name, which is what
     Drive is saying. */
  const needle = normaliseName(folder.name);
  const sameName = (await prisma.brand.findMany()).find((b) => normaliseName(b.name) === needle);
  if (sameName) {
    return sameName.driveFolderId
      ? { action: 'SHARED', brand: sameName }
      : { action: 'MATCHED', brand: sameName };
  }

  return { action: 'CREATE', brand: null };
}

async function resolveCollection(folder, brandId) {
  const linked = await prisma.collection.findUnique({ where: { driveFolderId: folder.id } });
  if (linked) {
    if (linked.brandId === brandId) return { action: 'LINKED', collection: linked };
    // This exact Drive folder is already recorded on a Collection, just
    // under a different brand than it resolves to now -- re-parent that
    // SAME row rather than falling through to CREATE, which would try to
    // put this folder's id on a second Collection and crash on the
    // database's own uniqueness guarantee for driveFolderId.
    return { action: 'MATCHED', collection: linked };
  }

  // Matched by name across EVERY Collection under this brand, not only
  // ones never yet linked: Collection.name is unique per brand, so if one
  // already exists under this exact name -- even still carrying some
  // other (stale, renamed-in-Drive) folder id -- that is the row this
  // folder means, and re-linking it is the only outcome the database's
  // own uniqueness guarantee on (brandId, name) would ever allow anyway.
  const candidates = await prisma.collection.findMany({ where: { brandId } });
  const needle = normaliseName(folder.name);
  const matched = candidates.find((c) => normaliseName(c.name) === needle);
  if (matched) return { action: 'MATCHED', collection: matched };

  return { action: 'CREATE', collection: null };
}

/** Everything a catalog folder's images could mean for the
 *  products they could belong to -- computed, not applied, so
 *  preview() and apply() share one answer.
 *
 *  THE CANDIDATE POOL: every product under this BRAND that is
 *  either already in this Collection or not in any Collection yet
 *  -- never a product someone (or an earlier import) already
 *  placed in a DIFFERENT one, EXCEPT for one proven case: see
 *  byDriveFileIdAnyBrand below, a brand correction exactly as real
 *  as the one the Google Sheet importer's own corrected Brand text
 *  already applies. A brand-new Drive-created Collection starts
 *  with nothing in it, so restricting this to "already in the
 *  Collection" could never match anything; the Google Sheet import
 *  is what normally assigns a product's Collection, and a product
 *  imported before this Drive folder existed, or whose "Catalog"
 *  text did not then match anything, is exactly the common case
 *  this exists to pick up. Still an exact, unambiguous name/SKU
 *  match only -- nothing here guesses. */
async function planImageMatches(catalogFolder, brandId, collectionId) {
  const products = brandId
    ? await prisma.product.findMany({
      where: { brandId, archivedAt: null, OR: [{ collectionId: null }, { collectionId }] },
      select: { id: true, sku: true, name: true, size: true, imageUrl: true, driveFileId: true, collectionId: true },
    })
    : [];
  const byKey = new Map();
  const byDriveFileId = new Map();
  for (const p of products) {
    byKey.set(normaliseName(p.name), p);
    byKey.set(normaliseName(p.sku), p);
    if (p.driveFileId) byDriveFileId.set(p.driveFileId, p);
  }

  // Every Drive file id this folder actually holds, so the
  // cross-brand lookup just below is one small, targeted query --
  // never a full table scan.
  const allImageIds = [
    ...catalogFolder.images.map((f) => f.id),
    ...catalogFolder.productGroups.flatMap((g) => g.images.map((f) => f.id)),
  ];
  // THE ONE EXCEPTION TO "never a product placed in a different
  // Brand/Collection": a studio that separates a Brand out in Drive
  // -- a brand folder created by hand, the SAME photos dragged into
  // it -- names no new product of its own; every one of those files
  // is still the exact picture an earlier import already used under
  // the old, generic Brand. Found here under a DIFFERENT brand than
  // the one this folder resolves to, that photo IS the correction,
  // the same way the Google Sheet's own corrected Brand text already
  // moves a product (engine.mjs's existing-row pass) -- just driven
  // by Drive's structure instead of the sheet's.
  const byDriveFileIdAnyBrand = brandId && allImageIds.length
    ? new Map((await prisma.product.findMany({
      where: { archivedAt: null, driveFileId: { in: allImageIds } },
      select: { id: true, sku: true, name: true, size: true, imageUrl: true, driveFileId: true, collectionId: true, brandId: true },
    })).map((p) => [p.driveFileId, p]))
    : new Map();

  /** One image's match, same-brand first; only when NO same-brand
   *  identity claims it at all does a different brand's own product
   *  for this exact photo count, and then only as a correction. */
  function resolveMatch(image, { filenameKey, groupNameKey } = {}) {
    const sameBrand = byDriveFileId.get(image.id)
      ?? (filenameKey ? byKey.get(filenameKey) : undefined)
      ?? (groupNameKey ? byKey.get(groupNameKey) : undefined);
    if (sameBrand) return { product: sameBrand, correctBrand: null };

    const otherBrand = byDriveFileIdAnyBrand.get(image.id);
    if (otherBrand && otherBrand.brandId !== brandId) {
      return { product: otherBrand, correctBrand: { brandId, collectionId } };
    }
    return null;
  }

  const applied = [];
  const review = [];
  const unmatched = [];
  // Every per-product subfolder counts, including ones named after
  // a size or "Size not listed" -- the business wants the Drive
  // hierarchy followed as it actually is, not pruned by a name this
  // code happens to recognise. One that names no existing product
  // is only counted, never turned into a product: Product Master is
  // the Google Sheet's to fill, and a Drive folder name is a folder
  // name, not a product's name, size or price.
  //
  // A bucket like "SIZE NOT LISTED" routinely holds MANY different
  // products, one image each -- never one product's several photos.
  // Every image's OWN filename is tried first (same convention as a
  // flat image straight in the catalog folder, just below) -- the
  // one way a product the Google Sheet already imported under its
  // real name gets this picture attached, instead of never matching
  // because its real name is not the generic bucket name. Only the
  // first image falls back to matching the group's own name (the one
  // thing a single-product bucket like "300X300MM" ever had as an
  // identity); every image after it is matched by Drive file id
  // against whatever an earlier sync already created from THAT exact
  // picture (so a rerun never creates a second product for the same
  // one), or else becomes its own new Product -- never silently
  // dropped the way only ever reading images[0] used to drop it.
  for (const group of catalogFolder.productGroups) {
    if (!group.images.length) continue;
    const [firstImage, ...restImages] = group.images;

    // "SIZE NOT LISTED" (however it was typed or renamed in Drive)
    // is never a product's own identity -- it is Drive's place for
    // photos nobody has sized yet. A product found or created from
    // it takes the CATALOG's own name and the proper SIZE_NOT_LISTED
    // sentinel for size, never the bucket folder's literal text --
    // that folder just holds this catalog's data, it is not itself
    // one more product in it.
    const bucketIsSizeNotListed = isSizeNotListedFolderName(group.name);
    const createName = bucketIsSizeNotListed ? catalogFolder.name.trim() : group.name;
    const createSize = bucketIsSizeNotListed ? SIZE_NOT_LISTED : group.name;

    const firstFound = resolveMatch(firstImage, {
      filenameKey: normaliseName(stripExtension(firstImage.name)),
      groupNameKey: normaliseName(group.name),
    });
    if (firstFound) {
      // A matched product whose CURRENT name still looks like a size
      // bucket's own text (regardless of which identity -- Drive file
      // id, filename or the group's own name -- is what matched it
      // this run) is almost certainly a stale product the pre-fix code
      // created: it has carried its own driveFileId ever since, so
      // every later run matches it that way long before the group-name
      // fallback is ever tried, and would otherwise leave it wrong
      // forever. A product with any other real name (an existing one
      // only getting a photo attached, e.g. "Fourth Design") is never
      // touched -- its name does not look like a bucket's at all.
      const correctIdentity = (bucketIsSizeNotListed && isSizeNotListedFolderName(firstFound.product.name))
        ? { name: createName, size: createSize } : null;
      applied.push({ product: firstFound.product, image: firstImage, via: 'folder "' + group.name + '"', correctIdentity, correctBrand: firstFound.correctBrand });
    } else unmatched.push(firstImage);

    for (const image of restImages) {
      const found = resolveMatch(image, { filenameKey: normaliseName(stripExtension(image.name)) });
      if (found) applied.push({ product: found.product, image, via: 'folder "' + group.name + '", file "' + image.name + '"', correctIdentity: null, correctBrand: found.correctBrand });
      else unmatched.push(image);
    }
  }

  // Flat images directly in the catalog folder, matched by their
  // own filename (extension stripped), or by Drive file id (same
  // brand first, a brand correction otherwise -- same as every
  // other image above).
  for (const file of catalogFolder.images) {
    const found = resolveMatch(file, { filenameKey: normaliseName(stripExtension(file.name)) });
    if (found) applied.push({ product: found.product, image: file, via: 'file "' + file.name + '"', correctIdentity: null, correctBrand: found.correctBrand });
  }

  return { applied, review, unmatched, coverCandidate: catalogFolder.images[0] ?? catalogFolder.productGroups.find((g) => g.images.length)?.images[0] ?? null };
}

/** Read Drive and say what WOULD happen -- nothing is written. */
export async function previewDriveSync() {
  const tree = await discoverCatalogHierarchy();

  const brands = [];
  for (const brandFolder of tree.brands) {
    // eslint-disable-next-line no-await-in-loop
    const brandResolution = await resolveBrand(brandFolder);
    const catalogs = [];
    for (const catalogFolder of brandFolder.catalogs) {
      // eslint-disable-next-line no-await-in-loop
      const collectionResolution = brandResolution.brand
        ? await resolveCollection(catalogFolder, brandResolution.brand.id)
        : { action: 'CREATE', collection: null };
      // eslint-disable-next-line no-await-in-loop
      const images = await planImageMatches(catalogFolder, brandResolution.brand?.id ?? null, collectionResolution.collection?.id ?? null);
      catalogs.push({
        driveFolderId: catalogFolder.id,
        name: catalogFolder.name,
        action: collectionResolution.action,
        existingCollectionId: collectionResolution.collection?.id ?? null,
        imagesApplied: images.applied.length,
        imagesNeedingReview: images.review.length,
        imagesWithoutProduct: images.unmatched.length,
        willSetCoverImage: !!images.coverCandidate,
      });
    }
    brands.push({
      driveFolderId: brandFolder.id,
      name: brandFolder.name,
      action: brandResolution.action,
      existingBrandId: brandResolution.brand?.id ?? null,
      catalogs,
    });
  }

  return {
    rootFolderId: tree.rootFolderId,
    brandsFound: brands.length,
    catalogsFound: brands.reduce((s, b) => s + b.catalogs.length, 0),
    brands,
  };
}

/** One catalog folder: resolve/create its Collection, apply its
 *  image (and Collection-placement) matches, and record the row.
 *  Throws on a real failure -- the caller decides what that means
 *  for its siblings. */
async function applyOneCatalogFolder({ batch, brand, catalogFolder, rowNumber, onResult, actor }) {
  const collectionResolution = await resolveCollection(catalogFolder, brand.id);
  let collection = collectionResolution.collection;
  let catalogStatus;
  let catalogClass;
  let brandsCorrected = 0;

  if (collectionResolution.action === 'LINKED') {
    catalogStatus = 'SKIPPED_DUPLICATE'; catalogClass = 'EXACT_DUPLICATE';
    // RESTORED: this exact Drive folder went missing from some
    // earlier complete scan (archived, isActive false) and has now
    // reappeared under the same id -- the same reversible state a
    // person toggling it back by hand would produce. Never creates
    // a second row: it is the SAME Collection this folder always
    // was, just reactivated.
    if (!collection.isActive) {
      collection = await prisma.collection.update({ where: { id: collection.id }, data: { isActive: true } });
      console.log('[drive-sync] "' + catalogFolder.name + '" reappeared in Drive -- restored (was archived).');
    }
  } else if (collectionResolution.action === 'MATCHED') {
    const data = { driveFolderId: catalogFolder.id, isActive: true };
    if (collection.brandId !== brand.id) {
      /* RE-PARENTING TO A BRAND THAT MAY ALREADY OWN THIS CODE.
         The collection keeps its own `code` across a re-parent --
         it is the SAME catalog, just resolving under a different
         brand this run -- but (brandId, code) is unique, and the
         new brand is free to already have an unrelated Collection
         sitting on that exact code (most often "CATALOG" or a
         short name-derived prefix, which collide easily across
         brands). Checked and reallocated BEFORE the write, never
         left to the database to refuse. */
      const codeTaken = await prisma.collection.findUnique({
        where: { brandId_code: { brandId: brand.id, code: collection.code } },
        select: { id: true },
      });
      if (codeTaken && codeTaken.id !== collection.id) {
        data.code = await freeCollectionCode(brand.id, normaliseCode(catalogFolder.name).slice(0, 8));
        console.log('[drive-sync] "' + catalogFolder.name + '": code "' + collection.code + '" is already used by another catalog under its new brand -- reassigned to "' + data.code + '".');
      }
      data.brandId = brand.id;
    }
    collection = await prisma.collection.update({ where: { id: collection.id }, data });
    catalogStatus = 'IMPORTED'; catalogClass = 'EXISTING_RECORD';
  } else {
    const code = await freeCollectionCode(brand.id, normaliseCode(catalogFolder.name).slice(0, 8));
    collection = await prisma.collection.create({
      data: { brandId: brand.id, name: catalogFolder.name.trim(), code, driveFolderId: catalogFolder.id },
    });
    catalogStatus = 'IMPORTED'; catalogClass = 'NEW_RECORD';
  }

  const images = await planImageMatches(catalogFolder, brand.id, collection.id);
  if (images.coverCandidate && !collection.coverImageUrl) {
    await prisma.collection.update({ where: { id: collection.id }, data: { coverImageUrl: driveImageUrl(images.coverCandidate) } });
  }
  for (const match of images.applied) {
    const data = {};
    if (!match.product.imageUrl) data.imageUrl = driveImageUrl(match.image); // never overwrites an image a person or another import already set
    // driveFileId is never a person's choice the way imageUrl can
    // be, so it is backfilled whenever missing -- even when
    // imageUrl is already set -- so the image-serving route can
    // always ask Google for a fresh thumbnail instead of handing
    // out a stored one that has gone stale.
    if (!match.product.driveFileId) data.driveFileId = match.image.id;
    if (!match.product.collectionId) data.collectionId = collection.id; // never moves a product already placed somewhere else
    if (match.correctIdentity) {
      if (match.product.name !== match.correctIdentity.name) data.name = match.correctIdentity.name;
      if (match.product.size !== match.correctIdentity.size) data.size = match.correctIdentity.size;
    }
    // THE ONE CASE a product DOES move out of wherever it already was:
    // this exact photo, by Drive file id, now sits under a brand the
    // studio separated out by hand in Drive itself -- as real a
    // correction as the Google Sheet's own corrected Brand text
    // already is, just proven by Drive's structure instead.
    if (match.correctBrand && match.product.brandId !== match.correctBrand.brandId) {
      data.brandId = match.correctBrand.brandId;
      data.collectionId = match.correctBrand.collectionId;
      brandsCorrected += 1;
    }
    if (Object.keys(data).length === 0) continue;
    // eslint-disable-next-line no-await-in-loop
    await prisma.product.update({ where: { id: match.product.id }, data });
  }

  /* A DRIVE PHOTO THAT NAMES NO PRODUCT CREATES NONE.
     Drive is where the images live; the Google Sheet's Unified
     Product Master tab is where a product's own facts live -- its
     name, SKU, size, finish, colour and prices. A Drive subfolder
     name is none of those: taken as a product it produced rows that
     read "Seron 80x160cm Carving" as BOTH the name and the size,
     priced at zero and left Unclassified, one per photo in the
     folder. So an unmatched photo is counted and left alone. The
     sheet creates the product; the match above then attaches this
     same photo to it on the very next pass. */
  await prisma.importRow.create({
    data: {
      batchId: batch.id, sourceRowNumber: rowNumber,
      fingerprint: 'drive-catalog:' + catalogFolder.id,
      rawData: { kind: 'catalog', driveFolderId: catalogFolder.id, name: catalogFolder.name, brandDriveFolderId: brand.driveFolderId },
      mappedData: { name: catalogFolder.name, imagesApplied: images.applied.length, imagesWithoutProduct: images.unmatched.length, brandsCorrected },
      status: images.review.length > 0 ? 'REVIEW_REQUIRED' : catalogStatus,
      classification: images.review.length > 0 ? null : catalogClass,
      errors: images.review.length > 0 ? images.review.map((r) => ({ field: 'image', message: r.reason })) : undefined,
      createdBrandId: brand.id,
      createdHeadId: collection.id,
      processedAt: new Date(),
    },
  });

  if (images.review.length > 0) onResult('review');
  else if (catalogStatus === 'IMPORTED') onResult('imported');
  else onResult('duplicate');

  return { brandsCorrected };
}

/** Read Drive and actually write Brand/Collection/Product.imageUrl,
 *  all inside one ImportBatch so it appears in the same history
 *  table as an Excel or Google Sheets import. */
export async function applyDriveSync(actor) {
  const tree = await discoverCatalogHierarchy();
  const batchNo = await nextDocumentNumber('IMPORT_BATCH');

  const batch = await prisma.importBatch.create({
    data: {
      batchNo,
      sourceType: 'GOOGLE_DRIVE',
      sourceRef: tree.rootFolderId,
      status: 'IMPORTING',
      sourceRowsExpected: null, // Drive cannot say the size of a tree up front, any more than it can promise nothing changed between the listing call and this one.
      startedById: actor?.id ?? null,
    },
  });

  let rowNumber = 0;
  let imported = 0;
  let duplicate = 0;
  let reviewCount = 0;
  let failed = 0;
  let collectionsBackfilled = 0;
  let productsLinkedByName = 0;
  let productsBrandCorrected = 0;
  let collectionsArchived = 0;
  let productsArchived = 0;
  let brandsArchived = 0;
  let archivalSkippedForSafety = null;

  // Collected while walking brands this run actually reached, never
  // written immediately -- see the safety check once the whole tree
  // has been walked, below the loop.
  let totalActiveCollectionsConsidered = 0;
  const goneCollectionCandidates = [];

  // Resolved at most once, and only if this run actually archives
  // something -- an unattended (no actor) run still needs a real id
  // to record as who archived it (product_archival_is_complete).
  let archivedByIdCache;
  const archivedById = async () => {
    if (actor?.id) return actor.id;
    if (!archivedByIdCache) archivedByIdCache = (await ensureSystemActor()).id;
    return archivedByIdCache;
  };

  for (const brandFolder of tree.brands) {
    rowNumber += 1;
    // eslint-disable-next-line no-await-in-loop
    try {
      // eslint-disable-next-line no-await-in-loop
      const resolution = await resolveBrand(brandFolder);
      let brand = resolution.brand;
      let brandStatus;
      let brandClass;

      if (resolution.action === 'LINKED') {
        brandStatus = 'SKIPPED_DUPLICATE'; brandClass = 'EXACT_DUPLICATE';
        // RESTORED: same reasoning as a Collection reappearing --
        // this brand folder was archived by some earlier complete
        // scan and is back under the same Drive id. driveRootFolderId
        // is refreshed every run regardless, so the brand-level
        // archival sweep below always knows which root last
        // confirmed it, not only the run that happened to restore it.
        const needsRestore = !brand.isActive;
        if (needsRestore || brand.driveRootFolderId !== tree.rootFolderId) {
          // eslint-disable-next-line no-await-in-loop
          brand = await prisma.brand.update({ where: { id: brand.id }, data: { isActive: true, driveRootFolderId: tree.rootFolderId } });
          if (needsRestore) console.log('[drive-sync] Brand "' + brandFolder.name + '" reappeared in Drive -- restored (was archived).');
        }
      } else if (resolution.action === 'MATCHED') {
        // eslint-disable-next-line no-await-in-loop
        brand = await prisma.brand.update({ where: { id: brand.id }, data: { driveFolderId: brandFolder.id, isActive: true, driveRootFolderId: tree.rootFolderId } });
        brandStatus = 'IMPORTED'; brandClass = 'EXISTING_RECORD';
      } else if (resolution.action === 'SHARED') {
        /* This brand already answers to another Drive folder (see
           resolveBrand). Everything LINKED does applies -- the
           brand is here, this root has just confirmed it, so it
           must not be archived as missing -- except the link
           itself, which stays with the folder that holds it. */
        const needsRestore = !brand.isActive;
        if (needsRestore || brand.driveRootFolderId !== tree.rootFolderId) {
          // eslint-disable-next-line no-await-in-loop
          brand = await prisma.brand.update({ where: { id: brand.id }, data: { isActive: true, driveRootFolderId: tree.rootFolderId } });
        }
        console.log('[drive-sync] "' + brandFolder.name + '" names a brand already linked to another Drive folder -- using it, leaving the link where it is.');
        brandStatus = 'SKIPPED_DUPLICATE'; brandClass = 'EXACT_DUPLICATE';
      } else {
        // eslint-disable-next-line no-await-in-loop
        const code = await freeBrandCode(normaliseCode(brandFolder.name).slice(0, 6));
        const logo = brandFolder.images[0] ? driveImageUrl(brandFolder.images[0]) : null;
        // eslint-disable-next-line no-await-in-loop
        brand = await prisma.brand.create({ data: { name: brandFolder.name.trim(), code, driveFolderId: brandFolder.id, logoUrl: logo, driveRootFolderId: tree.rootFolderId } });
        brandStatus = 'IMPORTED'; brandClass = 'NEW_RECORD';
      }

      // eslint-disable-next-line no-await-in-loop
      await prisma.importRow.create({
        data: {
          batchId: batch.id, sourceRowNumber: rowNumber,
          fingerprint: 'drive-brand:' + brandFolder.id,
          rawData: { kind: 'brand', driveFolderId: brandFolder.id, name: brandFolder.name },
          mappedData: { name: brandFolder.name },
          status: brandStatus, classification: brandClass,
          createdBrandId: brand.id,
          processedAt: new Date(),
        },
      });
      if (brandStatus === 'IMPORTED') imported += 1; else duplicate += 1;

      for (const catalogFolder of brandFolder.catalogs) {
        rowNumber += 1;
        // One catalog folder's own problem (a stray duplicate name,
        // an unexpected error) is ITS failure, not its siblings'
        // under the same brand -- caught here so the loop carries
        // on to the next catalog instead of abandoning the rest of
        // this brand the way one uncaught throw would.
        // eslint-disable-next-line no-await-in-loop
        try {
          // eslint-disable-next-line no-await-in-loop
          const catalogResult = await applyOneCatalogFolder({ batch, brand, catalogFolder, rowNumber, actor, onResult: (result) => {
            if (result === 'review') reviewCount += 1;
            else if (result === 'imported') imported += 1;
            else duplicate += 1;
          } });
          productsBrandCorrected += catalogResult.brandsCorrected;
        } catch (err) {
          failed += 1;
          // eslint-disable-next-line no-await-in-loop
          await prisma.importRow.create({
            data: {
              batchId: batch.id, sourceRowNumber: rowNumber,
              fingerprint: 'drive-catalog-error:' + catalogFolder.id,
              rawData: { kind: 'catalog', driveFolderId: catalogFolder.id, name: catalogFolder.name, brandDriveFolderId: brandFolder.id },
              mappedData: { name: catalogFolder.name },
              status: 'FAILED',
              lastError: String(err.message ?? err).slice(0, 1000),
              createdBrandId: brand.id,
              processedAt: new Date(),
            },
          });
        }
      }

      // Every Collection this brand has is now however this sync
      // leaves it -- the moment a product imported earlier (before
      // its Collection existed) can finally be swept up, by its own
      // original "Catalog" text, same rule as a fresh import.
      // eslint-disable-next-line no-await-in-loop
      collectionsBackfilled += await backfillOrphanCollections(brand.id);

      // Every product under this brand that already exists in
      // Product Master but is unlinked (or clearly wrongly linked)
      // gets one more chance here, from its own name/SKU alone --
      // independent of the "Catalog" text any past import may or
      // may not have recorded (backfillOrphanCollections() above
      // needs that text; plenty of products predate it or never had
      // it, and this is what finds those instead of leaving their
      // catalog showing 0 products).
      // eslint-disable-next-line no-await-in-loop
      const linkResult = await linkProductsToCatalogsByName(brand.id);
      productsLinkedByName += linkResult.linked;

      /* A Collection this brand's folder used to hold, synced into
         a real row, whose Drive folder this run no longer lists
         under it -- a person deleted it (or moved it out) in Drive
         itself. COLLECTED here, not yet written: whether this (and
         every other gone collection/brand this whole run found) is
         actually safe to archive is one question asked once, after
         the full tree is walked -- see the safety check below.
         Scoped to brands this very run actually read the folder
         list of -- a brand this run never reached (a different
         Drive root, or one that failed above) says nothing about
         whether its own catalogs still exist, so it is left alone. */
      const catalogFolderIdsThisRun = new Set(brandFolder.catalogs.map((c) => c.id));
      // eslint-disable-next-line no-await-in-loop
      const stillLinked = await prisma.collection.findMany({
        where: { brandId: brand.id, isActive: true, driveFolderId: { not: null } },
        select: { id: true, driveFolderId: true, name: true },
      });
      totalActiveCollectionsConsidered += stillLinked.length;
      goneCollectionCandidates.push(...stillLinked.filter((c) => !catalogFolderIdsThisRun.has(c.driveFolderId)));
    } catch (err) {
      failed += 1;
      // eslint-disable-next-line no-await-in-loop
      await prisma.importRow.create({
        data: {
          batchId: batch.id, sourceRowNumber: rowNumber,
          fingerprint: 'drive-brand-error:' + brandFolder.id + ':' + rowNumber,
          rawData: { kind: 'brand', driveFolderId: brandFolder.id, name: brandFolder.name },
          mappedData: { name: brandFolder.name },
          status: 'FAILED', // a technical failure partway through this brand -- retryable, unlike INCOMPLETE's "missing data"
          lastError: String(err.message ?? err).slice(0, 1000),
          processedAt: new Date(),
        },
      });
    }
  }

  // ── DELETION, FOR THE WHOLE RUN AT ONCE, BEHIND ONE SAFETY GATE ──
  // Brand-level: a brand this run's COMPLETE Drive read never listed
  // at all -- not "no catalogs under it", the same "genuinely absent
  // from the tree" signal the per-brand loop above already used one
  // level down for its own catalogs.
  const brandIdsThisRun = new Set(tree.brands.map((b) => b.id));
  // Scoped to brands last confirmed under THIS SAME configured
  // root -- never one only ever found under a different Drive
  // root. A sync has no business archiving a brand it was never
  // authoritative over; its absence from THIS tree says nothing
  // about that.
  const activeDriveBrands = await prisma.brand.findMany({
    where: { isActive: true, driveFolderId: { not: null }, driveRootFolderId: tree.rootFolderId },
    select: { id: true, driveFolderId: true, name: true },
  });
  const goneBrandCandidates = activeDriveBrands.filter((b) => !brandIdsThisRun.has(b.driveFolderId));

  // Each gone brand's own collections never passed through the
  // per-brand loop above -- that loop only ever visits brands Drive
  // still lists -- so they are counted here, once, before the
  // safety check, so the percentage below reflects the WHOLE sweep
  // (brand archival cascading onto its catalogs included), not just
  // the catalog half computed inside the loop.
  const goneBrandCollections = new Map();
  let collectionsUnderGoneBrands = 0;
  for (const goneBrand of goneBrandCandidates) {
    // eslint-disable-next-line no-await-in-loop
    const cols = await prisma.collection.findMany({
      where: { brandId: goneBrand.id, isActive: true },
      select: { id: true, name: true },
    });
    goneBrandCollections.set(goneBrand.id, cols);
    collectionsUnderGoneBrands += cols.length;
  }

  const safety = await checkArchivalSafety({
    totalConsidered: activeDriveBrands.length + totalActiveCollectionsConsidered + collectionsUnderGoneBrands,
    totalGone: goneBrandCandidates.length + goneCollectionCandidates.length + collectionsUnderGoneBrands,
    kind: 'brand(s)/catalog(s)',
  });

  if (!safety.allowed) {
    archivalSkippedForSafety = {
      percent: safety.percent, maxPercent: safety.maxPercent, reason: safety.reason,
      brandsConsidered: goneBrandCandidates.length, collectionsConsidered: goneCollectionCandidates.length + collectionsUnderGoneBrands,
    };
    console.error('[drive-sync] ARCHIVAL SKIPPED FOR SAFETY: ' + safety.reason);
  } else {
    for (const gone of goneCollectionCandidates) {
      // eslint-disable-next-line no-await-in-loop
      await prisma.collection.update({ where: { id: gone.id }, data: { isActive: false } });
      // eslint-disable-next-line no-await-in-loop
      const archivedHere = await prisma.product.updateMany({
        where: { collectionId: gone.id, archivedAt: null },
        data: { archivedAt: new Date(), archivedById: await archivedById() },
      });
      collectionsArchived += 1;
      productsArchived += archivedHere.count;
    }

    for (const goneBrand of goneBrandCandidates) {
      // eslint-disable-next-line no-await-in-loop
      await prisma.brand.update({ where: { id: goneBrand.id }, data: { isActive: false } });
      for (const col of goneBrandCollections.get(goneBrand.id) ?? []) {
        // eslint-disable-next-line no-await-in-loop
        await prisma.collection.update({ where: { id: col.id }, data: { isActive: false } });
        // eslint-disable-next-line no-await-in-loop
        const archivedHere = await prisma.product.updateMany({
          where: { collectionId: col.id, archivedAt: null },
          data: { archivedAt: new Date(), archivedById: await archivedById() },
        });
        collectionsArchived += 1;
        productsArchived += archivedHere.count;
      }
      brandsArchived += 1;
      console.log('[drive-sync] Brand "' + goneBrand.name + '" is no longer in Drive -- archived, along with '
        + (goneBrandCollections.get(goneBrand.id)?.length ?? 0) + ' catalog(s) under it.');
    }
  }

  const finalStatus = failed > 0 ? 'COMPLETED_WITH_ERRORS' : (reviewCount > 0 ? 'COMPLETED_WITH_ERRORS' : 'COMPLETED');
  const updated = await prisma.importBatch.update({
    where: { id: batch.id },
    data: {
      status: finalStatus,
      reconciliation: 'UNVERIFIED', // Drive never states an expected count up front -- see the comment on sourceRowsExpected above.
      sourceRowsRead: rowNumber,
      rowsImported: imported,
      rowsDuplicate: duplicate,
      rowsReview: reviewCount,
      rowsFailed: failed,
      completedAt: new Date(),
    },
  });

  await record(prisma, {
    entityType: 'ImportBatch',
    entityId: batch.id,
    action: 'IMPORT',
    actorUserId: actor?.id,
    summary: 'Google Drive sync ' + batchNo + ': ' + imported + ' brand/catalog row(s) applied, '
      + reviewCount + ' needing review, ' + failed + ' failed, '
      + collectionsBackfilled + ' already-imported product(s) placed into their catalog, '
      + productsLinkedByName + ' existing product(s) linked into their catalog by name/SKU match, '
      + productsBrandCorrected + ' moved to the Brand Drive now shows them under, '
      + brandsArchived + ' brand(s) removed from Drive archived, '
      + collectionsArchived + ' catalog(s) removed from Drive archived ('
      + productsArchived + ' product(s) with them)'
      + (archivalSkippedForSafety ? '. ARCHIVAL SKIPPED FOR SAFETY: ' + archivalSkippedForSafety.reason : '.'),
  });

  return {
    batchId: batch.id, batchNo,
    imported, reviewCount, failed, collectionsBackfilled, productsLinkedByName, productsBrandCorrected,
    brandsArchived, collectionsArchived, productsArchived, archivalSkippedForSafety,
    brandsFound: tree.brands.length,
    catalogsFound: tree.brands.reduce((s, b) => s + b.catalogs.length, 0),
    status: updated.status,
  };
}
