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
  const brands = useApi(() => api.brands.list({ pageSize: 500 }), []);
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
      <ProductCodePanel onApplied={list.reload} />

      <FindReplacePanel onApplied={list.reload} />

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
            <h2>Edit or delete a single product</h2>
            <p>{list.data?.total ?? 0} product(s). Every column here can be corrected except the image, which the Drive sync owns.</p>
          </div>
          <input className="input toolbar-search" type="search" value={search} placeholder="Search SKU, name, brand…" onChange={(e) => setSearch(e.target.value)} />
        </div>
        {rowError && <div className="panel-body"><FieldErrors error={rowError} /></div>}
        <div className="panel-body table-scroll">
          <table className="table">
            <thead>
              <tr><th>SKU</th><th>Name</th><th>Brand</th><th>Finish</th><th>Size</th><th>Colour</th><th /></tr>
            </thead>
            <tbody>
              {rows.map((p) => (
                <ProductRow
                  key={p.id}
                  product={p}
                  brands={Array.isArray(brands.data) ? brands.data : (brands.data?.rows ?? [])}
                  busy={rowBusyId === p.id}
                  onDelete={() => deleteOne(p.id)}
                  onSaved={async () => { await list.reload(); }}
                  onError={setRowError}
                />
              ))}
              {rows.length === 0 && !list.loading && <tr><td colSpan={7} className="muted">No products match.</td></tr>}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}

/* ── catalogue structure ─────────────────────────────────────── */

/** One product's row, readable until someone clicks Edit.
 *
 *  Name, brand, finish, size and colour go through the ordinary
 *  product update route, the same one Product Master itself uses.
 *
 *  THE SKU DOES NOT. product.service.mjs refuses a SKU change on
 *  that route outright, because stock movements and order lines
 *  quote the code, and relaxing that for a Control Panel screen
 *  would mean two different answers to the same question. So a
 *  SKU edit is sent through find-and-replace instead, matching
 *  this one product exactly -- which already asks whether
 *  anything real cites the code, corrects it when nothing does,
 *  and says what stopped it when something does. One rule, one
 *  implementation, whichever box it was typed in. */
