-- A Google Drive sync row that says IMPORTED is claiming it
-- created or linked a Brand or a Collection, not a Product --
-- createdBrandId/createdHeadId are exactly the columns already on
-- this table for that (unused until now). The constraint's own
-- purpose ("a row claiming a product it cannot point at is a
-- broken audit trail") is unchanged: an IMPORTED row must still
-- name SOMETHING it created, just not only a Product any more.
ALTER TABLE "import_rows" DROP CONSTRAINT "import_row_imported_has_a_product";

ALTER TABLE "import_rows"
  ADD CONSTRAINT import_row_imported_has_a_product
  CHECK (
    "status" <> 'IMPORTED'
    OR "createdProductId" IS NOT NULL
    OR "createdBrandId" IS NOT NULL
    OR "createdHeadId" IS NOT NULL
  );
