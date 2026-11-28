// Characterization tests for the existing ShopLedger behavior.
// These intentionally preserve current quirks; API tests use a fixture and never touch data/db.json.
var test = require('node:test');
var assert = require('node:assert/strict');
var http = require('node:http');

var config = require('../config');
var coupons = require('../lib/coupons');
var dates = require('../lib/dates');
var inventory = require('../lib/inventory');
var invoice = require('../lib/invoice');
var ledger = require('../lib/ledger');
var orders = require('../lib/orders');
var pricing = require('../lib/pricing');
var reports = require('../lib/reports');
var store = require('../lib/store');
var tax = require('../lib/tax');

function fixture() {
  return {
    nextOrderId: 101,
    nextSettlementId: 51,
    products: [
      { id: 1, sku: 'RICE', name: 'Rice', category: 'Staples', hsn: '1006', price: 100, stock: 10, reserved: 2 },
      { id: 2, sku: 'TEA', name: 'Tea', category: 'Beverages', hsn: '0902', price: 50, stock: 5, reserved: 0 }
    ],
    customers: [
      { id: 7, name: 'Asha', phone: '123', type: 'Wholesale', creditLimit: 1000, openingBalance: 100, totalBilled: 200, totalSettled: 50 }
    ],
    orders: [
      { id: 99, date: '05/04/2024', customer: 'Asha', customerId: 7, paymentMode: 'cash', status: 'completed', items: [{ name: 'Rice', sku: 'RICE', hsn: '1006', price: 100, qty: 1 }], subtotal: 100, discount: 0, tax: 5, total: 105, coupon: '' },
      { id: 100, date: '06/04/2024', customer: 'Walk-in', paymentMode: 'cash', status: 'cancelled', items: [], subtotal: 0, discount: 0, tax: 0, total: 0 }
    ], settlements: [], auditLog: []
  };
}

test('date helpers preserve Indian formatting, loose normalization, and fiscal-year fallback', function () {
  assert.match(dates.today(), /^\d{2}\/\d{2}\/\d{4}$/);
  assert.equal(dates.normalizeDateKey(' 2024-04-05 '), '05/04/2024');
  assert.equal(dates.normalizeDateKey('5/4/2024'), '5/4/2024');
  assert.equal(dates.normalizeDateKey(''), '');
  assert.equal(dates.getFiscalYear('01/04/2024'), 'FY24-25');
  assert.equal(dates.getFiscalYear('31/03/2024'), 'FY23-24');
  assert.equal(dates.getFiscalYear('bad'), 'FY21-22');
});

test('tax rates accept decimal and percent gstRate, then HSN and default; split rounds the remainder', function () {
  assert.equal(tax.getRateForItem({ gstRate: 5 }), 0.05);
  assert.equal(tax.getRateForItem({ gstRate: 0.12 }), 0.12);
  assert.equal(tax.getRateForItem({ hsn: '1006' }), 0.05);
  assert.equal(tax.getRateForItem({ hsn: 'unknown' }), config.tax.defaultRate);
  assert.equal(tax.getRateForItem(null), config.tax.defaultRate);
  assert.equal(tax.getSlabPercent({ hsn: '0405' }), 12);
  assert.deepEqual(tax.splitCgstSgst(1.01), { cgst: 0.51, sgst: 0.5 });
});

test('coupon normalization, visibility, validation, caps, and boundary behavior', function () {
  assert.equal(coupons.normalizeCode(' save10  '), 'SAVE10');
  assert.equal(coupons.normalizeCode(null), '');
  assert.equal(coupons.getCoupon('diwali20'), null);
  assert.equal(coupons.validate('', 0).valid, true);
  assert.equal(coupons.validate('nope', 1000).error, 'Invalid coupon code: NOPE');
  assert.match(coupons.validate('DIWALI20', 2000).error, /expired/);
  assert.equal(coupons.validate('SAVE10', 499).valid, false);
  assert.equal(coupons.calculateDiscount(500, 'SAVE10'), 50);
  assert.equal(coupons.calculateDiscount(3000, 'SAVE10'), 150);
  assert.equal(coupons.calculateDiscount(20, 'FLAT50'), 0);
  assert.equal(coupons.calculateDiscount(300, 'FLAT50'), 50);
  assert.equal(coupons.calculateDiscount(-1, 'WELCOME'), 0);
  assert.deepEqual(coupons.listActive().map(function (c) { return c.code; }), ['SAVE10', 'FLAT50', 'WELCOME', 'WHOLESALE15']);
});