function ProductRow({ product, brands, busy, onDelete, onSaved, onError }) {
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [draft, setDraft] = useState(null);

  const start = () => {
    setDraft({
      sku: product.sku ?? '',
      name: product.name ?? '',
      brandId: product.brand?.id ?? product.brandId ?? '',
      finish: product.finish ?? '',
      size: product.size ?? '',
      colour: product.colour ?? '',
    });
    setEditing(true);
  };

  const set = (key) => (e) => setDraft((d) => ({ ...d, [key]: e.target.value }));

  const save = async () => {
    setSaving(true); onError(null);
    try {
      const patch = {};
      if (draft.name !== product.name) patch.name = draft.name;
      if (draft.size !== product.size) patch.size = draft.size;
      if (draft.finish !== (product.finish ?? '')) patch.finish = draft.finish || null;
      if (draft.colour !== (product.colour ?? '')) patch.colour = draft.colour || null;
      if (draft.brandId && draft.brandId !== (product.brand?.id ?? product.brandId)) patch.brandId = draft.brandId;
      if (Object.keys(patch).length > 0) await api.products.update(product.id, patch);

      if (draft.sku !== product.sku) {
        const result = await api.controlPanel.findReplaceApply({
          field: 'sku', find: product.sku, replace: draft.sku, mode: 'exact', productIds: [product.id],
        });
        if (result.updated === 0) {
          throw new Error(result.blocked?.[0]?.reason ?? 'That SKU could not be changed.');
        }
      }
      setEditing(false);
      await onSaved();
    } catch (err) { onError(err); }
    finally { setSaving(false); }
  };

  if (!editing) {
    return (
      <tr>
        <td><span className="sku">{product.sku}</span></td>
        <td>{product.name}</td>
        <td>{product.brand?.name ?? '—'}</td>
        <td>{product.finish ?? '—'}</td>
        <td>{product.size ?? '—'}</td>
        <td>{product.colour ?? '—'}</td>
        <td className="right" style={{ whiteSpace: 'nowrap' }}>
          <button className="btn btn-sm" onClick={start}>Edit</button>{' '}
          <button className="btn btn-sm btn-danger" disabled={busy} onClick={onDelete}>
            {busy ? 'Deleting…' : 'Delete'}
          </button>
        </td>
      </tr>
    );
  }

  return (
    <tr>
      <td><input className="input" style={{ width: 150 }} value={draft.sku} onChange={set('sku')} /></td>
      <td><input className="input" value={draft.name} onChange={set('name')} /></td>
      <td>
        <select className="input" value={draft.brandId} onChange={set('brandId')}>
          {brands.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
        </select>
      </td>
      <td><input className="input" style={{ width: 110 }} value={draft.finish} onChange={set('finish')} /></td>
      <td><input className="input" style={{ width: 130 }} value={draft.size} onChange={set('size')} /></td>
      <td><input className="input" style={{ width: 110 }} value={draft.colour} onChange={set('colour')} /></td>
      <td className="right" style={{ whiteSpace: 'nowrap' }}>
        <button className="btn btn-sm" disabled={saving} onClick={save}>{saving ? 'Saving…' : 'Save'}</button>{' '}
        <button className="btn btn-sm" disabled={saving} onClick={() => setEditing(false)}>Cancel</button>
      </td>
    </tr>
  );
}

/* ------------------------------------------------------------
   FIND AND REPLACE, ACROSS PRODUCT MASTER
   ------------------------------------------------------------
   One correction applied everywhere it is wrong, instead of
   opening four hundred products one at a time. Nothing is ever
   written until Preview has shown what would change and the
   person has agreed to it, so a mistyped search costs a look,
   not a catalogue.

   Image is not a field here on purpose, and neither is Category:
   a picture is not text to search-and-replace, and a category is
   picked from a list rather than spelled. */
function FindReplacePanel({ onApplied }) {
  const fields = useApi(() => api.controlPanel.findReplaceFields(), []);
  const [field, setField] = useState('name');
  const [find, setFind] = useState('');
  const [replace, setReplace] = useState('');
  const [mode, setMode] = useState('contains');
  const [preview, setPreview] = useState(null);
  const [applied, setApplied] = useState(null);
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState(null);

  /* Any change to the search invalidates what is on screen --
     an Apply button must never act on a preview of something
     else. */
  const edit = (set) => (value) => { set(value); setPreview(null); setApplied(null); setError(null); };

  const run = async (what) => {
    setBusy(what); setError(null);
    try {
      const body = { field, find, replace, mode };
      if (what === 'preview') { setPreview(await api.controlPanel.findReplacePreview(body)); setApplied(null); }
      else {
        setApplied(await api.controlPanel.findReplaceApply(body));
        setPreview(null);
        await onApplied?.();
      }
    } catch (err) { setError(err); if (what === 'preview') setPreview(null); }
    finally { setBusy(null); }
  };

  const isBrand = field === 'brand';

  return (
    <section className="panel" style={{ marginBottom: 16 }}>
      <div className="panel-head">
        <div>
          <h2>Find and replace</h2>
          <p>
            Correct the same mistake on every product at once — a brand typed three ways, a
            misspelled finish, a size written two different ways. Preview first; nothing is
            written until you apply. Products in the Bin are never touched.
          </p>
        </div>
      </div>

      <div className="panel-body">
        <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'flex-end' }}>
          <label style={{ display: 'grid', gap: 4 }}>
            <span className="muted">Column</span>
            <select className="input" value={field} onChange={(e) => edit(setField)(e.target.value)}>
              {(fields.data?.fields ?? [{ field: 'name', label: 'Product name' }]).map((f) => (
                <option key={f.field} value={f.field}>{f.label}</option>
              ))}
            </select>
          </label>

          <label style={{ display: 'grid', gap: 4, flex: '1 1 200px' }}>
            <span className="muted">Find</span>
            <input
              className="input" value={find} placeholder="e.g. Seron"
              onChange={(e) => edit(setFind)(e.target.value)}
            />
          </label>

          <label style={{ display: 'grid', gap: 4, flex: '1 1 200px' }}>
            <span className="muted">Replace with</span>
            <input
              className="input" value={replace} placeholder="e.g. SERON"
              onChange={(e) => edit(setReplace)(e.target.value)}
            />
          </label>

          <label style={{ display: 'grid', gap: 4 }}>
            <span className="muted">Match</span>
            <select className="input" value={mode} onChange={(e) => edit(setMode)(e.target.value)}>
              <option value="contains">Anywhere in the value</option>
              <option value="exact">The whole value</option>
            </select>
          </label>

          <button className="btn" disabled={busy !== null || find.trim() === ''} onClick={() => run('preview')}>
            {busy === 'preview' ? 'Checking…' : 'Preview'}
          </button>
        </div>

        <p className="muted" style={{ marginTop: 8 }}>
          Case is ignored when matching — searching <code>seron</code> finds <code>Seron</code> and{' '}
          <code>SERON</code> too.
          {isBrand && ' A brand is a record of its own: if nothing else answers to the new name it is renamed and every product under it follows; if another brand already has that name, these products move to it.'}
        </p>

        {error && <FieldErrors error={error} />}

        {applied && (
          <div className="panel-body" style={{ paddingLeft: 0, paddingRight: 0 }}>
            <p><strong>Applied.</strong> {applied.summary}</p>
            {applied.blocked.length > 0 && <BlockedList blocked={applied.blocked} />}
          </div>
        )}

        {preview && (
          <div style={{ marginTop: 12 }}>
            {preview.matched === 0 ? (
              <p>
                Nothing matched <strong>{preview.find}</strong> in {preview.label}.
                {preview.blocked.length > 0 && ' See below for why.'}
              </p>
            ) : (
              <>
                <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
                  <p style={{ margin: 0 }}>
                    <strong>{preview.matched}</strong> {isBrand ? 'brand(s)' : 'product(s)'} would change
                    {isBrand && <> — <strong>{preview.productsAffected}</strong> product(s) affected</>}.
                  </p>
                  <button className="btn btn-danger" disabled={busy !== null} onClick={() => run('apply')}>
                    {busy === 'apply' ? 'Applying…' : 'Apply ' + preview.matched + ' change(s)'}
                  </button>
                </div>

                <table className="table" style={{ marginTop: 12 }}>
                  <thead>
                    <tr>
                      {!isBrand && <th>SKU</th>}
                      <th>Now</th>
                      <th>Becomes</th>
                      {isBrand && <th>Products</th>}
                      {isBrand && <th>What happens</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {preview.changes.map((c) => (
                      <tr key={c.id}>
                        {!isBrand && <td><code>{c.sku}</code></td>}
                        <td>{c.before}</td>
                        <td><strong>{c.after}</strong></td>
                        {isBrand && <td>{qty(c.products)}</td>}
                        {isBrand && (
                          <td>{c.action === 'MERGE' ? 'Moves into the existing brand of that name' : 'Renamed'}</td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
                {preview.truncated && (
                  <p className="muted">Showing the first {preview.changes.length}. All {preview.matched} will be changed.</p>
                )}
              </>
            )}
            {preview.blocked.length > 0 && <BlockedList blocked={preview.blocked} />}
          </div>
        )}
      </div>
    </section>
  );
}

/** Rows the replace cannot touch, each with the reason. These are
 *  reported rather than attempted: a SKU is unique, so a change
 *  that would collide is refused up front instead of failing
 *  partway through. */
/* REBUILDING PRODUCT CODES to the approved format.

   Preview first, always. The summary is deliberately four numbers
   rather than one: "1,482 products" says nothing useful, while
   "290 would change, 1,100 already correct, 80 held for review"
   tells a person whether to press the button and what to expect
   afterwards. */
function ProductCodePanel({ onApplied }) {
  const [preview, setPreview] = useState(null);
  const [applied, setApplied] = useState(null);
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState(null);

  async function run(which) {
    setBusy(which);
    setError(null);
    try {
      if (which === 'preview') {
        setApplied(null);
        setPreview(await api.controlPanel.productCodesPreview());
      } else {
        const result = await api.controlPanel.productCodesApply();
        setApplied(result);
        setPreview(null);
        onApplied?.();
      }
    } catch (err) {
      setError(err);
    } finally {
      setBusy(null);
    }
  }

  const shown = applied ?? preview;

  return (
    <section className="panel" style={{ marginBottom: 16 }}>
      <div className="panel-head">
        <div>
          <h2>Product codes</h2>
          <p className="muted">
            Rebuild every SKU to <code>BRAND-PRODUCT-COLLECTION-SIZE-FINISH-COLOUR</code> —
            for example <code>SE-ORA-UN-1200X1800-MAT-CRE</code>. A detail the product
            does not have is left out rather than guessed.
          </p>
        </div>
        <button className="btn" disabled={busy !== null} onClick={() => run('preview')}>
          {busy === 'preview' ? 'Checking…' : 'Check what would change'}
        </button>
      </div>

      {error && <FieldErrors error={error} />}

      {shown && (
        <div className="panel-body">
          <div style={{ display: 'flex', gap: 20, flexWrap: 'wrap', marginBottom: 12 }}>
            <div>
              <span className="kpi-label">Would change</span>
              <strong className="num">{applied ? shown.updated : shown.changing}</strong>
            </div>
            <div>
              <span className="kpi-label">Already correct</span>
              <strong className="num">{shown.alreadyCorrect}</strong>
            </div>
            <div title="A stock movement, order line or invoice already quotes the current code, so it cannot be changed.">
              <span className="kpi-label">Quoted by history</span>
              <strong className="num">{shown.quotedByHistory}</strong>
            </div>
            <div title="These details produce a code another product already has. Two products cannot share a code, so a person decides.">
              <span className="kpi-label">Need a decision</span>
              <strong className="num">{shown.collisions}</strong>
            </div>
            <div title="A code was still generated, without a colour segment. Nothing was invented.">
              <span className="kpi-label">No colour yet</span>
              <strong className="num">{shown.missingColour}</strong>
            </div>
          </div>

          {applied && (
            <p>
              <strong>Done.</strong> {applied.updated} product code(s) rebuilt.
            </p>
          )}

          {!applied && shown.changing > 0 && (
            <button className="btn btn-danger" disabled={busy !== null} onClick={() => run('apply')}>
              {busy === 'apply' ? 'Rebuilding…' : 'Rebuild ' + shown.changing + ' product code(s)'}
            </button>
          )}
          {!applied && shown.changing === 0 && (
            <p>Every product code already matches the format. Nothing to do.</p>
          )}

          {!applied && shown.changes?.length > 0 && (
            <table className="table" style={{ marginTop: 12 }}>
              <thead><tr><th>Product</th><th>Now</th><th>Would become</th></tr></thead>
              <tbody>
                {shown.changes.map((c) => (
                  <tr key={c.id}>
                    <td>{c.name}</td>
                    <td>{c.before}</td>
                    <td><strong>{c.after}</strong></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {shown.blocked?.length > 0 && <BlockedList blocked={shown.blocked} />}
        </div>
      )}
    </section>
  );
}

function BlockedList({ blocked }) {
  return (
    <div style={{ marginTop: 12 }}>
      <p><strong>{blocked.length} left unchanged:</strong></p>
      <table className="table">
        <thead><tr><th>Now</th><th>Would become</th><th>Why not</th></tr></thead>
        <tbody>
          {blocked.map((b) => (
            <tr key={b.id}>
              <td>{b.before}</td>
              <td>{b.after}</td>
              <td>{b.reason}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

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
