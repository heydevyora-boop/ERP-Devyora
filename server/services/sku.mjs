import { normaliseCode } from './normalise.mjs';
import { ConflictError, NeedsReviewError } from '../errors.mjs';

/* ============================================================
   PRODUCT UNIQUE CODE  (SKU)
   ============================================================

   THE FORMAT IS FIXED AND APPROVED. It is not a guess and must
   not be "improved" without the same approval:

     BRAND2-PRODUCT3-COLLECTION2-SIZE-FINISH-COLOUR
     SE-ORA-UN-1200X1800-MAT-CRM

   Segment by segment:

     BRAND2       first 2 characters of the BRAND NAME
     PRODUCT3     first 3 characters of the PRODUCT NAME
     COLLECTION2  first 2 characters of the COLLECTION NAME
     SIZE         the dimensions, standardised
     FINISH       the finish, abbreviated
     COLOUR       the colour, abbreviated

   Uppercase throughout, hyphen separated.

   Three rules hold it together:

   1. NOTHING IS INVENTED. A segment whose source is empty is
      LEFT OUT -- not filled with a placeholder, not guessed from a
      neighbouring field. A product with no colour yet gets
      SE-ORA-UN-1200X1800-MAT, and a note asking a person to look
      at it. The sheet is the authority on what this product is;
      where it is silent, so is the code.

   2. IT IS DETERMINISTIC. Same metadata in, same code out, on
      every machine and every run -- no clock, no counter, no
      random. Running the generator twice over an unchanged
      catalogue changes nothing, which is what makes it safe to
      run again.

   3. A COLLISION IS A QUESTION, NOT A PROBLEM TO ROUND OFF. If
      the code this product should have is already another
      product's, the two are either the same product recorded
      twice or two products the format cannot tell apart. Both
      need a person. Neither is answered by appending -2: that
      invents a distinction the metadata does not contain and
      hides the very thing worth seeing. So generateSku REFUSES,
      with both products named -- see NeedsReviewError below.

      (The previous format did append a numeric suffix, which is
      why so many codes read ...-181: once colour and finish were
      blank, every tile in a catalogue produced the same candidate
      and the counter did all the distinguishing. A code that is
      really a row number is not an identity.)
   ============================================================ */

/**
 * The first `length` identifying characters of a name.
 *
 * Spaces and punctuation are dropped first, so "De'vyora" and
 * "De vyora" give the same two letters, and a stray leading space
 * in a spreadsheet cell cannot shift every segment by one.
 */