test('pricing sums, proportionally allocates discount, applies per-line GST, and rounds each line', function () {
  var items = [{ id: 1, name: 'Rice', hsn: '1006', price: 100, qty: 2 }, { id: 2, name: 'Tea', hsn: '0902', price: 50, qty: 2 }];
  assert.equal(pricing.subtotal(items), 300);
  assert.equal(pricing.discount(1000, 'SAVE10'), 100);
  var totals = pricing.computeTotals(items, 'WELCOME');
  assert.deepEqual(totals, {
    subtotal: 300, discount: 15, taxable: 285, tax: 26.6, cgst: 13.3, sgst: 13.3, total: 311.6,
    lines: [
      { id: 1, name: 'Rice', hsn: '1006', gstPercent: 5, gross: 200, discount: 10, taxable: 190, tax: 9.5, net: 199.5 },
      { id: 2, name: 'Tea', hsn: '0902', gstPercent: 18, gross: 100, discount: 5, taxable: 95, tax: 17.1, net: 112.1 }
    ]
  });
  assert.equal(pricing.computeTotals([], '').total, 0);
});

test('inventory lookup, strict sellable-stock comparison, reserve, release, and summary', function () {
  var db = fixture();
  assert.equal(inventory.find(db.products, '1').name, 'Rice');
  assert.equal(inventory.find(db.products, 404), null);
  assert.equal(inventory.getSellableStock(db.products[0]), 8);
  assert.equal(inventory.getSellableStock(null), 0);
  assert.deepEqual(inventory.check(db.products, [{ id: 404, qty: 1 }]), { ok: false, msg: 'Unknown product 404' });
  assert.equal(inventory.check(db.products, [{ id: 1, qty: 8 }]).ok, false); // equality is rejected
  assert.equal(inventory.check(db.products, [{ id: 1, qty: 7 }]).ok, true);
  inventory.reserve(db.products, [{ id: 1, qty: 3 }]);
  assert.equal(db.products[0].stock, 7);
  inventory.release(db.products, [{ productId: 1, qty: 4 }, { productId: 999, qty: 1 }]);
  assert.equal(db.products[0].reserved, 0);
  assert.deepEqual(inventory.summarize(db.products), { totalSkus: 2, outOfStockCount: 0, lowStockCount: 2, totalValuation: 950 });
});

test('ledger customer projection, khata limits, reversals, and settlements', function () {
  var db = fixture();
  assert.deepEqual(ledger.listCustomers(db)[0], { id: 7, name: 'Asha', phone: '123', type: 'Wholesale', gstin: '', creditLimit: 1000, openingBalance: 100, totalBilled: 200, totalSettled: 50, balance: 250 });
  assert.equal(ledger.chargeOrderToKhata(db, 999, 1).ok, false);
  assert.equal(ledger.chargeOrderToKhata(db, 7, 750).ok, true);
  assert.equal(db.customers[0].balance, 1000); // limit check allows equality
  assert.equal(ledger.chargeOrderToKhata(db, 7, 1).ok, false);
  ledger.reverseOrderDebit(db, 7, 9999);
  assert.equal(db.customers[0].totalBilled, 0);
  assert.equal(ledger.recordSettlement(db, 999, 1).error, 'Customer not found');
  assert.equal(ledger.recordSettlement(db, 7, 0).error, 'Settlement amount must be greater than zero');
  var settled = ledger.recordSettlement(db, 7, 25, 'cash', 'paid');
  assert.equal(settled.ok, true);
  assert.equal(settled.settlement.id, 51);
  assert.equal(settled.settlement.mode, 'cash');
  assert.equal(settled.settlement.note, 'paid');
  assert.equal(settled.customer.balance, 25); // opening balance remains after billed amount is reversed
  assert.equal(db.settlements[0], settled.settlement);
});

