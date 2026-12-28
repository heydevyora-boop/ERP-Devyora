-- ============================================================
-- EVERY CHANGE TO A PRODUCT REACHES THE OTHER ERP
-- ============================================================
--
-- Outbound sync already existed, but only two code paths ever
-- queued anything: products.update() and the catalog bulk update.
-- Twenty other places write to this table -- the Sheets import
-- backfilling an image, the Drive sync correcting a brand, the
-- Control Panel's find-and-replace, archiving, restoring, the
-- product-code rebuild -- and NONE of them queued a thing. A
-- product could be renamed, re-sized, re-coded or re-photographed
-- in this ERP and the other ERP would never hear about it.
--
-- Adding enqueueProductSync() to all twenty would work until the
-- twenty-first is written, which is exactly how the first twenty
-- came to be missed. Two of them cannot call it at all: they are
-- single raw-SQL statements over thousands of rows, chosen because
-- a per-row Prisma write took seconds where one statement takes
-- milliseconds.
--
-- So the rule lives in POSTGRES, below all of it. Whatever writes
-- to products -- an ORM call, a raw statement, a psql session, a
-- script nobody has written yet -- the queue hears about it.
--
-- This mirrors how this schema already handles guarantees Prisma
-- cannot state; see 20261120161600_append_only_guards.
--
-- WHAT IS QUEUED, AND WHAT IS NOT:
--
--   UPDATE  queues. This is "anything changed about this product".
--
--   INSERT  does NOT queue. A brand-new product goes out through
--           the existing, deliberate initial sync, which checks
--           readiness first -- a half-filled product created
--           mid-import is not something to publish to another
--           system the moment it appears. Unchanged here on
--           purpose.
--
--   A write that changes nothing -- same values written again, as
--   a re-run of an idempotent backfill does -- queues nothing. The
--   trigger compares the row to itself and returns early.
-- ============================================================

CREATE OR REPLACE FUNCTION erp_queue_product_sync()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  /* Nothing actually changed. An idempotent backfill re-running
     over a catalogue it already filled in writes every row again
     with identical values; queuing those would send the other ERP
     thousands of pushes saying nothing. "updatedAt" is excluded
     from the comparison because a no-op write still bumps it. */
  IF (to_jsonb(NEW) - 'updatedAt') IS NOT DISTINCT FROM (to_jsonb(OLD) - 'updatedAt') THEN
    RETURN NEW;
  END IF;

  /* ONE PENDING EVENT PER PRODUCT, not one per change.
     outbox.service.mjs re-reads the product when it sends, so a
     pending event already carries whatever the product says at
     that moment. A second change before the first was sent needs
     no second event -- it is the same push. This is what keeps a
     1,500-row bulk correction from becoming 1,500 pushes per
     field it touched. */
  INSERT INTO "integration_events"
    ("id", "eventType", "entityType", "entityId", "payload", "status", "dedupeKey", "createdAt")
  SELECT
    gen_random_uuid(),
    'product.updated',
    'Product',
    NEW."id",
    jsonb_build_object('productId', NEW."id", 'sku', NEW."sku"),
    'PENDING',
    'product-sync:' || NEW."id" || ':db:' || extract(epoch from clock_timestamp())::text,
    now()
  WHERE NOT EXISTS (
    SELECT 1 FROM "integration_events" e
    WHERE e."entityType" = 'Product'
      AND e."entityId" = NEW."id"
      AND e."status" = 'PENDING'
  );

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS erp_products_queue_sync ON "products";

CREATE TRIGGER erp_products_queue_sync
AFTER UPDATE ON "products"
FOR EACH ROW
EXECUTE FUNCTION erp_queue_product_sync();

/* The lookup the trigger does on every single product write.
   Without it, each write scans the whole event table -- which only
   grows -- and a bulk correction over a real catalogue turns into
   thousands of sequential scans. */
CREATE INDEX IF NOT EXISTS "integration_events_pending_product_idx"
  ON "integration_events" ("entityType", "entityId")
  WHERE "status" = 'PENDING';
