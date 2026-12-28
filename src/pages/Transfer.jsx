import { useEffect, useRef, useState } from 'react';
import StatusPill from '../components/StatusPill.jsx';
import Modal from '../components/Modal.jsx';
import { Failed, FieldErrors } from '../components/ApiState.jsx';
import { api } from '../api/client.js';
import { useApi } from '../api/useApi.js';
import { qty, stamp } from '../lib/format.js';

/* ============================================================
   IMPORT MANAGEMENT — CONNECTED
   ============================================================
   Upload the catalogue sheet, see exactly what would happen,
   then decide. Nothing is written to the Product Master until
   the preview has been confirmed.

   Nothing on this screen is mocked. The Google Sheets panel reads
   GET /imports/sources' own `available` flag and only offers a
   button once ERP_GOOGLE_SHEET_ID and ERP_GOOGLE_SERVICE_ACCOUNT
   are both configured server-side; until then it says so and
   offers no button rather than one that always fails.
   ============================================================ */

const BATCH_TONE = {
  CREATED: 'info', READING: 'info', VALIDATING: 'info', PREVIEW_READY: 'warn',
  IMPORTING: 'warn', COMPLETED: 'ok', COMPLETED_WITH_ERRORS: 'warn',
  FAILED: 'danger', CANCELLED: 'inert',
};

const ROW_TONE = {
  PENDING: 'info', VALID: 'ok', IMPORTED: 'ok',
  SKIPPED_DUPLICATE: 'inert', SKIPPED_EXISTING: 'inert',
  INCOMPLETE: 'warn', REVIEW_REQUIRED: 'warn',
  REJECTED: 'danger', FAILED: 'danger',
};

const ROW_LABEL = {
  PENDING: 'Pending', VALID: 'Will import', IMPORTED: 'Imported',
  SKIPPED_DUPLICATE: 'Duplicate', SKIPPED_EXISTING: 'Already here',
  INCOMPLETE: 'Incomplete', REVIEW_REQUIRED: 'Needs review',
  REJECTED: 'Rejected', FAILED: 'Failed',
};

const RECONCILIATION_TONE = { PASSED: 'ok', FAILED: 'danger', UNVERIFIED: 'warn', NOT_RUN: 'info' };

const EXECUTION_TONE = {
  RUNNING: 'warn', COMPLETED: 'ok', COMPLETED_WITH_ERRORS: 'warn',
  ABORTED_FOR_SAFETY: 'danger', FAILED: 'danger',
};

export default function Transfer() {
  const [tab, setTab] = useState('import');
  const [openBatchId, setOpenBatchId] = useState(null);
  const [openExecutionId, setOpenExecutionId] = useState(null);

  return (
    <>
      <div className="page-intro">
        <div>
          <p>
            Loading the catalogue pipeline&rsquo;s output into the ERP. The
            spreadsheet is an interim source, not a second Product Master:
            everything comes in one way, once, and the ERP keeps the record.
          </p>
        </div>
      </div>

      <div className="viewbar">
        <button className={'viewtab' + (tab === 'import' ? ' is-on' : '')} onClick={() => setTab('import')}>
          New import
        </button>
        <button className={'viewtab' + (tab === 'history' ? ' is-on' : '')} onClick={() => setTab('history')}>
          Import history
        </button>
        <button className={'viewtab' + (tab === 'scheduler' ? ' is-on' : '')} onClick={() => setTab('scheduler')}>
          Scheduled import
        </button>
        <button className={'viewtab' + (tab === 'export' ? ' is-on' : '')} onClick={() => setTab('export')}>
          Export
        </button>
      </div>

      {tab === 'import' && <NewImport onOpenBatch={setOpenBatchId} />}
      {tab === 'history' && <History onOpenBatch={setOpenBatchId} />}
      {tab === 'scheduler' && <SchedulerTab onOpenExecution={setOpenExecutionId} />}
      {tab === 'export' && <ExportNotBuilt />}

      {openBatchId && <BatchDetail id={openBatchId} onClose={() => setOpenBatchId(null)} />}
      {openExecutionId && <ExecutionDetail id={openExecutionId} onClose={() => setOpenExecutionId(null)} />}
    </>
  );
}

/* ── export: honestly not built ──────────────────────────────── */

function ExportNotBuilt() {
  return (
    <div className="panel placeholder">
      <span className="placeholder-flag">Not built in this phase</span>
      <h2>Export</h2>
      <p className="placeholder-purpose">
        This phase built the import engine. Export — taking a dated snapshot of
        the Product Master out as a spreadsheet — has not been implemented, and
        the buttons the earlier prototype showed for it have been removed rather
        than left looking functional.
      </p>
      <p className="placeholder-note">
        The rule it will keep when it is built is the one the import already
        keeps: an export is a <em>read-only, dated snapshot</em>, never a
        round-trip. A spreadsheet that can be edited and loaded back would make
        it a second Product Master, and two places that both decide a price will
        disagree.
      </p>
    </div>
  );
}

/* ── choosing a source and uploading ─────────────────────────── */

