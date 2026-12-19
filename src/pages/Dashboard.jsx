import { useMemo } from 'react';
import { Link } from 'react-router-dom';
import KpiCard from '../components/KpiCard.jsx';
import { api } from '../api/client.js';
import { useApi } from '../api/useApi.js';
import StatusPill from '../components/StatusPill.jsx';
import { LineChart, BarChart, DonutChart } from '../components/Charts.jsx';
import { moneyShort, qty, since } from '../lib/format.js';

const PRODUCT_STATUS_TONE = { ACTIVE: 'ok', INACTIVE: 'inert', DISCONTINUED: 'danger' };
const SYNC_STATUS_TONE = { SENT: 'ok', FAILED: 'danger', SKIPPED: 'inert', PENDING: 'warn' };

export default function Dashboard() {
  const now = useMemo(() => new Date(), []);
  const range = useMemo(() => {
    const to = new Date();
    const from = new Date(to.getTime() - 30 * 24 * 60 * 60 * 1000);
    return { from: from.toISOString(), to: to.toISOString() };
  }, []);

  /* Every figure on this screen is read from the ERP database at
     request time. If the API is not running, or the signed-in
     actor lacks a permission a given panel needs, that panel's
     data stays null and it reads "—" rather than falling back to
     a plausible-looking but invented number. */
  const stock = useApi(() => api.inventory.dashboard(), []);
  const overview = useApi(() => api.overview.extras(), []);
  const summary = useApi(() => api.overview.summary(range), [range.from, range.to]);
  const syncStatus = useApi(() => api.integration.status(), []);
  const syncEvents = useApi(() => api.integration.events({ pageSize: 5 }), []);

  const totalProducts = overview.data
    ? overview.data.productsByStatus.active
      + overview.data.productsByStatus.inactive
      + overview.data.productsByStatus.discontinued
    : null;

  const statusSplit = overview.data ? [
    { label: 'Active', value: overview.data.productsByStatus.active },
    { label: 'Inactive', value: overview.data.productsByStatus.inactive },
    { label: 'Discontinued', value: overview.data.productsByStatus.discontinued },
  ] : [];

  const lastEvent = syncEvents.data?.rows?.[0];

  return (
    <>
      <div className="page-intro">
        <div>
          <h2 className="sr">Overview</h2>
          <p>
            Where the business stands today: what is on the shelf, what needs
            ordering, what has moved, and whether the website is seeing the
            same thing the ERP does.
          </p>
        </div>
      </div>

      {/* ── the four figures worth a glance ───────────────────
          THERE IS NO "STOCK VALUE" CARD any more. It used to show
          boxes multiplied by the purchase price, which is a guess:
          the studio has not chosen a valuation method, and FIFO,
          weighted average and standard cost give three different
          answers for the same stock. See docs/INVENTORY_MANAGEMENT.md.
          ─────────────────────────────────────────────────────── */}
      <div className="grid-4">
        <KpiCard
          label="Stock on hand"
          value={stock.data ? qty(stock.data.totals.physicalOnHand) : '—'}
          note={stock.data
            ? qty(stock.data.totals.available) + ' of it sellable, across '
              + qty(stock.data.totals.skusHeld) + ' product(s)'
            : 'reading from the ERP database…'}
          to="/inventory"
        />
        <KpiCard
          label="Products"
          value={totalProducts !== null ? qty(totalProducts) : '—'}
          note={overview.data
            ? overview.data.productsByStatus.inactive + ' inactive, '
              + overview.data.productsByStatus.discontinued + ' discontinued'
            : 'reading from the ERP database…'}
          to="/products"
        />
        <KpiCard
          label="Needs ordering"
          value={stock.data ? qty(stock.data.totals.lowStock + stock.data.totals.outOfStock) : '—'}
          tone={stock.data && (stock.data.totals.lowStock + stock.data.totals.outOfStock) > 0
            ? 'warn' : undefined}
          note={stock.data
            ? stock.data.totals.outOfStock + ' with nothing on hand, '
              + stock.data.totals.lowStock + ' running low'
            : 'reading from the ERP database…'}
          to="/inventory"
        />
        <KpiCard
          label="Sales, last 30 days"
          value={summary.data ? moneyShort(summary.data.sales.invoicedValue) : '—'}
          note={summary.data ? 'across ' + summary.data.sales.orders + ' orders' : 'reading from the ERP database…'}
          to="/sales"
        />
      </div>

      {/* ── trade over six months ───────────────────────────── */}
      <div className="grid-2" style={{ marginTop: 16 }}>
        <section className="panel">
          <div className="panel-head">
            <div>
              <h2>Sales</h2>
              <p>Order value by month, last six months</p>
            </div>
            <Link className="btn btn-sm" to="/sales">All orders</Link>
          </div>
          <div className="panel-body">
            <LineChart series={overview.data?.monthlyTrend.sales ?? []} format={moneyShort} label="Sales by month" />
          </div>
        </section>

        <section className="panel">
          <div className="panel-head">
            <div>
              <h2>Purchases</h2>
              <p>Order value by month, last six months</p>
            </div>
            <Link className="btn btn-sm" to="/purchase">All orders</Link>
          </div>
          <div className="panel-body">
            <LineChart series={overview.data?.monthlyTrend.purchases ?? []} format={moneyShort} label="Purchases by month" />
          </div>
        </section>
      </div>

      {/* ── what the catalogue looks like ───────────────────── */}
      <div className="grid-2" style={{ marginTop: 16 }}>
        <section className="panel">
          <div className="panel-head">
            <div>
              <h2>Stock on hand by category</h2>
              <p>Boxes, across {overview.data?.stockByCategory.length ?? 0} categories</p>
            </div>
          </div>
          <div className="panel-body">
            <DonutChart
              slices={overview.data?.stockByCategory ?? []}
              centreLabel="boxes on hand"
              format={qty}
            />
          </div>
        </section>

        <section className="panel">
          <div className="panel-head">
            <div>
              <h2>Catalogue by status</h2>
              <p>{overview.data ? overview.data.archivedCount + ' archived product(s) not counted' : ''}</p>
            </div>
            <Link className="btn btn-sm" to="/products">Product Master</Link>
          </div>
          <div className="panel-body">
            <DonutChart slices={statusSplit} centreLabel="products" format={qty} />
          </div>
        </section>
      </div>

      {/* ── the to-do list ──────────────────────────────────── */}
      <div className="grid-2" style={{ marginTop: 16 }}>
        <section className="panel">
          <div className="panel-head">
            <div>
              <h2>Needs ordering</h2>
              <p>At or below the reorder level. Discontinued lines are not listed.</p>
            </div>
            <Link className="btn btn-sm btn-primary" to="/purchase">Raise a purchase order</Link>
          </div>
          {!stock.data || stock.data.lowStock.length === 0 ? (
            <div className="empty"><h3>Nothing to order</h3><p>Every active product is above its reorder level.</p></div>
          ) : (
            <div className="table-scroll" style={{ maxHeight: 320, overflowY: 'auto' }}>
              <table className="table">
                <thead>
                  <tr>
                    <th>Product</th>
                    <th className="right">On hand</th>
                    <th className="right">Reorder at</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {stock.data.lowStock.map((p) => (
                    <tr key={p.productId + p.warehouse.code}>
                      <td>
                        <Link to={'/products?q=' + p.sku}>{p.name}</Link>
                        <div className="sku">{p.sku} · {p.warehouse.name}</div>
                      </td>
                      <td className="right num">{qty(p.available)}</td>
                      <td className="right num">{qty(p.reorderLevel)}</td>
                      <td>
                        <StatusPill tone={p.isOutOfStock ? 'danger' : 'warn'}>
                          {p.isOutOfStock ? 'Out of stock' : 'Low stock'}
                        </StatusPill>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section className="panel">
          <div className="panel-head">
            <div>
              <h2>Most dispatched</h2>
              <p>Boxes sold in the last 90 days. Samples and breakages are not counted.</p>
            </div>
          </div>
          <div className="panel-body">
            <BarChart
              series={(overview.data?.topMovers ?? []).map((t) => ({ label: t.name, value: t.quantity }))}
              format={qty}
              label="Boxes dispatched by product"
            />
          </div>
        </section>
      </div>

      {/* ── activity and sync ───────────────────────────────── */}
      <div className="grid-2" style={{ marginTop: 16 }}>
        <section className="panel">
          <div className="panel-head">
            <div>
              <h2>Recent activity</h2>
              <p>Stock movements, goods receipts and dispatches, newest first</p>
            </div>
            <Link className="btn btn-sm" to="/ledger">Stock ledger</Link>
          </div>
          <ul className="feed">
            {(summary.data?.recentTransactions ?? []).map((t) => (
              <li key={t.kind + t.id}>
                <span className={'feed-dir is-' + (t.direction === 'IN' ? 'in' : 'out')} aria-hidden="true">
                  {t.direction === 'IN' ? '↓' : '↑'}
                </span>
                <div className="feed-text">
                  <strong>{t.reference}</strong>
                  {' — '}{t.detail}
                  <div className="tiny muted">
                    <span className="num">{qty(t.quantity)}</span>
                    {' · '}{since(t.at, now)}
                  </div>
                </div>
              </li>
            ))}
            {!summary.data?.recentTransactions?.length && (
              <li className="muted tiny">
                {summary.loading ? 'reading from the ERP database…' : 'Nothing recorded yet.'}
              </li>
            )}
          </ul>
        </section>

        <section className="panel">
          <div className="panel-head">
            <div>
              <h2>Website sync</h2>
              <p>The ERP pushes; the website is told, never asked</p>
            </div>
            <Link className="btn btn-sm" to="/sync">Sync status</Link>
          </div>
          <div className="panel-body stack">
            <div className="grid-3">
              <KpiCard
                label="Failed"
                value={syncStatus.data ? qty(syncStatus.data.events.FAILED ?? 0) : '—'}
                tone={syncStatus.data?.events.FAILED ? 'danger' : undefined}
                note="need attention"
                to="/sync"
              />
              <KpiCard
                label="Pending"
                value={syncStatus.data ? qty(syncStatus.data.events.PENDING ?? 0) : '—'}
                tone={syncStatus.data?.events.PENDING ? 'warn' : undefined}
                note="queued to push"
                to="/sync"
              />
              <KpiCard
                label="Last push"
                value={lastEvent ? since(lastEvent.createdAt, now) : '—'}
                note={lastEvent?.eventType}
                to="/sync"
              />
            </div>

            <div>
              <p className="kpi-label" style={{ marginBottom: 8 }}>Latest events</p>
              <ul className="feed is-tight">
                {(syncEvents.data?.rows ?? []).map((e) => (
                  <li key={e.id}>
                    <StatusPill tone={SYNC_STATUS_TONE[e.status] ?? 'warn'}>{e.status}</StatusPill>
                    <div className="feed-text">
                      {e.eventType}
                      <div className="tiny muted">
                        {e.entityType} · {since(e.createdAt, now)}
                      </div>
                    </div>
                  </li>
                ))}
                {!syncEvents.data?.rows?.length && (
                  <li className="muted tiny">
                    {syncEvents.loading ? 'reading from the ERP database…' : 'Nothing pushed yet.'}
                  </li>
                )}
              </ul>
            </div>
          </div>
        </section>
      </div>
    </>
  );
}
