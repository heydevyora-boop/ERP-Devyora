import { useState } from 'react';
import Modal from '../components/Modal.jsx';
import { Failed, FieldErrors } from '../components/ApiState.jsx';
import { api } from '../api/client.js';
import { useApi } from '../api/useApi.js';
import { day, qty } from '../lib/format.js';

/* ============================================================
   CONTROL PANEL
   ============================================================
   One screen to delete Product Master and Catalogue Structure
   data -- a single item, or all of it at once -- and the Bin that
   lands in. "Delete" here never runs a real SQL DELETE: it
   archives, the same supported answer Product Master's own
   archive/restore already uses. An archived row disappears from
   Product Master, Catalogue Structure and from every future push
   to the external CRM, but stays in THIS database and can be
   restored from the Bin tab below.
   ============================================================ */

const TABS = {
  products: 'Product Master',
  catalogs: 'Catalogue Structure',
  bin: 'Bin',
};

export default function ControlPanel() {
  const [tab, setTab] = useState('products');

  return (
    <>
      <div className="page-intro">
        <div>
          <p>
            Delete Product Master or Catalogue Structure data — one item, or
            everything at once. Nothing here is ever really deleted: it moves
            to the <strong>Bin</strong> tab, stays out of every default list
            and out of any future push to the external website, and can be
            restored from there.
          </p>
        </div>
      </div>

      <div className="viewbar">
        {Object.entries(TABS).map(([k, label]) => (
          <button key={k} className={'viewtab' + (tab === k ? ' is-on' : '')} onClick={() => setTab(k)}>
            {label}
          </button>
        ))}
      </div>

      {tab === 'products' && <ProductMasterPanel />}
      {tab === 'catalogs' && <CataloguePanel />}
      {tab === 'bin' && <BinPanel />}
    </>
  );
}

/* ── product master ─────────────────────────────────────────── */

