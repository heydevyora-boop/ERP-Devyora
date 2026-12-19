import { useState } from 'react';
import Modal from '../components/Modal.jsx';
import StatusPill from '../components/StatusPill.jsx';
import KpiCard from '../components/KpiCard.jsx';
import { Failed, FieldErrors } from '../components/ApiState.jsx';
import { api } from '../api/client.js';
import { useApi } from '../api/useApi.js';
import { qty, stamp } from '../lib/format.js';

/* ============================================================
   INTEGRATION — OUTBOUND SYNC AND EXTERNAL CHANGE REQUESTS
   ============================================================
   Part 2. The direction is still the whole point: the ERP owns
   cost, price, stock, thickness, size and category, and PUSHES
   them outward through server/services/outbox.service.mjs. An
   external system (CASA, behind its own shared secret) cannot
   write the Product Master; it can only ask, as a ChangeRequest,
   and a person with integration:request:approve decides.

   server/services/integrationAdapter.mjs pushes for real once
   EXTERNAL_ERP_API_BASE_URL/EXTERNAL_ERP_API_KEY are configured
   (Render), and falls back to its old deterministic mock result
   otherwise (local dev, this repo's own tests) -- either way this
   dashboard's database, queue and retry are the same real ones.
   ============================================================ */

const TABS = { sync: 'Outbound sync', requests: 'Change requests' };

export default function SyncStatus() {
  const [tab, setTab] = useState('sync');
  return (
    <>
      <div className="page-intro">
        <div>
          <p>
            Every change the ERP has queued to push outward, and every change
            an external system has asked for. The ERP is the master — nothing
            from outside is ever applied without a person deciding.
          </p>
        </div>
      </div>
      <div className="viewbar">
        {Object.entries(TABS).map(([k, label]) => (
          <button key={k} className={'viewtab' + (tab === k ? ' is-on' : '')} onClick={() => setTab(k)}>{label}</button>
        ))}
      </div>
      {tab === 'sync' && <OutboundSync />}
      {tab === 'requests' && <ChangeRequests />}
    </>
  );
}

/* ── outbound sync ───────────────────────────────────────────── */

