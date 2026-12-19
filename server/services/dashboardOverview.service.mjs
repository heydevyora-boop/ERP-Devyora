import { prisma } from '../../db/client.mjs';

/* ============================================================
   THE MAIN DASHBOARD'S REAL DATA
   ============================================================
   The handful of figures Sales Dashboard, Purchase Dashboard and
   Inventory's own dashboard() do not already answer: a catalogue
   split by actual ProductStatus (not an invented "low/out/draft"
   set -- those are stock conditions, already on inventory's own
   dashboard, not product statuses), stock ON HAND by category --
   never a VALUE by category, for the same reason this build has
   no "stock value" card anywhere else (see Dashboard.jsx's own
   comment and docs/INVENTORY_MANAGEMENT.md: without a chosen
   valuation method, boxes * purchasePrice is a guess, not a fact)
   -- a six-month trade trend, and the products most dispatched
   against a real sale in the last 90 days.

   Every figure here is a count or sum read at request time. There
   is no demo data and no fallback figure behind this file.
   ============================================================ */

const MONTHS_OF_TREND = 6;
const TOP_MOVERS_WINDOW_DAYS = 90;
const TOP_MOVERS_LIMIT = 8;

export async function overview() {
  const [productsByStatus, archivedCount, stockByCategory, monthlyTrend, topMovers] = await Promise.all([
    productStatusCounts(),
    prisma.product.count({ where: { archivedAt: { not: null } } }),
    stockQuantityByCategory(),
    sixMonthTrend(),
    topDispatchedProducts(),
  ]);

  return { productsByStatus, archivedCount, stockByCategory, monthlyTrend, topMovers };
}

async function productStatusCounts() {
  const rows = await prisma.product.groupBy({
    by: ['status'],
    where: { archivedAt: null },
    _count: { _all: true },
  });
  const count = (status) => rows.find((r) => r.status === status)?._count._all ?? 0;
  return {
    active: count('ACTIVE'),
    inactive: count('INACTIVE'),
    discontinued: count('DISCONTINUED'),
  };
}

/** Boxes on hand, by category -- never a money value. */
async function stockQuantityByCategory() {
  const balances = await prisma.inventoryBalance.findMany({
    where: { product: { archivedAt: null } },
    select: {
      quantityOnHand: true,
      product: { select: { category: { select: { id: true, name: true } } } },
    },
  });
  const byCategory = new Map();
  for (const b of balances) {
    const cat = b.product.category;
    if (!cat) continue;
    const prior = byCategory.get(cat.id) ?? { label: cat.name, value: 0 };
    prior.value += Number(b.quantityOnHand);
    byCategory.set(cat.id, prior);
  }
  return [...byCategory.values()].filter((c) => c.value > 0).sort((a, b) => b.value - a.value);
}

function monthBucket(date) {
  return date.toISOString().slice(0, 7);
}

function lastNMonthKeys(n) {
  const months = [];
  const now = new Date();
  for (let i = n - 1; i >= 0; i -= 1) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    months.push(monthBucket(d));
  }
  return months;
}

function monthStart(n) {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (n - 1), 1));
}

/** Confirmed order value by month, sales and purchases, last six
 *  months. Months with no orders still appear, at zero -- dropping
 *  them would turn a quiet month into a line that skips it and
 *  reads as continuous trade. */
async function sixMonthTrend() {
  const since = monthStart(MONTHS_OF_TREND);
  const months = lastNMonthKeys(MONTHS_OF_TREND);

  const [salesOrders, purchaseOrders] = await Promise.all([
    prisma.salesOrder.findMany({
      where: { orderDate: { gte: since }, status: { notIn: ['DRAFT', 'PENDING_APPROVAL', 'CANCELLED'] } },
      select: { orderDate: true, grandTotal: true },
    }),
    prisma.purchaseOrder.findMany({
      where: { orderDate: { gte: since }, status: { notIn: ['DRAFT', 'CANCELLED'] } },
      select: { orderDate: true, grandTotal: true },
    }),
  ]);

  const bucket = (orders) => {
    const totals = new Map(months.map((m) => [m, 0]));
    for (const o of orders) {
      const k = monthBucket(new Date(o.orderDate));
      if (totals.has(k)) totals.set(k, totals.get(k) + Number(o.grandTotal));
    }
    return months.map((m) => ({
      label: new Date(m + '-01T00:00:00Z').toLocaleDateString('en-IN', { month: 'short', timeZone: 'UTC' }),
      value: totals.get(m),
    }));
  };

  return { sales: bucket(salesOrders), purchases: bucket(purchaseOrders) };
}

/** The products with the most boxes actually dispatched against a
 *  sale in the window -- SALES_DISPATCH only, so a sample issue or
 *  a damage write-off is never counted as a "top seller". */
async function topDispatchedProducts() {
  const since = new Date(Date.now() - TOP_MOVERS_WINDOW_DAYS * 86400000);
  const grouped = await prisma.stockLedgerEntry.groupBy({
    by: ['productId'],
    where: { reason: 'SALES_DISPATCH', transactionDate: { gte: since } },
    _sum: { quantity: true },
    orderBy: { _sum: { quantity: 'desc' } },
    take: TOP_MOVERS_LIMIT,
  });
  if (grouped.length === 0) return [];

  const products = await prisma.product.findMany({
    where: { id: { in: grouped.map((g) => g.productId) } },
    select: { id: true, sku: true, name: true, uom: true },
  });
  const byId = new Map(products.map((p) => [p.id, p]));

  return grouped
    .map((g) => ({
      productId: g.productId,
      sku: byId.get(g.productId)?.sku ?? null,
      name: byId.get(g.productId)?.name ?? '—',
      uom: byId.get(g.productId)?.uom ?? null,
      quantity: Number(g._sum.quantity),
    }))
    .filter((m) => byId.has(m.productId));
}