function ProductMasterPanel() {
  const [search, setSearch] = useState('');
  const list = useApi(() => api.products.list({ search: search || undefined, pageSize: 50 }), [search]);
  const [confirmAll, setConfirmAll] = useState(false);
  const [allBusy, setAllBusy] = useState(false);
  const [allResult, setAllResult] = useState(null);
  const [allError, setAllError] = useState(null);
  const [rowBusyId, setRowBusyId] = useState(null);
  const [rowError, setRowError] = useState(null);

  const deleteAll = async () => {
    setAllBusy(true); setAllError(null);
    try {
      setAllResult(await api.controlPanel.deleteAllProducts());
      setConfirmAll(false);
      await list.reload();
    } catch (err) { setAllError(err); }
    finally { setAllBusy(false); }
  };

  const deleteOne = async (id) => {
    setRowBusyId(id); setRowError(null);
    try {
      await api.products.archive(id);
      await list.reload();
    } catch (err) { setRowError(err); }
    finally { setRowBusyId(null); }
  };

  if (list.error && !list.data) return <Failed error={list.error} onRetry={list.reload} />;
  const rows = list.data?.rows ?? [];

  return (
    <>
      <section className="panel" style={{ marginBottom: 16 }}>
        <div className="panel-head">
          <div>
            <h2>Delete all Product Master data</h2>
            <p>Moves every product currently in Product Master to the Bin. Safe to run more than once — already-binned products are left alone.</p>
          </div>
          <button className="btn btn-danger" disabled={allBusy} onClick={() => setConfirmAll(true)}>
            {allBusy ? 'Deleting…' : 'Delete all products'}
          </button>
        </div>
        {allError && <div className="panel-body"><FieldErrors error={allError} /></div>}
        {allResult && (
          <div className="panel-body">
            <p>
              <strong>{allResult.productsFound}</strong> product(s) found.{' '}
              <strong>{allResult.productsArchived}</strong> moved to the Bin.
            </p>
          </div>
        )}
      </section>

      <Modal
        open={confirmAll}
        onClose={() => setConfirmAll(false)}
        title="Delete all Product Master data?"
        subtitle="Every product moves to the Bin. Nothing is really deleted."
        footer={(
          <>
            <button className="btn" onClick={() => setConfirmAll(false)}>Cancel</button>
            <button className="btn btn-danger" disabled={allBusy} onClick={deleteAll}>Yes, delete all</button>
          </>
        )}
      >
        <p>Every product in Product Master moves to the Bin — hidden from Product Master, Catalogue Structure and any future push to the website, with its history kept intact. Restore any of them later from the Bin tab.</p>
      </Modal>

      <section className="panel">
        <div className="panel-head">
          <div>
            <h2>Delete a single product</h2>
            <p>{list.data?.total ?? 0} product(s).</p>
          </div>
          <input className="input toolbar-search" type="search" value={search} placeholder="Search SKU, name, brand…" onChange={(e) => setSearch(e.target.value)} />
        </div>
        {rowError && <div className="panel-body"><FieldErrors error={rowError} /></div>}
        <div className="panel-body table-scroll">
          <table className="table">
            <thead><tr><th>SKU</th><th>Name</th><th>Brand</th><th>Collection</th><th /></tr></thead>
            <tbody>
              {rows.map((p) => (
                <tr key={p.id}>
                  <td><span className="sku">{p.sku}</span></td>
                  <td>{p.name}</td>
                  <td>{p.brand?.name ?? '—'}</td>
                  <td>{p.productHead?.name ?? '—'}</td>
                  <td className="right">
                    <button className="btn btn-sm btn-danger" disabled={rowBusyId === p.id} onClick={() => deleteOne(p.id)}>
                      {rowBusyId === p.id ? 'Deleting…' : 'Delete'}
                    </button>
                  </td>
                </tr>
              ))}
              {rows.length === 0 && !list.loading && <tr><td colSpan={5} className="muted">No products match.</td></tr>}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}

/* ── catalogue structure ─────────────────────────────────────── */

function CataloguePanel() {
  const [search, setSearch] = useState('');
  const list = useApi(() => api.productHeads.list({ search: search || undefined, pageSize: 200 }), [search]);
  const [confirmAll, setConfirmAll] = useState(false);
  const [allBusy, setAllBusy] = useState(false);
  const [allResult, setAllResult] = useState(null);
  const [allError, setAllError] = useState(null);
  const [rowBusyId, setRowBusyId] = useState(null);
  const [rowError, setRowError] = useState(null);

  const deleteAll = async () => {
    setAllBusy(true); setAllError(null);
    try {
      setAllResult(await api.controlPanel.deleteAllCollections());
      setConfirmAll(false);
      await list.reload();
    } catch (err) { setAllError(err); }
    finally { setAllBusy(false); }
  };

  const deleteOne = async (id) => {
    setRowBusyId(id); setRowError(null);
    try {
      await api.controlPanel.deleteCollection(id);
      await list.reload();
    } catch (err) { setRowError(err); }
    finally { setRowBusyId(null); }
  };

  if (list.error && !list.data) return <Failed error={list.error} onRetry={list.reload} />;
  const rows = list.data?.rows ?? [];

  return (
    <>
      <section className="panel" style={{ marginBottom: 16 }}>
        <div className="panel-head">
          <div>
            <h2>Delete all Catalogue Structure data</h2>
            <p>Moves every catalog, and every product in it, to the Bin. Safe to run more than once — already-binned catalogs are left alone.</p>
          </div>
          <button className="btn btn-danger" disabled={allBusy} onClick={() => setConfirmAll(true)}>
            {allBusy ? 'Deleting…' : 'Delete all catalogs'}
          </button>
        </div>
        {allError && <div className="panel-body"><FieldErrors error={allError} /></div>}
        {allResult && (
          <div className="panel-body">
            <p>
              <strong>{allResult.catalogsFound}</strong> catalog(s) found.{' '}
              <strong>{allResult.catalogsArchived}</strong> moved to the Bin, along with{' '}
              <strong>{allResult.productsArchived}</strong> product(s) under them.
            </p>
          </div>
        )}
      </section>

      <Modal
        open={confirmAll}
        onClose={() => setConfirmAll(false)}
        title="Delete all Catalogue Structure data?"
        subtitle="Every catalog, and every product under it, moves to the Bin. Nothing is really deleted."
        footer={(
          <>
            <button className="btn" onClick={() => setConfirmAll(false)}>Cancel</button>
            <button className="btn btn-danger" disabled={allBusy} onClick={deleteAll}>Yes, delete all</button>
          </>
        )}
      >
        <p>Every catalog moves to the Bin along with its own products — hidden from Catalogue Structure, Product Master and any future push to the website, with history kept intact. Restore any of them later from the Bin tab.</p>
      </Modal>

      <section className="panel">
        <div className="panel-head">
          <div>
            <h2>Delete a single catalog</h2>
            <p>{rows.length} catalog(s).</p>
          </div>
          <input className="input toolbar-search" type="search" value={search} placeholder="Search catalogs…" onChange={(e) => setSearch(e.target.value)} />
        </div>
        {rowError && <div className="panel-body"><FieldErrors error={rowError} /></div>}
        <div className="panel-body table-scroll">
          <table className="table">
            <thead><tr><th>Catalog</th><th>Brand</th><th className="right">Products</th><th /></tr></thead>
            <tbody>
              {rows.map((c) => (
                <tr key={c.id}>
                  <td>{c.displayName ?? c.name}</td>
                  <td>{c.brand?.name ?? '—'}</td>
                  <td className="right num">{c.variantCount}</td>
                  <td className="right">
                    <button className="btn btn-sm btn-danger" disabled={rowBusyId === c.id} onClick={() => deleteOne(c.id)}>
                      {rowBusyId === c.id ? 'Deleting…' : 'Delete'}
                    </button>
                  </td>
                </tr>
              ))}
              {rows.length === 0 && !list.loading && <tr><td colSpan={4} className="muted">No catalogs match.</td></tr>}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}

/* ── bin ──────────────────────────────────────────────────────── */

function BinPanel() {
  const bin = useApi(() => api.controlPanel.bin(), []);
  const [busyId, setBusyId] = useState(null);
  const [error, setError] = useState(null);
  const [confirmForever, setConfirmForever] = useState(null); // { kind: 'product'|'collection', id, label }
  const [confirmAllForever, setConfirmAllForever] = useState(null); // 'product' | 'collection'
  const [allBusy, setAllBusy] = useState(false);
  const [allResult, setAllResult] = useState(null); // { kind, attempted, deleted, blocked }
  const [confirmWipe, setConfirmWipe] = useState(false);
  const [wipeResult, setWipeResult] = useState(null);

  const restoreProduct = async (id) => {
    setBusyId(id); setError(null);
    try { await api.products.restore(id); await bin.reload(); }
    catch (err) { setError(err); }
    finally { setBusyId(null); }
  };

  const restoreCollection = async (id) => {
    setBusyId(id); setError(null);
    try { await api.controlPanel.restoreCollection(id); await bin.reload(); }
    catch (err) { setError(err); }
    finally { setBusyId(null); }
  };

  const deleteForever = async () => {
    const { kind, id } = confirmForever;
    setBusyId(id); setError(null);
    try {
      if (kind === 'product') await api.controlPanel.deleteProductPermanently(id);
      else await api.controlPanel.deleteCollectionPermanently(id);
      setConfirmForever(null);
      await bin.reload();
    } catch (err) { setError(err); }
    finally { setBusyId(null); }
  };

  const deleteAllForever = async () => {
    const kind = confirmAllForever;
    setAllBusy(true); setError(null);
    try {
      const result = kind === 'product'
        ? await api.controlPanel.deleteAllProductsPermanently()
        : await api.controlPanel.deleteAllCollectionsPermanently();
      setAllResult({ kind, ...result });
      setConfirmAllForever(null);
      await bin.reload();
    } catch (err) { setError(err); }
    finally { setAllBusy(false); }
  };

  const wipeCatalogue = async () => {
    setAllBusy(true); setError(null);
    try {
      const result = await api.controlPanel.wipeCatalogue();
      setWipeResult(result);
      setConfirmWipe(false);
      await bin.reload();
    } catch (err) { setError(err); }
    finally { setAllBusy(false); }
  };

  if (bin.error && !bin.data) return <Failed error={bin.error} onRetry={bin.reload} />;
  const products = bin.data?.products ?? [];
  const collections = bin.data?.collections ?? [];

  return (
    <>
      {error && <div style={{ marginBottom: 16 }}><FieldErrors error={error} /></div>}

      <section className="panel" style={{ marginBottom: 16 }}>
        <div className="panel-head">
          <div>
            <h2>Empty the catalogue</h2>
            <p>
              Removes every product, product line, catalog and brand — whether it is in the Bin or still
              active — leaving the catalogue as empty as a new install, ready to import from the sheet and
              Drive again. Categories, warehouses, suppliers, customers and users are not catalogue and are
              left alone.
            </p>
          </div>
          <button className="btn btn-danger" disabled={allBusy} onClick={() => setConfirmWipe(true)}>
            {allBusy && confirmWipe ? 'Emptying…' : 'Empty the catalogue'}
          </button>
        </div>
        {wipeResult && (
          <div className="panel-body">
            <p className="tiny">
              Deleted {qty(wipeResult.products.deleted)} product(s), {qty(wipeResult.productLines)} product line(s),{' '}
              {qty(wipeResult.catalogs.deleted)} catalog(s) and {qty(wipeResult.brands)} brand(s).
            </p>
            {(wipeResult.kept.products > 0 || wipeResult.kept.brands > 0) && (
              <p className="tiny muted">
                Kept: {qty(wipeResult.kept.products)} product(s), {qty(wipeResult.kept.productLines)} product line(s),{' '}
                {qty(wipeResult.kept.catalogs)} catalog(s) and {qty(wipeResult.kept.brands)} brand(s) — these carry real
                stock or sales history the database will not orphan, or still hold something that does.
              </p>
            )}
          </div>
        )}
      </section>

      <section className="panel" style={{ marginBottom: 16 }}>
        <div className="panel-head">
          <div>
            <h2>Deleted catalogs</h2>
            <p>{collections.length} catalog(s) in the Bin. Stays here, out of Catalogue Structure and out of any CRM push, until restored or permanently deleted.</p>
          </div>
          <button className="btn btn-danger" disabled={allBusy || collections.length === 0} onClick={() => setConfirmAllForever('collection')}>
            {allBusy && confirmAllForever === 'collection' ? 'Deleting…' : 'Delete all permanently'}
          </button>
        </div>
        {allResult?.kind === 'collection' && <BulkDeleteResult result={allResult} label="catalog(s)" />}
        <div className="panel-body table-scroll">
          <table className="table">
            <thead><tr><th>Catalog</th><th>Brand</th><th>Deleted</th><th /></tr></thead>
            <tbody>
              {collections.map((c) => (
                <tr key={c.id}>
                  <td>{c.displayName ?? c.name}</td>
                  <td>{c.brand?.name ?? '—'}</td>
                  <td>{day(c.archivedAt)}</td>
                  <td className="right" style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                    <button className="btn btn-sm" disabled={busyId === c.id} onClick={() => restoreCollection(c.id)}>
                      {busyId === c.id ? 'Restoring…' : 'Restore'}
                    </button>
                    <button className="btn btn-sm btn-danger" disabled={busyId === c.id} onClick={() => setConfirmForever({ kind: 'collection', id: c.id, label: c.displayName ?? c.name })}>
                      Delete permanently
                    </button>
                  </td>
                </tr>
              ))}
              {collections.length === 0 && !bin.loading && <tr><td colSpan={4} className="muted">The Bin is empty.</td></tr>}
            </tbody>
          </table>
        </div>
      </section>

      <section className="panel">
        <div className="panel-head">
          <div>
            <h2>Deleted products</h2>
            <p>{products.length} product(s) in the Bin. Stays here, out of Product Master and out of any CRM push, until restored or permanently deleted.</p>
          </div>
          <button className="btn btn-danger" disabled={allBusy || products.length === 0} onClick={() => setConfirmAllForever('product')}>
            {allBusy && confirmAllForever === 'product' ? 'Deleting…' : 'Delete all permanently'}
          </button>
        </div>
        {allResult?.kind === 'product' && <BulkDeleteResult result={allResult} label="product(s)" />}
        <div className="panel-body table-scroll">
          <table className="table">
            <thead><tr><th>SKU</th><th>Name</th><th>Deleted</th><th /></tr></thead>
            <tbody>
              {products.map((p) => (
                <tr key={p.id}>
                  <td><span className="sku">{p.sku}</span></td>
                  <td>{p.name}</td>
                  <td>{day(p.archivedAt)}</td>
                  <td className="right" style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                    <button className="btn btn-sm" disabled={busyId === p.id} onClick={() => restoreProduct(p.id)}>
                      {busyId === p.id ? 'Restoring…' : 'Restore'}
                    </button>
                    <button className="btn btn-sm btn-danger" disabled={busyId === p.id} onClick={() => setConfirmForever({ kind: 'product', id: p.id, label: p.sku })}>
                      Delete permanently
                    </button>
                  </td>
                </tr>
              ))}
              {products.length === 0 && !bin.loading && <tr><td colSpan={4} className="muted">The Bin is empty.</td></tr>}
            </tbody>
          </table>
        </div>
      </section>

      <Modal
        open={Boolean(confirmForever)}
        onClose={() => setConfirmForever(null)}
        title={'Permanently delete ' + (confirmForever?.label ?? '') + '?'}
        subtitle="This cannot be undone — it is not covered by the Bin."
        footer={(
          <>
            <button className="btn" onClick={() => setConfirmForever(null)}>Cancel</button>
            <button className="btn btn-danger" disabled={Boolean(busyId)} onClick={deleteForever}>Yes, delete forever</button>
          </>
        )}
      >
        <p>This removes the row from the database for good. The database still refuses if anything (stock movements, order history, a website sync record, or — for a catalog — its own products) still points to it; that refusal is shown as an error here, and nothing is deleted.</p>
      </Modal>

      <Modal
        open={confirmWipe}
        onClose={() => setConfirmWipe(false)}
        title="Empty the whole catalogue?"
        subtitle="This cannot be undone — it is not covered by the Bin."
        footer={(
          <>
            <button className="btn" onClick={() => setConfirmWipe(false)}>Cancel</button>
            <button className="btn btn-danger" disabled={allBusy} onClick={wipeCatalogue}>Yes, empty the catalogue</button>
          </>
        )}
      >
        <p>
          Every product, product line, catalog and brand is removed from the database for good — the ones in the
          Bin and the ones still active, the sample brands a new install comes with included. Product Master and
          Catalogue Structure are left completely empty.
        </p>
        <p>
          Anything carrying real stock or sales history is refused by the database and survives, along with
          whatever still points at it; what is left is named afterwards. Categories, warehouses, suppliers,
          customers and users are not touched.
        </p>
      </Modal>

      <Modal
        open={Boolean(confirmAllForever)}
        onClose={() => setConfirmAllForever(null)}
        title={'Permanently delete every ' + (confirmAllForever === 'product' ? 'product' : 'catalog') + ' in the Bin?'}
        subtitle="This cannot be undone — it is not covered by the Bin."
        footer={(
          <>
            <button className="btn" onClick={() => setConfirmAllForever(null)}>Cancel</button>
            <button className="btn btn-danger" disabled={allBusy} onClick={deleteAllForever}>Yes, delete everything forever</button>
          </>
        )}
      >
        <p>
          Every {confirmAllForever === 'product' ? 'product' : 'catalog'} currently in the Bin is removed from the
          database for good{confirmAllForever === 'collection' ? ', along with its own products still in the Bin' : ''}.
          Each one is attempted on its own: the database still refuses any that stock movements, order history, a
          website sync record{confirmAllForever === 'collection' ? ', or a product that is not itself in the Bin' : ''}{' '}
          still points to — those stay safely in the Bin instead, named afterwards.
        </p>
      </Modal>
    </>
  );
}

function BulkDeleteResult({ result, label }) {
  return (
    <div className="panel-body">
      <p>
        <strong>{result.attempted}</strong> {label} in the Bin.{' '}
        <strong>{result.deleted}</strong> permanently deleted.
        {result.blocked.length > 0 && <> <strong>{result.blocked.length}</strong> could not be — still in the Bin.</>}
      </p>
      {result.blocked.length > 0 && (
        <ul className="tiny muted" style={{ marginTop: 8 }}>
          {result.blocked.map((b) => <li key={b.id}>{b.label}: {b.reason}</li>)}
        </ul>
      )}
    </div>
  );
}