function OutboundSync() {
  const status = useApi(() => api.integration.status(), []);
  const [statusFilter, setStatusFilter] = useState('');
  const events = useApi(() => api.integration.events({ status: statusFilter || undefined, pageSize: 50 }), [statusFilter]);
  const [busyId, setBusyId] = useState(null);
  const [error, setError] = useState(null);
  const [confirmSync, setConfirmSync] = useState(false);
  const [syncResult, setSyncResult] = useState(null);
  const [confirmImageResync, setConfirmImageResync] = useState(false);
  const [imageResyncResult, setImageResyncResult] = useState(null);
  const [imageResyncBusy, setImageResyncBusy] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const [resetResult, setResetResult] = useState(null);
  const [resetBusy, setResetBusy] = useState(false);

  if (status.error && !status.data) return <Failed error={status.error} onRetry={status.reload} />;
  const s = status.data;

  const retry = async (id) => {
    setBusyId(id); setError(null);
    try {
      await api.integration.retryEvent(id);
      await api.integration.processPending();
      await Promise.all([status.reload(), events.reload()]);
    } catch (err) { setError(err); }
    finally { setBusyId(null); }
  };

  const runFullSync = async () => {
    setError(null);
    try {
      // Queue only — processing is the outbox worker's job (and one
      // opportunistic processPending below). Waiting on a full drain
      // here hung the UI whenever the external CRM was slow or 502.
      const result = await api.integration.runFullSync();
      setSyncResult(result);
      setConfirmSync(false);
      api.integration.processPending().catch(() => {});
      await Promise.all([status.reload(), events.reload()]);
    } catch (err) { setError(err); }
  };

  // processPending only ever does 50 events per call (see
  // server/services/outbox.service.mjs) so a catalogue in the
  // thousands needs it called repeatedly -- looped here instead of
  // asking the server for one long-running call, which would risk
  // timing out a free-tier instance for no benefit: each batch is
  // still its own small, safe unit of work either way. Stops once a
  // batch comes back empty (nothing left due), or after a generous
  // cap so a runaway retry loop can never hang the page forever.
  const runImageResync = async () => {
    setError(null); setImageResyncBusy(true);
    try {
      const queued = await api.integration.runImageResync();
      let processed = 0;
      for (let batch = 0; batch < 500; batch += 1) {
        const { results } = await api.integration.processPending();
        if (results.length === 0) break;
        processed += results.length;
        setImageResyncResult({ ...queued, processed });
        // eslint-disable-next-line no-await-in-loop
        await Promise.all([status.reload(), events.reload()]);
      }
      setImageResyncResult({ ...queued, processed, done: true });
      setConfirmImageResync(false);
    } catch (err) { setError(err); }
    finally { setImageResyncBusy(false); }
  };

  // Clears only this ERP's own record of what has been pushed
  // (IntegrationEvent + WebsiteProductMapping) so the next full sync
  // starts clean and re-sends every product as one fresh push, image
  // field included — never touches Product Master data or stock.
  // The CRM's own copy is left as-is: it upserts by SKU, so the next
  // full sync simply overwrites it rather than duplicating it.
  const runReset = async () => {
    setError(null); setResetBusy(true);
    try {
      const result = await api.integration.resetSync();
      setResetResult(result);
      setSyncResult(null);
      setImageResyncResult(null);
      setConfirmReset(false);
      await Promise.all([status.reload(), events.reload()]);
    } catch (err) { setError(err); }
    finally { setResetBusy(false); }
  };

  return (
    <>
      <div className="grid-4" style={{ marginTop: 14 }}>
        <KpiCard label="Synced" value={qty(s?.syncStatus?.SYNCED ?? 0)} note="confirmed by the adapter" />
        <KpiCard label="Pending" value={qty(s?.events?.PENDING ?? 0)} tone={s?.events?.PENDING ? 'warn' : undefined} note="queued, not yet pushed" />
        <KpiCard label="Failed" value={qty(s?.events?.FAILED ?? 0)} tone={s?.events?.FAILED ? 'danger' : undefined} note="the adapter refused these" />
        <KpiCard label="Change requests" value={qty(s?.pendingChangeRequests ?? 0)} tone={s?.pendingChangeRequests ? 'warn' : undefined} note="waiting on a decision" />
      </div>

      {error && <FieldErrors error={error} />}

      <section className="panel" style={{ marginTop: 16 }}>
        <div className="panel-head">
          <div>
            <h2>Reset sync history</h2>
            <p>
              Clears this ERP&rsquo;s own record of what has already been
              pushed — every outbound event and sync mapping — so the next
              full sync sends every product fresh, in one push, image
              included. Never touches Product Master data or stock. The
              CRM&rsquo;s own copy of earlier pushes is left as-is: it
              upserts by SKU, so a fresh push overwrites it rather than
              duplicating it.
            </p>
          </div>
          <button className="btn btn-danger" disabled={resetBusy} onClick={() => setConfirmReset(true)}>
            {resetBusy ? 'Resetting…' : 'Reset sync history'}
          </button>
        </div>
        {resetResult && (
          <div className="panel-body">
            <p>
              <strong>{resetResult.eventsDeleted}</strong> outbound event(s) cleared.{' '}
              <strong>{resetResult.mappingsDeleted}</strong> sync mapping(s) cleared.
            </p>
          </div>
        )}
      </section>

      <section className="panel" style={{ marginTop: 16 }}>
        <div className="panel-head">
          <div>
            <h2>Initial full sync</h2>
            <p>
              Queues every active, complete product for its first push. A
              product missing what the adapter needs is reported, never
              guessed at — nothing is sent for it. Never moves stock.
            </p>
          </div>
          <button className="btn btn-primary" onClick={() => setConfirmSync(true)}>Run initial full sync</button>
        </div>
        {syncResult && (
          <div className="panel-body">
            <p><strong>{syncResult.queued}</strong> product(s) queued. <strong>{syncResult.blocked.length}</strong> blocked.</p>
            {syncResult.blocked.length > 0 && (
              <div className="table-scroll">
                <table className="table">
                  <thead><tr><th>SKU</th><th>Product</th><th>Missing</th></tr></thead>
                  <tbody>
                    {syncResult.blocked.slice(0, 50).map((b) => (
                      <tr key={b.id}><td><span className="sku">{b.sku}</span></td><td>{b.name}</td><td className="tiny muted">{b.missingFields.join(', ')}</td></tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </section>

      <section className="panel" style={{ marginTop: 16 }}>
        <div className="panel-head">
          <div>
            <h2>Push images to the CRM</h2>
            <p>
              Re-queues every active, ready product so the CRM also gets its
              image — including products already sent before images were
              supported. Never moves stock; safe to run more than once.
            </p>
          </div>
          <button className="btn btn-primary" disabled={imageResyncBusy} onClick={() => setConfirmImageResync(true)}>
            {imageResyncBusy ? 'Pushing images…' : 'Push images to CRM'}
          </button>
        </div>
        {imageResyncResult && (
          <div className="panel-body">
            <p>
              <strong>{imageResyncResult.queued}</strong> product(s) queued.{' '}
              <strong>{imageResyncResult.blocked.length}</strong> blocked.{' '}
              <strong>{imageResyncResult.processed ?? 0}</strong> processed so far
              {imageResyncResult.done ? ' — done.' : '…'}
            </p>
            {imageResyncResult.blocked.length > 0 && (
              <div className="table-scroll">
                <table className="table">
                  <thead><tr><th>SKU</th><th>Product</th><th>Missing</th></tr></thead>
                  <tbody>
                    {imageResyncResult.blocked.slice(0, 50).map((b) => (
                      <tr key={b.id}><td><span className="sku">{b.sku}</span></td><td>{b.name}</td><td className="tiny muted">{b.missingFields.join(', ')}</td></tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </section>

      <section className="panel" style={{ marginTop: 16 }}>
        <div className="panel-head">
          <div><h2>Outbound events</h2></div>
          <select className="select" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} aria-label="Status">
            <option value="">All statuses</option>
            <option value="PENDING">Pending</option>
            <option value="SENT">Sent</option>
            <option value="FAILED">Failed</option>
            <option value="SKIPPED">Skipped</option>
          </select>
        </div>
        <div className="panel-body">
          <div className="table-scroll">
            <table className="table">
              <thead>
                <tr><th>When</th><th>Type</th><th className="right">Attempts</th><th>Status</th><th>Error</th><th /></tr>
              </thead>
              <tbody>
                {(events.data?.rows ?? []).map((e) => (
                  <tr key={e.id}>
                    <td className="tiny muted">{stamp(e.createdAt)}</td>
                    <td>{e.eventType}</td>
                    <td className="right num">{e.attempts}</td>
                    <td><StatusPill tone={e.status === 'SENT' ? 'ok' : e.status === 'FAILED' ? 'danger' : e.status === 'SKIPPED' ? 'inert' : 'warn'}>{e.status}</StatusPill></td>
                    <td className="tiny" style={{ color: e.lastError ? 'var(--danger)' : undefined }}>{e.lastError ?? '—'}</td>
                    <td className="right">
                      {e.status === 'FAILED' && (
                        <button className="btn btn-sm" disabled={busyId === e.id} onClick={() => retry(e.id)}>Retry</button>
                      )}
                    </td>
                  </tr>
                ))}
                {(events.data?.rows ?? []).length === 0 && !events.loading && (
                  <tr><td colSpan={6} className="muted">No events.</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      <Modal
        open={confirmSync}
        onClose={() => setConfirmSync(false)}
        title="Run the initial full sync?"
        subtitle="Every active product that is ready gets queued for its first push."
        footer={(
          <>
            <button className="btn" onClick={() => setConfirmSync(false)}>Cancel</button>
            <button className="btn btn-primary" onClick={runFullSync}>Yes, queue it</button>
          </>
        )}
      >
        <p>This never moves stock and never creates a stock ledger entry — it only queues outbound sync events.</p>
      </Modal>

      <Modal
        open={confirmImageResync}
        onClose={() => setConfirmImageResync(false)}
        title="Push images to the CRM?"
        subtitle="Every active, ready product is re-queued, including ones already sent before images existed."
        footer={(
          <>
            <button className="btn" onClick={() => setConfirmImageResync(false)}>Cancel</button>
            <button className="btn btn-primary" disabled={imageResyncBusy} onClick={runImageResync}>Yes, push images</button>
          </>
        )}
      >
        <p>This never moves stock and never creates a stock ledger entry — it only re-queues outbound sync events. A large catalogue is processed in batches; leave this page open until it reports done.</p>
      </Modal>

      <Modal
        open={confirmReset}
        onClose={() => setConfirmReset(false)}
        title="Reset sync history?"
        subtitle="Clears every outbound event and sync mapping this ERP has recorded."
        footer={(
          <>
            <button className="btn" onClick={() => setConfirmReset(false)}>Cancel</button>
            <button className="btn btn-danger" disabled={resetBusy} onClick={runReset}>Yes, reset it</button>
          </>
        )}
      >
        <p>This never touches Product Master data (Google Sheet/Drive-sourced) and never moves stock — it only clears this ERP&rsquo;s own sync bookkeeping. Run &ldquo;Run initial full sync&rdquo; afterward to push every product fresh, with its image, in one go.</p>
      </Modal>
    </>
  );
}

/* ── change requests ─────────────────────────────────────────── */

function ChangeRequests() {
  const [statusFilter, setStatusFilter] = useState('PENDING');
  const list = useApi(() => api.integration.changeRequests.list({ status: statusFilter || undefined }), [statusFilter]);
  const [deciding, setDeciding] = useState(null); // { request, action }
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  if (list.error && !list.data) return <Failed error={list.error} onRetry={list.reload} />;
  const rows = list.data?.rows ?? [];

  const decide = async () => {
    setBusy(true); setError(null);
    try {
      if (deciding.action === 'approve') await api.integration.changeRequests.approve(deciding.request.id, note || undefined);
      else await api.integration.changeRequests.reject(deciding.request.id, note);
      setDeciding(null); setNote('');
      await list.reload();
    } catch (err) { setError(err); }
    finally { setBusy(false); }
  };

  return (
    <section className="panel" style={{ marginTop: 14 }}>
      <div className="panel-head">
        <div>
          <h2>External change requests</h2>
          <p>Never applied automatically. Approving one runs it through the exact same product update a person typing into the Product Master uses.</p>
        </div>
        <select className="select" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} aria-label="Status">
          <option value="PENDING">Pending</option>
          <option value="APPROVED">Approved</option>
          <option value="REJECTED">Rejected</option>
          <option value="">All</option>
        </select>
      </div>
      <div className="panel-body">
        <div className="table-scroll">
          <table className="table">
            <thead>
              <tr><th>From</th><th>SKU</th><th>Field</th><th>Was</th><th>Requested</th><th>Reason</th><th>Status</th><th /></tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id}>
                  <td>{r.sourceSystem}</td>
                  <td><span className="sku">{r.product?.sku}</span></td>
                  <td>{r.field}</td>
                  <td className="tiny muted">{r.previousValue ?? '—'}</td>
                  <td><strong>{r.requestedValue}</strong></td>
                  <td className="tiny muted">{r.reason ?? '—'}</td>
                  <td><StatusPill tone={r.status === 'APPROVED' ? 'ok' : r.status === 'REJECTED' ? 'danger' : 'warn'}>{r.status}</StatusPill></td>
                  <td className="right">
                    {r.status === 'PENDING' && (
                      <>
                        <button className="btn btn-sm" onClick={() => setDeciding({ request: r, action: 'approve' })}>Approve</button>
                        {' '}
                        <button className="btn btn-sm btn-danger" onClick={() => setDeciding({ request: r, action: 'reject' })}>Reject</button>
                      </>
                    )}
                  </td>
                </tr>
              ))}
              {rows.length === 0 && !list.loading && <tr><td colSpan={8} className="muted">No requests.</td></tr>}
            </tbody>
          </table>
        </div>
      </div>

      <Modal
        open={!!deciding}
        onClose={() => { setDeciding(null); setNote(''); }}
        title={deciding ? (deciding.action === 'approve' ? 'Approve' : 'Reject') + ' this request?' : ''}
        subtitle={deciding ? deciding.request.sourceSystem + ' wants ' + deciding.request.field + ' = ' + deciding.request.requestedValue + ' on ' + deciding.request.product?.sku : ''}
        footer={(
          <>
            <button className="btn" onClick={() => { setDeciding(null); setNote(''); }} disabled={busy}>Cancel</button>
            <button className={'btn btn-primary' + (deciding?.action === 'reject' ? ' btn-danger' : '')} onClick={decide} disabled={busy || (deciding?.action === 'reject' && !note.trim())}>
              {busy ? 'Saving…' : (deciding?.action === 'approve' ? 'Approve' : 'Reject')}
            </button>
          </>
        )}
      >
        <FieldErrors error={error} />
        <div className="field">
          <label htmlFor="cr-note">{deciding?.action === 'reject' ? 'Reason (required)' : 'Note (optional)'}</label>
          <textarea id="cr-note" className="textarea" rows={3} value={note} onChange={(e) => setNote(e.target.value)} />
        </div>
      </Modal>
    </section>
  );
}
