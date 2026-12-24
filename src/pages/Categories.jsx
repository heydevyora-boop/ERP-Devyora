import { useState } from 'react';
import { Link } from 'react-router-dom';
import Modal from '../components/Modal.jsx';
import StatusPill from '../components/StatusPill.jsx';
import { Failed, FieldErrors } from '../components/ApiState.jsx';
import { api, productImageUrl } from '../api/client.js';
import { useApi } from '../api/useApi.js';
import { qty, money, priceUnit, day } from '../lib/format.js';

/* ============================================================
   CATALOGUE STRUCTURE — CONNECTED
   ============================================================
   Three tabs over one idea: the shape of the catalogue.

       Brand  ->  Product Head (series)  ->  Variant (SKU)

   Kajaria -> Neo Sapien -> Grey, Brown, Blue.

   Categories remain the commercial grouping, which is a
   different axis: a head belongs to one, and it decides which
   fields a variant must carry.
   ============================================================ */

const TABS = {
  brands: 'Brands',
  catalogs: 'Catalogs',
  heads: 'Product Heads',
  products: 'Products',
  categories: 'Categories',
};

export default function Categories() {
  const [tab, setTab] = useState('brands');

  return (
    <>
      <div className="page-intro">
        <div>
          <p>
            The shape of the catalogue: <strong>Brand → Product Head → Product → Variant</strong>.
            Neo Sapien in Grey, Brown and Blue is one head with three variants,
            not three products — adding a colour never creates a second head.
            A Product groups the variants that are the same thing in a different
            finish or size — Matte and Glossy of the same 600×1200 slab are two
            variants of one Product, not two products.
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

      {tab === 'brands' && <Brands />}
      {tab === 'catalogs' && <CatalogBrowser />}
      {tab === 'heads' && <ProductHeads />}
      {tab === 'products' && <Products />}
      {tab === 'categories' && <CategoryList />}
    </>
  );
}

/* ── brands ──────────────────────────────────────────────────── */

function Brands() {
  const [search, setSearch] = useState('');
  const [editing, setEditing] = useState(null);
  const list = useApi(() => api.brands.list({ search: search || undefined, hideFullyArchived: true, pageSize: 200 }), [search]);

  if (list.error && !list.data) return <Failed error={list.error} onRetry={list.reload} />;

  return (
    <>
      <section className="panel">
        <div className="toolbar">
          <input
            className="input toolbar-search"
            type="search"
            value={search}
            placeholder="Search brands…"
            onChange={(e) => setSearch(e.target.value)}
          />
          <button className="btn btn-primary toolbar-spacer" onClick={() => setEditing({})}>New brand</button>
        </div>

        <div className="table-scroll">
          <table className="table">
            <thead>
              <tr>
                <th>Brand</th><th>Code</th>
                <th className="right">Product heads</th><th className="right">Variants</th>
                <th>Status</th><th />
              </tr>
            </thead>
            <tbody>
              {(list.data?.rows ?? []).map((b) => (
                <tr key={b.id}>
                  <td>
                    <strong>{b.displayName ?? b.name}</strong>
                    {b.displayName && b.displayName !== b.name && <div className="tiny muted">source: {b.name}</div>}
                  </td>
                  <td><span className="sku">{b.code}</span></td>
                  <td className="right num">{qty(b.productHeadCount)}</td>
                  <td className="right num">{qty(b.productCount)}</td>
                  <td>
                    <StatusPill tone={b.isActive ? 'ok' : 'inert'}>
                      {b.isActive ? 'Active' : 'Inactive'}
                    </StatusPill>
                  </td>
                  <td className="right">
                    <button className="btn btn-sm" onClick={() => setEditing(b)}>Edit</button>
                  </td>
                </tr>
              ))}
              {(list.data?.rows ?? []).length === 0 && !list.loading && (
                <tr><td colSpan={6} className="muted">No brands match.</td></tr>
              )}
            </tbody>
          </table>
        </div>
        <div className="table-foot">
          <span>{list.data?.total ?? 0} brand(s){list.loading && ' · refreshing'}</span>
        </div>
      </section>

      {editing && (
        <BrandForm
          brand={editing.id ? editing : null}
          onClose={() => setEditing(null)}
          onSaved={() => { setEditing(null); list.reload(); }}
        />
      )}
    </>
  );
}

