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

import { productHasImage } from './productImage.mjs';
import { buildPublicProductImageUrl } from './imageSigning.mjs';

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

/* IMAGE FIELD NAME -- the CRM team added image support after their
   original documented contract (which had none); its exact field
   name was not given to us, so EXTERNAL_ERP_IMAGE_FIELD lets it be
   corrected without a code change once it is confirmed, rather
   than guessing wrong in code that then ships. Read fresh on every
   call, not cached at import time, the same reason pushProduct()
   itself re-reads EXTERNAL_ERP_API_BASE_URL/KEY on every call. */
function imageFieldName() {
  return process.env.EXTERNAL_ERP_IMAGE_FIELD || 'imageUrl';
}

/* BRAND FIELD NAME -- same reason as the image field above. The
   CRM's product list has a Brand column and this adapter never
   sent anything to fill it, so every product Devyora pushed
   arrived under whatever the CRM defaults to: a catalogue of
   Seron tiles reading "Casa Stone", every row, with nothing in
   Devyora that said so. The field's exact name is not in the
   documented contract, so it is overridable here rather than
   guessed at once in code that then ships. */
function brandFieldName() {
  return process.env.EXTERNAL_ERP_BRAND_FIELD || 'brand';
}

/**
 * Is this product complete enough to push at all?
 *
 * The receiving CRM contract requires only `sku`. Name and all rate
 * fields are optional; the CRM defaults name to SKU when omitted.
 * Do not apply Devyora's internal pricing/measurement rules to this
 * outbound contract. In particular, sellingPrice and areaSqftPerUnit
 * must never block an otherwise valid CRM product push.
 */
export function validateReadiness(product) {
  const missing = [];
  if (!String(product?.sku ?? '').trim()) missing.push('sku');
  return { eligible: missing.length === 0, missingFields: missing };
}

/** The exact shape accepted by the receiving CRM API. Optional numeric
 *  values are omitted when blank/null; only finite numbers are sent.
 */
export function buildPayload(product) {
  const sku = String(product.sku).trim();
  const payload = {
    sku,
    name: String(product.name ?? '').trim() || sku,
    status: String(product.status || 'ACTIVE').toLowerCase(),
  };

  /* THE BRAND THIS PRODUCT ACTUALLY IS.
     displayName first -- it is what the studio calls the brand,
     and the name a person reading the other system should see.
     `name` is the source identity the import matches on, which is
     the right answer whenever no display name was set. Omitted
     rather than sent empty when a product somehow has no brand
     loaded: an absent field leaves the CRM's own value alone,
     where a blank one would wipe it. */
  const brandName = String(product.brand?.displayName ?? '').trim()
    || String(product.brand?.name ?? '').trim();
  if (brandName) payload[brandFieldName()] = brandName;

  const optionalRates = [
    ['sellingRate', product.sellingPrice],
    ['purchaseRate', product.purchasePrice],
    ['mrp', product.mrp],
  ];
  for (const [field, value] of optionalRates) {
    if (value === null || value === undefined || value === '') continue;
    const numericValue = Number(value);
    if (Number.isFinite(numericValue)) payload[field] = numericValue;
  }

  // Only when there is something to show, and only when this
  // deployment can build a URL that will actually resolve for the
  // CRM (ERP_API_BASE_URL set) -- never send a field the other
  // side would just get a 404 from.
  if (productHasImage(product)) {
    const imageUrl = buildPublicProductImageUrl(product.id);
    if (imageUrl) payload[imageFieldName()] = imageUrl;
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
  // 502/503/504 are upstream/gateway failures on their side — treat as
  // unavailable so the outbox retries with backoff instead of a hard
  // "ADAPTER_HTTP_502" that looks like a permanent contract error.
  if (response.status === 502 || response.status === 503 || response.status === 504) {
    throw new AdapterUnavailableError(
      'The external ERP is unavailable (HTTP ' + response.status + ') for ' + product.sku + '.',
    );
  }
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