test('order add/get/cancel/list preserve defaults, id coercion, release, khata reversal and sorting', function () {
  var db = fixture();
  var added = orders.add(db, { items: [{ productId: 1, qty: 2 }], total: 10 });
  assert.equal(added.id, 101);
  assert.equal(added.customer, 'Walk-in');
  assert.equal(added.paymentMode, 'cash');
  assert.equal(orders.get(db, '101'), added);
  var cancelled = orders.cancel(db, 99, 'test');
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.order.cancelReason, 'test');
  assert.equal(orders.cancel(db, 99).error, 'Order #99 is already cancelled');
  assert.equal(orders.cancel(db, 999).error, 'Order not found');
  var list = orders.list(db, { status: 'all', search: 'asha', from: '2024-04-05', to: '2024-04-06' });
  assert.deepEqual(list.map(function (o) { return o.id; }), [99]);
  assert.equal(orders.list(db, { status: 'cancelled' }).length, 2);
});

test('invoice calculations and rendering expose reconciliation behavior and HTML escaping', function () {
  var order = { id: 3, date: '01/01/2024', customer: '<Buyer>', items: [{ name: '<Rice>', price: 100, qty: 1, hsn: '1006' }], coupon: '', total: 105 };
  var figures = invoice.computeInvoiceFigures(order);
  assert.deepEqual(figures, { subtotal: 100, discount: 0, tax: 5, cgst: 2.5, sgst: 2.5, total: 105, rows: [{ name: '<Rice>', sku: '-', hsn: '1006', qty: 1, price: 100, gstPercent: 5, line: 100, lineTax: 5 }] });
  var html = invoice.render(order);
  assert.match(html, /&lt;Buyer&gt;/);
  assert.match(html, /&lt;Rice&gt;/);
  assert.doesNotMatch(html, /<Buyer>/);
  assert.match(invoice.render(Object.assign({}, order, { total: 1 })), /Accountant Reconciliation Notice/);
});

test('invoice matches checkout GST and coupon calculations', function () {
  // Order creation stores HSN but not gstRate on each line item.
  var item = { id: 1, name: 'Rice', hsn: '1006', price: 100, qty: 1 };
  var checkout = pricing.computeTotals([item], 'WELCOME');
  var storedOrder = {
    id: 4,
    date: '02/01/2024',
    items: [item],
    coupon: 'WELCOME',
    subtotal: checkout.subtotal,
    discount: checkout.discount,
    tax: checkout.tax,
    total: checkout.total
  };
  var invoiceFigures = invoice.computeInvoiceFigures(storedOrder);

  assert.equal(checkout.discount, 5);
  assert.equal(checkout.tax, 4.75);
  assert.equal(checkout.total, 99.75);
  assert.equal(invoiceFigures.rows[0].gstPercent, 5);
  assert.equal(invoiceFigures.tax, checkout.tax);
  assert.equal(invoiceFigures.discount, checkout.discount);
  assert.equal(invoiceFigures.total, checkout.total);
  assert.equal(invoiceFigures.total, storedOrder.total);
  assert.doesNotMatch(invoice.render(storedOrder), /Accountant Reconciliation Notice/);
});

test('reports omit cancelled orders and reconcile invoice figures with the ledger', function () {
  var db = fixture();
  db.orders.push({ id: 101, date: '07/04/2024', customer: 'Asha', status: 'pending', coupon: '', items: [{ name: 'Tea', price: 50, qty: 1, hsn: '0902' }], subtotal: 50, discount: 0, tax: 9, total: 59 });
  var recon = reports.getGstReconciliation(db);
  assert.equal(recon.totalChecked, 2);
  assert.equal(recon.mismatchCount, 0);
  assert.equal(recon.totalDelta, 0);
  assert.equal(recon.rows[0].matched, true);
  var summary = reports.getDashboardSummary(db);
  assert.equal(summary.totalOrders, 3);
  assert.equal(summary.activeOrdersCount, 2);
  assert.equal(summary.pendingCount, 1);
  assert.equal(summary.cancelledCount, 1);
  assert.equal(summary.grossRevenue, 164);
  assert.equal(summary.totalKhataReceivable, 250);
});

