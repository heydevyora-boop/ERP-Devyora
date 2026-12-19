/** Whether a product has any image at all to send outward -- the
 *  columns resolveProductImageUrl() / the image routes resolve
 *  from, checked without a network call so buildPayload() can
 *  decide whether to include an image field at all. */
export function productHasImage(product) {
  return Boolean(product?.driveFileId || product?.imageUrl);
}
