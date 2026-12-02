import { Router } from 'express';
import { z } from 'zod';
import { parse, handler } from '../validate.mjs';
import { requirePermission } from '../services/permission.mjs';
import * as categories from '../services/applicationCategory.service.mjs';

const router = Router();

const CreateCategory = z.object({
  name: z.string().min(1, 'Category name is required.').max(80),
  code: z.string().max(24).optional(),
  isActive: z.boolean().optional(),
});

const UpdateCategory = z.object({
  name: z.string().min(1).max(80).optional(),
  isActive: z.boolean().optional(),
  sortOrder: z.number().int().optional(),
});

router.get('/', handler(async (req, res) => {
  res.json(await categories.list({ includeInactive: req.query.includeInactive === 'true' }));
}));

router.post('/', requirePermission('product:write'), handler(async (req, res) => {
  res.status(201).json(await categories.create(parse(CreateCategory, req.body), req.actor));
}));

router.patch('/:id', requirePermission('product:write'), handler(async (req, res) => {
  res.json(await categories.update(req.params.id, parse(UpdateCategory, req.body), req.actor));
}));

router.post('/:id/activate', requirePermission('product:write'), handler(async (req, res) => {
  res.json(await categories.setActive(req.params.id, true, req.actor));
}));

router.post('/:id/deactivate', requirePermission('product:write'), handler(async (req, res) => {
  res.json(await categories.setActive(req.params.id, false, req.actor));
}));

router.post('/:id/move', requirePermission('product:write'), handler(async (req, res) => {
  const direction = req.body?.direction === 'up' ? 'up' : 'down';
  res.json(await categories.reorder(req.params.id, direction, req.actor));
}));

export default router;
