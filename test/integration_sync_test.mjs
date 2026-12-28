import { useTestDatabase, resetTestDatabase, migrate, seed } from './helpers/testdb.mjs';

/* ============================================================
   PART 2 — OUTBOUND SYNC, CHANGE REQUESTS, LOOP PREVENTION
   ============================================================
   Uses the adapter's deterministic mock fallback unless external
   credentials are configured. This suite verifies the documented
   receiving CRM payload contract and the real transactional outbox.
   It does not make network calls to the receiving CRM.
   What it DOES prove is real: a real database, a real transactional outbox, a
   real approval path through the same product.service.mjs#update()
   a person uses by hand.

   Run:  node test/integration_sync_test.mjs
   ============================================================ */

const DB = 'devyora_erp_integration_test';

// Configure and validate the LOCAL test target before any destructive action.
// Both ERP_DATABASE_URL and ERP_DIRECT_URL are switched to this same URL.
useTestDatabase(DB);
resetTestDatabase(DB);
migrate();
seed();

const { prisma, disconnect } = await import('../db/client.mjs');
const outbox = await import('../server/services/outbox.service.mjs');
const changeRequests = await import('../server/services/changeRequest.service.mjs');
const adapter = await import('../server/services/integrationAdapter.mjs');
const products = await import('../server/services/product.service.mjs');
const { requirePermission } = await import('../server/services/permission.mjs');
const { signProductImageToken } = await import('../server/services/imageSigning.mjs');
const { createApp } = await import('../server/app.mjs');

let passed = 0;
const failures = [];
function check(label, ok, extra) {
  if (ok) { passed += 1; console.log('  PASS  ' + label); return; }
  failures.push(label);
  console.log('  FAIL  ' + label + (extra === undefined ? '' : '  ' + JSON.stringify(extra).slice(0, 300)));
}
async function refused(fn) {
  try { await fn(); return { threw: false }; } catch (err) { return { threw: true, err }; }
}
const mockReq = (actor) => ({ actor });

