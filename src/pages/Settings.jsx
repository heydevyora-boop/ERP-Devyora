import { useState } from 'react';
import Modal from '../components/Modal.jsx';
import StatusPill from '../components/StatusPill.jsx';
import { Failed, FieldErrors } from '../components/ApiState.jsx';
import { WAREHOUSE } from '../data/ledger.js';
import { DEMO_TODAY } from '../data/catalogue.js';
import { day } from '../lib/format.js';
import { api } from '../api/client.js';
import { useApi } from '../api/useApi.js';

/* Settings is where the decisions that have NOT been made are most
   visible, so this screen names them rather than offering a toggle
   for each. A switch labelled "stock valuation method" with
   nothing behind it invites somebody to set it and assume it
   took effect. */

const GROUPS = [
  {
    title: 'Business',
    rows: [
      ['Trading name', "De'vyora — Casa De Aurum"],
      ['Stock location', WAREHOUSE.name + ', ' + WAREHOUSE.city],
      ['Currency', 'Indian Rupee (₹)'],
      ['Number format', 'Indian grouping — 2,01,63,533'],
      ['Financial year', '1 April – 31 March'],
    ],
  },
  {
    title: 'Stock',
    rows: [
      ['Unit of stock', 'Box (each product carries its own pieces and sqft per box)'],
      ['Reorder level', 'Set per product, not globally'],
      ['Negative stock', 'Not allowed — an issue cannot exceed what is on hand'],
      ['Opening balances', 'Written to the ledger as a dated receipt, never as a bare quantity'],
    ],
  },
  {
    title: 'Website sync',
    rows: [
      ['Master for cost, price, stock, status', 'ERP'],
      ['Direction', 'ERP → website only'],
      ['Website edits to ERP-owned fields', 'Treated as a conflict, not an update'],
      ['Push', 'On change, with retries'],
    ],
  },
];

/* The questions this prototype deliberately does not answer. Each
   changes what gets built, and each is the studio's to decide. */
const OPEN_QUESTIONS = [
  'How stock is valued when it leaves: at the last cost paid, or at a weighted average. The margin report cannot be honest until this is settled.',
  'Whether confirming a sales order reserves stock, and at what point the movement is written — on dispatch, or on invoice.',
  'Whether ERP accounts are separate from the website’s logins, or one person signs in once for both.',
  'What a second stock location means for every figure in the system — see the Warehouses module, which is left as a placeholder for exactly this reason.',
  'Whether a retry re-sends the value as it is now, or as it was when the change was queued. Only the first is safe.',
  'Whether the website should ever be allowed to edit a field the ERP owns, and what happens when it does.',
];

export default function Settings() {
  const [open, setOpen] = useState(false);

  return (
    <>
      <div className="page-intro">
        <div>
          <p>
            How the ERP is configured, and — below — the decisions this
            prototype has deliberately not made for the studio.
          </p>
        </div>
        <div className="page-actions">
          <button className="btn" onClick={() => setOpen(true)}>Edit settings</button>
        </div>
      </div>

      <ApplicationCategoriesPanel />

      <div className="grid-2">
        {GROUPS.map((g) => (
          <section className="panel" key={g.title}>
            <div className="panel-head"><div><h2>{g.title}</h2></div></div>
            <div className="panel-body">
              <div className="detail-grid">
                {g.rows.map(([label, value]) => (
                  <div className="detail-row" key={label} style={{ gridColumn: '1 / -1' }}>
                    <span className="detail-label">{label}</span>
                    <span className="detail-value">{value}</span>
                  </div>
                ))}
              </div>
            </div>
          </section>
        ))}
      </div>

      <section className="panel">
        <div className="panel-head">
          <div>
            <h2>Still to be decided</h2>
            <p>Each of these changes what gets built. None is a default worth guessing at.</p>
          </div>
        </div>
        <div className="panel-body">
          <ol className="decisions">
            {OPEN_QUESTIONS.map((q) => <li key={q}>{q}</li>)}
          </ol>
          <p className="tiny muted" style={{ marginTop: 14 }}>
            They are listed rather than given a toggle on purpose. A switch
            labelled &ldquo;stock valuation method&rdquo; with nothing behind it
            invites somebody to set it and assume it took effect.
          </p>
        </div>
      </section>

      <section className="panel">
        <div className="panel-head"><div><h2>About this build</h2></div></div>
        <div className="panel-body">
          <div className="detail-grid">
            <div className="detail-row"><span className="detail-label">What it is</span><span className="detail-value">Frontend prototype</span></div>
            <div className="detail-row"><span className="detail-label">Data</span><span className="detail-value">Generated, self-consistent, frozen</span></div>
            <div className="detail-row"><span className="detail-label">Demo date</span><span className="detail-value">{day(DEMO_TODAY.toISOString())}</span></div>
            <div className="detail-row"><span className="detail-label">Database</span><span className="detail-value">None</span></div>
            <div className="detail-row"><span className="detail-label">Backend API</span><span className="detail-value">None</span></div>
            <div className="detail-row"><span className="detail-label">Website connection</span><span className="detail-value">None — nothing is read or written</span></div>
          </div>
        </div>
      </section>

      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title="Settings are read-only here"
        footer={<button className="btn btn-primary" onClick={() => setOpen(false)}>Understood</button>}
      >
        <p>
          This is a UI prototype. The values above describe what the ERP would
          be configured to do, so they can be argued with before anything is
          built — but there is nothing behind them to change.
        </p>
      </Modal>
    </>
  );
}

