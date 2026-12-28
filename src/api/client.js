/* ============================================================
   TALKING TO THE ERP API
   ============================================================
   One place that knows the base URL, how an error comes back and
   how a query string is built. Every screen uses it, so when
   authentication arrives it is added here once.

   The base URL is a build-time variable with a localhost default,
   because the API is not deployed anywhere yet and hard-coding a
   production host it does not have would be a lie.

   STEP 8 moved this onto /api/v1, which answers in the brief's
   {success,message,data,meta} / {success,message,code,errors}
   envelope rather than the bare payload every route used to send
   straight back (see server/utils/response.mjs for why the server
   side speaks both). `unwrapData()` below undoes exactly that
   wrapping, so every one of the 24 screens that already calls
   `api.*` keeps working unchanged: this file is the only place
   that needed to know the envelope exists.
   ============================================================ */

const BASE = import.meta.env.VITE_ERP_API ?? 'http://127.0.0.1:4310/api/v1';

/* The backend's own stopgap lock (server/middleware/erpFrontendAuth.mjs),
   for once the API is reachable from somewhere other than this same
   machine. Unset locally, where the backend enforces nothing either. */
const API_KEY = import.meta.env.VITE_ERP_API_KEY;

/** An error the UI can actually render, field list and all. */
export class ApiError extends Error {
  constructor(status, payload) {
    super(payload?.message || ('Request failed with status ' + status));
    this.name = 'ApiError';
    this.status = status;
    this.code = payload?.code || 'UNKNOWN';
    const errors = Array.isArray(payload?.errors) ? payload.errors : [];
    /* A field-validation failure's `fields` array IS `errors`
       (server/utils/response.mjs keeps the two in step for exactly
       this reason); anything else is one block of detail sitting
       in errors[0] -- a near-duplicate's candidates among them. */
    this.fields = errors.length && errors[0] && 'field' in errors[0] ? errors : null;
    /** Near-matches, where the server wants a person to decide. */
    this.candidates = errors[0]?.candidates ?? null;
  }
}

/**
 * The v1 envelope, unwrapped back into the plain shape every
 * screen already expects. A paginated list gets its own
 * `{rows, page, pageSize, total, pageCount}` object back exactly
 * as before -- the server only renamed those four fields into
 * `meta` for the trip, and this renames them back -- and anything
 * else is just `data`, since a non-list payload was never wrapped
 * in extra structure to begin with.
 */
function unwrapData(payload) {
  if (!payload || typeof payload !== 'object' || !('success' in payload)) return payload;
  const { data, meta } = payload;
  if (meta && typeof meta.currentPage === 'number') {
    const { currentPage, pageSize, totalRecords, totalPages, ...rest } = meta;
    return { rows: data, page: currentPage, pageSize, total: totalRecords, pageCount: totalPages, ...rest };
  }
  return data;
}

/** Only the parameters that have a value; blank filters are absent. */
function qs(params = {}) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '' || value === 'all') continue;
    search.set(key, String(value));
  }
  const s = search.toString();
  return s ? '?' + s : '';
}

/** A product's image, for an <img src> -- NOT the raw imageUrl a
 *  screen reads off the product object, because a Drive-sourced
 *  one is a signed, time-limited Google URL that eventually stops
 *  loading. This always asks the server, which redirects to a
 *  fresh one (or to whatever is on file, or 404s) instead of ever
 *  handing the browser a link that goes stale on its own. */
export function productImageUrl(id) {
  /* An <img src> can't send a custom header, so the key (when
     configured) rides along as a query parameter instead -- the
     one route erpFrontendAuth.mjs accepts that from. */
  return BASE + '/products/' + id + '/image' + (API_KEY ? qs({ key: API_KEY }) : '');
}

