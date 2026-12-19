import { createHmac, timingSafeEqual } from 'node:crypto';

/* ============================================================
   SIGNED, PUBLIC, READ-ONLY PRODUCT IMAGE LINKS
   ============================================================
   The receiving CRM's image field needs a URL it can fetch over
   plain HTTPS, with no header of its own -- it cannot be handed
   ERP_FRONTEND_API_KEY (server/middleware/erpFrontendAuth.mjs),
   because that key opens the WHOLE API, price and stock included,
   not just a photo.

   So this signs a token per product id instead: proof this ERP
   itself produced the link, without a credential the CRM could
   reuse anywhere else or that expires and needs rotating. The
   token never encodes anything but the id -- resolving it to an
   actual image (server/routes/publicProductImage.mjs) still goes
   through the same no-stale-Drive-link logic as the authenticated
   route, so nothing here ever reveals price, stock, or any other
   Product Master field, only an image redirect.

   No expiry: once pushed to the CRM, this URL is meant to keep
   resolving for as long as the product exists, the same way the
   authenticated route already does.
   ============================================================ */

function secret() {
  // Falls back through secrets this deployment already has rather
  // than requiring yet another one to be set before this works at
  // all -- ERP_IMAGE_SIGN_SECRET lets it be rotated independently
  // once that matters.
  return (
    process.env.ERP_IMAGE_SIGN_SECRET
    || process.env.EXTERNAL_ERP_API_KEY
    || process.env.ERP_FRONTEND_API_KEY
    || 'dev-only-insecure-image-sign-secret'
  );
}

export function signProductImageToken(productId) {
  return createHmac('sha256', secret()).update(String(productId)).digest('base64url');
}

export function verifyProductImageToken(productId, token) {
  if (!token || typeof token !== 'string') return false;
  const expected = Buffer.from(signProductImageToken(productId));
  const given = Buffer.from(token);
  if (expected.length !== given.length) return false;
  return timingSafeEqual(expected, given);
}

/** The absolute URL to hand the receiving CRM, or null if this
 *  deployment has not been told its own public base URL -- never
 *  send a link that can only resolve on localhost. */
export function buildPublicProductImageUrl(productId) {
  const base = process.env.ERP_API_BASE_URL;
  if (!base) return null;
  const token = signProductImageToken(productId);
  return new URL('/api/v1/public/products/' + productId + '/image?sig=' + token, base).toString();
}
