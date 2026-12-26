import { lazy } from 'react';
import { Routes, Route } from 'react-router-dom';
import Shell from './components/Shell.jsx';

const Dashboard = lazy(() => import('./pages/Dashboard.jsx'));
const ProductMaster = lazy(() => import('./pages/ProductMaster.jsx'));
const Categories = lazy(() => import('./pages/Categories.jsx'));
const Inventory = lazy(() => import('./pages/Inventory.jsx'));
const StockInward = lazy(() => import('./pages/StockInward.jsx'));
const StockOutward = lazy(() => import('./pages/StockOutward.jsx'));
const StockAdjustments = lazy(() => import('./pages/StockAdjustments.jsx'));
const StockLedger = lazy(() => import('./pages/StockLedger.jsx'));
const Transfers = lazy(() => import('./pages/Transfers.jsx'));
const Reconciliation = lazy(() => import('./pages/Reconciliation.jsx'));
const Warehouses = lazy(() => import('./pages/Warehouses.jsx'));
const PurchaseDashboard = lazy(() => import('./pages/PurchaseDashboard.jsx'));
const Suppliers = lazy(() => import('./pages/Suppliers.jsx'));
const PurchaseOrders = lazy(() => import('./pages/PurchaseOrders.jsx'));
const GoodsReceipts = lazy(() => import('./pages/GoodsReceipts.jsx'));
const SupplierInvoices = lazy(() => import('./pages/SupplierInvoices.jsx'));
const PurchaseReturns = lazy(() => import('./pages/PurchaseReturns.jsx'));
const PurchaseHistory = lazy(() => import('./pages/PurchaseHistory.jsx'));
const SalesDashboard = lazy(() => import('./pages/SalesDashboard.jsx'));
const Customers = lazy(() => import('./pages/Customers.jsx'));
const Quotations = lazy(() => import('./pages/Quotations.jsx'));
const SalesOrders = lazy(() => import('./pages/SalesOrders.jsx'));
const SalesInvoices = lazy(() => import('./pages/SalesInvoices.jsx'));
const DeliveryChallans = lazy(() => import('./pages/DeliveryChallans.jsx'));
const SalesReturns = lazy(() => import('./pages/SalesReturns.jsx'));
const CustomerPayments = lazy(() => import('./pages/CustomerPayments.jsx'));
const SalesHistory = lazy(() => import('./pages/SalesHistory.jsx'));
const Reports = lazy(() => import('./pages/Reports.jsx'));
const SyncStatus = lazy(() => import('./pages/SyncStatus.jsx'));
const Transfer = lazy(() => import('./pages/Transfer.jsx'));
const Users = lazy(() => import('./pages/Users.jsx'));
const Settings = lazy(() => import('./pages/Settings.jsx'));
const ControlPanel = lazy(() => import('./pages/ControlPanel.jsx'));
const NotFound = lazy(() => import('./pages/NotFound.jsx'));

/* ============================================================
   ROUTES
   ============================================================
   One route per module in data/modules.js, all nested under the
   shell so every screen gets the same sidebar, topbar and gutter.

   EVERY SCREEN IS ITS OWN BUNDLE. Imported eagerly, all 34 of
   them shipped as one 730 kB file that a person downloaded in
   full to open any single page -- the whole of Sales and Purchase
   to look at Product Master. lazy() gives each its own file,
   fetched the first time that screen is opened; Shell renders the
   Suspense boundary, so the sidebar never blinks while one loads.
   ============================================================ */

export default function App() {
  return (
    <Routes>
      <Route element={<Shell />}>
        <Route index element={<Dashboard />} />

        <Route path="products" element={<ProductMaster />} />
        <Route path="categories" element={<Categories />} />

        <Route path="inventory" element={<Inventory />} />
        <Route path="inward" element={<StockInward />} />
        <Route path="outward" element={<StockOutward />} />
        <Route path="adjustments" element={<StockAdjustments />} />
        <Route path="ledger" element={<StockLedger />} />
        <Route path="warehouses" element={<Warehouses />} />
        <Route path="transfers" element={<Transfers />} />
        <Route path="reconciliation" element={<Reconciliation />} />

        <Route path="purchase" element={<PurchaseDashboard />} />
        <Route path="suppliers" element={<Suppliers />} />
        <Route path="purchase-orders" element={<PurchaseOrders />} />
        <Route path="goods-receipts" element={<GoodsReceipts />} />
        <Route path="supplier-invoices" element={<SupplierInvoices />} />
        <Route path="purchase-returns" element={<PurchaseReturns />} />
        <Route path="purchase-history" element={<PurchaseHistory />} />

        <Route path="sales" element={<SalesDashboard />} />
        <Route path="customers" element={<Customers />} />
        <Route path="quotations" element={<Quotations />} />
        <Route path="sales-orders" element={<SalesOrders />} />
        <Route path="sales-invoices" element={<SalesInvoices />} />
        <Route path="delivery-challans" element={<DeliveryChallans />} />
        <Route path="sales-returns" element={<SalesReturns />} />
        <Route path="customer-payments" element={<CustomerPayments />} />
        <Route path="sales-history" element={<SalesHistory />} />

        <Route path="reports" element={<Reports />} />

        <Route path="sync" element={<SyncStatus />} />
        <Route path="transfer" element={<Transfer />} />

        <Route path="users" element={<Users />} />
        <Route path="settings" element={<Settings />} />
        <Route path="control-panel" element={<ControlPanel />} />

        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
  );
}
