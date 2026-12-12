import { Router } from 'express';
import { z } from 'zod';
import { parse, handler } from '../validate.mjs';
import { requirePermission } from '../services/permission.mjs';
import * as bulk from '../services/catalogBulkUpdate.mjs';

/* ============================================================
   THE BULK-UPDATE ENGINE'S HTTP SURFACE
   ============================================================
   Thickness, MRP, Selling, Size and Category all come through
   these same two routes -- preview, then apply -- because the
   service behind them (catalogBulkUpdate.mjs) is one engine, not
   five. See that file for the "catalog" vs "individual" modes and
   the inheritance/override rule.
   ============================================================ */

const router = Router();

const BulkUpdate = z.object({
  field: z.enum(['thicknessMm', 'mrp', 'sellingPrice', 'size', 'categoryId']),
  value: z.union([z.number(), z.string(), z.null()]),
  collectionId: z.string().uuid().optional(),
  productIds: z.array(z.string().uuid()).min(1).optional(),
  overwriteOverrides: z.boolean().optional(),
}).refine((b) => b.collectionId || b.productIds?.length, {
  message: 'Give either a catalog (collectionId) or a list of products (productIds).',
});

router.post('/preview', requirePermission('product:write'), handler(async (req, res) => {
  res.json(await bulk.preview(parse(BulkUpdate, req.body)));
}));

router.post('/apply', requirePermission('catalog:bulk_update'), handler(async (req, res) => {
  res.json(await bulk.apply(parse(BulkUpdate, req.body), req.actor));
}));

export default router;