test('store structure defaults and audit log cap are stable', function () {
  var ensure = store.read;
  // Exercise structure via appendAudit's public mutation without reading or writing the real file.
  var db = {};
  store.appendAudit(db, 'TEST', 'first');
  assert.equal(db.auditLog[0].action, 'TEST');
  assert.ok(Number.isFinite(Date.parse(db.auditLog[0].ts)));
  for (var i = 0; i < 105; i++) store.appendAudit(db, 'X', String(i));
  assert.equal(db.auditLog.length, 100);
  assert.equal(db.auditLog[0].details, '104');
  assert.equal(typeof ensure, 'function');
});

test('HTTP routes characterize API responses using an isolated fixture', async function (t) {
  var app = require('../server');
  var originalRead = store.read;
  var originalWrite = store.write;
  var db = fixture();
  store.read = function () { return db; };
  store.write = function (next) { db = next; };
  var server = app.listen(0);
  t.after(function () {
    store.read = originalRead;
    store.write = originalWrite;
    server.close();
  });
  var base = 'http://127.0.0.1:' + server.address().port;
  async function request(path, method, body) {
    var response = await fetch(base + path, { method: method || 'GET', headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    var text = await response.text();
    var json;
    try { json = JSON.parse(text); } catch (_) { json = text; }
    return { status: response.status, body: json, headers: response.headers };
  }

  var products = await request('/api/products?search=rice');
  assert.equal(products.status, 200);
  assert.equal(products.body.length, 1);
  assert.equal(products.body[0].sellable, 8);
  assert.equal((await request('/api/products?category=missing')).body.length, 0);
  assert.equal((await request('/api/coupons')).body.length, 4);
  assert.equal((await request('/api/orders/404')).status, 404);
  assert.equal((await request('/api/orders?status=cancelled')).body.length, 1);
  assert.equal((await request('/api/admin/export?key=no')).status, 403);
  assert.equal((await request('/api/admin/export?key=' + encodeURIComponent(config.adminKey))).body.products.length, 2);
  assert.equal((await request('/api/reports/gst-reconciliation')).body.totalChecked, 1);
  assert.equal((await request('/orders/404/invoice')).status, 404);
  assert.equal((await request('/api/pricing/preview', 'POST', { items: [{ id: 1, qty: 1 }, { id: 999, qty: 1 }], coupon: 'bad' })).body.couponStatus.valid, false);
  assert.equal((await request('/api/orders', 'POST', {})).status, 400);
  assert.equal((await request('/api/orders', 'POST', { items: [{ id: 999, qty: 1 }] })).status, 400);
  assert.equal((await request('/api/orders', 'POST', { items: [{ id: 1, qty: 8 }] })).status, 409);
  assert.equal((await request('/api/orders', 'POST', { items: [{ id: 1, qty: 1 }], coupon: 'bad' })).status, 400);
  assert.equal((await request('/api/orders', 'POST', { items: [{ id: 1, qty: 1 }], paymentMode: 'khata' })).status, 400);
  var created = await request('/api/orders', 'POST', { items: [{ id: 1, qty: '2.8' }], customerId: 7, paymentMode: 'khata', coupon: ' welcome ' });
  assert.equal(created.status, 201);
  assert.equal(created.body.items[0].qty, 2);
  assert.equal(created.body.customer, 'Asha');
  assert.equal(db.products[0].stock, 8);
  assert.equal((await request('/api/orders/' + created.body.id + '/cancel', 'POST', { reason: 'refund' })).status, 200);
  assert.equal(db.products[0].stock, 8); // cancel changes reserved units, not physical stock
  assert.equal((await request('/api/customers')).status, 200);
  assert.equal((await request('/api/customers/7/settle', 'POST', { amount: 0 })).status, 400);
  assert.equal((await request('/api/customers/7/settle', 'POST', { amount: 5 })).status, 201);
  assert.equal((await request('/api/reports/dashboard')).body.summary.totalOrders, 3);
  var inv = await request('/orders/99/invoice');
  assert.equal(inv.status, 200);
  assert.match(inv.body, /Tax Invoice #99/);
});
