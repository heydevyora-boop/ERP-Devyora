/* ============================================================
   THE EXTERNAL ERP ADAPTER — REAL HTTP, AGAINST THE RECEIVED CONTRACT
   ============================================================
   Target: Devyora CRM (https://devyora-crm-2nd.onrender.com),
   POST /api/v1/erp/products, header `X-API-Key`, one product per
   request, upsert-by-sku on their side. See buildPayload() for the
   exact field mapping their API documented.

   Configured via two env vars (set on Render, never committed):
     EXTERNAL_ERP_API_BASE_URL  -- their backend's base URL
     EXTERNAL_ERP_API_KEY       -- the key they issued us

   If either is unset (local dev, or this repo's own test suite,
   which has no network access to their service), pushProduct()
   falls back to the same deterministic mock this file always used,
   so nothing that already depends on that behaviour breaks.

   `simulate` still lets a test or an operator ask for a specific
   failure on demand (timeout / unavailable / auth / invalid
   response / duplicate) instead of hoping a real one happens to
   occur, and is checked before any network call is made.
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
 *
 * Matches their documented contract: `sku` is the only field their
 * Product Create/Import API requires, so that is the only hard
 * block here too. `sellingPrice` is kept as a second gate on
 * purpose — it is still our own business rule, nothing to do with
 * their API shape: a product with no price quoted is not something
 * we want listed on their side, whether or not their API would
 * accept it. Everything else their old contract-less brief used to
 * require here (brand, category, size, sellingUnit, priceBasis,
 * areaSqftPerUnit) is gone, because none of it is part of the
 * payload anymore (see buildPayload) and blocking a sync on a field
 * we no longer send would only stop real products from reaching
 * their catalogue for no reason tied to their API.
 */
export function validateReadiness(product) {
  const missing = [];
  if (!product.sku) missing.push('sku');
  if (product.sellingPrice === null || product.sellingPrice === undefined || Number(product.sellingPrice) <= 0) {
    missing.push('sellingPrice');
  }
  return { eligible: missing.length === 0, missingFields: missing };
}

/** The exact shape their Product Create/Import API documented --
 *  sku, name, sellingRate, purchaseRate, mrp, status. Nothing of
 *  ours invented beyond that: no images (their API does not accept
 *  one yet), no brand/catalog/category/size/conversion-factor
 *  fields (not in their contract), no sourceId/version/pushedAt
 *  envelope (not asked for). */
export function buildPayload(product) {
  const payload = {
    sku: product.sku,
    name: product.name || product.sku,
    sellingRate: Number(product.sellingPrice),
    status: String(product.status || 'ACTIVE').toLowerCase(),
  };
  if (product.purchasePrice !== null && product.purchasePrice !== undefined) {
    payload.purchaseRate = Number(product.purchasePrice);
  }
  if (product.mrp !== null && product.mrp !== undefined) {
    payload.mrp = Number(product.mrp);
  }
  return payload;
}

const REQUEST_TIMEOUT_MS = 15_000;

/**
 * Push one product outward.
 *
 * `simulate` (tests, or an operator forcing a retry scenario) is
 * resolved entirely in-process, before any network call. Real
 * mode kicks in only once EXTERNAL_ERP_API_BASE_URL and
 * EXTERNAL_ERP_API_KEY are both set (Render env); without them
 * this falls back to the same deterministic mock result this file
 * always returned, so local dev and the existing test suite (which
 * cannot reach their service) keep working unchanged.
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
    // record on "the other side".
    return { ok: true, externalId: 'MOCK-' + product.sku, externalSlug: product.sku.toLowerCase(), payload, duplicate: true };
  }

  const baseUrl = process.env.EXTERNAL_ERP_API_BASE_URL;
  const apiKey = process.env.EXTERNAL_ERP_API_KEY;

  if (!baseUrl || !apiKey) {
    // Not configured here (local dev / this repo's own tests) --
    // same deterministic mock as before, nothing else changes.
    return { ok: true, externalId: 'MOCK-' + product.sku, externalSlug: product.sku.toLowerCase(), payload };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let response;
  try {
    response = await fetch(new URL('/api/v1/erp/products', baseUrl), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': apiKey },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
  } catch (err) {
    if (err?.name === 'AbortError') throw new AdapterTimeoutError();
    throw new AdapterUnavailableError('Could not reach the external ERP: ' + (err?.message ?? err));
  } finally {
    clearTimeout(timer);
  }

  if (response.status === 401) throw new AdapterAuthError();
  if (response.status === 400) {
    const text = await response.text().catch(() => '');
    throw new AdapterError('The external ERP rejected the payload for ' + product.sku + (text ? ': ' + text.slice(0, 300) : '.'), 'ADAPTER_BAD_REQUEST');
  }
  if (response.status === 503) throw new AdapterUnavailableError();
  if (!response.ok) {
    throw new AdapterError('The external ERP returned HTTP ' + response.status + ' for ' + product.sku + '.', 'ADAPTER_HTTP_' + response.status);
  }

  let body;
  try {
    body = await response.json();
  } catch {
    throw new AdapterInvalidResponseError();
  }
  if (!body || typeof body.productId !== 'string' || !body.productId) {
    throw new AdapterInvalidResponseError();
  }

  return { ok: true, externalId: body.productId, externalSlug: body.sku ?? product.sku, payload };
}