function head(value, length) {
  const clean = String(value ?? '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  return clean.slice(0, length);
}

/** 1200x1800mm -> 1200X1800.  600 x 600 -> 600X600.
 *  The X is kept because 12001800 reads as both 1200x1800 and
 *  1200x1 800, and a code people say out loud across a warehouse
 *  cannot be ambiguous. */
function sizeToken(size) {
  const digits = String(size ?? '').match(/\d+/g);
  if (!digits || digits.length === 0) return '';
  return digits.slice(0, 2).join('X');
}

/* How many characters each abbreviated attribute contributes.
   Three, from the approved example's MAT for Matt. */
const FINISH_CHARS = 3;
const COLOUR_CHARS = 3;

/**
 * The segments this product's code is built from, in order, with
 * the empty ones still visible as empty.
 *
 * Returned rather than only joined so callers can say WHICH part
 * is missing -- the review note for a colourless product names
 * colour, instead of reporting that something, somewhere, was
 * blank.
 */
export function skuSegments({ brandName, productName, collectionName, size, finish, colour }) {
  return [
    { key: 'brand', value: head(brandName, 2) },
    { key: 'product', value: head(productName, 3) },
    { key: 'collection', value: head(collectionName, 2) },
    { key: 'size', value: sizeToken(size) },
    { key: 'finish', value: head(finish, FINISH_CHARS) },
    { key: 'colour', value: head(colour, COLOUR_CHARS) },
  ];
}

/**
 * The code this product's metadata produces.
 *
 * Deterministic: same inputs, same output, every time and on every
 * machine. No clock, no random, no database.
 */
export function candidateSku(spec) {
  return skuSegments(spec)
    .map((segment) => segment.value)
    .filter((value) => value !== '')
    .join('-');
}

/**
 * What a person needs to be told about this code, if anything.
 *
 * Colour is called out by name because the approved rules single
 * it out: a code is still generated without it, and the gap is
 * still reported. The others are listed too -- a product with no
 * size is just as much worth a look -- but silence is the normal
 * answer and an empty array means nothing needs saying.
 */
export function skuReviewNotes(spec) {
  const missing = skuSegments(spec).filter((segment) => segment.value === '');
  return missing.map((segment) => (
    segment.key === 'colour'
      ? 'Colour is missing, so the product code has no colour segment. Add the colour and the code will be rebuilt.'
      : 'No ' + segment.key + ', so the product code has no ' + segment.key + ' segment.'
  ));
}

/**
 * The code to store for this product, or a refusal.
 *
 * @param {object} db      a Prisma client or an open transaction
 * @param {object} spec    brandName, productName, collectionName,
 *                         size, finish, colour
 * @param {string} [manual] an authorised manual code. Used as
 *        given -- the studio sometimes has to match a supplier's
 *        code or a number already printed on a shelf label, and
 *        refusing that would send people back to spreadsheets.
 * @param {object} [options]
 * @param {string} [options.forProductId] the product this code is
 *        for, when it already exists. A product already holding
 *        the code its metadata produces is the SUCCESS case --
 *        generating again must be a no-op, not a collision with
 *        itself.
 */
export async function generateSku(db, spec, manual, options = {}) {
  const { forProductId } = options;

  if (manual) {
    const sku = normaliseCode(manual);
    if (!sku) {
      throw new ConflictError('A manual product code must contain letters or digits.');
    }
    const taken = await db.product.findUnique({ where: { sku }, select: { id: true, name: true } });
    if (taken && taken.id !== forProductId) {
      throw new ConflictError('Product code ' + sku + ' is already used by another product.', {
        sku, existingProductId: taken.id, existingProductName: taken.name,
      });
    }
    return sku;
  }

  const sku = candidateSku(spec);
  if (!sku) {
    throw new ConflictError(
      'This product has no brand, name, collection, size, finish or colour, so no product code can be built from it.',
    );
  }

  const taken = await db.product.findUnique({
    where: { sku },
    select: { id: true, name: true, sku: true },
  });

  /* Already ours. Nothing to do and nothing to report: this is
     what a second run over an unchanged catalogue looks like. */
  if (!taken || taken.id === forProductId) return sku;

  /* Someone else's. The format cannot separate these two, and
     guessing which one deserves the code -- or bolting a number
     onto one of them -- would record a distinction nobody made.
     A person decides. */
  throw new NeedsReviewError(
    'Product code ' + sku + ' is already used by "' + taken.name + '". Two products cannot share a code,'
    + ' and the difference between them is not in their brand, name, collection, size, finish or colour.'
    + ' Change one of them, or set a code by hand.',
    [{ sku, productId: taken.id, productName: taken.name }],
  );
}

/**
 * Create a product, holding its code against a concurrent writer.
 *
 * The unique constraint is the arbiter. Losing it means another
 * caller stored this exact code in the moment between the check
 * and the insert -- which, with no counter to advance, is the
 * collision case rather than a race to retry past. Asking again
 * identifies whose it now is, and the answer is the same refusal a
 * person would have got a second earlier.
 */
export async function createWithSku(db, spec, manual, build) {
  const sku = await generateSku(db, spec, manual);
  try {
    return await build(sku);
  } catch (err) {
    if (!isSkuClash(err) || manual) throw err;
    await generateSku(db, spec, manual);
    throw err;
  }
}

/**
 * Was this a collision on the code specifically?
 *
 * Prisma reports the offending columns in `meta.target` -- except
 * that with the pg driver adapter on Prisma 7 it arrives
 * undefined, so a check on `meta.target` alone silently matched
 * nothing and every retry was rethrown as a hard failure. Both
 * sources are read, and the message is the one that actually
 * carries it here.
 */
function isSkuClash(err) {
  if (err?.code !== 'P2002') return false;
  const target = err.meta?.target;
  const text = Array.isArray(target) ? target.join(',') : String(target ?? '');
  return text.includes('sku') || /\bsku\b/i.test(String(err.message ?? ''));
}