async function request(path, { method = 'GET', body, params } = {}) {
  let response;
  try {
    const headers = {};
    if (body) headers['Content-Type'] = 'application/json';
    if (API_KEY) headers['x-erp-api-key'] = API_KEY;
    response = await fetch(BASE + path + qs(params), {
      method,
      headers: Object.keys(headers).length ? headers : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (cause) {
    /* A failed fetch is almost always "the API is not running",
       and saying so beats "Failed to fetch" -- which sends people
       looking at their network. */
    const err = new ApiError(0, {
      code: 'API_UNREACHABLE',
      message: 'The ERP API is not responding at ' + BASE
        + '. Start it with: npm run api',
      errors: [],
    });
    err.cause = cause;
    throw err;
  }

  if (response.status === 204) return null;

  const payload = await response.json().catch(() => null);
  if (!response.ok) throw new ApiError(response.status, payload);
  return unwrapData(payload);
}

export const api = {
  health: () => request('/health'),

  products: {
    list: (params) => request('/products', { params }),
    filterOptions: () => request('/products/filter-options'),
    get: (id) => request('/products/' + id),
    stock: (id) => request('/products/' + id + '/stock'),
    create: (body) => request('/products', { method: 'POST', body }),
    update: (id, body) => request('/products/' + id, { method: 'PATCH', body }),
    setStatus: (id, status, reason) =>
      request('/products/' + id + '/status', { method: 'POST', body: { status, reason } }),
    archive: (id, reason) => request('/products/' + id + '/archive', { method: 'POST', body: { reason } }),
    restore: (id) => request('/products/' + id + '/restore', { method: 'POST' }),
  },

  /* Delete (to the Bin) and restore, for Product Master and
     Catalogue Structure, one item or everything at once. See
     server/routes/controlPanel.mjs for what "delete" actually
     does here -- never a real SQL DELETE. */
  controlPanel: {
    bin: () => request('/control-panel/bin'),
    deleteAllProducts: () => request('/control-panel/products/delete-all', { method: 'POST', body: { confirm: true } }),
    deleteProductPermanently: (id) => request('/control-panel/products/' + id + '/delete-permanently', { method: 'POST', body: { confirm: true } }),
    deleteAllProductsPermanently: () => request('/control-panel/products/delete-all-permanently', { method: 'POST', body: { confirm: true } }),
    deleteCollection: (id) => request('/control-panel/collections/' + id + '/delete', { method: 'POST', body: { confirm: true } }),
    restoreCollection: (id) => request('/control-panel/collections/' + id + '/restore', { method: 'POST' }),
    deleteCollectionPermanently: (id) => request('/control-panel/collections/' + id + '/delete-permanently', { method: 'POST', body: { confirm: true } }),
    deleteAllCollectionsPermanently: () => request('/control-panel/collections/delete-all-permanently', { method: 'POST', body: { confirm: true } }),
    deleteAllCollections: () => request('/control-panel/collections/delete-all', { method: 'POST', body: { confirm: true } }),
    wipeCatalogue: () => request('/control-panel/wipe-catalogue', { method: 'POST', body: { confirm: true } }),
    findReplaceFields: () => request('/control-panel/find-replace/fields'),
    findReplacePreview: (body) => request('/control-panel/find-replace/preview', { method: 'POST', body }),
    findReplaceApply: (body) => request('/control-panel/find-replace/apply', { method: 'POST', body }),
    productCodesPreview: (body) => request('/control-panel/product-codes/preview', { method: 'POST', body: body ?? {} }),
    productCodesApply: (body) => request('/control-panel/product-codes/apply', { method: 'POST', body: body ?? {} }),
  },

  brands: {
    list: (params) => request('/brands', { params }),
    get: (id) => request('/brands/' + id),
    similar: (name) => request('/brands/similar', { params: { name } }),
    create: (body) => request('/brands', { method: 'POST', body }),
    update: (id, body) => request('/brands/' + id, { method: 'PATCH', body }),
    activate: (id) => request('/brands/' + id + '/activate', { method: 'POST' }),
    deactivate: (id) => request('/brands/' + id + '/deactivate', { method: 'POST' }),
  },

  productHeads: {
    list: (params) => request('/product-heads', { params }),
    get: (id) => request('/product-heads/' + id),
    similar: (params) => request('/product-heads/similar', { params }),
    create: (body) => request('/product-heads', { method: 'POST', body }),
    update: (id, body) => request('/product-heads/' + id, { method: 'PATCH', body }),
  },

  /* Where a product is used — Floor, Wall, Bathroom, Staircase...
     a database-backed list, editable from Settings. */
  applicationCategories: {
    list: (params) => request('/application-categories', { params }),
    create: (body) => request('/application-categories', { method: 'POST', body }),
    update: (id, body) => request('/application-categories/' + id, { method: 'PATCH', body }),
    activate: (id) => request('/application-categories/' + id + '/activate', { method: 'POST' }),
    deactivate: (id) => request('/application-categories/' + id + '/deactivate', { method: 'POST' }),
    move: (id, direction) => request('/application-categories/' + id + '/move', { method: 'POST', body: { direction } }),
  },

  /* The bulk-update engine: Thickness, MRP, Selling, Size and
     Category, catalog-wide or for a hand-picked set of SKUs. */
  catalogBulk: {
    preview: (body) => request('/catalog-bulk/preview', { method: 'POST', body }),
    apply: (body) => request('/catalog-bulk/apply', { method: 'POST', body }),
  },

  /* Part 2 — outbound sync and external change requests. See
     server/services/integrationAdapter.mjs for the receiving CRM's
     contract. */
  integration: {
    status: () => request('/integration/status'),
    events: (params) => request('/integration/events', { params }),
    retryEvent: (id) => request('/integration/events/' + id + '/retry', { method: 'POST' }),
    processPending: () => request('/integration/events/process', { method: 'POST' }),
    runFullSync: () => request('/integration/sync/full', { method: 'POST', body: { confirm: true } }),
    runImageResync: () => request('/integration/sync/images', { method: 'POST', body: { confirm: true } }),
    resetSync: () => request('/integration/sync/reset', { method: 'POST', body: { confirm: true } }),
    changeRequests: {
      list: (params) => request('/integration/change-requests', { params }),
      get: (id) => request('/integration/change-requests/' + id),
      approve: (id, note) => request('/integration/change-requests/' + id + '/approve', { method: 'POST', body: { note } }),
      reject: (id, note) => request('/integration/change-requests/' + id + '/reject', { method: 'POST', body: { note } }),
    },
  },

  /* THE PRODUCT HIERARCHY STEP'S OWN LEVEL, between a Product Head
     and a variant/SKU: "Onery Elite Decore", with Matte and Glossy
     as two of its variants. */
  productLines: {
    list: (params) => request('/product-lines', { params }),
    get: (id) => request('/product-lines/' + id),
    similar: (params) => request('/product-lines/similar', { params }),
    create: (body) => request('/product-lines', { method: 'POST', body }),
    update: (id, body) => request('/product-lines/' + id, { method: 'PATCH', body }),
  },

  imports: {
    sources: () => request('/imports/sources'),
    /* Reads the configured spreadsheet live, server-side; nothing
       is uploaded from here. `tab`, if given, is the same x-sheet
       header /upload already sends for an Excel tab -- one name
       for "which tab" whichever source it comes from. */
    googleSheets: async (tab) => {
      const response = await fetch(BASE + '/imports/google-sheets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(tab ? { 'x-sheet': tab } : {}) },
        body: JSON.stringify({}),
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok) throw new ApiError(response.status, payload);
      return unwrapData(payload);
    },
    /* The file goes up as raw bytes with its name in a header.
       No multipart, so no boundary parsing and no extra library
       to keep patched. */
    upload: async (file, sheet) => {
      const response = await fetch(BASE + '/imports/upload', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'x-filename': file.name,
          ...(sheet ? { 'x-sheet': sheet } : {}),
        },
        body: file,
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok) throw new ApiError(response.status, payload);
      return unwrapData(payload);
    },
    inspect: async (file) => {
      const response = await fetch(BASE + '/imports/inspect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', 'x-filename': file.name },
        body: file,
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok) throw new ApiError(response.status, payload);
      return unwrapData(payload);
    },
    batches: (params) => request('/imports/batches', { params }),
    batch: (id) => request('/imports/batches/' + id),
    preview: (id, params) => request('/imports/batches/' + id + '/preview', { params }),
    confirm: (id, body) => request('/imports/batches/' + id + '/confirm', { method: 'POST', body: body ?? {} }),
    retry: (id) => request('/imports/batches/' + id + '/retry', { method: 'POST' }),
    errorReportUrl: (id) => BASE + '/imports/batches/' + id + '/errors.csv',
    casaCleanup: () => request('/imports/casa-cleanup', { method: 'POST', body: { confirm: true } }),
    seedDemoCleanup: () => request('/imports/seed-demo-cleanup', { method: 'POST', body: { confirm: true } }),
  },

  /* GOOGLE SHEETS + GOOGLE DRIVE.
     Discovery and preview are read-only against Google, nothing
     written. Only driveSync() writes (Brand, Collection,
     Product.imageUrl), through the same ImportBatch history as
     every Excel/Sheets import -- its result opens in the same
     BatchDetail modal. */
  google: {
    status: () => request('/google/status'),
    sheetTabs: () => request('/google/sheets/tabs'),
    driveHierarchy: () => request('/google/drive/hierarchy'),
    drivePreview: () => request('/google/drive/preview'),
    driveSync: () => request('/google/drive/sync', { method: 'POST' }),
  },

  /* THE SCHEDULED DRIVE + SHEETS IMPORT/RECONCILIATION SYSTEM.
     config/status are read-only; everything else runs the SAME
     combined pipeline the persistent scheduler itself runs on its
     own timer -- an "Import Now" from here and a scheduled tick
     differ only in triggerType. */
  importScheduler: {
    config: () => request('/import-scheduler/config'),
    updateConfig: (body) => request('/import-scheduler/config', { method: 'PATCH', body }),
    sourceStatus: () => request('/import-scheduler/source-status'),
    status: () => request('/import-scheduler/status'),
    preview: () => request('/import-scheduler/preview', { method: 'POST' }),
    run: () => request('/import-scheduler/run', { method: 'POST' }),
    fullReconciliation: () => request('/import-scheduler/full-reconciliation', { method: 'POST' }),
    executions: (params) => request('/import-scheduler/executions', { params }),
    execution: (id) => request('/import-scheduler/executions/' + id),
  },

  /* INVENTORY.
     Every write here is a POST that posts a movement. There is no
     PATCH and no DELETE on a stock figure, because there is no
     such thing: a balance is the sum of its ledger, and the only
     way to change it is to add a movement. A correction is an
     adjustment with a reason on it. */
  inventory: {
    list: (params) => request('/inventory', { params }),
    totals: () => request('/inventory/totals'),
    dashboard: () => request('/inventory/dashboard'),
    hierarchy: () => request('/inventory/hierarchy'),
    companyStock: (brandId) => request('/inventory/companies/' + brandId),
    collectionStock: (collectionId) => request('/inventory/collections/' + collectionId),
    productStock: (productLineId) => request('/inventory/products/' + productLineId),
    ledger: (params) => request('/inventory/ledger', { params }),
    reconciliation: () => request('/inventory/reconciliation'),

    opening: (body) => request('/inventory/opening', { method: 'POST', body }),
    inward: (body) => request('/inventory/inward', { method: 'POST', body }),
    outward: (body) => request('/inventory/outward', { method: 'POST', body }),
    adjust: (body) => request('/inventory/adjustments', { method: 'POST', body }),
    reserve: (body) => request('/inventory/reservations', { method: 'POST', body }),
    release: (body) => request('/inventory/reservations/release', { method: 'POST', body }),
    markDamaged: (body) => request('/inventory/damage', { method: 'POST', body }),
    recoverDamaged: (body) => request('/inventory/damage/recover', { method: 'POST', body }),
    /* Not a delete. The opposite movement, linked to the one it
       corrects, so the stock card shows both. */
    reverse: (entryId, remarks) =>
      request('/inventory/ledger/reverse', { method: 'POST', body: { entryId, remarks } }),
  },

  warehouses: {
    list: (params) => request('/warehouses', { params }),
    get: (id) => request('/warehouses/' + id),
    stock: (id, params) => request('/warehouses/' + id + '/stock', { params }),
    create: (body) => request('/warehouses', { method: 'POST', body }),
    update: (id, body) => request('/warehouses/' + id, { method: 'PATCH', body }),
    /* Activate and deactivate. There is deliberately no remove: a
       warehouse with stock history cannot be deleted without
       orphaning the entries that explain where the stock went. */
    setActive: (id, isActive, reason) =>
      request('/warehouses/' + id + '/active', { method: 'POST', body: { isActive, reason } }),

    transfers: (params) => request('/warehouses/transfers', { params }),
    transfer: (id) => request('/warehouses/transfers/' + id),
    createTransfer: (body) => request('/warehouses/transfers', { method: 'POST', body }),
    dispatch: (id) => request('/warehouses/transfers/' + id + '/dispatch', { method: 'POST' }),
    receive: (id, body) => request('/warehouses/transfers/' + id + '/receive', { method: 'POST', body }),
    cancelTransfer: (id, reason) =>
      request('/warehouses/transfers/' + id + '/cancel', { method: 'POST', body: { reason } }),
  },

  /* PURCHASE.
     Note which of these move stock and which do not. Creating or
     approving a purchase order moves nothing; recording a
     supplier invoice moves nothing. Only a goods receipt and a
     purchase return touch inventory, and they do it through the
     same stock service every other movement goes through. */
  suppliers: {
    list: (params) => request('/suppliers', { params }),
    options: () => request('/suppliers/options'),
    get: (id) => request('/suppliers/' + id),
    history: (id, params) => request('/suppliers/' + id + '/history', { params }),
    create: (body) => request('/suppliers', { method: 'POST', body }),
    update: (id, body) => request('/suppliers/' + id, { method: 'PATCH', body }),
    // No remove(). A supplier with history cannot be deleted
    // without orphaning it, and the API has no endpoint for it.
    setActive: (id, isActive, reason) =>
      request('/suppliers/' + id + '/active', { method: 'POST', body: { isActive, reason } }),
  },

  purchaseOrders: {
    list: (params) => request('/purchase-orders', { params }),
    get: (id) => request('/purchase-orders/' + id),
    create: (body) => request('/purchase-orders', { method: 'POST', body }),
    update: (id, body) => request('/purchase-orders/' + id, { method: 'PATCH', body }),
    submit: (id) => request('/purchase-orders/' + id + '/submit', { method: 'POST' }),
    approve: (id) => request('/purchase-orders/' + id + '/approve', { method: 'POST' }),
    returnToDraft: (id, reason) =>
      request('/purchase-orders/' + id + '/return-to-draft', { method: 'POST', body: { reason } }),
    cancel: (id, reason) =>
      request('/purchase-orders/' + id + '/cancel', { method: 'POST', body: { reason } }),
    close: (id, reason) =>
      request('/purchase-orders/' + id + '/close', { method: 'POST', body: { reason } }),
    receivable: (id) => request('/purchase-orders/' + id + '/receivable'),
  },

  goodsReceipts: {
    list: (params) => request('/goods-receipts', { params }),
    get: (id) => request('/goods-receipts/' + id),
    // THE ONE CALL IN THE PURCHASE MODULE THAT INCREASES STOCK.
    receive: (body) => request('/goods-receipts', { method: 'POST', body }),
    cancel: (id, reason) =>
      request('/goods-receipts/' + id + '/cancel', { method: 'POST', body: { reason } }),
  },

  purchaseReturns: {
    list: (params) => request('/purchase-returns', { params }),
    get: (id) => request('/purchase-returns/' + id),
    eligibility: (params) => request('/purchase-returns/eligibility', { params }),
    post: (body) => request('/purchase-returns', { method: 'POST', body }),
  },

  supplierInvoices: {
    list: (params) => request('/supplier-invoices', { params }),
    get: (id) => request('/supplier-invoices/' + id),
    create: (body) => request('/supplier-invoices', { method: 'POST', body }),
    setStatus: (id, status, note) =>
      request('/supplier-invoices/' + id + '/status', { method: 'POST', body: { status, note } }),
  },

  purchase: {
    dashboard: (params) => request('/dashboard', { params }),
    history: (params) => request('/history', { params }),
  },

  /* The combined, cross-module dashboard — see
     server/services/dashboard.service.mjs and
     server/services/dashboardOverview.service.mjs. */
  overview: {
    summary: (params) => request('/dashboard/summary', { params }),
    extras: () => request('/dashboard/overview'),
  },

  reference: {
    categories: () => request('/reference/categories'),
    productRules: () => request('/reference/product-rules'),
    warehouses: () => request('/reference/warehouses'),
  },

  /* SALES.
     Note which of these move stock and which do not, the same
     discipline as purchase: a quotation, a sales order, an
     approval and a sales invoice move nothing. Only a reservation
     (the RESERVED dimension, not physical stock), a delivery
     challan (OUTWARD) and a sales return (INWARD/DAMAGE) touch
     inventory, and all three go through the same stock service
     everything else in this ERP does. */
  customers: {
    list: (params) => request('/customers', { params }),
    options: () => request('/customers/options'),
    get: (id) => request('/customers/' + id),
    history: (id, params) => request('/customers/' + id + '/history', { params }),
    create: (body) => request('/customers', { method: 'POST', body }),
    update: (id, body) => request('/customers/' + id, { method: 'PATCH', body }),
    // No remove(). A customer with history cannot be deleted.
    setActive: (id, isActive, reason) =>
      request('/customers/' + id + '/active', { method: 'POST', body: { isActive, reason } }),
  },

  quotations: {
    list: (params) => request('/quotations', { params }),
    get: (id) => request('/quotations/' + id),
    create: (body) => request('/quotations', { method: 'POST', body }),
    update: (id, body) => request('/quotations/' + id, { method: 'PATCH', body }),
    send: (id) => request('/quotations/' + id + '/send', { method: 'POST' }),
    respond: (id, status) => request('/quotations/' + id + '/respond', { method: 'POST', body: { status } }),
    cancel: (id, reason) => request('/quotations/' + id + '/cancel', { method: 'POST', body: { reason } }),
    revise: (id, body) => request('/quotations/' + id + '/revise', { method: 'POST', body }),
    // THE ONE PATH FROM A QUOTE TO AN ORDER. Never automatic.
    convert: (id, warehouseId) =>
      request('/quotations/' + id + '/convert', { method: 'POST', body: { warehouseId: warehouseId || undefined } }),
  },

  salesOrders: {
    list: (params) => request('/sales-orders', { params }),
    get: (id) => request('/sales-orders/' + id),
    create: (body) => request('/sales-orders', { method: 'POST', body }),
    update: (id, body) => request('/sales-orders/' + id, { method: 'PATCH', body }),
    submit: (id) => request('/sales-orders/' + id + '/submit', { method: 'POST' }),
    approve: (id) => request('/sales-orders/' + id + '/approve', { method: 'POST' }),
    returnToDraft: (id, reason) =>
      request('/sales-orders/' + id + '/return-to-draft', { method: 'POST', body: { reason } }),
    cancel: (id, reason) => request('/sales-orders/' + id + '/cancel', { method: 'POST', body: { reason } }),
    close: (id, reason) => request('/sales-orders/' + id + '/close', { method: 'POST', body: { reason } }),

    // STOCK AVAILABILITY & RESERVATION. Reserving moves the
    // RESERVED dimension only -- physical stock is unchanged.
    availability: (id) => request('/sales-orders/' + id + '/availability'),
    reserve: (id, lines, clientKey) =>
      request('/sales-orders/' + id + '/reserve', { method: 'POST', body: { lines, clientKey } }),
    release: (id, lines, clientKey) =>
      request('/sales-orders/' + id + '/release', { method: 'POST', body: { lines, clientKey } }),

    dispatchable: (id) => request('/sales-orders/' + id + '/dispatchable'),
    invoiceable: (id) => request('/sales-orders/' + id + '/invoiceable'),
    returnable: (id) => request('/sales-orders/' + id + '/returnable'),
  },

  deliveryChallans: {
    list: (params) => request('/delivery-challans', { params }),
    get: (id) => request('/delivery-challans/' + id),
    // THE ONE CALL IN THE SALES MODULE THAT DECREASES STOCK.
    dispatch: (body) => request('/delivery-challans', { method: 'POST', body }),
  },

  salesInvoices: {
    list: (params) => request('/sales-invoices', { params }),
    get: (id) => request('/sales-invoices/' + id),
    create: (body) => request('/sales-invoices', { method: 'POST', body }),
    cancel: (id, reason) => request('/sales-invoices/' + id + '/cancel', { method: 'POST', body: { reason } }),
    balance: (id) => request('/sales-invoices/' + id + '/balance'),
  },

  salesReturns: {
    list: (params) => request('/sales-returns', { params }),
    get: (id) => request('/sales-returns/' + id),
    post: (body) => request('/sales-returns', { method: 'POST', body }),
  },

  customerPayments: {
    list: (params) => request('/customer-payments', { params }),
    record: (body) => request('/customer-payments', { method: 'POST', body }),
  },

  sales: {
    dashboard: (params) => request('/sales-dashboard', { params }),
    history: (params) => request('/sales-history', { params }),
  },
};