function NewImport({ onOpenBatch }) {
  const sources = useApi(() => api.imports.sources(), []);
  const google = useApi(() => api.google.status(), []);
  const fileInput = useRef(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [inspection, setInspection] = useState(null);
  const [file, setFile] = useState(null);
  const [sheetBusy, setSheetBusy] = useState(false);
  const [sheetError, setSheetError] = useState(null);
  const [sheetTab, setSheetTab] = useState('');

  const sheetsConfigured = !!google.data?.sheets.configured;
  const tabs = useApi(() => api.google.sheetTabs(), [sheetsConfigured], { skip: !sheetsConfigured });

  if (sources.error) return <Failed error={sources.error} onRetry={sources.reload} />;

  const excel = sources.data?.sources.find((s) => s.type === 'EXCEL_UPLOAD');
  const sheets = sources.data?.sources.find((s) => s.type === 'GOOGLE_SHEETS');

  const choose = async (chosen) => {
    setFile(chosen);
    setInspection(null);
    setError(null);
    if (!chosen) return;
    setBusy(true);
    try { setInspection(await api.imports.inspect(chosen)); }
    catch (err) { setError(err); }
    finally { setBusy(false); }
  };

  const upload = async () => {
    setBusy(true); setError(null);
    try {
      const { batchId } = await api.imports.upload(file);
      onOpenBatch(batchId);
      setFile(null);
      setInspection(null);
      if (fileInput.current) fileInput.current.value = '';
    } catch (err) { setError(err); }
    finally { setBusy(false); }
  };

  const readSheet = async () => {
    setSheetBusy(true); setSheetError(null);
    try {
      const { batchId } = await api.imports.googleSheets(sheetTab || undefined);
      onOpenBatch(batchId);
    } catch (err) { setSheetError(err); }
    finally { setSheetBusy(false); }
  };

  return (
    <div className="stack">
      <div className="grid-2">
        {/* ── Excel: the path that works ──────────────────── */}
        <section className="panel">
          <div className="panel-head">
            <div>
              <h2>Excel or CSV upload</h2>
              <p>Tested end to end</p>
            </div>
            <StatusPill tone="ok">Available</StatusPill>
          </div>
          <div className="panel-body stack">
            <p className="tiny muted">
              Open the catalogue Google Sheet, choose the <strong>MASTER</strong> tab, then
              File → Download → Microsoft Excel. Upload the file here.
              {excel && <> Up to {Math.round(excel.maxBytes / 1048576)} MB; {excel.accepts.join(', ')}.</>}
            </p>

            <div className="field">
              <label htmlFor="imp-file">Spreadsheet</label>
              <input
                id="imp-file"
                ref={fileInput}
                className="input"
                type="file"
                accept=".xlsx,.xlsm,.csv"
                onChange={(e) => choose(e.target.files?.[0] ?? null)}
              />
            </div>

            {error && <FieldErrors error={error} />}

            {inspection && (
              <div className={'notice ' + (inspection.analysis.hasEssentials ? 'notice-info' : 'notice-warn')}>
                <span aria-hidden="true">●</span>
                <div>
                  <strong>
                    {inspection.sheetName} — {qty(inspection.rowCount)} row(s),{' '}
                    {inspection.analysis.recognised} of {inspection.analysis.expected} known columns.
                  </strong>
                  {!inspection.analysis.hasEssentials && (
                    <div style={{ marginTop: 4 }}>
                      This does not look like the MASTER tab: Brand, Product Name and a size
                      column are what the importer needs, and at least one is absent. You can
                      still upload it — every row will simply be reported as incomplete.
                    </div>
                  )}
                  {inspection.analysis.unknownColumns.length > 0 && (
                    <div className="tiny" style={{ marginTop: 4 }}>
                      Columns the ERP does not know, and will ignore:{' '}
                      {inspection.analysis.unknownColumns.slice(0, 6).join(', ')}
                      {inspection.analysis.unknownColumns.length > 6 && ' …'}
                    </div>
                  )}
                </div>
              </div>
            )}

            <button className="btn btn-primary" disabled={!file || busy} onClick={upload}>
              {busy ? 'Reading…' : 'Read and preview'}
            </button>
            <p className="tiny muted">
              Reading does not import anything. You will see exactly what would happen
              and have to confirm it.
            </p>
          </div>
        </section>

        {/* ── Sheets: a real button once configured, nothing invented when it is not ── */}
        <section className="panel">
          <div className="panel-head">
            <div>
              <h2>Connected Google Sheet</h2>
              <p>{sheets?.available ? 'Reads the sheet live, on demand' : 'Not available in this environment'}</p>
            </div>
            <StatusPill tone={sheets?.available ? 'ok' : 'inert'}>
              {sheets?.available ? 'Available' : 'Unavailable'}
            </StatusPill>
          </div>
          <div className="panel-body stack">
            {sheets?.available ? (
              <>
                <p className="tiny muted">
                  Reads a tab of the configured spreadsheet directly, right now — nothing is
                  uploaded from this screen.
                </p>
                {tabs.data?.tabs.length > 0 && (
                  <div className="field">
                    <label htmlFor="imp-sheet-tab">Tab</label>
                    {/* The picker starts on the configured tab, not on
                        whichever happens to sort first. An empty
                        `sheetTab` means "whatever ERP_GOOGLE_SHEET_TAB
                        says", and that is what the import then reads --
                        but a <select> with no matching option shows its
                        FIRST one, so the screen used to name MASTER while
                        the import read a different tab entirely. */}
                    <select
                      id="imp-sheet-tab"
                      className="input"
                      value={sheetTab || tabs.data.tabs.find((t) => t.isConfiguredTab)?.title || tabs.data.tabs[0].title}
                      onChange={(e) => setSheetTab(e.target.value)}
                    >
                      {tabs.data.tabs.map((t) => (
                        <option key={t.title} value={t.title}>
                          {t.title}{t.isConfiguredTab ? ' (default)' : ''} — {qty(t.rowCount)} row(s)
                        </option>
                      ))}
                    </select>
                  </div>
                )}
                {sheetError && <FieldErrors error={sheetError} />}
                <button className="btn btn-primary" disabled={sheetBusy} onClick={readSheet}>
                  {sheetBusy ? 'Reading…' : 'Read and preview'}
                </button>
                <p className="tiny muted">
                  Reading does not import anything. You will see exactly what would happen
                  and have to confirm it.
                </p>
              </>
            ) : (
              <>
                <div className="notice notice-warn">
                  <span aria-hidden="true">●</span>
                  <div>
                    <strong>Not connected.</strong>{' '}
                    The importer knows the MASTER tab&rsquo;s real column list — it was read out of
                    the extraction pipeline&rsquo;s own source — but no credentials and no spreadsheet
                    id are configured here, so nothing has ever been read from it.
                  </div>
                </div>
                {sheets?.missingConfiguration?.length > 0 && (
                  <div>
                    <p className="kpi-label" style={{ marginBottom: 6 }}>Missing configuration</p>
                    <ul className="tiny" style={{ margin: 0, paddingLeft: 18 }}>
                      {sheets.missingConfiguration.map((m) => <li key={m}><code>{m}</code></li>)}
                    </ul>
                  </div>
                )}
                <p className="tiny muted">
                  Until it is configured, use the Excel export on the left —
                  it reads the same columns and is tested.
                </p>
                {/* No button while unconfigured. One that always
                    fails is worse than none. */}
              </>
            )}
          </div>
        </section>

        <DriveSyncPanel drive={google.data?.drive} checkFailed={!!google.error} onOpenBatch={onOpenBatch} />
      </div>

      {sources.data && (
        <section className="panel">
          <div className="panel-head">
            <div>
              <h2>What the source does not carry</h2>
              <p>Why an imported product arrives without these</p>
            </div>
          </div>
          <div className="panel-body">
            <div className="detail-grid">
              {Object.entries(sources.data.fieldsNotInSource).map(([field, why]) => (
                <div className="detail-row" key={field} style={{ gridColumn: '1 / -1' }}>
                  <span className="detail-label">{field}</span>
                  <span className="detail-value" style={{ textAlign: 'left', fontWeight: 400, maxWidth: '72ch' }}>
                    {why}
                  </span>
                </div>
              ))}
            </div>
          </div>
        </section>
      )}
    </div>
  );
}

/* ── Google Drive: images and catalog structure ──────────────── */

/**
 * Preview is read-only (nothing created or changed); Run sync is
 * the one write, through the same ImportBatch history as an Excel
 * or Google Sheets import -- its result opens in the same batch
 * detail modal as either of those.
 */
function DriveSyncPanel({ drive, checkFailed, onOpenBatch }) {
  const [previewing, setPreviewing] = useState(false);
  const [previewError, setPreviewError] = useState(null);
  const [preview, setPreview] = useState(null);
  const [syncing, setSyncing] = useState(false);
  const [syncError, setSyncError] = useState(null);

  // Either the check genuinely came back unconfigured, or the
  // check itself failed -- both render as "not available" rather
  // than leaving the pill reading "Checking..." forever.
  const google = checkFailed ? { configured: false, missing: [] } : drive;

  const runPreview = async () => {
    setPreviewing(true); setPreviewError(null);
    try { setPreview(await api.google.drivePreview()); }
    catch (err) { setPreviewError(err); }
    finally { setPreviewing(false); }
  };

  const runSync = async () => {
    setSyncing(true); setSyncError(null);
    try {
      const { batchId } = await api.google.driveSync();
      onOpenBatch(batchId);
      setPreview(null);
    } catch (err) { setSyncError(err); }
    finally { setSyncing(false); }
  };

  return (
    <section className="panel">
      <div className="panel-head">
        <div>
          <h2>Google Drive — images &amp; catalog structure</h2>
          <p>{google?.configured ? 'Reads the folder tree live, on demand' : 'Not available in this environment'}</p>
        </div>
        <StatusPill tone={google?.configured ? 'ok' : 'inert'}>
          {google ? (google.configured ? 'Available' : 'Unavailable') : 'Checking…'}
        </StatusPill>
      </div>
      <div className="panel-body stack">
        {google?.configured ? (
          <>
            <p className="tiny muted">
              Finds every Brand folder, every Catalog/Collection folder under it, and every
              image in each — and matches them to the Product Master by name or SKU. Nothing
              is guessed: an image that does not match exactly is left for review, never
              applied. This never touches thickness, MRP, Selling or stock.
            </p>

            {previewError && <FieldErrors error={previewError} />}
            <button className="btn" disabled={previewing} onClick={runPreview}>
              {previewing ? 'Reading Drive…' : 'Preview'}
            </button>

            {preview && (
              <div className="notice notice-info">
                <span aria-hidden="true">●</span>
                <div>
                  <strong>
                    {qty(preview.brandsFound)} brand(s), {qty(preview.catalogsFound)} catalog(s).
                  </strong>
                  <ul className="tiny" style={{ margin: '6px 0 0', paddingLeft: 18 }}>
                    {preview.brands.map((b) => (
                      <li key={b.driveFolderId}>
                        {b.name} — {b.action === 'CREATE' ? 'new brand' : b.action === 'MATCHED' ? 'matches an existing brand' : 'already linked'}
                        {b.catalogs.length > 0 && (
                          <ul style={{ margin: '2px 0 0', paddingLeft: 18 }}>
                            {b.catalogs.map((c) => (
                              <li key={c.driveFolderId}>
                                {c.name} — {c.action === 'CREATE' ? 'new catalog' : c.action === 'MATCHED' ? 'matches an existing catalog' : 'already linked'}
                                {c.imagesNeedingReview > 0 && (
                                  <> · {c.imagesNeedingReview} image(s) need review</>
                                )}
                                {c.imagesWithoutProduct > 0 && (
                                  <> · {c.imagesWithoutProduct} image(s) match no product in Product Master yet</>
                                )}
                              </li>
                            ))}
                          </ul>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            )}

            {syncError && <FieldErrors error={syncError} />}
            <button className="btn btn-primary" disabled={syncing || !preview} onClick={runSync}>
              {syncing ? 'Syncing…' : 'Run sync'}
            </button>
            <p className="tiny muted">Preview first — the button stays off until you have.</p>
          </>
        ) : (
          <>
            <div className="notice notice-warn">
              <span aria-hidden="true">●</span>
              <div>
                <strong>Not connected.</strong>{' '}
                No Drive root folder and/or no service account are configured here, so
                nothing has ever been read from Drive.
              </div>
            </div>
            {google?.missing?.length > 0 && (
              <div>
                <p className="kpi-label" style={{ marginBottom: 6 }}>Missing configuration</p>
                <ul className="tiny" style={{ margin: 0, paddingLeft: 18 }}>
                  {google.missing.map((m) => <li key={m}><code>{m}</code></li>)}
                </ul>
              </div>
            )}
          </>
        )}
      </div>
    </section>
  );
}

/* ── history ─────────────────────────────────────────────────── */

function History({ onOpenBatch }) {
  const list = useApi(() => api.imports.batches({ pageSize: 50 }), []);
  const [confirmCasaCleanup, setConfirmCasaCleanup] = useState(false);
  const [casaCleanupBusy, setCasaCleanupBusy] = useState(false);
  const [casaCleanupResult, setCasaCleanupResult] = useState(null);
  const [casaCleanupError, setCasaCleanupError] = useState(null);

  const runCasaCleanup = async () => {
    setCasaCleanupBusy(true); setCasaCleanupError(null);
    try {
      const result = await api.imports.casaCleanup();
      setCasaCleanupResult(result);
      setConfirmCasaCleanup(false);
      await list.reload();
    } catch (err) { setCasaCleanupError(err); }
    finally { setCasaCleanupBusy(false); }
  };

  const [confirmSeedCleanup, setConfirmSeedCleanup] = useState(false);
  const [seedCleanupBusy, setSeedCleanupBusy] = useState(false);
  const [seedCleanupResult, setSeedCleanupResult] = useState(null);
  const [seedCleanupError, setSeedCleanupError] = useState(null);

  const runSeedCleanup = async () => {
    setSeedCleanupBusy(true); setSeedCleanupError(null);
    try {
      const result = await api.imports.seedDemoCleanup();
      setSeedCleanupResult(result);
      setConfirmSeedCleanup(false);
      await list.reload();
    } catch (err) { setSeedCleanupError(err); }
    finally { setSeedCleanupBusy(false); }
  };

  if (list.error) return <Failed error={list.error} onRetry={list.reload} />;

  const rows = list.data?.rows ?? [];
  const casaBatches = rows.filter((b) => b.sourceType === 'CASA_PUSH').length;

  return (
    <>
      <section className="panel" style={{ marginBottom: 16 }}>
        <div className="panel-head">
          <div>
            <h2>Remove legacy CASA-pushed products</h2>
            <p>
              Archives every product that only exists because the separate
              CASA integration pushed it in, from before this build existed
              ({casaBatches} such batch(es) on this page). Never touches a
              product a CASA row only matched — only ones it created. Never
              deletes: archiving removes a product from the Product Master,
              Catalogue Structure and any future CRM push, while keeping its
              history intact. Safe to run more than once.
            </p>
          </div>
          <button className="btn btn-danger" disabled={casaCleanupBusy} onClick={() => setConfirmCasaCleanup(true)}>
            {casaCleanupBusy ? 'Removing…' : 'Remove CASA-pushed products'}
          </button>
        </div>
        {casaCleanupError && <div className="panel-body"><FieldErrors error={casaCleanupError} /></div>}
        {casaCleanupResult && (
          <div className="panel-body">
            <p>
              <strong>{casaCleanupResult.batchesFound}</strong> CASA batch(es) found.{' '}
              <strong>{casaCleanupResult.productsArchived}</strong> product(s) archived.{' '}
              <strong>{casaCleanupResult.alreadyArchived}</strong> were already archived.
            </p>
          </div>
        )}
      </section>

      <Modal
        open={confirmCasaCleanup}
        onClose={() => setConfirmCasaCleanup(false)}
        title="Remove CASA-pushed products?"
        subtitle="Archives every product the legacy CASA integration created, nothing else."
        footer={(
          <>
            <button className="btn" onClick={() => setConfirmCasaCleanup(false)}>Cancel</button>
            <button className="btn btn-danger" disabled={casaCleanupBusy} onClick={runCasaCleanup}>Yes, remove them</button>
          </>
        )}
      >
        <p>This never deletes anything and never touches stock — it only archives products, which hides them from the Product Master, Catalogue Structure and future CRM pushes while preserving their history.</p>
      </Modal>

      <section className="panel" style={{ marginBottom: 16 }}>
        <div className="panel-head">
          <div>
            <h2>Remove sample seed products</h2>
            <p>
              Archives the 14 sample products a freshly-seeded database
              starts with (SKUs DV-1001 through DV-1014), now that the
              real catalogue has come in from Google Sheets/Drive. Never
              touches the seed's Brands or Collections (a real brand like
              Morson can be the very same row) — only its sample products.
              Never deletes. Safe to run more than once.
            </p>
          </div>
          <button className="btn btn-danger" disabled={seedCleanupBusy} onClick={() => setConfirmSeedCleanup(true)}>
            {seedCleanupBusy ? 'Removing…' : 'Remove seed demo products'}
          </button>
        </div>
        {seedCleanupError && <div className="panel-body"><FieldErrors error={seedCleanupError} /></div>}
        {seedCleanupResult && (
          <div className="panel-body">
            <p>
              <strong>{seedCleanupResult.productsFound}</strong> seed product(s) found.{' '}
              <strong>{seedCleanupResult.productsArchived}</strong> archived.{' '}
              <strong>{seedCleanupResult.alreadyArchived}</strong> were already archived.
            </p>
          </div>
        )}
      </section>

      <Modal
        open={confirmSeedCleanup}
        onClose={() => setConfirmSeedCleanup(false)}
        title="Remove sample seed products?"
        subtitle="Archives the 14 fixed demo SKUs prisma/seed.mjs creates, nothing else."
        footer={(
          <>
            <button className="btn" onClick={() => setConfirmSeedCleanup(false)}>Cancel</button>
            <button className="btn btn-danger" disabled={seedCleanupBusy} onClick={runSeedCleanup}>Yes, remove them</button>
          </>
        )}
      >
        <p>This never deletes anything — it only archives the seed's own sample products, which hides them from the Product Master, Catalogue Structure and Dashboard while preserving their history.</p>
      </Modal>

      <section className="panel">
        <div className="panel-head">
          <div>
            <h2>Every import ever run</h2>
            <p>Never deleted — where a product came from has to stay answerable</p>
          </div>
          <button className="btn btn-sm" onClick={list.reload}>Refresh</button>
        </div>
      <div className="table-scroll">
        <table className="table">
          <thead>
            <tr>
              <th>Batch</th><th>Source</th><th>When</th>
              <th className="right">Read</th><th className="right">Imported</th>
              <th className="right">Dup</th><th className="right">Incomplete</th>
              <th className="right">Review</th><th className="right">Failed</th>
              <th>Reconciliation</th><th>Status</th><th />
            </tr>
          </thead>
          <tbody>
            {rows.map((b) => (
              <tr key={b.id}>
                <td><span className="sku">{b.batchNo}</span></td>
                <td>
                  {b.sourceRef}
                  <div className="tiny muted">{b.sourceSheet}</div>
                </td>
                <td className="tiny">{stamp(b.startedAt)}</td>
                <td className="right num">{qty(b.sourceRowsRead)}</td>
                <td className="right num">{qty(b.counts.imported)}</td>
                <td className="right num">{qty(b.counts.duplicate + b.counts.existing)}</td>
                <td className="right num">{qty(b.counts.incomplete)}</td>
                <td className="right num">{qty(b.counts.review)}</td>
                <td className="right num">{qty(b.counts.failed)}</td>
                <td>
                  <StatusPill tone={RECONCILIATION_TONE[b.reconciliation]} title={b.reconciliationNote ?? undefined}>
                    {b.reconciliation}
                  </StatusPill>
                </td>
                <td><StatusPill tone={BATCH_TONE[b.status]}>{b.status.replace(/_/g, ' ')}</StatusPill></td>
                <td className="right">
                  <button className="btn btn-sm" onClick={() => onOpenBatch(b.id)}>Open</button>
                </td>
              </tr>
            ))}
            {rows.length === 0 && !list.loading && (
              <tr><td colSpan={12} className="muted">Nothing imported yet.</td></tr>
            )}
          </tbody>
        </table>
      </div>
      <div className="table-foot">
        <span>{list.data?.total ?? 0} batch(es){list.loading && ' · refreshing'}</span>
      </div>
    </section>
    </>
  );
}

/* ── one batch: preview, confirm, retry ──────────────────────── */

/* What a run changed, in the words of the thing it changed.
   Every count here is one the engine already returned and this
   screen already discarded. The zero case is the important one:
   "nothing left to fill in" is a real answer, and saying it is
   the difference between a button that works and a button that
   looks broken. */
function RunOutcome({ outcome }) {
  const lines = [
    [outcome.imported, 'product(s) imported'],
    [outcome.productsRestored, 'product(s) brought back from the Bin'],
    [outcome.imagesBackfilled, 'missing image(s) filled in'],
    [outcome.collectionsBackfilled, 'product(s) placed into their catalog'],
    [outcome.brandsCorrected, 'product(s) moved to the brand the sheet names'],
    [outcome.productsArchived, 'product(s) archived -- the sheet no longer names them'],
  ].filter(([n]) => (n ?? 0) > 0);

  return (
    <div className="callout" style={{ marginBottom: 12 }}>
      {lines.length === 0
        ? (
          <p>
            <strong>Nothing left to fill in.</strong> Every product these rows name already has
            its image and its place in a catalog, so this run had nothing to change.
          </p>
        )
        : <p><strong>Done.</strong> {lines.map(([n, what]) => qty(n) + ' ' + what).join(', ')}.</p>}

      {(outcome.catalogueUnmatched ?? 0) > 0 && (
        <p className="muted" style={{ marginTop: 6 }}>
          {qty(outcome.catalogueUnmatched)} product(s) stayed out of Catalogue Structure: the
          catalogue each one names matches no folder under its brand, or matches several that its
          size cannot tell apart. Place those by hand, or rename the Drive folder to match what
          the sheet calls it.
        </p>
      )}

      {(outcome.codeCollisions ?? 0) > 0 && (
        <p className="muted" style={{ marginTop: 6 }}>
          {qty(outcome.codeCollisions)} row(s) could not be imported because the product code
          their details produce is already another product&rsquo;s. Two products whose brand,
          name, size, finish and colour all read the same cannot be told apart by the code
          format.
        </p>
      )}
    </div>
  );
}

function BatchDetail({ id, onClose }) {
  const [filter, setFilter] = useState('');
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState(null);
  const [error, setError] = useState(null);
  const [includeReviewed, setIncludeReviewed] = useState(false);

  /* Two of the tabs are the same row status told apart by
     whether the row names a product it matched, so the filter
     carries both halves and is split here. */
  const [filterStatus, filterKind] = (filter || '').split(':');
  const preview = useApi(
    () => api.imports.preview(id, {
      pageSize: 200,
      status: filterStatus || undefined,
      duplicateKind: filterKind || undefined,
    }),
    [id, filter],
  );

  /* WHAT THE RUN ACTUALLY DID.
     "Fill in missing images/catalogs" reports counts -- images
     filled, products placed into a catalog, products restored --
     and this used to throw all of them away. The row statuses it
     works on do not change (a row that matched an existing
     product still matched one), so the button came back looking
     exactly as before and the only honest reading was "nothing
     happened", whether it had filled a thousand products in or
     genuinely found nothing left to do. */
  const act = async (fn) => {
    setBusy(true); setError(null); setOutcome(null);
    try { setOutcome(await fn()); await preview.reload(); }
    catch (err) { setError(err); }
    finally { setBusy(false); }
  };

  const data = preview.data;
  const batch = data?.batch;
  const summary = data?.summary;
  const isDriveSync = batch?.sourceType === 'GOOGLE_DRIVE';
  const canImport = batch && !isDriveSync && ['PREVIEW_READY', 'COMPLETED_WITH_ERRORS'].includes(batch.status);
  const hasFailed = !isDriveSync && (batch?.counts.failed ?? 0) > 0;

  return (
    <Modal
      open
      wide
      onClose={onClose}
      title={batch ? 'Batch ' + batch.batchNo : 'Loading…'}
      subtitle={batch ? batch.sourceRef + (batch.sourceSheet ? ' · ' + batch.sourceSheet : '') : ''}
      footer={batch && (
        <>
          <a className="btn" href={api.imports.errorReportUrl(id)}>Download error report</a>
          {hasFailed && (
            <button className="btn" disabled={busy} onClick={() => act(() => api.imports.retry(id))}>
              Retry {batch.counts.failed} failed row(s)
            </button>
          )}
          {canImport && (
            summary?.willBeImported > 0 || includeReviewed
            || summary?.exactDuplicates > 0 || summary?.existingProducts > 0
          ) && (
            <button
              className="btn btn-primary"
              disabled={busy}
              onClick={() => act(() => api.imports.confirm(id, { includeReviewed }))}
            >
              {busy ? 'Importing…' : summary?.willBeImported > 0 || includeReviewed
                ? 'Import ' + (summary?.willBeImported ?? 0)
                  + (includeReviewed ? ' + ' + (summary?.requiringReview ?? 0) + ' reviewed' : '') + ' row(s)'
                /* Nothing NEW to create, but a row recognised as a
                   product the ERP already has still fills in that
                   product's missing image or catalog placement from
                   this same row -- not a no-op, so the button stays
                   live even at "will import 0". */
                : 'Fill in missing images/catalogs for '
                  + ((summary?.exactDuplicates ?? 0) + (summary?.existingProducts ?? 0)) + ' already-imported row(s)'}
            </button>
          )}
          <button className="btn" onClick={onClose}>Close</button>
        </>
      )}
    >
      {preview.error && <FieldErrors error={preview.error} />}
      {error && <FieldErrors error={error} />}
      {outcome && <RunOutcome outcome={outcome} />}
      {!data && !preview.error && <p className="muted">Reading the batch…</p>}

      {data && (
        <>
          <div className="summary-strip" style={{ marginBottom: 12 }}>
            <div><span className="kpi-label">Rows read</span><strong className="num">{qty(summary.sourceRowsRead)}</strong></div>
            <div><span className="kpi-label">Will import</span><strong className="num">{qty(summary.willBeImported)}</strong></div>
            <div><span className="kpi-label">Will not</span><strong className="num">{qty(summary.willNotBeImported)}</strong></div>
            {/* THE NUMBER TO COMPARE PRODUCT MASTER AGAINST.
                Rows and products are not the same count whenever
                a sheet names one product on several rows, and
                without this a shortfall between "rows read" and
                Product Master looks like loss when it is the
                sheet repeating itself. */}
            <div
              title="Distinct products these rows name — compare this with Product Master, not the row count."
            >
              <span className="kpi-label">Products named</span>
              <strong className="num">{qty(summary.productsAccountedFor ?? 0)}</strong>
            </div>
            <div>
              <span className="kpi-label">Reconciliation</span>
              <StatusPill tone={RECONCILIATION_TONE[batch.reconciliation]}>{batch.reconciliation}</StatusPill>
            </div>
            <div>
              <span className="kpi-label">Status</span>
              <StatusPill tone={BATCH_TONE[batch.status]}>{batch.status.replace(/_/g, ' ')}</StatusPill>
            </div>
          </div>

          {isDriveSync && (
            <div className="notice notice-warn">
              <span aria-hidden="true">●</span>
              <div>
                This batch is a Google Drive sync, not a product import -- it already created or
                linked every brand and catalog it could read. A row still failed or needing review
                means one folder or image could not be matched; run Drive sync again to retry it
                (safe to repeat), rather than retrying rows from this screen.
              </div>
            </div>
          )}

          {batch.reconciliationNote && (
            <div className={'notice ' + (batch.reconciliation === 'FAILED' ? 'notice-danger' : 'notice-warn')}>
              <span aria-hidden="true">●</span>
              <div><strong>{batch.reconciliation}.</strong> {batch.reconciliationNote}</div>
            </div>
          )}

          {summary.sourceCompleteness === 'UNVERIFIED' && (
            <div className="notice notice-warn">
              <span aria-hidden="true">●</span>
              <div>
                <strong>Source completeness unverified.</strong> The source did not report how
                many rows it holds, so whether everything was read cannot be confirmed.
              </div>
            </div>
          )}

          <div className="viewbar" style={{ marginTop: 0 }}>
            {[
              ['', 'All', summary.sourceRowsRead],
              ['VALID', 'Will import', summary.willBeImported],
              ['IMPORTED', 'Imported', batch.counts.imported],
              ['INCOMPLETE', 'Incomplete', summary.missingMandatory],
              ['REVIEW_REQUIRED', 'Needs review', summary.requiringReview],
              /* "Duplicate" was two unrelated facts under one
                 number: the sheet listing the same product twice
                 (nothing is missing) and a product an earlier
                 batch already created. Split, because the whole
                 point of the count is working out whether
                 anything failed to arrive. */
              ['SKIPPED_DUPLICATE:IN_FILE', 'Twice in the sheet', summary.repeatedInFile],
              ['SKIPPED_DUPLICATE:ALREADY_IMPORTED', 'Already imported', summary.alreadyImported],
              ['SKIPPED_EXISTING', 'Already here', summary.existingProducts],
              ['FAILED', 'Failed', batch.counts.failed],
            ].filter(([, , n]) => n > 0 || filter === '').map(([value, label, n]) => (
              <button
                key={label}
                className={'viewtab' + (filter === value ? ' is-on' : '')}
                onClick={() => setFilter(value)}
              >
                {label}<span className="num">{n}</span>
              </button>
            ))}
          </div>

          {summary.requiringReview > 0 && canImport && (
            <label className="tiny" style={{ display: 'flex', alignItems: 'center', gap: 7, marginBottom: 10 }}>
              <input type="checkbox" checked={includeReviewed} onChange={(e) => setIncludeReviewed(e.target.checked)} />
              I have looked at the {summary.requiringReview} row(s) needing review and want them imported too
            </label>
          )}

          <div className="table-scroll" style={{ maxHeight: 420, overflowY: 'auto' }}>
            <table className="table">
              <thead>
                <tr>
                  <th className="right">Row</th><th>Brand</th><th>Product</th>
                  <th>Size</th><th>Colour</th><th>Status</th><th>Problem</th><th>Result</th>
                </tr>
              </thead>
              <tbody>
                {data.rows.map((r) => (
                  <tr key={r.id}>
                    <td className="right num">{r.sourceRowNumber}</td>
                    <td>{r.summary.brand ?? <span className="muted">—</span>}</td>
                    <td className="wrap">{r.summary.name ?? <span className="muted">—</span>}</td>
                    <td>{r.summary.size ?? <span className="muted">—</span>}</td>
                    <td>{r.summary.colour ?? <span className="muted">—</span>}</td>
                    <td><StatusPill tone={ROW_TONE[r.status]}>{ROW_LABEL[r.status]}</StatusPill></td>
                    <td className="wrap tiny" style={{ maxWidth: 340 }}>
                      {r.errors.map((e, i) => (
                        <div key={i}>
                          <strong>{e.field}</strong>: {e.message}
                        </div>
                      ))}
                      {r.lastError && <div style={{ color: 'var(--err)' }}>{r.lastError}</div>}
                    </td>
                    <td className="tiny">
                      {r.createdProduct
                        ? <span className="sku">{r.createdProduct.sku}</span>
                        : r.matchedProduct
                          ? <>matched <span className="sku">{r.matchedProduct.sku}</span></>
                          : <span className="muted">—</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <p className="tiny muted" style={{ marginTop: 10 }}>
            No stock is created by an import. Loading a product says the studio sells it,
            not how many are on the shelf — stock arrives through the inventory ledger.
            Product heads are left unset: the source&rsquo;s &ldquo;Catalog&rdquo; is the PDF a
            product was found in, not a series.
          </p>
        </>
      )}
    </Modal>
  );
}

/* ── scheduled import/reconciliation: config, manual controls, history ── */

function SchedulerTab({ onOpenExecution }) {
  const config = useApi(() => api.importScheduler.config(), []);
  const sourceStatus = useApi(() => api.importScheduler.sourceStatus(), []);
  const executions = useApi(() => api.importScheduler.executions({ pageSize: 10 }), []);

  return (
    <div className="stack">
      <SchedulerConfigPanel config={config} sourceStatus={sourceStatus} />
      <SchedulerRunPanel onRan={() => executions.reload()} onOpenExecution={onOpenExecution} />
      <SchedulerHistoryPanel executions={executions} onOpenExecution={onOpenExecution} />
    </div>
  );
}

function SchedulerConfigPanel({ config, sourceStatus }) {
  const [form, setForm] = useState(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);

  useEffect(() => {
    if (config.data && !form) setForm(config.data);
  }, [config.data, form]);

  if (config.error) return <Failed error={config.error} onRetry={config.reload} />;
  const data = form ?? config.data;
  if (!data) return <div className="panel"><div className="panel-body">Loading…</div></div>;

  const save = async () => {
    setSaving(true); setError(null);
    try {
      const updated = await api.importScheduler.updateConfig({
        enabled: data.enabled,
        intervalMinutes: Number(data.intervalMinutes),
        fullReconciliationIntervalHours: Number(data.fullReconciliationIntervalHours),
        maxArchivePercent: Number(data.maxArchivePercent),
      });
      setForm(updated);
    } catch (err) { setError(err); }
    finally { setSaving(false); }
  };

  const sheets = sourceStatus.data?.sheets;
  const drive = sourceStatus.data?.drive;

  return (
    <section className="panel">
      <div className="panel-head">
        <div>
          <h2>Scheduled Drive + Sheets import</h2>
          <p>
            Reconciles both sources on a timer, persisted in the database — not a
            setInterval tied to this process, and it survives a restart.
          </p>
        </div>
        <StatusPill tone={data.enabled ? 'ok' : 'inert'}>{data.enabled ? 'Enabled' : 'Disabled'}</StatusPill>
      </div>
      <div className="panel-body stack">
        <div className="grid-2">
          <div className="field">
            <label htmlFor="sch-enabled">Automatic runs</label>
            <select
              id="sch-enabled"
              className="input"
              value={data.enabled ? 'on' : 'off'}
              onChange={(e) => setForm({ ...data, enabled: e.target.value === 'on' })}
            >
              <option value="on">Enabled</option>
              <option value="off">Disabled (manual only)</option>
            </select>
          </div>
          <div className="field">
            <label htmlFor="sch-interval">Ordinary pass, every (minutes)</label>
            <input
              id="sch-interval" className="input" type="number" min={1} max={1440}
              value={data.intervalMinutes}
              onChange={(e) => setForm({ ...data, intervalMinutes: e.target.value })}
            />
          </div>
          <div className="field">
            <label htmlFor="sch-full-hours">Full reconciliation, every (hours)</label>
            <input
              id="sch-full-hours" className="input" type="number" min={1} max={168}
              value={data.fullReconciliationIntervalHours}
              onChange={(e) => setForm({ ...data, fullReconciliationIntervalHours: e.target.value })}
            />
          </div>
          <div className="field">
            <label htmlFor="sch-max-archive">Large-deletion safety limit (%)</label>
            <input
              id="sch-max-archive" className="input" type="number" min={0} max={100}
              value={data.maxArchivePercent}
              onChange={(e) => setForm({ ...data, maxArchivePercent: e.target.value })}
            />
          </div>
        </div>
        <p className="tiny muted">
          If a single run would archive more than this share of previously-active brands,
          catalogs or products, that archival is skipped (everything else still applies) and
          recorded for review — never silently ignored.
        </p>

        {error && <FieldErrors error={error} />}
        <button className="btn btn-primary" disabled={saving} onClick={save}>
          {saving ? 'Saving…' : 'Save schedule'}
        </button>

        <div className="grid-2" style={{ marginTop: 6 }}>
          <div>
            <p className="kpi-label">Next ordinary pass</p>
            <p>{data.nextRunAtDisplay ?? 'Not yet scheduled'}</p>
          </div>
          <div>
            <p className="kpi-label">Next full reconciliation</p>
            <p>{data.nextFullReconciliationAtDisplay ?? 'Not yet scheduled'}</p>
          </div>
          <div>
            <p className="kpi-label">Last run</p>
            <p>{data.lastRunAtDisplay ?? 'Never'} {data.isCurrentlyRunning && <StatusPill tone="warn">Running now</StatusPill>}</p>
          </div>
          <div>
            <p className="kpi-label">Consecutive failures</p>
            <p>{data.consecutiveFailures}{data.lastFailureReason && data.consecutiveFailures > 0 ? ' — ' + data.lastFailureReason : ''}</p>
          </div>
        </div>
        <p className="tiny muted">Times shown in {data.displayTimezone}.</p>

        <div className="grid-2" style={{ marginTop: 6 }}>
          <div>
            <p className="kpi-label">Google Drive</p>
            <StatusPill tone={drive?.configured ? 'ok' : 'inert'}>{drive ? (drive.configured ? 'Connected' : 'Not connected') : 'Checking…'}</StatusPill>
          </div>
          <div>
            <p className="kpi-label">Google Sheets</p>
            <StatusPill tone={sheets?.configured ? 'ok' : 'inert'}>{sheets ? (sheets.configured ? 'Connected' : 'Not connected') : 'Checking…'}</StatusPill>
          </div>
        </div>
      </div>
    </section>
  );
}

function SchedulerRunPanel({ onRan, onOpenExecution }) {
  const [previewing, setPreviewing] = useState(false);
  const [previewError, setPreviewError] = useState(null);
  const [preview, setPreview] = useState(null);

  const [running, setRunning] = useState(null); // null | 'run' | 'full'
  const [runError, setRunError] = useState(null);

  const runPreview = async () => {
    setPreviewing(true); setPreviewError(null);
    try { setPreview(await api.importScheduler.preview()); }
    catch (err) { setPreviewError(err); }
    finally { setPreviewing(false); }
  };

  const runNow = async (full) => {
    setRunning(full ? 'full' : 'run'); setRunError(null);
    try {
      const execution = full
        ? await api.importScheduler.fullReconciliation()
        : await api.importScheduler.run();
      setPreview(null);
      onRan();
      onOpenExecution(execution.id);
    } catch (err) { setRunError(err); }
    finally { setRunning(null); }
  };

  return (
    <section className="panel">
      <div className="panel-head">
        <div>
          <h2>Manual run</h2>
          <p>Preview first — the same two-step dance as Google Drive sync above.</p>
        </div>
      </div>
      <div className="panel-body stack">
        {previewError && <FieldErrors error={previewError} />}
        <button className="btn" disabled={previewing} onClick={runPreview}>
          {previewing ? 'Reading Drive + Sheets…' : 'Preview'}
        </button>

        {preview && (
          <div className="notice notice-info">
            <span aria-hidden="true">●</span>
            <div>
              <strong>Drive:</strong>{' '}
              {preview.drive?.error
                ? preview.drive.error
                : (preview.drive?.brands ?? []).length + ' brand(s) found.'}
              <br />
              <strong>Sheets:</strong>{' '}
              {preview.sheets?.error
                ? preview.sheets.error
                : (preview.sheets?.summary?.willBeImported ?? 0) + ' new row(s), '
                  + (preview.sheets?.summary?.existingProducts ?? 0) + ' already in the ERP.'}
            </div>
          </div>
        )}

        {runError && <FieldErrors error={runError} />}
        <div className="page-actions">
          <button className="btn btn-primary" disabled={!preview || running} onClick={() => runNow(false)}>
            {running === 'run' ? 'Importing…' : 'Import now'}
          </button>
          <button className="btn" disabled={!preview || running} onClick={() => runNow(true)}>
            {running === 'full' ? 'Reconciling…' : 'Run full reconciliation'}
          </button>
        </div>
        <p className="tiny muted">
          Both buttons run the identical pipeline a scheduled tick runs — the only
          difference is who (or what) started it. Archival only ever applies to a source
          whose scan fully completed and passed the large-deletion safety check above.
        </p>
      </div>
    </section>
  );
}

function SchedulerHistoryPanel({ executions, onOpenExecution }) {
  if (executions.error) return <Failed error={executions.error} onRetry={executions.reload} />;
  const rows = executions.data?.rows ?? [];

  return (
    <section className="panel">
      <div className="panel-head">
        <div>
          <h2>Import execution history</h2>
          <p>Every scheduled and manual run, each with its own Drive and Sheets batch.</p>
        </div>
      </div>
      <div className="panel-body">
        {rows.length === 0 ? (
          <p className="tiny muted">No import execution has run yet.</p>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Started</th><th>Trigger</th><th>Status</th><th>Drive</th><th>Sheets</th><th></th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id}>
                    <td>{stamp(r.startedAt)}</td>
                    <td>{r.triggerType}{r.isFullReconciliation ? ' (full)' : ''}</td>
                    <td><StatusPill tone={EXECUTION_TONE[r.status] ?? 'info'}>{r.status}</StatusPill></td>
                    <td>{r.driveBatch ? r.driveBatch.status : '—'}</td>
                    <td>{r.sheetsBatch ? r.sheetsBatch.status : '—'}</td>
                    <td><button className="btn btn-sm" onClick={() => onOpenExecution(r.id)}>View</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </section>
  );
}

function ExecutionDetail({ id, onClose }) {
  const execution = useApi(() => api.importScheduler.execution(id), [id]);
  const e = execution.data;

  return (
    <Modal open onClose={onClose} title={e ? 'Import execution' : 'Loading…'} subtitle={e ? stamp(e.startedAt) : ''}>
      {execution.error && <Failed error={execution.error} onRetry={execution.reload} />}
      {e && (
        <div className="stack">
          <div className="grid-2">
            <div><p className="kpi-label">Trigger</p><p>{e.triggerType}{e.isFullReconciliation ? ' · full reconciliation' : ''}</p></div>
            <div><p className="kpi-label">Status</p><StatusPill tone={EXECUTION_TONE[e.status] ?? 'info'}>{e.status}</StatusPill></div>
          </div>

          {e.abortedForSafety && (
            <div className="notice notice-danger">
              <span aria-hidden="true">●</span>
              <div><strong>Archival skipped for safety.</strong> {e.abortReason}</div>
            </div>
          )}

          {(e.errorDetails?.drive || e.errorDetails?.sheets) && (
            <div className="notice notice-warn">
              <span aria-hidden="true">●</span>
              <div>
                {e.errorDetails?.drive && <div><strong>Drive:</strong> {e.errorDetails.drive}</div>}
                {e.errorDetails?.sheets && <div><strong>Sheets:</strong> {e.errorDetails.sheets}</div>}
              </div>
            </div>
          )}

          <div className="grid-2">
            <div>
              <p className="kpi-label">Google Drive</p>
              {e.driveBatch ? (
                <>
                  <p><StatusPill tone={BATCH_TONE[e.driveBatch.status] ?? 'info'}>{e.driveBatch.status}</StatusPill></p>
                  <ul className="tiny" style={{ margin: '4px 0 0', paddingLeft: 18 }}>
                    {e.summary?.drive && Object.entries(e.summary.drive).filter(([k]) => k !== 'archivalSkippedForSafety').map(([k, v]) => (
                      <li key={k}>{k}: {String(v)}</li>
                    ))}
                  </ul>
                </>
              ) : <p className="tiny muted">Did not run this execution.</p>}
            </div>
            <div>
              <p className="kpi-label">Google Sheets</p>
              {e.sheetsBatch ? (
                <>
                  <p><StatusPill tone={BATCH_TONE[e.sheetsBatch.status] ?? 'info'}>{e.sheetsBatch.status}</StatusPill></p>
                  <ul className="tiny" style={{ margin: '4px 0 0', paddingLeft: 18 }}>
                    {e.summary?.sheets && Object.entries(e.summary.sheets).filter(([k]) => k !== 'archivalSkippedForSafety').map(([k, v]) => (
                      <li key={k}>{k}: {String(v)}</li>
                    ))}
                  </ul>
                </>
              ) : <p className="tiny muted">Did not run this execution.</p>}
            </div>
          </div>
        </div>
      )}
    </Modal>
  );
}
