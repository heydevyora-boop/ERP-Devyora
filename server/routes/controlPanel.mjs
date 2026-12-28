import { Router } from 'express';
import { z } from 'zod';
import { parse, handler } from '../validate.mjs';
import { requirePermission } from '../services/permission.mjs';
import * as products from '../services/product.service.mjs';
import * as heads from '../services/productHead.service.mjs';
import * as brands from '../services/brand.service.mjs';
import * as findReplace from '../services/findReplace.service.mjs';
import * as productCode from '../services/productCode.service.mjs';

/* ============================================================
   CONTROL PANEL — /api/v1 only
   ============================================================
   One place to delete Product Master and Catalogue Structure
   data, one item at a time or all of it at once, plus the Bin
   those deletes land in. Nothing here ever runs a real SQL
   DELETE: every action is the same archive()/restore() pattern
   product.service.mjs and productHead.service.mjs already use --
   a product with stock/order history cannot be dropped without
   orphaning it, and the database refuses. Archived rows disappear
   from Product Master, Catalogue Structure and from
   outbox.service.mjs's eligible-product queries (so nothing
   archived is ever pushed to the external CRM), but stay in THIS
   database and can be restored.

   Single-item delete/restore for a PRODUCT reuses the existing
   /products/:id/archive and /products/:id/restore routes --
   there is no reason to duplicate them here. This file only adds
   what did not already exist: bulk delete for both modules, and
   single-catalog delete/restore (a catalog delete cascades to its
   own products).
   ============================================================ */

const router = Router();

const Confirm = z.object({ confirm: z.literal(true, { errorMap: () => ({ message: 'confirm: true is required.' }) }) });

/** Everything currently sitting in the bin, for the Control Panel's
 *  own Bin screen. */
router.get('/bin', handler(async (req, res) => {
  const [productRows, collectionRows] = await Promise.all([
    products.list({ archivedOnly: true, pageSize: 200 }),
    heads.list({ archivedOnly: true, pageSize: 200 }),
  ]);
  res.json({ products: productRows.rows, collections: collectionRows.rows });
}));

router.post('/products/delete-all', requirePermission('product:write'), handler(async (req, res) => {
  parse(Confirm, req.body ?? {});
  res.json(await products.archiveAllProducts(req.actor));
}));

/** From the Bin: a real SQL DELETE, refused outright if anything
 *  still restricts it (see product.service.mjs:deletePermanently). */
router.post('/products/:id/delete-permanently', requirePermission('product:write'), handler(async (req, res) => {
  parse(Confirm, req.body ?? {});
  res.json(await products.deletePermanently(req.params.id, req.actor));
}));

/** From the Bin: permanently delete every product in it. Each is
 *  attempted on its own -- see product.service.mjs:deleteAllPermanently. */
router.post('/products/delete-all-permanently', requirePermission('product:write'), handler(async (req, res) => {
  parse(Confirm, req.body ?? {});
  res.json(await products.deleteAllPermanently(req.actor));
}));

router.post('/collections/:id/delete', requirePermission('product:write'), handler(async (req, res) => {
  parse(Confirm, req.body ?? {});
  res.json(await heads.archive(req.params.id, req.actor, 'Deleted from the Control Panel.'));
}));

router.post('/collections/:id/restore', requirePermission('product:write'), handler(async (req, res) => {
  res.json(await heads.restore(req.params.id, req.actor));
}));

/** From the Bin: a real SQL DELETE, refused outright if the catalog
 *  still has products pointing to it (permanently delete those
 *  first -- see productHead.service.mjs:deletePermanently). */
router.post('/collections/:id/delete-permanently', requirePermission('product:write'), handler(async (req, res) => {
  parse(Confirm, req.body ?? {});
  res.json(await heads.deletePermanently(req.params.id, req.actor));
}));

/** From the Bin: permanently delete every catalog in it (each one
 *  cascading into its own binned products first) -- see
 *  productHead.service.mjs:deleteAllPermanently. */
router.post('/collections/delete-all-permanently', requirePermission('product:write'), handler(async (req, res) => {
  parse(Confirm, req.body ?? {});
  res.json(await heads.deleteAllPermanently(req.actor));
}));

router.post('/collections/delete-all', requirePermission('product:write'), handler(async (req, res) => {
  parse(Confirm, req.body ?? {});
  res.json(await heads.archiveAll(req.actor));
}));

/** Leave the catalogue as empty as a new install -- every product,
 *  product line, catalog and brand, whether in the Bin or still
 *  active. Anything the database refuses to orphan (a product with
 *  real stock or sales history, and whatever still points at it)
 *  survives and is reported. */
router.post('/wipe-catalogue', requirePermission('product:write'), handler(async (req, res) => {
  parse(Confirm, req.body ?? {});
  res.json(await brands.wipeCatalogue(req.actor));
}));

/* ------------------------------------------------------------
   FIND AND REPLACE, ACROSS PRODUCT MASTER
   ------------------------------------------------------------
   Preview answers "what would this do" and writes nothing; apply
   does exactly that. Both re-run the same matching code, so what
   the screen showed is what happens. See
   services/findReplace.service.mjs. */
const FindReplace = z.object({
  field: z.string(),
  find: z.string(),
  replace: z.string(),
  mode: z.enum(['contains', 'exact']).optional(),
  productIds: z.array(z.string().uuid()).optional(),
});

/* No productIds means the whole of Product Master. Deliberate:
   rebuilding every code is the normal case after an import that
   predates the format, and making the screen enumerate 1,500 ids
   to say "all of them" would only invite it to send some of
   them. */
const ProductCodes = z.object({
  productIds: z.array(z.string().uuid()).optional(),
});

/** Which columns can be corrected this way, for the screen to
 *  offer. Image and Category are deliberately not among them --
 *  see REPLACEABLE_FIELDS. */
router.get('/find-replace/fields', handler(async (req, res) => {
  res.json({ fields: findReplace.REPLACEABLE_FIELDS.map((f) => ({ field: f.field, label: f.label })) });
}));

router.post('/find-replace/preview', requirePermission('product:write'), handler(async (req, res) => {
  res.json(await findReplace.preview(parse(FindReplace, req.body ?? {})));
}));

router.post('/find-replace/apply', requirePermission('product:write'), handler(async (req, res) => {
  res.json(await findReplace.apply(parse(FindReplace, req.body ?? {}), req.actor));
}));

/* REBUILDING PRODUCT CODES. Preview writes nothing; apply issues
   only the codes the preview reported as free. Both are gated on
   product:write -- re-issuing a code is an edit to the catalogue,
   not a report about it. */
router.post('/product-codes/preview', requirePermission('product:write'), handler(async (req, res) => {
  res.json(await productCode.preview(parse(ProductCodes, req.body ?? {})));
}));

router.post('/product-codes/apply', requirePermission('product:write'), handler(async (req, res) => {
  res.json(await productCode.apply(parse(ProductCodes, req.body ?? {}), req.actor));
}));

export default router;