function BrandForm({ brand, onClose, onSaved }) {
  const [name, setName] = useState(brand?.name ?? '');
  const [displayName, setDisplayName] = useState(brand?.displayName && brand.displayName !== brand.name ? brand.displayName : '');
  const [logoUrl, setLogoUrl] = useState(brand?.logoUrl ?? '');
  const [description, setDescription] = useState(brand?.description ?? '');
  const [isActive, setIsActive] = useState(brand?.isActive ?? true);
  const [error, setError] = useState(null);
  const [saving, setSaving] = useState(false);
  const [confirmDistinct, setConfirmDistinct] = useState(false);

  const save = async () => {
    setSaving(true); setError(null);
    const body = { name, isActive, displayName: displayName || null, logoUrl: logoUrl || null, description: description || null };
    try {
      if (brand) await api.brands.update(brand.id, body);
      else await api.brands.create({ ...body, ...(confirmDistinct ? { confirmDistinct: true } : {}) });
      onSaved();
    } catch (err) {
      setError(err);
      if (err.code === 'NEEDS_HUMAN_REVIEW') setConfirmDistinct(true);
    } finally { setSaving(false); }
  };

  return (
    <Modal
      open
      onClose={onClose}
      title={brand ? 'Edit ' + brand.name : 'New brand'}
      footer={(
        <>
          <button className="btn" onClick={onClose} disabled={saving}>Cancel</button>
          <button className="btn btn-primary" onClick={save} disabled={saving}>
            {saving ? 'Saving…' : (confirmDistinct ? 'Yes, it is a different brand' : 'Save')}
          </button>
        </>
      )}
    >
      <FieldErrors error={error} />
      <div className="stack">
        <div className="field">
          <label htmlFor="b-name">Brand name</label>
          <input id="b-name" className="input" value={name} onChange={(e) => { setName(e.target.value); setConfirmDistinct(false); }} />
          <span className="tiny muted">
            Case and spacing are ignored when checking for a duplicate:
            &ldquo;Kajaria&rdquo; and &ldquo;kajaria &rdquo; are one brand.
          </span>
        </div>
        <div className="field">
          <label htmlFor="b-display">Display name</label>
          <input id="b-display" className="input" value={displayName} onChange={(e) => setDisplayName(e.target.value)} placeholder={name || 'Same as brand name'} />
          <span className="tiny muted">What shows on screen. The name above stays the source identity used for matching and SKUs.</span>
        </div>
        <div className="field">
          <label htmlFor="b-logo">Logo URL</label>
          <input id="b-logo" className="input" value={logoUrl} onChange={(e) => setLogoUrl(e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="b-desc">Description</label>
          <textarea id="b-desc" className="textarea" rows={3} value={description} onChange={(e) => setDescription(e.target.value)} />
        </div>
        <label className="tiny" style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
          <input type="checkbox" checked={isActive} onChange={(e) => setIsActive(e.target.checked)} />
          Active
        </label>
        {brand && (
          <p className="tiny muted">
            The brand code <span className="sku">{brand.code}</span> cannot be changed:
            it is part of every SKU already issued under this brand.
          </p>
        )}
      </div>
    </Modal>
  );
}

/* ── product heads ───────────────────────────────────────────── */

function ProductHeads() {
  const [search, setSearch] = useState('');
  const [brandId, setBrandId] = useState('all');
  const [editing, setEditing] = useState(null);
  const [openId, setOpenId] = useState(null);

  const brands = useApi(() => api.brands.list({ pageSize: 200 }), []);
  const categories = useApi(() => api.reference.categories(), []);
  const list = useApi(
    () => api.productHeads.list({ search: search || undefined, brandId: brandId === 'all' ? undefined : brandId, pageSize: 200 }),
    [search, brandId],
  );

  if (list.error && !list.data) return <Failed error={list.error} onRetry={list.reload} />;

  return (
    <>
      <section className="panel">
        <div className="toolbar">
          <input
            className="input toolbar-search"
            type="search"
            value={search}
            placeholder="Search product heads…"
            onChange={(e) => setSearch(e.target.value)}
          />
          <select className="select" value={brandId} onChange={(e) => setBrandId(e.target.value)} aria-label="Brand">
            <option value="all">All brands</option>
            {(brands.data?.rows ?? []).map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
          </select>
          <button className="btn btn-primary toolbar-spacer" onClick={() => setEditing({})}>New product head</button>
        </div>

        <div className="table-scroll">
          <table className="table">
            <thead>
              <tr>
                <th>Product head</th><th>Brand</th><th>Category</th>
                <th className="right">Variants</th><th>Status</th><th />
              </tr>
            </thead>
            <tbody>
              {(list.data?.rows ?? []).map((h) => (
                <tr key={h.id}>
                  <td>
                    <strong>{h.displayName ?? h.name}</strong>
                    <div className="sku">{h.code}</div>
                    {h.displayName && h.displayName !== h.name && <div className="tiny muted">source: {h.name}</div>}
                  </td>
                  <td>{h.brand?.name}</td>
                  <td>{h.category?.name ?? <span className="muted tiny">not set</span>}</td>
                  <td className="right num">{qty(h.variantCount)}</td>
                  <td><StatusPill tone={h.isActive ? 'ok' : 'inert'}>{h.isActive ? 'Active' : 'Inactive'}</StatusPill></td>
                  <td className="right">
                    <button className="btn btn-sm" onClick={() => setOpenId(h.id)}>Variants</button>
                    {' '}
                    <button className="btn btn-sm" onClick={() => setEditing(h)}>Edit</button>
                  </td>
                </tr>
              ))}
              {(list.data?.rows ?? []).length === 0 && !list.loading && (
                <tr><td colSpan={6} className="muted">No product heads match.</td></tr>
              )}
            </tbody>
          </table>
        </div>
        <div className="table-foot">
          <span>{list.data?.total ?? 0} product head(s){list.loading && ' · refreshing'}</span>
        </div>
      </section>

      {editing && (
        <HeadForm
          head={editing.id ? editing : null}
          brands={brands.data?.rows ?? []}
          categories={categories.data?.rows ?? []}
          onClose={() => setEditing(null)}
          onSaved={() => { setEditing(null); list.reload(); }}
        />
      )}

      {openId && <HeadVariants id={openId} onClose={() => setOpenId(null)} />}
    </>
  );
}

function HeadForm({ head, brands, categories, onClose, onSaved }) {
  const [name, setName] = useState(head?.name ?? '');
  const [displayName, setDisplayName] = useState(head?.displayName && head.displayName !== head.name ? head.displayName : '');
  const [brandId, setBrandId] = useState(head?.brand?.id ?? '');
  const [categoryId, setCategoryId] = useState(head?.category?.id ?? '');
  const [description, setDescription] = useState(head?.description ?? '');
  const [coverImageUrl, setCoverImageUrl] = useState(head?.coverImageUrl ?? '');
  const [catalogueDocumentUrl, setCatalogueDocumentUrl] = useState(head?.catalogueDocumentUrl ?? '');
  const [error, setError] = useState(null);
  const [saving, setSaving] = useState(false);
  const [confirmDistinct, setConfirmDistinct] = useState(false);

  const save = async () => {
    setSaving(true); setError(null);
    const body = {
      name, displayName: displayName || null, brandId, categoryId: categoryId || null, description: description || null,
      coverImageUrl: coverImageUrl || null, catalogueDocumentUrl: catalogueDocumentUrl || null,
    };
    try {
      if (head) await api.productHeads.update(head.id, body);
      else await api.productHeads.create({ ...body, ...(confirmDistinct ? { confirmDistinct: true } : {}) });
      onSaved();
    } catch (err) {
      setError(err);
      if (err.code === 'NEEDS_HUMAN_REVIEW') setConfirmDistinct(true);
    } finally { setSaving(false); }
  };

  return (
    <Modal
      open
      onClose={onClose}
      title={head ? 'Edit ' + head.name : 'New product head'}
      subtitle="One head holds every colour, finish and size of a series."
      footer={(
        <>
          <button className="btn" onClick={onClose} disabled={saving}>Cancel</button>
          <button className="btn btn-primary" onClick={save} disabled={saving}>
            {saving ? 'Saving…' : (confirmDistinct ? 'Yes, it is a different series' : 'Save')}
          </button>
        </>
      )}
    >
      <FieldErrors error={error} />
      <div className="stack">
        <div className="field">
          <label htmlFor="h-brand">Brand</label>
          <select id="h-brand" className="select" value={brandId} onChange={(e) => setBrandId(e.target.value)} disabled={!!head}>
            <option value="">Choose a brand…</option>
            {brands.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
          </select>
          {head && <span className="tiny muted">A head cannot move brand: its variants&rsquo; SKUs carry the brand code.</span>}
        </div>
        <div className="field">
          <label htmlFor="h-name">Product head / series name</label>
          <input id="h-name" className="input" value={name} onChange={(e) => { setName(e.target.value); setConfirmDistinct(false); }} placeholder="Neo Sapien" />
        </div>
        <div className="field">
          <label htmlFor="h-display">Display name</label>
          <input id="h-display" className="input" value={displayName} onChange={(e) => setDisplayName(e.target.value)} placeholder={name || 'Same as series name'} />
          <span className="tiny muted">What the catalog folder shows on screen; the name above stays the source identity.</span>
        </div>
        <div className="field">
          <label htmlFor="h-cover">Catalog thumbnail (cover image URL)</label>
          <input id="h-cover" className="input" value={coverImageUrl} onChange={(e) => setCoverImageUrl(e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="h-doc">Catalogue document URL</label>
          <input id="h-doc" className="input" value={catalogueDocumentUrl} onChange={(e) => setCatalogueDocumentUrl(e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="h-cat">Category</label>
          <select id="h-cat" className="select" value={categoryId} onChange={(e) => setCategoryId(e.target.value)}>
            <option value="">Not set</option>
            {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
          <span className="tiny muted">Decides which fields a variant of this head must carry.</span>
        </div>
        <div className="field">
          <label htmlFor="h-desc">Description</label>
          <textarea id="h-desc" className="textarea" rows={3} value={description} onChange={(e) => setDescription(e.target.value)} />
        </div>
      </div>
    </Modal>
  );
}

function HeadVariants({ id, onClose }) {
  const head = useApi(() => api.productHeads.get(id), [id]);
  const h = head.data;

  return (
    <Modal
      open
      wide
      onClose={onClose}
      title={h ? h.brand.name + ' ' + h.name : 'Loading…'}
      subtitle={h ? h.variantCount + ' variant(s) under one head' : ''}
      footer={<button className="btn" onClick={onClose}>Close</button>}
    >
      {head.error && <FieldErrors error={head.error} />}
      {h && (
        <div className="table-scroll">
          <table className="table">
            <thead>
              <tr>
                <th>SKU</th><th>Variant</th><th>Colour</th><th>Finish</th>
                <th>Size</th><th className="right">On hand</th><th>Status</th>
              </tr>
            </thead>
            <tbody>
              {h.variants.map((v) => (
                <tr key={v.id}>
                  <td><span className="sku">{v.sku}</span></td>
                  <td><strong>{v.name}</strong></td>
                  <td>{v.colour ?? '—'}</td>
                  <td>{v.finish ?? '—'}</td>
                  <td><span className="sku">{v.size}</span></td>
                  <td className="right num">{qty(v.quantityOnHand)}</td>
                  <td><StatusPill tone={v.status === 'ACTIVE' ? 'ok' : v.status === 'DISCONTINUED' ? 'inert' : 'info'}>{v.status}</StatusPill></td>
                </tr>
              ))}
              {h.variants.length === 0 && (
                <tr><td colSpan={7} className="muted">No variants yet. Add one from the Product Master.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      )}
      <p className="tiny muted" style={{ marginTop: 10 }}>
        Each variant carries its own permanent SKU. Stock figures are read from
        the inventory ledger and cannot be changed here.{' '}
        <Link to="/products">Open the Product Master</Link> to add or edit one.
      </p>
    </Modal>
  );
}

/* ── products ────────────────────────────────────────────────── */

function Products() {
  const [search, setSearch] = useState('');
  const [brandId, setBrandId] = useState('all');
  const [collectionId, setCollectionId] = useState('all');
  const [editing, setEditing] = useState(null);
  const [openId, setOpenId] = useState(null);

  const brands = useApi(() => api.brands.list({ pageSize: 200 }), []);
  const categories = useApi(() => api.reference.categories(), []);
  const heads = useApi(
    () => api.productHeads.list({ brandId: brandId === 'all' ? undefined : brandId, pageSize: 200 }),
    [brandId],
  );
  const list = useApi(
    () => api.productLines.list({
      search: search || undefined,
      brandId: brandId === 'all' ? undefined : brandId,
      collectionId: collectionId === 'all' ? undefined : collectionId,
      pageSize: 200,
    }),
    [search, brandId, collectionId],
  );

  if (list.error && !list.data) return <Failed error={list.error} onRetry={list.reload} />;

  return (
    <>
      <section className="panel">
        <div className="toolbar">
          <input
            className="input toolbar-search"
            type="search"
            value={search}
            placeholder="Search products…"
            onChange={(e) => setSearch(e.target.value)}
          />
          <select className="select" value={brandId} onChange={(e) => { setBrandId(e.target.value); setCollectionId('all'); }} aria-label="Brand">
            <option value="all">All brands</option>
            {(brands.data?.rows ?? []).map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
          </select>
          <select className="select" value={collectionId} onChange={(e) => setCollectionId(e.target.value)} aria-label="Product head">
            <option value="all">All product heads</option>
            {(heads.data?.rows ?? []).map((h) => <option key={h.id} value={h.id}>{h.name}</option>)}
          </select>
          <button className="btn btn-primary toolbar-spacer" onClick={() => setEditing({})}>New product</button>
        </div>

        <div className="table-scroll">
          <table className="table">
            <thead>
              <tr>
                <th>Product</th><th>Brand</th><th>Product head</th><th>Category</th>
                <th className="right">Variants</th><th>Status</th><th />
              </tr>
            </thead>
            <tbody>
              {(list.data?.rows ?? []).map((p) => (
                <tr key={p.id}>
                  <td><strong>{p.name}</strong><div className="sku">{p.code}</div></td>
                  <td>{p.brand?.name}</td>
                  <td>{p.collection?.name ?? <span className="muted tiny">no head</span>}</td>
                  <td>{p.category?.name ?? <span className="muted tiny">not set</span>}</td>
                  <td className="right num">{qty(p.variantCount)}</td>
                  <td><StatusPill tone={p.isActive ? 'ok' : 'inert'}>{p.isActive ? 'Active' : 'Inactive'}</StatusPill></td>
                  <td className="right">
                    <button className="btn btn-sm" onClick={() => setOpenId(p.id)}>Variants</button>
                    {' '}
                    <button className="btn btn-sm" onClick={() => setEditing(p)}>Edit</button>
                  </td>
                </tr>
              ))}
              {(list.data?.rows ?? []).length === 0 && !list.loading && (
                <tr><td colSpan={7} className="muted">No products match.</td></tr>
              )}
            </tbody>
          </table>
        </div>
        <div className="table-foot">
          <span>{list.data?.total ?? 0} product(s){list.loading && ' · refreshing'}</span>
        </div>
      </section>

      {editing && (
        <ProductLineForm
          line={editing.id ? editing : null}
          brands={brands.data?.rows ?? []}
          categories={categories.data?.rows ?? []}
          onClose={() => setEditing(null)}
          onSaved={() => { setEditing(null); list.reload(); }}
        />
      )}

      {openId && <ProductLineVariants id={openId} onClose={() => setOpenId(null)} />}
    </>
  );
}

function ProductLineForm({ line, brands, categories, onClose, onSaved }) {
  const [name, setName] = useState(line?.name ?? '');
  const [brandId, setBrandId] = useState(line?.brand?.id ?? '');
  const [collectionId, setCollectionId] = useState(line?.collection?.id ?? '');
  const [categoryId, setCategoryId] = useState(line?.category?.id ?? '');
  const [description, setDescription] = useState(line?.description ?? '');
  const [error, setError] = useState(null);
  const [saving, setSaving] = useState(false);
  const [confirmDistinct, setConfirmDistinct] = useState(false);

  const heads = useApi(
    () => (brandId ? api.productHeads.list({ brandId, pageSize: 200 }) : Promise.resolve({ rows: [] })),
    [brandId],
  );

  const save = async () => {
    setSaving(true); setError(null);
    const body = { name, brandId, collectionId: collectionId || null, categoryId: categoryId || null, description: description || null };
    try {
      if (line) await api.productLines.update(line.id, body);
      else await api.productLines.create({ ...body, ...(confirmDistinct ? { confirmDistinct: true } : {}) });
      onSaved();
    } catch (err) {
      setError(err);
      if (err.code === 'NEEDS_HUMAN_REVIEW') setConfirmDistinct(true);
    } finally { setSaving(false); }
  };

  return (
    <Modal
      open
      onClose={onClose}
      title={line ? 'Edit ' + line.name : 'New product'}
      subtitle="One product holds every finish and size it comes in."
      footer={(
        <>
          <button className="btn" onClick={onClose} disabled={saving}>Cancel</button>
          <button className="btn btn-primary" onClick={save} disabled={saving}>
            {saving ? 'Saving…' : (confirmDistinct ? 'Yes, it is a different product' : 'Save')}
          </button>
        </>
      )}
    >
      <FieldErrors error={error} />
      <div className="stack">
        <div className="field">
          <label htmlFor="pl-brand">Brand</label>
          <select id="pl-brand" className="select" value={brandId} onChange={(e) => { setBrandId(e.target.value); setCollectionId(''); }} disabled={!!line}>
            <option value="">Choose a brand…</option>
            {brands.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
          </select>
          {line && <span className="tiny muted">A product cannot move brand while it has variants.</span>}
        </div>
        <div className="field">
          <label htmlFor="pl-head">Product head</label>
          <select id="pl-head" className="select" value={collectionId} onChange={(e) => setCollectionId(e.target.value)} disabled={!brandId}>
            <option value="">Not under a head</option>
            {(heads.data?.rows ?? []).map((h) => <option key={h.id} value={h.id}>{h.name}</option>)}
          </select>
        </div>
        <div className="field">
          <label htmlFor="pl-name">Product name</label>
          <input id="pl-name" className="input" value={name} onChange={(e) => { setName(e.target.value); setConfirmDistinct(false); }} placeholder="Onery Elite Decore" />
        </div>
        <div className="field">
          <label htmlFor="pl-cat">Category</label>
          <select id="pl-cat" className="select" value={categoryId} onChange={(e) => setCategoryId(e.target.value)}>
            <option value="">Not set</option>
            {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
          <span className="tiny muted">A variant added under this product inherits it unless it genuinely differs.</span>
        </div>
        <div className="field">
          <label htmlFor="pl-desc">Description</label>
          <textarea id="pl-desc" className="textarea" rows={3} value={description} onChange={(e) => setDescription(e.target.value)} />
        </div>
      </div>
    </Modal>
  );
}

function ProductLineVariants({ id, onClose }) {
  const line = useApi(() => api.productLines.get(id), [id]);
  const p = line.data;

  return (
    <Modal
      open
      wide
      onClose={onClose}
      title={p ? p.brand.name + ' ' + p.name : 'Loading…'}
      subtitle={p ? p.variantCount + ' finish/size variant(s) of one product' : ''}
      footer={<button className="btn" onClick={onClose}>Close</button>}
    >
      {line.error && <FieldErrors error={line.error} />}
      {p && (
        <div className="table-scroll">
          <table className="table">
            <thead>
              <tr>
                <th>SKU</th><th>Finish</th><th>Size</th><th>Colour</th>
                <th className="right">On hand</th><th>Status</th>
              </tr>
            </thead>
            <tbody>
              {p.variants.map((v) => (
                <tr key={v.id}>
                  <td><span className="sku">{v.sku}</span></td>
                  <td>{v.finish ?? '—'}</td>
                  <td><span className="sku">{v.size}</span></td>
                  <td>{v.colour ?? '—'}</td>
                  <td className="right num">{qty(v.quantityOnHand)}</td>
                  <td><StatusPill tone={v.status === 'ACTIVE' ? 'ok' : v.status === 'DISCONTINUED' ? 'inert' : 'info'}>{v.status}</StatusPill></td>
                </tr>
              ))}
              {p.variants.length === 0 && (
                <tr><td colSpan={6} className="muted">No variants yet. Add one from the Product Master.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      )}
      <p className="tiny muted" style={{ marginTop: 10 }}>
        Each variant carries its own permanent SKU. Stock figures are read from
        the inventory ledger and cannot be changed here.{' '}
        <Link to="/products">Open the Product Master</Link> to add or edit one.
      </p>
    </Modal>
  );
}

/* ── categories ──────────────────────────────────────────────── */

function CategoryList() {
  const categories = useApi(() => api.reference.categories(), []);
  if (categories.error) return <Failed error={categories.error} onRetry={categories.reload} />;

  const rows = categories.data?.rows ?? [];
  const tops = rows.filter((c) => !c.parentId);

  return (
    <div className="grid-2">
      {tops.map((parent) => {
        const children = rows.filter((c) => c.parentId === parent.id);
        return (
          <section className="panel" key={parent.id}>
            <div className="panel-head">
              <div>
                <h2>{parent.name}</h2>
                <p>HSN {parent.hsnCode ?? '—'} · {parent.productCount} product(s)</p>
              </div>
            </div>
            <div className="panel-body stack">
              <div>
                <p className="kpi-label" style={{ marginBottom: 6 }}>A product here must have</p>
                <p className="tiny">{parent.rules.required.join(', ')}</p>
              </div>
              {children.length > 0 && (
                <div className="table-scroll">
                  <table className="table">
                    <thead>
                      <tr><th>Sub-category</th><th>HSN</th><th className="right">Products</th><th>Must have</th></tr>
                    </thead>
                    <tbody>
                      {children.map((c) => (
                        <tr key={c.id}>
                          <td><strong>{c.name}</strong></td>
                          <td><span className="sku">{c.hsnCode ?? '—'}</span></td>
                          <td className="right num">{qty(c.productCount)}</td>
                          <td className="tiny muted">{c.rules.required.join(', ')}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </section>
        );
      })}
      {rows.length === 0 && !categories.loading && (
        <div className="panel"><div className="empty"><h3>No categories</h3><p>Seed the database first.</p></div></div>
      )}
    </div>
  );
}

/* ── catalogs: folder-based browsing + bulk management ───────── */

function CatalogBrowser() {
  const [brandId, setBrandId] = useState(null);
  const [catalogId, setCatalogId] = useState(null);
  const brands = useApi(() => api.brands.list({ hideFullyArchived: true, pageSize: 200 }), []);

  // A brand whose every catalog AND every product has been deleted
  // (moved to the Bin) has nothing left to show as a folder here --
  // deleting the last of its data should make its own folder go
  // away too, not leave an empty "0 catalog(s) · 0 SKU(s)" tile
  // behind. A brand that still has either is left exactly as it
  // already was.
  const nonEmptyBrands = (brands.data?.rows ?? []).filter((b) => b.productHeadCount > 0 || b.productCount > 0);

  if (!brandId) {
    return <BrandPicker brands={nonEmptyBrands} loading={brands.loading} error={brands.error} onRetry={brands.reload} onPick={setBrandId} />;
  }
  if (!catalogId) {
    const brand = brands.data?.rows.find((b) => b.id === brandId);
    return <CatalogFolderGrid brand={brand} onBack={() => setBrandId(null)} onOpen={setCatalogId} />;
  }
  return <CatalogDetail catalogId={catalogId} onBack={() => setCatalogId(null)} />;
}

function BrandPicker({ brands, loading, error, onRetry, onPick }) {
  const [search, setSearch] = useState('');
  if (error) return <Failed error={error} onRetry={onRetry} />;

  const norm = (s) => (s ?? '').toLowerCase();
  const q = norm(search);
  const matches = q
    ? brands.filter((b) => norm(b.name).includes(q) || norm(b.displayName).includes(q))
    : brands;

  return (
    <section className="panel">
      <div className="panel-head">
        <div>
          <h2>Pick a company</h2>
          <p>Search by the original name or the one shown on screen; clicking a company opens its catalogs as folders.</p>
        </div>
      </div>
      <div className="panel-body">
        <input
          className="input toolbar-search"
          type="search"
          value={search}
          placeholder="Search companies…"
          onChange={(e) => setSearch(e.target.value)}
          style={{ marginBottom: 14, maxWidth: 360 }}
        />
        {loading && !brands.length ? <p className="muted">Loading…</p> : (
          <div className="folder-grid">
            {matches.map((b) => (
              <button type="button" key={b.id} className="folder-card" onClick={() => onPick(b.id)}>
                <div className="folder-card-icon">{(b.displayName ?? b.name).charAt(0)}</div>
                <div>
                  <strong>{b.displayName ?? b.name}</strong>
                  <div className="tiny muted">{b.productHeadCount} catalog(s) · {b.productCount} SKU(s)</div>
                </div>
              </button>
            ))}
            {matches.length === 0 && <p className="muted">No company matches.</p>}
          </div>
        )}
      </div>
    </section>
  );
}

function CatalogFolderGrid({ brand, onBack, onOpen }) {
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState('name');
  const list = useApi(
    () => api.productHeads.list({ brandId: brand?.id, search: search || undefined, hideFullyArchived: true, pageSize: 200 }),
    [brand?.id, search],
    { skip: !brand?.id },
  );

  if (list.error && !list.data) return <Failed error={list.error} onRetry={list.reload} />;
  const rows = [...(list.data?.rows ?? [])].sort((a, b) => {
    if (sort === 'variants') return b.variantCount - a.variantCount;
    if (sort === 'updated') return new Date(b.updatedAt) - new Date(a.updatedAt);
    return (a.displayName ?? a.name).localeCompare(b.displayName ?? b.name);
  });

  return (
    <section className="panel">
      <div className="panel-head">
        <div>
          <button type="button" className="btn btn-sm" onClick={onBack} style={{ marginBottom: 10 }}>&larr; All companies</button>
          <h2>{brand?.displayName ?? brand?.name}</h2>
          <p>{rows.length} catalog(s). Click one to manage its thickness, pricing, size and category.</p>
        </div>
      </div>
      <div className="panel-body">
        <div className="toolbar" style={{ marginBottom: 14 }}>
          <input className="input toolbar-search" type="search" value={search} placeholder="Search catalogs…" onChange={(e) => setSearch(e.target.value)} />
          <select className="select" value={sort} onChange={(e) => setSort(e.target.value)} aria-label="Sort">
            <option value="name">Name</option>
            <option value="variants">Most SKUs</option>
            <option value="updated">Last updated</option>
          </select>
        </div>
        {list.loading && !list.data ? <p className="muted">Loading…</p> : (
          <div className="folder-grid">
            {rows.map((c) => (
              <button type="button" key={c.id} className="folder-card" onClick={() => onOpen(c.id)}>
                {c.coverImageUrl
                  ? <img src={c.coverImageUrl} alt="" className="folder-card-thumb" onError={(e) => { e.currentTarget.style.display = 'none'; }} />
                  : <div className="folder-card-icon">{(c.displayName ?? c.name).charAt(0)}</div>}
                <div>
                  <strong>{c.displayName ?? c.name}</strong>
                  <div className="tiny muted">{c.code} · {c.productCount} product(s), {c.variantCount} SKU(s)</div>
                  <div className="tiny muted">Updated {day(c.updatedAt)}</div>
                </div>
              </button>
            ))}
            {rows.length === 0 && <p className="muted">No catalogs yet for this company.</p>}
          </div>
        )}
      </div>
    </section>
  );
}

const FIELD_META = {
  thicknessMm: { label: 'Thickness', unit: 'mm', type: 'number' },
  mrp: { label: 'MRP', unit: '', type: 'number' },
  sellingPrice: { label: 'Selling', unit: '', type: 'number' },
  size: { label: 'Size', unit: '', type: 'text' },
  categoryId: { label: 'Category', unit: '', type: 'category' },
};

function CatalogDetail({ catalogId, onBack }) {
  const head = useApi(() => api.productHeads.get(catalogId), [catalogId]);
  const categories = useApi(() => api.reference.categories(), []);
  const [field, setField] = useState(null); // one of FIELD_META's keys, or null

  if (head.error && !head.data) return <Failed error={head.error} onRetry={head.reload} />;
  const h = head.data;
  if (!h) return <p className="muted">Loading…</p>;

  const stats = h.stats ?? {};

  return (
    <section className="panel">
      <div className="panel-head">
        <div>
          <button type="button" className="btn btn-sm" onClick={onBack} style={{ marginBottom: 10 }}>&larr; {h.brand?.name}&rsquo;s catalogs</button>
          <h2>{h.displayName ?? h.name}</h2>
          <p>{h.brand?.name} · {h.productCount} product(s) · {h.variantCount} SKU(s) · {h.category?.name ?? 'no category set'}</p>
          {h.description && <p className="tiny muted">{h.description}</p>}
        </div>
      </div>
      <div className="panel-body stack">
        <div className="summary-strip" style={{ margin: 0 }}>
          <div><span className="kpi-label">Thickness</span><strong>{Object.entries(stats.thicknessDistribution ?? {}).map(([k, n]) => k + (k === 'Not set' ? '' : 'mm') + ' ×' + n).join(', ') || '—'}</strong></div>
          <div><span className="kpi-label">Size</span><strong>{Object.keys(stats.sizeDistribution ?? {}).length} distinct</strong></div>
          <div><span className="kpi-label">MRP range</span><strong>{stats.mrpRange ? money(stats.mrpRange.min) + ' – ' + money(stats.mrpRange.max) : '—'}</strong></div>
          <div><span className="kpi-label">Selling range</span><strong>{stats.sellingPriceRange ? money(stats.sellingPriceRange.min) + ' – ' + money(stats.sellingPriceRange.max) : '—'}</strong></div>
          <div><span className="kpi-label">Website sync</span><strong>{Object.entries(stats.syncStatus ?? {}).map(([k, n]) => k + ' ×' + n).join(', ') || '—'}</strong></div>
        </div>

        <div>
          <p className="kpi-label" style={{ marginBottom: 8 }}>Manage this catalog</p>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {Object.entries(FIELD_META).map(([key, meta]) => (
              <button key={key} type="button" className="btn" onClick={() => setField(key)}>{meta.label}</button>
            ))}
          </div>
        </div>

        <div>
          <p className="kpi-label" style={{ marginBottom: 8 }}>Images</p>
          {h.variants.some((v) => v.imageUrl) ? (
            <div className="catalog-image-grid">
              {h.variants.filter((v) => v.imageUrl).map((v) => (
                <div key={v.id} className="catalog-image-grid-item">
                  <img src={productImageUrl(v.id)} alt={v.name} loading="lazy" onError={(e) => { e.currentTarget.parentElement.style.display = 'none'; }} />
                  <span className="tiny muted">{v.sku}</span>
                </div>
              ))}
            </div>
          ) : (
            <p className="muted">No images yet for this catalog.</p>
          )}
        </div>

        <div>
          <p className="kpi-label" style={{ marginBottom: 8 }}>Products in this catalog</p>
          <div className="table-scroll">
            <table className="table">
              <thead>
                <tr>
                  <th>SKU</th><th>Variant</th><th>Size</th><th className="right">Thickness</th>
                  <th className="right">MRP</th><th className="right">Selling</th><th>Status</th>
                </tr>
              </thead>
              <tbody>
                {h.variants.map((v) => (
                  <tr key={v.id}>
                    <td><span className="sku">{v.sku}</span></td>
                    <td>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        {v.imageUrl
                          ? <img src={productImageUrl(v.id)} alt="" className="folder-card-thumb" style={{ width: 32, height: 32, borderRadius: 4 }} onError={(e) => { e.currentTarget.style.display = 'none'; }} />
                          : null}
                        <div>
                          <strong>{v.name}</strong>
                          <div className="tiny muted">{[v.colour, v.finish].filter(Boolean).join(' · ')}</div>
                        </div>
                      </div>
                    </td>
                    <td><span className="sku">{v.size}</span>{v.overrides?.size === false && <span className="tiny muted"> (default)</span>}</td>
                    <td className="right num">{v.thicknessMm === null ? '—' : v.thicknessMm + ' mm'}{v.overrides?.thicknessMm === false && <span className="tiny muted"> (default)</span>}</td>
                    <td className="right num">{v.mrp === null ? '—' : money(v.mrp) + priceUnit(v.priceBasis)}</td>
                    <td className="right num">{money(v.sellingPrice)}{priceUnit(v.priceBasis)}</td>
                    <td><StatusPill tone={v.status === 'ACTIVE' ? 'ok' : v.status === 'DISCONTINUED' ? 'inert' : 'info'}>{v.status}</StatusPill></td>
                  </tr>
                ))}
                {h.variants.length === 0 && <tr><td colSpan={7} className="muted">No variants yet.</td></tr>}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      {field && (
        <BulkFieldModal
          field={field}
          meta={FIELD_META[field]}
          catalog={h}
          categories={categories.data?.rows ?? []}
          onClose={() => setField(null)}
          onApplied={() => { setField(null); head.reload(); }}
        />
      )}
    </section>
  );
}

/**
 * One modal, reused for Thickness / MRP / Selling / Size /
 * Category — the frontend side of the SAME reusable bulk-update
 * engine (server/services/catalogBulkUpdate.mjs). A Complete
 * Catalog Update or a hand-picked set of SKUs, previewed before
 * anything is written.
 */
function BulkFieldModal({ field, meta, catalog, categories, onClose, onApplied }) {
  const [mode, setMode] = useState('catalog'); // 'catalog' | 'individual'
  const [value, setValue] = useState('');
  const [selected, setSelected] = useState([]);
  const [overwriteOverrides, setOverwriteOverrides] = useState(false);
  const [preview, setPreview] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  const parsedValue = meta.type === 'number' ? (value === '' ? null : Number(value)) : value;
  const canPreview = mode === 'catalog' ? value !== '' : (value !== '' && selected.length > 0);

  const runPreview = async () => {
    setBusy(true); setError(null);
    try {
      const body = { field, value: parsedValue, overwriteOverrides: mode === 'catalog' ? overwriteOverrides : undefined };
      if (mode === 'catalog') body.collectionId = catalog.id;
      else body.productIds = selected;
      setPreview(await api.catalogBulk.preview(body));
    } catch (err) { setError(err); setPreview(null); }
    finally { setBusy(false); }
  };

  const apply = async () => {
    setBusy(true); setError(null);
    try {
      const body = { field, value: parsedValue, overwriteOverrides: mode === 'catalog' ? overwriteOverrides : undefined };
      if (mode === 'catalog') body.collectionId = catalog.id;
      else body.productIds = selected;
      await api.catalogBulk.apply(body);
      onApplied();
    } catch (err) { setError(err); }
    finally { setBusy(false); }
  };

  return (
    <Modal
      open
      wide
      onClose={onClose}
      title={meta.label + ' — ' + (catalog.displayName ?? catalog.name)}
      subtitle="A complete catalog update, or a hand-picked set of SKUs — never applied without a preview first."
      footer={(
        <>
          <button className="btn" onClick={onClose} disabled={busy}>Cancel</button>
          {!preview
            ? <button className="btn btn-primary" onClick={runPreview} disabled={busy || !canPreview}>Preview</button>
            : <button className="btn btn-primary" onClick={apply} disabled={busy}>{busy ? 'Applying…' : 'Confirm & apply'}</button>}
        </>
      )}
    >
      <FieldErrors error={error} />
      <div className="viewbar" style={{ marginBottom: 14 }}>
        <button type="button" className={'viewtab' + (mode === 'catalog' ? ' is-on' : '')} onClick={() => { setMode('catalog'); setPreview(null); }}>Complete catalog update</button>
        <button type="button" className={'viewtab' + (mode === 'individual' ? ' is-on' : '')} onClick={() => { setMode('individual'); setPreview(null); }}>Individual SKU(s)</button>
      </div>

      {mode === 'individual' && (
        <div className="table-scroll" style={{ maxHeight: 220, marginBottom: 14 }}>
          <table className="table">
            <thead><tr><th /><th>SKU</th><th>Variant</th><th>Current value</th></tr></thead>
            <tbody>
              {catalog.variants.map((v) => (
                <tr key={v.id}>
                  <td>
                    <input
                      type="checkbox"
                      checked={selected.includes(v.id)}
                      onChange={(e) => { setSelected((ids) => (e.target.checked ? [...ids, v.id] : ids.filter((id) => id !== v.id))); setPreview(null); }}
                    />
                  </td>
                  <td><span className="sku">{v.sku}</span></td>
                  <td>{v.name}</td>
                  <td>{currentValueOf(field, v)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="field">
        <label htmlFor="bf-value">New {meta.label.toLowerCase()}{meta.unit && ' (' + meta.unit + ')'}</label>
        {meta.type === 'category' ? (
          <select id="bf-value" className="select" value={value} onChange={(e) => { setValue(e.target.value); setPreview(null); }}>
            <option value="">Choose a category…</option>
            {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        ) : (
          <input
            id="bf-value"
            className="input"
            type={meta.type === 'number' ? 'number' : 'text'}
            value={value}
            onChange={(e) => { setValue(e.target.value); setPreview(null); }}
            placeholder={meta.type === 'text' ? 'e.g. 600x1200mm' : undefined}
          />
        )}
      </div>

      {mode === 'catalog' && (
        <label className="tiny" style={{ display: 'flex', alignItems: 'center', gap: 7, marginTop: 10 }}>
          <input type="checkbox" checked={overwriteOverrides} onChange={(e) => { setOverwriteOverrides(e.target.checked); setPreview(null); }} />
          Also replace SKUs that already have a manual exception
        </label>
      )}

      {preview && (
        <div className="panel" style={{ marginTop: 14 }}>
          <div className="panel-body">
            <p><strong>{preview.affectedCount}</strong> product(s) will change. <strong>{preview.excludedCount}</strong> left alone.</p>
            {preview.excludedCount > 0 && (
              <>
                <p className="tiny muted">Left alone because they already have a manual exception:</p>
                <ul className="tiny">
                  {preview.excluded.slice(0, 20).map((r) => <li key={r.id}>{r.sku} — {r.name}</li>)}
                </ul>
              </>
            )}
          </div>
        </div>
      )}
    </Modal>
  );
}

function currentValueOf(field, v) {
  if (field === 'categoryId') return v.category?.name ?? '—';
  if (field === 'size') return v.size;
  if (field === 'thicknessMm') return v.thicknessMm === null ? '—' : v.thicknessMm + ' mm';
  return v[field] === null || v[field] === undefined ? '—' : money(v[field]);
}