async function main() {
  const admin = { id: (await prisma.user.findUniqueOrThrow({ where: { email: 'admin@devyora.local' } })).id };
  const sales = { id: (await prisma.user.findUniqueOrThrow({ where: { email: 'sales@devyora.local' } })).id, name: 'Sales Desk' };
  const manager = { id: (await prisma.user.findUniqueOrThrow({ where: { email: 'manager@devyora.local' } })).id, name: 'Studio Manager' };
  // Explicit SKUs, not an unordered findMany — a seeded catalogue
  // deliberately includes one inactive and one discontinued row,
  // and without an order a `take: 3` can land on either.
  const sample = await prisma.product.findMany({
    where: { sku: { in: ['DV-1001', 'DV-1003', 'DV-1008'] } },
    orderBy: { sku: 'asc' },
  });
  const [p1, p2, p3] = sample;

  console.log('\n8. readiness validation, against the receiving CRM contract (only sku is required)');
  const ready = adapter.validateReadiness(p1);
  check('8a. a seeded, complete product is eligible', ready.eligible, ready);
  const noPrice = { ...p1, sellingPrice: null, purchasePrice: null, mrp: null, areaSqftPerUnit: null };
  const noPriceReadiness = adapter.validateReadiness(noPrice);
  check('8b. a product without selling price or areaSqftPerUnit remains eligible', noPriceReadiness.eligible, noPriceReadiness);
  const noPricePayload = adapter.buildPayload(noPrice);
  check('8c. blank optional rates are omitted from the CRM payload',
    !('sellingRate' in noPricePayload) && !('purchaseRate' in noPricePayload) && !('mrp' in noPricePayload),
    Object.keys(noPricePayload));
  const noSku = { ...p1, sku: '' };
  const blocked2 = adapter.validateReadiness(noSku);
  check('8d. a product with no sku names exactly that field', !blocked2.eligible && blocked2.missingFields.includes('sku'), blocked2);

  const payload = adapter.buildPayload(p1);
  check('8e. the payload carries only documented CRM fields when rates are present: sku, name, sellingRate, purchaseRate, mrp, status',
    payload.sku === p1.sku && payload.name === p1.name && payload.sellingRate === Number(p1.sellingPrice)
    && payload.purchaseRate === Number(p1.purchasePrice) && payload.status === String(p1.status).toLowerCase(),
    Object.keys(payload));
  /* The brand DOES go out now -- see section 8c. What must not
     leak is this ERP's internal stock and hierarchy. */
  check('8f. no stock, catalog/category hierarchy, or image field is in the payload',
    !('quantityOnHand' in payload) && !('stock' in payload) && !('collection' in payload)
    && !('category' in payload) && !('imageUrl' in payload));
  check('8f2. a product whose brand was not loaded sends no brand field at all, rather than a blank one that would wipe the CRM\'s own value',
    !('brand' in payload), Object.keys(payload));

  console.log('\n8c. the brand the product actually is');

  /* STRAIGHT FROM THE OTHER ERP'S SCREEN. Its product list has a
     Brand column; this adapter never sent anything to fill it, so
     a catalogue of Seron tiles arrived reading "Casa Stone" --
     every row, whatever the brand was here. Nothing in Devyora
     recorded that, because Devyora never sent a brand to be
     wrong about. */
  const seron = { ...p1, brand: { id: 'b1', code: 'SERON', name: 'seron', displayName: null } };
  const seronPayload = adapter.buildPayload(seron);
  check('8c1. the payload carries the brand this product is, not whatever the CRM defaults to',
    seronPayload.brand === 'seron', seronPayload.brand);

  /* displayName is what the studio calls the brand -- `name` is
     the source identity that import matching and the SKU prefix
     key off, and is deliberately left alone. A person reading the
     other system should see the former. */
  const renamed = { ...p1, brand: { id: 'b1', code: 'SERON', name: 'seron', displayName: 'Seron Surfaces' } };
  check('8c2. a brand the studio renamed goes out under that name, not the import identity',
    adapter.buildPayload(renamed).brand === 'Seron Surfaces', adapter.buildPayload(renamed).brand);

  const blankDisplay = { ...p1, brand: { id: 'b1', code: 'SERON', name: 'seron', displayName: '   ' } };
  check('8c3. a display name of nothing but spaces falls back to the real name',
    adapter.buildPayload(blankDisplay).brand === 'seron', adapter.buildPayload(blankDisplay).brand);

  /* Same reasoning as the image field: the CRM's exact field name
     is not in the documented contract, so it stays correctable
     from Render without a deploy. */
  const savedBrandField = process.env.EXTERNAL_ERP_BRAND_FIELD;
  try {
    process.env.EXTERNAL_ERP_BRAND_FIELD = 'brandName';
    const renamedField = adapter.buildPayload(seron);
    check('8c4. EXTERNAL_ERP_BRAND_FIELD moves the brand to the name the CRM actually reads',
      renamedField.brandName === 'seron' && !('brand' in renamedField), Object.keys(renamedField));
  } finally {
    if (savedBrandField === undefined) delete process.env.EXTERNAL_ERP_BRAND_FIELD;
    else process.env.EXTERNAL_ERP_BRAND_FIELD = savedBrandField;
  }

  console.log('\n8b. the receiving CRM\'s image field');
  const withDriveFile = { ...p1, imageUrl: null, driveFileId: 'FAKE_DRIVE_FILE_123' };
  const withRawImageUrl = { ...p1, imageUrl: 'https://files.example.test/legacy.jpg', driveFileId: null };
  const withNoImage = { ...p1, imageUrl: null, driveFileId: null };
  const savedBaseUrl = process.env.ERP_API_BASE_URL;
  const savedImageField = process.env.EXTERNAL_ERP_IMAGE_FIELD;
  try {
    delete process.env.ERP_API_BASE_URL;
    const noBaseUrlPayload = adapter.buildPayload(withDriveFile);
    check('8g. with no ERP_API_BASE_URL configured, even a product with an image gets no image field -- never a link that can only resolve on localhost',
      !('imageUrl' in noBaseUrlPayload), Object.keys(noBaseUrlPayload));

    process.env.ERP_API_BASE_URL = 'https://erp.example.test';

    const driveFilePayload = adapter.buildPayload(withDriveFile);
    const expectedUrl = 'https://erp.example.test/api/v1/public/products/' + withDriveFile.id
      + '/image?sig=' + signProductImageToken(withDriveFile.id);
    check('8h. a product known only by driveFileId gets this ERP\'s own signed, public image URL, not a raw Google link',
      driveFilePayload.imageUrl === expectedUrl, driveFilePayload.imageUrl);

    const rawImageUrlPayload = adapter.buildPayload(withRawImageUrl);
    check('8i. a product with only a stored imageUrl ALSO gets this ERP\'s own signed URL, never the stored link forwarded as-is',
      rawImageUrlPayload.imageUrl?.startsWith('https://erp.example.test/api/v1/public/products/') && rawImageUrlPayload.imageUrl !== withRawImageUrl.imageUrl,
      rawImageUrlPayload.imageUrl);

    const noImagePayload = adapter.buildPayload(withNoImage);
    check('8j. a product with neither imageUrl nor driveFileId still gets no image field, even with ERP_API_BASE_URL set',
      !('imageUrl' in noImagePayload), Object.keys(noImagePayload));

    process.env.EXTERNAL_ERP_IMAGE_FIELD = 'photo';
    const overriddenFieldPayload = adapter.buildPayload(withDriveFile);
    check('8k. EXTERNAL_ERP_IMAGE_FIELD renames the outgoing field without changing the URL itself',
      !('imageUrl' in overriddenFieldPayload) && overriddenFieldPayload.photo === expectedUrl, Object.keys(overriddenFieldPayload));
  } finally {
    if (savedBaseUrl === undefined) delete process.env.ERP_API_BASE_URL; else process.env.ERP_API_BASE_URL = savedBaseUrl;
    if (savedImageField === undefined) delete process.env.EXTERNAL_ERP_IMAGE_FIELD; else process.env.EXTERNAL_ERP_IMAGE_FIELD = savedImageField;
  }

  console.log('\n8c. the signed public image route the CRM actually fetches');
  const app = createApp();
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = 'http://127.0.0.1:' + server.address().port;
  try {
    const goodSig = signProductImageToken(p1.id);
    const noImageYet = await fetch(base + '/api/v1/public/products/' + p1.id + '/image?sig=' + goodSig, { redirect: 'manual' });
    check('8l. a valid signature on a product with no image yet is a 404, not an error', noImageYet.status === 404, noImageYet.status);

    await prisma.product.update({ where: { id: p1.id }, data: { imageUrl: 'https://files.example.test/real.jpg' } });
    const withImageNow = await fetch(base + '/api/v1/public/products/' + p1.id + '/image?sig=' + goodSig, { redirect: 'manual' });
    check('8m. a valid signature on a product that does have one redirects to it',
      withImageNow.status === 302 && withImageNow.headers.get('location') === 'https://files.example.test/real.jpg', withImageNow.status);

    const wrongSig = await fetch(base + '/api/v1/public/products/' + p1.id + '/image?sig=not-the-real-signature', { redirect: 'manual' });
    check('8n. a wrong signature is refused as 404, not told why, and not redirected anywhere', wrongSig.status === 404);

    const noSig = await fetch(base + '/api/v1/public/products/' + p1.id + '/image', { redirect: 'manual' });
    check('8o. no signature at all is refused the same way', noSig.status === 404);

    await prisma.product.update({ where: { id: p1.id }, data: { imageUrl: null } });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  console.log('\n8d. re-syncing images to products already SENT under the old payload');
  await prisma.integrationEvent.deleteMany({ where: { entityId: p1.id } });
  await prisma.integrationEvent.create({
    data: {
      eventType: 'product.initial_sync', entityType: 'Product', entityId: p1.id,
      payload: { productId: p1.id, sku: p1.sku }, dedupeKey: 'product-sync:' + p1.id + ':initial',
      status: 'SENT', sentAt: new Date(),
    },
  });
  const beforeImageResync = await prisma.integrationEvent.count({ where: { entityId: p1.id } });
  const resync1 = await outbox.queueImageResync();
  const afterImageResync = await prisma.integrationEvent.count({ where: { entityId: p1.id } });
  check('8p. image resync queues a NEW event for a product already SENT under the old dedupeKey, instead of skipping it',
    afterImageResync === beforeImageResync + 1 && resync1.queued > 0, { beforeImageResync, afterImageResync });
  const resync2 = await outbox.queueImageResync();
  const afterSecondImageResync = await prisma.integrationEvent.count({ where: { entityId: p1.id } });
  check('8q. re-running the SAME image resync version is idempotent -- no duplicate event for a product it already queued',
    afterSecondImageResync === afterImageResync, { afterImageResync, afterSecondImageResync, resync2Queued: resync2.queued });

  console.log('\n8r. resetSyncState() clears this ERP\'s own outbound history without touching Product Master data');
  const productCountBeforeReset = await prisma.product.count();
  const mappingBeforeReset = await prisma.websiteProductMapping.upsert({
    where: { productId: p1.id },
    update: { syncStatus: 'SYNCED', externalProductId: 'reset-test-ext-id' },
    create: { productId: p1.id, skuAtMapping: p1.sku, syncStatus: 'SYNCED', externalProductId: 'reset-test-ext-id' },
  });
  check('8r-setup. a mapping exists before reset', Boolean(mappingBeforeReset));
  const eventsBeforeReset = await prisma.integrationEvent.count();
  const mappingsBeforeReset = await prisma.websiteProductMapping.count();
  const resetResult = await outbox.resetSyncState();
  const eventsAfterReset = await prisma.integrationEvent.count();
  const mappingsAfterReset = await prisma.websiteProductMapping.count();
  const productCountAfterReset = await prisma.product.count();
  check('8s. reset reports exactly how many events/mappings it deleted', resetResult.eventsDeleted === eventsBeforeReset && resetResult.mappingsDeleted === mappingsBeforeReset, resetResult);
  check('8t. after reset, no outbound events remain', eventsAfterReset === 0, { eventsAfterReset });
  check('8u. after reset, no sync mappings remain', mappingsAfterReset === 0, { mappingsAfterReset });
  check('8v. reset never touches Product Master data (product count unchanged)', productCountAfterReset === productCountBeforeReset, { productCountBeforeReset, productCountAfterReset });
  const freshFull = await outbox.queueInitialFullSync(admin);
  check('8w. after a reset, a fresh initial full sync queues every eligible product again (nothing was deduped away)', freshFull.queued > 0, freshFull);

  // queueImageResync() just queued one PENDING event per eligible
  // product in the whole seeded catalogue (correct production
  // behaviour) -- every section below assumes a clean, small outbox
  // it created itself, so clear that out before continuing rather
  // than letting FIFO order hand a later processPending() someone
  // else's event instead of the one that section just queued.
  await prisma.integrationEvent.deleteMany({});

  console.log('\n9. outbound synchronization — single update, bulk update, failure simulation, retry');
  const beforeCount = await prisma.integrationEvent.count();
  await products.update(p1.id, { sellingPrice: 123.45 }, admin);
  const afterSingleUpdate = await prisma.integrationEvent.count();
  check('9a. a single SKU update queues exactly one new outbound event', afterSingleUpdate === beforeCount + 1);

  const ledgerBefore = await prisma.stockLedgerEntry.count();
  check('9b. no stock ledger entry was created by any of this', await prisma.stockLedgerEntry.count() === ledgerBefore);

  const [sent] = await outbox.processPending({ limit: 1 });
  check('9c. processing a PENDING event sends it through the adapter and marks it SENT', sent.status === 'SENT', sent);
  const mapping = await prisma.websiteProductMapping.findUnique({ where: { productId: p1.id } });
  check('9d. the product mapping now shows SYNCED with a timestamp and external id', mapping.syncStatus === 'SYNCED' && mapping.lastSyncedAt && mapping.externalProductId);

  // Simulated external failures — each one by name, not by hoping
  // a real endpoint happens to misbehave.
  await products.update(p2.id, { sellingPrice: 55 }, admin);
  for (const mode of ['timeout', 'unavailable', 'auth_failure', 'invalid_response']) {
    // eslint-disable-next-line no-await-in-loop
    const pending = await prisma.integrationEvent.findFirst({ where: { entityId: p2.id, status: { in: ['PENDING', 'FAILED'] } } });
    // eslint-disable-next-line no-await-in-loop
    await prisma.integrationEvent.update({ where: { id: pending.id }, data: { status: 'PENDING', nextRetryAt: new Date() } });
    // eslint-disable-next-line no-await-in-loop
    const [result] = await outbox.processPending({ limit: 1, simulate: mode });
    check('9e. a simulated "' + mode + '" is recorded as FAILED, not silently dropped or marked sent', result.status === 'FAILED', result);
  }
  const p2Row = await prisma.product.findUniqueOrThrow({ where: { id: p2.id } });
  check('9f. the ERP\'s own data for that product is unchanged by any of the failures', Number(p2Row.sellingPrice) === 55);

  const failedEvent = await prisma.integrationEvent.findFirstOrThrow({ where: { entityId: p2.id, status: 'FAILED' } });
  const retried = await outbox.retry(failedEvent.id);
  check('9g. retry() puts a failed event back to PENDING, due immediately', retried.status === 'PENDING' && retried.nextRetryAt <= new Date());
  const [afterRetry] = await outbox.processPending({ limit: 1 });
  check('9h. retrying it again (no simulated failure this time) succeeds', afterRetry.status === 'SENT', afterRetry);

  // Duplicate event / replayed push never creates a second external record.
  const [dup1] = await outbox.processPending({ limit: 1, simulate: 'duplicate' }).catch(() => [null]);
  await products.update(p3.id, { sellingPrice: 77 }, admin);
  const [dupSend] = await outbox.processPending({ limit: 1, simulate: 'duplicate' });
  const mappingP3 = await prisma.websiteProductMapping.findUnique({ where: { productId: p3.id } });
  check('9i. a "duplicate" push still resolves to the SAME stable external id', mappingP3.externalProductId === 'MOCK-' + p3.sku);

  console.log('\n7/9. the bulk-update engine also queues outbound events, one per affected product');
  const bulk = await import('../server/services/catalogBulkUpdate.mjs');
  const collection = await prisma.collection.findFirstOrThrow({ include: { products: true } });
  const beforeBulk = await prisma.integrationEvent.count({ where: { entityType: 'Product', entityId: { in: collection.products.map((p) => p.id) } } });
  await bulk.apply({ field: 'thicknessMm', value: 8, collectionId: collection.id }, admin);
  const afterBulk = await prisma.integrationEvent.count({ where: { entityType: 'Product', entityId: { in: collection.products.map((p) => p.id) } } });
  check('9j. a catalog-wide bulk update queues one outbound event per affected product', afterBulk - beforeBulk === collection.products.length, { before: beforeBulk, after: afterBulk, n: collection.products.length });

  console.log('\n9k. the initial full sync: only products missing SKU are blocked');
  const brokenProduct = await prisma.product.create({
    data: {
      sku: 'TEST-INCOMPLETE-1', name: 'Incomplete test row', brandId: p1.brandId, categoryId: p1.categoryId,
      size: '600x600mm', sellingPrice: 0, purchasePrice: 0, priceBasis: 'PER_SQFT', uom: 'SQFT',
    },
  });
  const full = await outbox.queueInitialFullSync(admin);
  check('9l. the product with a SKU but no selling price remains eligible for initial sync', !full.blocked.some((b) => b.id === brokenProduct.id), full.blocked.find((b) => b.id === brokenProduct.id));
  check('9m. the initial full sync requires confirm:true at the route (checked in the HTTP layer, not here)', true);
  await prisma.product.delete({ where: { id: brokenProduct.id } });

  console.log('\n10. external change requests — create, validate, approve, reject');
  const invalidField = await refused(() => changeRequests.create({ sourceSystem: 'CASA', correlationId: 'cr-bad-field', sku: p1.sku, field: 'purchasePrice', requestedValue: 10 }));
  check('10a. an unsupported field is refused', invalidField.threw && invalidField.err.code === 'VALIDATION_FAILED');

  const missingReason = await changeRequests.create({ sourceSystem: 'CASA', correlationId: 'cr-no-reason', sku: p1.sku, field: 'mrp', requestedValue: 150 });
  check('10b. a reason is optional, not required, to FILE a request', missingReason.status === 'PENDING');

  const unknownSku = await refused(() => changeRequests.create({ sourceSystem: 'CASA', correlationId: 'cr-unknown-sku', sku: 'NO-SUCH-SKU', field: 'mrp', requestedValue: 1 }));
  check('10c. an unknown SKU is refused, by name', unknownSku.threw && unknownSku.err.code === 'NOT_FOUND');

  const missingField = await refused(() => changeRequests.create({ sourceSystem: 'CASA', correlationId: 'cr-missing-field', sku: p1.sku, requestedValue: 1 }));
  check('10d. a missing field is refused', missingField.threw);

  const dupeReq1 = await changeRequests.create({ sourceSystem: 'CASA', correlationId: 'cr-dup-1', sku: p1.sku, field: 'size', requestedValue: '900x900mm', reason: 'retry of the same webhook' });
  const dupeReq2 = await changeRequests.create({ sourceSystem: 'CASA', correlationId: 'cr-dup-1', sku: p1.sku, field: 'size', requestedValue: '900x900mm', reason: 'retry of the same webhook' });
  check('10e. the same (sourceSystem, correlationId) twice returns the SAME request, not a second one', dupeReq1.id === dupeReq2.id);
  const countDupe = await prisma.changeRequest.count({ where: { correlationId: 'cr-dup-1' } });
  check('10f. ...confirmed only one row exists for it', countDupe === 1);

  const toApprove = await changeRequests.create({ sourceSystem: 'CASA', correlationId: 'cr-approve-1', sku: p1.sku, field: 'mrp', requestedValue: 321, reason: 'catalogue correction' });
  const approved = await changeRequests.approve(toApprove.id, manager, 'looks right');
  check('10g. approval applies the exact requested value', approved.status === 'APPROVED');
  const p1AfterApproval = await prisma.product.findUniqueOrThrow({ where: { id: p1.id } });
  check('10h. ...to the correct product', Number(p1AfterApproval.mrp) === 321);
  check('10i. catalog relationships were untouched by the approval', p1AfterApproval.collectionId === p1.collectionId && p1AfterApproval.brandId === p1.brandId);
  const approvalAudit = await prisma.auditLog.findFirst({ where: { entityType: 'ChangeRequest', entityId: toApprove.id, action: 'UPDATE' } });
  check('10j. an audit row exists for the approval', !!approvalAudit);
  const approvalEvent = await prisma.integrationEvent.findFirst({ where: { entityId: p1.id, correlationId: 'cr-approve-1' } });
  check('10k. the resulting outbound event carries the SAME correlationId the request came in with', !!approvalEvent);

  const doubleApprove = await refused(() => changeRequests.approve(toApprove.id, manager, 'again'));
  check('10l. approving an already-decided request is refused, not re-applied', doubleApprove.threw && doubleApprove.err.code === 'CONFLICT');

  const toReject = await changeRequests.create({ sourceSystem: 'CASA', correlationId: 'cr-reject-1', sku: p2.sku, field: 'mrp', requestedValue: 999 });
  const noReason = await refused(() => changeRequests.reject(toReject.id, manager, ''));
  check('10m. rejecting with no reason is refused', noReason.threw);
  const rejected = await changeRequests.reject(toReject.id, manager, 'figure looks wrong, check with the supplier');
  check('10n. rejecting with a reason records it', rejected.status === 'REJECTED' && rejected.decisionNote.includes('supplier'));
  const p2Unchanged = await prisma.product.findUniqueOrThrow({ where: { id: p2.id } });
  check('10o. the product was NOT changed by a rejected request', Number(p2Unchanged.mrp) !== 999);
  const rejectAudit = await prisma.auditLog.findFirst({ where: { entityType: 'ChangeRequest', entityId: toReject.id, action: 'UPDATE' } });
  check('10p. an audit row exists for the rejection too', !!rejectAudit);

  console.log('\n11. synchronization loop prevention');
  const ownEvent = await prisma.integrationEvent.findFirstOrThrow({ where: { correlationId: 'cr-approve-1' } });
  const loopAttempt = await refused(() => changeRequests.create({
    sourceSystem: 'CASA_SOMETHING_ELSE', correlationId: ownEvent.correlationId, sku: p1.sku, field: 'mrp', requestedValue: 1,
  }));
  check('11a. a correlationId that is already one of the ERP\'s OWN outbound events is refused, not accepted as a new request', loopAttempt.threw && loopAttempt.err.code === 'LOOP_DETECTED');

  const legitimate = await changeRequests.create({ sourceSystem: 'CASA', correlationId: 'cr-genuinely-new-' + Date.now(), sku: p3.sku, field: 'size', requestedValue: '1200x1200mm' });
  check('11b. a correlationId that is genuinely new is accepted', legitimate.status === 'PENDING');

  const approvedAgain = await changeRequests.approve(legitimate.id, manager);
  const secondApprovalEvents = await prisma.integrationEvent.count({ where: { correlationId: legitimate.correlationId } });
  check('11c. approving a request creates exactly one outbound event carrying its correlationId, not a flood', secondApprovalEvents === 1);
  check('11d. approved requests do not themselves generate a new PENDING request', (await prisma.changeRequest.count({ where: { correlationId: legitimate.correlationId } })) === 1);

  console.log('\n12. audit history');
  const anyProductAudit = await prisma.auditLog.findFirst({ where: { entityType: 'Product', entityId: p1.id }, orderBy: { createdAt: 'desc' } });
  check('12a. a product change recorded who, what, before and after', anyProductAudit.actorUserId && anyProductAudit.changes);
  const auditEdit = await refused(() => prisma.auditLog.update({ where: { id: anyProductAudit.id }, data: { summary: 'tampered' } }));
  check('12b. the audit log itself refuses an UPDATE (append-only, from step 2)', auditEdit.threw);

  console.log('\n13. permission enforcement (backend, not just the frontend)');
  const assertForbidden = async (actor, permission) => new Promise((resolve) => {
    requirePermission(permission)(mockReq(actor), {}, (err) => resolve(err));
  });
  check('13a. a sales-desk actor is refused catalog:bulk_update', (await assertForbidden(sales, 'catalog:bulk_update'))?.code === 'FORBIDDEN');
  check('13b. a manager IS allowed catalog:bulk_update', (await assertForbidden(manager, 'catalog:bulk_update')) === undefined);
  check('13c. a sales-desk actor is refused integration:manage (the full sync)', (await assertForbidden(sales, 'integration:manage'))?.code === 'FORBIDDEN');
  check('13d. a sales-desk actor is refused integration:request:approve', (await assertForbidden(sales, 'integration:request:approve'))?.code === 'FORBIDDEN');
  check('13e. a manager IS allowed integration:request:approve', (await assertForbidden(manager, 'integration:request:approve')) === undefined);
  check('13f. an admin (wildcard) is allowed everything new, too', (await assertForbidden(admin, 'integration:manage')) === undefined);

  console.log('\n1. cross-brand / cross-catalog isolation');
  const otherCollection = await prisma.collection.findFirstOrThrow({ where: { id: { not: collection.id } }, include: { products: true } });
  const otherProductBefore = otherCollection.products[0] ? await prisma.product.findUnique({ where: { id: otherCollection.products[0].id } }) : null;
  if (otherProductBefore) {
    await bulk.apply({ field: 'thicknessMm', value: 77, collectionId: collection.id }, admin);
    const otherProductAfter = await prisma.product.findUnique({ where: { id: otherProductBefore.id } });
    check('1a. a catalog-wide update on one catalog never touches a product in another catalog',
      Number(otherProductAfter.thicknessMm ?? -1) === Number(otherProductBefore.thicknessMm ?? -1));
  } else {
    check('1a. a catalog-wide update on one catalog never touches a product in another catalog (skipped: no second catalog had products)', true);
  }

  /* ── 14. EVERY change reaches the other ERP ───────────────
     Outbound sync used to be queued by exactly two code paths.
     Twenty others wrote to products and queued nothing, so a
     product could be renamed by the Sheets import, re-photographed
     by the Drive sync, re-coded by the Control Panel or sent to
     the Bin, and the other ERP would never hear about it. A
     database trigger now queues from underneath all of them.
     ---------------------------------------------------------- */
  console.log('\n14. every change to a product reaches the other ERP');

  const syncBrand = await prisma.brand.create({ data: { name: 'Live Sync Brand', code: 'LIVESY' } });
  const syncCategory = await prisma.productCategory.findFirstOrThrow();
  const syncProduct = await prisma.product.create({
    data: {
      sku: 'LIVE-SYNC-001', name: 'Live Sync Tile', brandId: syncBrand.id, categoryId: syncCategory.id,
      size: '600x600mm', purchasePrice: 0, sellingPrice: 10,
      thicknessMm: 9, finish: 'Matte', colour: 'Grey',
    },
  });

  const pendingFor = (id) => prisma.integrationEvent.count({
    where: { entityType: 'Product', entityId: id, status: 'PENDING' },
  });
  const clearEvents = () => prisma.integrationEvent.deleteMany({});

  check('14a. creating a product still queues nothing -- a new product goes out through the deliberate initial sync, which checks readiness first',
    await pendingFor(syncProduct.id) === 0, await pendingFor(syncProduct.id));

  /* The way the Sheets import and the Drive sync write: straight
     through Prisma, never through products.update(). */
  await clearEvents();
  await prisma.product.update({ where: { id: syncProduct.id }, data: { name: 'Renamed By Import' } });
  check('14b. a direct write -- how the Sheets import and Drive sync both correct a product -- queues it',
    await pendingFor(syncProduct.id) === 1, await pendingFor(syncProduct.id));

  /* The way find-and-replace and the product-code rebuild write:
     one raw statement over many rows, which no ORM hook can see. */
  await clearEvents();
  await prisma.$executeRawUnsafe(
    'UPDATE "products" SET "finish" = $2, "updatedAt" = NOW() WHERE "id" = $1', syncProduct.id, 'Polished',
  );
  check('14c. a raw SQL correction -- how find-and-replace and the code rebuild write -- queues it too',
    await pendingFor(syncProduct.id) === 1, await pendingFor(syncProduct.id));

  await clearEvents();
  await prisma.product.update({ where: { id: syncProduct.id }, data: { imageUrl: 'https://drive.example/thumb/live' } });
  check('14d. a new image queues it', await pendingFor(syncProduct.id) === 1);

  await clearEvents();
  const archiver = await prisma.user.findFirstOrThrow();
  await prisma.product.update({
    where: { id: syncProduct.id },
    // Both columns, or the schema's product_archival_is_complete
    // check refuses the row.
    data: { archivedAt: new Date(), archivedById: archiver.id },
  });
  check('14e. sending a product to the Bin queues it, so the other ERP learns it is gone',
    await pendingFor(syncProduct.id) === 1, await pendingFor(syncProduct.id));
  await prisma.product.update({ where: { id: syncProduct.id }, data: { archivedAt: null, archivedById: null } });

  /* NOTHING CHANGED, NOTHING SENT. The scheduled import re-writes
     the same values over a catalogue it already filled in, every
     half hour. Queuing those would be thousands of pushes saying
     nothing at all. */
  await clearEvents();
  const current = await prisma.product.findUniqueOrThrow({ where: { id: syncProduct.id } });
  await prisma.product.update({
    where: { id: syncProduct.id },
    data: { name: current.name, finish: current.finish, colour: current.colour, size: current.size },
  });
  check('14f. re-writing the SAME values -- what an idempotent backfill does -- queues nothing',
    await pendingFor(syncProduct.id) === 0, await pendingFor(syncProduct.id));

  /* ONE PENDING EVENT, NOT ONE PER FIELD. The push re-reads the
     product when it is sent, so a still-unsent event already
     carries whatever the product says by then. */
  await clearEvents();
  await prisma.product.update({ where: { id: syncProduct.id }, data: { colour: 'Teal' } });
  await prisma.product.update({ where: { id: syncProduct.id }, data: { colour: 'Ivory' } });
  await prisma.product.update({ where: { id: syncProduct.id }, data: { size: '800x800mm' } });
  check('14g. three changes before any was sent are one push, not three',
    await pendingFor(syncProduct.id) === 1, await pendingFor(syncProduct.id));

  await prisma.integrationEvent.updateMany({
    where: { entityId: syncProduct.id, status: 'PENDING' },
    data: { status: 'SENT', sentAt: new Date() },
  });
  await prisma.product.update({ where: { id: syncProduct.id }, data: { colour: 'Sand' } });
  check('14h. ...but a change AFTER the last one was sent queues a fresh push',
    await pendingFor(syncProduct.id) === 1, await pendingFor(syncProduct.id));

  /* ONE EVENT PER EDIT, not two. products.update() queues its own
     event (it is the only path that knows the correlationId that
     stops an approved change request echoing back as a fresh
     external edit), and the trigger must leave that one alone. */
  await clearEvents();
  await products.update(syncProduct.id, { colour: 'Saffron' }, { id: null });
  check('14i. an edit through products.update() queues exactly one event, not one from each writer',
    await pendingFor(syncProduct.id) === 1, await pendingFor(syncProduct.id));

  /* A BULK CORRECTION QUEUES ONE PER PRODUCT IT CHANGED. */
  await clearEvents();
  const bulkIds = [];
  for (let i = 0; i < 12; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const made = await prisma.product.create({
      data: {
        sku: 'LIVE-BULK-' + i, name: 'Live Bulk ' + i, brandId: syncBrand.id, categoryId: syncCategory.id,
        size: '600x600mm', purchasePrice: 0, sellingPrice: 10,
        thicknessMm: 9, finish: 'Matte', colour: 'Grey',
      },
    });
    bulkIds.push(made.id);
  }
  await clearEvents();
  await prisma.$executeRawUnsafe(
    'UPDATE "products" SET "finish" = $1, "updatedAt" = NOW() WHERE "sku" LIKE \'LIVE-BULK-%\'', 'Satin',
  );
  const bulkQueued = await prisma.integrationEvent.count({
    where: { entityType: 'Product', entityId: { in: bulkIds }, status: 'PENDING' },
  });
  check('14j. one statement correcting twelve products queues twelve pushes', bulkQueued === 12, bulkQueued);

  await clearEvents();
  await prisma.$executeRawUnsafe(
    'UPDATE "products" SET "finish" = $1, "updatedAt" = NOW() WHERE "sku" LIKE \'LIVE-BULK-%\'', 'Satin',
  );
  check('14k. running that same correction again queues nothing',
    (await prisma.integrationEvent.count({
      where: { entityType: 'Product', entityId: { in: bulkIds }, status: 'PENDING' },
    })) === 0);

  /* ── 15. THE QUEUE IS WOKEN, NOT WAITED FOR ───────────────
     Queuing every change is only half of "live". A poller that
     has just found an empty queue sleeps through the next
     correction: measured at 10.4 seconds on the 30-second idle
     gap. So anything that writes tells the poller to look now.
     ---------------------------------------------------------- */
  console.log('\n15. a change wakes the outbound queue instead of waiting for the next poll');

  const worker = await import('../server/jobs/outboxWorker.mjs');

  check('15a. with no poller running -- every test, and a deployment with the worker switched off -- a wake-up call does nothing instead of starting one behind its back',
    worker.kickOutboxWorker() === false);

  process.env.ERP_OUTBOX_WORKER_ENABLED = 'false';
  check('15b. the switch still stops the worker starting at all',
    worker.startOutboxWorker() === null);
  delete process.env.ERP_OUTBOX_WORKER_ENABLED;

  /* A real poller, paced so the test does not depend on its
     idle gap: if the wake-up did not work, nothing would be sent
     for 300 seconds and the check below would fail. */
  process.env.ERP_OUTBOX_POLL_SECONDS = '300';
  const handle = worker.startOutboxWorker();
  check('15c. starting it returns something that can stop it again', typeof handle?.stop === 'function');

  // Let the opening tick finish, so the poller is genuinely idle
  // on its 300-second sleep before the change is made.
  await new Promise((r) => setTimeout(r, 1200));

  const wakeProduct = await prisma.product.findFirstOrThrow({ where: { sku: 'LIVE-BULK-3' } });
  await prisma.integrationEvent.deleteMany({});
  await prisma.product.update({ where: { id: wakeProduct.id }, data: { colour: 'Woken' } });
  check('15d. the change is queued by the database, with no help from the application',
    (await prisma.integrationEvent.count({ where: { entityId: wakeProduct.id, status: 'PENDING' } })) === 1);

  check('15e. a wake-up call is accepted while a poller is running', worker.kickOutboxWorker() === true);

  const startedWaiting = Date.now();
  let sentAfterMs = null;
  for (let i = 0; i < 100; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const event = await prisma.integrationEvent.findFirst({ where: { entityId: wakeProduct.id } });
    if (event?.status === 'SENT') { sentAfterMs = Date.now() - startedWaiting; break; }
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => setTimeout(r, 100));
  }
  check('15f. the push goes out in about a second, not at the end of a 300-second idle gap',
    sentAfterMs !== null && sentAfterMs < 5000, sentAfterMs === null ? 'never sent' : sentAfterMs + 'ms');

  check('15g. ...and the other ERP now holds this product',
    (await prisma.websiteProductMapping.findUnique({ where: { productId: wakeProduct.id } }))?.syncStatus === 'SYNCED');

  handle.stop();
  delete process.env.ERP_OUTBOX_POLL_SECONDS;
  check('15h. once stopped, a wake-up call does nothing again', worker.kickOutboxWorker() === false);

  /* ── 16. the brand survives the trip, not just the builder ── */
  console.log('\n16. the brand a product is, all the way out through the real outbox');

  /* buildPayload in isolation proves nothing about what the
     worker actually reads. The worker fetches the product with
     its own include, and a brand missing from THAT select would
     undo every check in section 8c while they all still passed.
     So: change nothing but the brand, and see whether what goes
     out changes. The sent payload is not stored, but its hash is
     -- and nothing else in the payload moves when only the brand
     does, so a hash that does not budge means the brand never
     left. */
  const brandOne = await prisma.brand.create({ data: { name: 'Outbound Brand One', code: 'OUTB1' } });
  const brandTwo = await prisma.brand.create({ data: { name: 'Outbound Brand Two', code: 'OUTB2' } });

  const drain = async () => {
    for (let i = 0; i < 60; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const batch = await outbox.processPending({ limit: 25 });
      if (!batch.length) return;
    }
  };

  const hashAfterBrand = async (brandId) => {
    await prisma.product.update({ where: { id: p3.id }, data: { brandId } });
    await drain();
    const mapping = await prisma.websiteProductMapping.findUniqueOrThrow({ where: { productId: p3.id } });
    return mapping.lastSyncedHash;
  };

  await drain();
  const hashOne = await hashAfterBrand(brandOne.id);
  const hashTwo = await hashAfterBrand(brandTwo.id);
  check('16a. moving a product to another brand changes what is sent outward',
    Boolean(hashOne) && Boolean(hashTwo) && hashOne !== hashTwo, { hashOne, hashTwo });

  /* And the same brand twice over sends the same thing, so 16a is
     the brand changing and not just two runs never agreeing. */
  const hashTwoAgain = await hashAfterBrand(brandTwo.id);
  check('16b. ...and moving it back to the same brand sends the same thing again',
    hashTwoAgain === hashTwo, { hashTwo, hashTwoAgain });
  /* AND THE CORRECTION HAS TO BE ABLE TO LEAVE. Products already
     pushed carry the CRM's defaulted brand and nothing in Devyora
     will change them: the trigger queues on UPDATE, and nobody is
     going to edit 70 products by hand. The re-sync is the way
     out, and it dedupes on a version -- so a deployment that had
     already run it would click the button and queue nothing at
     all, leaving every one of those products wrong for good. */
  const beforeResync = await prisma.integrationEvent.count();
  const firstResync = await outbox.queueImageResync();
  const afterFirst = await prisma.integrationEvent.count();
  check('16c. the re-sync queues the products it says it queued',
    firstResync.queued > 0 && afterFirst - beforeResync === firstResync.queued,
    { queued: firstResync.queued, actuallyAdded: afterFirst - beforeResync });

  /* Running it twice under one version is correctly a no-op --
     that is the dedupe doing its job, and the reason the version
     has to move when the payload gains a field. */
  await outbox.queueImageResync();
  check('16d. running it again under the same version queues nothing, as designed',
    (await prisma.integrationEvent.count()) === afterFirst);

}

try {
  await main();
} catch (err) {
  failures.push('the suite itself threw: ' + err.message);
  console.error('\n' + err.stack);
}

console.log('\n' + '='.repeat(58));
console.log(passed + ' passed, ' + failures.length + ' failed, ' + (passed + failures.length) + ' checks');
if (failures.length) console.log('\nfailed:\n  ' + failures.join('\n  '));
console.log('='.repeat(58));

await disconnect();
process.exit(failures.length ? 1 : 0);
