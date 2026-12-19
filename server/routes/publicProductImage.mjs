import { Router } from 'express';
import { prisma } from '../../db/client.mjs';
import { fetchThumbnailLink } from '../import/googleDrive.mjs';
import { verifyProductImageToken } from '../services/imageSigning.mjs';

/* ============================================================
   THE ONE ROUTE THE RECEIVING CRM IS ALLOWED TO FETCH DIRECTLY
   ============================================================
   Mounted in app.mjs BEFORE requireErpFrontendKey -- see that
   file's comment at the mount point, and imageSigning.mjs for why
   a signed token stands in for that key here. Same redirect logic
   as the authenticated GET /api/products/:id/image (never a raw,
   expiring Drive thumbnailLink stored as a permanent URL), kept
   deliberately small and separate: this one function is the whole
   surface anything outside this server can reach without a key.
   ============================================================ */

const router = Router();

router.get('/:id/image', async (req, res, next) => {
  try {
    if (!verifyProductImageToken(req.params.id, req.query.sig)) return res.status(404).end();

    const product = await prisma.product.findUnique({
      where: { id: req.params.id },
      select: { imageUrl: true, driveFileId: true },
    });
    if (!product) return res.status(404).end();

    const fresh = product.driveFileId ? await fetchThumbnailLink(product.driveFileId) : null;
    if (fresh) return res.redirect(302, fresh);
    if (product.imageUrl) return res.redirect(302, product.imageUrl);
    return res.status(404).end();
  } catch (err) { next(err); }
});

export default router;