/* ============================================================
   PRODUCT APPLICATION CATEGORIES — LIVE
   ============================================================
   Where a product is used (Floor, Wall, Bathroom, Staircase...),
   database-backed and edited here, not hardcoded in a dropdown.
   Product Master and Catalog Structure read this same list. This
   one panel is genuinely wired to the ERP database; the rest of
   this screen, above and below, is not — see the note on each.
   ============================================================ */

function ApplicationCategoriesPanel() {
  const list = useApi(() => api.applicationCategories.list({ includeInactive: true }), []);
  const [editing, setEditing] = useState(null); // {} for new, a row to rename, or null
  const [busyId, setBusyId] = useState(null);
  const [error, setError] = useState(null);

  const act = async (id, fn) => {
    setBusyId(id); setError(null);
    try { await fn(); await list.reload(); }
    catch (err) { setError(err); }
    finally { setBusyId(null); }
  };

  if (list.error && !list.data) return <Failed error={list.error} onRetry={list.reload} />;
  const rows = list.data?.rows ?? [];

  return (
    <section className="panel">
      <div className="panel-head">
        <div>
          <h2>Product Application Categories</h2>
          <p>
            Where a product is meant to be used. Product Master and Catalog
            Structure both offer exactly this list — add one here and it is
            everywhere a moment later.
          </p>
        </div>
        <button className="btn btn-primary" onClick={() => setEditing({})}>Add category</button>
      </div>
      <div className="panel-body">
        {error && <FieldErrors error={error} />}
        <div className="table-scroll">
          <table className="table">
            <thead>
              <tr><th>Category</th><th>Code</th><th className="right">Products</th><th>Status</th><th /></tr>
            </thead>
            <tbody>
              {rows.map((c, i) => (
                <tr key={c.id}>
                  <td><strong>{c.name}</strong></td>
                  <td><span className="sku">{c.code}</span></td>
                  <td className="right num">{c.productCount}</td>
                  <td><StatusPill tone={c.isActive ? 'ok' : 'inert'}>{c.isActive ? 'Active' : 'Inactive'}</StatusPill></td>
                  <td className="right">
                    <button className="btn btn-sm" disabled={busyId === c.id || i === 0} onClick={() => act(c.id, () => api.applicationCategories.move(c.id, 'up'))}>↑</button>
                    {' '}
                    <button className="btn btn-sm" disabled={busyId === c.id || i === rows.length - 1} onClick={() => act(c.id, () => api.applicationCategories.move(c.id, 'down'))}>↓</button>
                    {' '}
                    <button className="btn btn-sm" disabled={busyId === c.id} onClick={() => setEditing(c)}>Edit</button>
                    {' '}
                    {c.isActive
                      ? <button className="btn btn-sm" disabled={busyId === c.id} onClick={() => act(c.id, () => api.applicationCategories.deactivate(c.id))}>Deactivate</button>
                      : <button className="btn btn-sm" disabled={busyId === c.id} onClick={() => act(c.id, () => api.applicationCategories.activate(c.id))}>Activate</button>}
                  </td>
                </tr>
              ))}
              {rows.length === 0 && !list.loading && (
                <tr><td colSpan={5} className="muted">No categories yet.</td></tr>
              )}
            </tbody>
          </table>
        </div>
        <p className="tiny muted" style={{ marginTop: 10 }}>
          A category already on a product is deactivated, not deleted — it
          stays visible on what already carries it, just off the list offered
          for new ones.
        </p>
      </div>

      {editing && (
        <ApplicationCategoryForm
          category={editing.id ? editing : null}
          onClose={() => setEditing(null)}
          onSaved={() => { setEditing(null); list.reload(); }}
        />
      )}
    </section>
  );
}

function ApplicationCategoryForm({ category, onClose, onSaved }) {
  const [name, setName] = useState(category?.name ?? '');
  const [error, setError] = useState(null);
  const [saving, setSaving] = useState(false);

  const save = async () => {
    setSaving(true); setError(null);
    try {
      if (category) await api.applicationCategories.update(category.id, { name });
      else await api.applicationCategories.create({ name });
      onSaved();
    } catch (err) { setError(err); }
    finally { setSaving(false); }
  };

  return (
    <Modal
      open
      onClose={onClose}
      title={category ? 'Edit ' + category.name : 'New application category'}
      footer={(
        <>
          <button className="btn" onClick={onClose} disabled={saving}>Cancel</button>
          <button className="btn btn-primary" onClick={save} disabled={saving || !name.trim()}>{saving ? 'Saving…' : 'Save'}</button>
        </>
      )}
    >
      <FieldErrors error={error} />
      <div className="field">
        <label htmlFor="ac-name">Name</label>
        <input id="ac-name" className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Terrace" autoFocus />
      </div>
    </Modal>
  );
}
