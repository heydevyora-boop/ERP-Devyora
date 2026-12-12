/* ============================================================
   THE EXTERNAL ERP ADAPTER — A CONTROLLED TEST DOUBLE
   ============================================================
   THIS IS NOT A REAL INTEGRATION. There is no real "external ERP"
   named in the brief, no credentials, no documented API contract
   to call. Inventing one here would be exactly the thing the brief
   forbids ("Do not invent external API contracts"; "Do not claim
   real external integration works based only on a mock adapter").

   What this file IS: the one seam outbox.service.mjs calls through
   to push a product outward. Everything on the other side of
   pushProduct() is deterministic and in-process -- no network call,
   nothing that can be mistaken for a real vendor's behaviour. A
   real adapter, written against a real contract once one exists,
   drops in behind this exact same function signature and nothing
   that calls it changes.

   `simulate` lets a test ask for a specific failure on demand
   (timeout / unavailable / auth / invalid response / duplicate)
   instead of hoping one happens to occur.
   ============================================================ */

export class AdapterError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'AdapterError';
    this.code = code;
  }
}
export class AdapterTimeoutError extends AdapterError {
  constructor(message = 'The external ERP did not respond in time.') { super(message, 'ADAPTER_TIMEOUT'); }
}
export class AdapterUnavailableError extends AdapterError {
  constructor(message = 'The external ERP is unavailable.') { super(message, 'ADAPTER_UNAVAILABLE'); }
}
export class AdapterAuthError extends AdapterError {
  constructor(message = 'The external ERP rejected the credentials presented.') { super(message, 'ADAPTER_AUTH_FAILED'); }
}
export class AdapterInvalidResponseError extends AdapterError {
  constructor(message = 'The external ERP returned a response this adapter cannot parse.') { super(message, 'ADAPTER_INVALID_RESPONSE'); }
}

/**
 * Is this product complete enough to push at all?
 *
 * Checked BEFORE the adapter is ever called, and again by the
 * adapter itself (defence in depth: a caller that skips the first
 * check still cannot push an incomplete record). Named fields, not
 * a generic "invalid" — the whole point is that a blocked record
 * says exactly what is missing.
 */
export function validateReadiness(product) {
  const missing = [];
  if (!product.name) missing.push('name');
  if (!product.sku) missing.push('sku');
  if (!product.size) missing.push('size');
  if (!product.brandId) missing.push('brand');
  if (!product.categoryId) missing.push('category');
  if (!product.uom) missing.push('sellingUnit');
  if (!product.priceBasis) missing.push('priceBasis');
  if (product.sellingPrice === null || product.sellingPrice === undefined || Number(product.sellingPrice) <= 0) {
    missing.push('sellingPrice');
  }
  // A box or a piece is meaningless without knowing how many
  // square feet it is, once the price is quoted per sqft but
  // counted in boxes -- the conversion factor the brief names.
  if (product.priceBasis === 'PER_SQFT' && product.uom !== 'SQFT' && !product.areaSqftPerUnit) {
    missing.push('areaSqftPerUnit (priced per sqft but counted in ' + product.uom + ')');
  }
  return { eligible: missing.length === 0, missingFields: missing };
}

/** The exact shape pushed outward — every field Part 2's brief
 *  names, mapped from the ERP's own hierarchy, nothing invented. */
export function buildPayload(product) {
  return {
    sourceId: product.id,
    sku: product.sku,
    name: product.name,
    brand: product.brand ? { id: product.brand.id, code: product.brand.code, name: product.brand.name } : null,
    catalog: product.collection ? { id: product.collection.id, code: product.collection.code, name: product.collection.name } : null,
    productLine: product.productLine ? { id: product.productLine.id, code: product.productLine.code, name: product.productLine.name } : null,
    category: product.category ? { id: product.category.id, code: product.category.code } : null,
    size: product.size,
    thicknessMm: product.thicknessMm === null || product.thicknessMm === undefined ? null : Number(product.thicknessMm),
    mrp: product.mrp === null || product.mrp === undefined ? null : Number(product.mrp),
    sellingPrice: Number(product.sellingPrice),
    sellingUnit: product.uom,
    priceBasis: product.priceBasis,
    conversionFactor: {
      piecesPerUnit: product.piecesPerUnit ?? null,
      areaSqftPerUnit: product.areaSqftPerUnit === null || product.areaSqftPerUnit === undefined ? null : Number(product.areaSqftPerUnit),
    },
    imageUrl: product.imageUrl ?? null,
    version: product.updatedAt instanceof Date ? product.updatedAt.toISOString() : product.updatedAt,
    pushedAt: new Date().toISOString(),
  };
}

/**
 * Push one product outward. Deterministic: success unless a
 * failure mode was explicitly asked for, or the record is not
 * ready to send.
 *
 * @param {object} product   the full product row (relations
 *        included), as outbox.service.mjs reads it.
 * @param {{simulate?: 'timeout'|'unavailable'|'auth_failure'|'invalid_response'|'duplicate'}} [opts]
 */
export async function pushProduct(product, { simulate } = {}) {
  if (simulate === 'timeout') throw new AdapterTimeoutError();
  if (simulate === 'unavailable') throw new AdapterUnavailableError();
  if (simulate === 'auth_failure') throw new AdapterAuthError();
  if (simulate === 'invalid_response') throw new AdapterInvalidResponseError();

  const readiness = validateReadiness(product);
  if (!readiness.eligible) {
    throw new AdapterError(
      'Refused: ' + product.sku + ' is missing ' + readiness.missingFields.join(', ') + '.',
      'NOT_READY',
    );
  }

  const payload = buildPayload(product);

  if (simulate === 'duplicate') {
    // Same external id every time on purpose, so a test can prove
    // a second push of the same product never creates a second
    // record on "the other side" -- there is no other side here,
    // but the external id is stable exactly as a real one would be.
    return { ok: true, externalId: 'MOCK-' + product.sku, externalSlug: product.sku.toLowerCase(), payload, duplicate: true };
  }

  return { ok: true, externalId: 'MOCK-' + product.sku, externalSlug: product.sku.toLowerCase(), payload };
}
