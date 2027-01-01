// node scripts/order-record-test.js   (made-up data, temp folder, no Clover, no texts)
process.env.TZ = 'America/New_York';
const assert = require('assert');
const express = require('express');
const R = require('../src/orderReport');
const { registerOrderReport } = require('../src/orderReportPage');

const orders = new Map();
// Same id and replace rules as db.savePlacedOrder / db.removePlacedOrder.
const saveOrder = (o) => { const id = `${o.platform}-${o.orderNumber}`; orders.set(id, { ...o, id, enteredLines: o.lines }); };
const removeOrder = (id) => orders.delete(id);
const items = [
  { id: 'a', name: 'Ultra', stock: 10, categories: ['Beer/Cider'] },
  { id: 'b', name: 'Corona', stock: 5, categories: ['Beer/Cider'] },
  { id: 'e', name: 'Gin', stock: 4, categories: ['Gin'] },
];
const cfg = { cushionPct: 10, hotPct: 15, defaultPoursPerBottle: 17, excludeWeeks: {}, firstWeek: '2025-12-01', skipNames: [], liquorNames: [], beerNames: [], ignoreNames: [],
  items: { Ultra: { vendor: 'Adams Beverages - Leland', code: '306', units: 24, pack: '24-pack' }, Corona: { vendor: 'Coastal Beverage of Wilmington', code: '1', units: 12, pack: '12-pack' }, Gin: { vendor: 'ABC', code: '9', units: 17, pack: 'bottle' } } };
const now = () => new Date('2026-02-09T12:00:00-05:00').getTime();
const sales = { a: {}, b: {}, e: {} };
for (let d = '2025-12-29'; d < '2026-02-09'; d = R.addDays(d, 1)) { sales.a[d] = 20; sales.b[d] = 10; sales.e[d] = 3; }

const app = express();
app.use(express.urlencoded({ extended: false }));
registerOrderReport(app, { requireAuth: (req, res, next) => next(), nav: () => '', escapeHtml: (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`), getOrders: () => [...orders.values()], saveOrder, removeOrder, cfg, now,
  store: { get: () => ({ sales, items, loadedAt: now() }), error: () => '' } });

const server = app.listen(0, async () => {
  const base = `http://localhost:${server.address().port}`;
  const get = async (u) => { const r = await fetch(base + u); return { status: r.status, text: await r.text() }; };
  const post = async (u, form) => { const r = await fetch(base + u, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form) }); return { status: r.status, to: r.headers.get('location'), text: await r.text() }; };
  const adams = { kind: 'beer', vendor: 'Adams Beverages - Leland', deliver: '2026-02-13' };
  try {
    let page = await get('/admin/orders?kind=beer&type=standard');
    assert(/form id="rec0"/.test(page.text) && /name="q_a" value="\d+"/.test(page.text), 'report carries suggested quantities to the record screen');
    assert(/Record Adams order/.test(page.text) && /Record Coastal order/.test(page.text));
    assert(!/vendor=ABC/.test(page.text), 'liquor supplier stays off the beer tab');
    page = await get('/admin/orders/record?' + new URLSearchParams({ ...adams, q_a: '5' }));
    assert(/name="q_a"[^>]*value="5"/.test(page.text), 'quantity is pre-filled');

    let r = await post('/admin/orders/record', { ...adams, number: '', q_a: '5', p_a: '100.50' });
    assert.strictEqual(r.status, 303);
    let [o] = orders.values();
    assert.deepStrictEqual([o.platform, o.vendor, o.orderNumber, o.expectedDelivery], ['dsdlink', 'Adams Beverages - Leland', 'web-adams-2026-02-13', '2026-02-13']);
    assert.deepStrictEqual(o.lines, [{ name: 'Ultra', code: '306', units: 120, lineTotalCents: 10050 }], 'packs are saved as single cans');

    assert(!/web-adams/.test((await get('/admin/orders/record?' + new URLSearchParams(adams))).text.replace(/value="dsdlink-web-adams[^"]*"/, '')), 'the placeholder number is not shown');
    await post('/admin/orders/record', { ...adams, number: '', q_a: '6' });
    assert.strictEqual(orders.size, 1, 'saving again replaces, never doubles');
    assert.strictEqual([...orders.values()][0].lines[0].units, 144);
    await post('/admin/orders/record', { ...adams, number: '12345678', q_a: '6' });
    assert.deepStrictEqual([...orders.keys()], ['dsdlink-12345678'], 'a real order number replaces the placeholder');
    page = await get('/admin/orders/record?' + new URLSearchParams(adams));
    assert(/name="q_a"[^>]*value="6"/.test(page.text) && /value="12345678"/.test(page.text), 'reopening shows what was saved');

    r = await post('/admin/orders/record', { kind: 'liquor', vendor: 'ABC', deliver: '2026-02-10', number: '', q_e: '3' });
    o = orders.get('abc-web-abc-2026-02-10');
    assert.deepStrictEqual([o.vendor, o.lines[0].units], ['New Hanover County ABC Board', 3], 'liquor is saved in bottles');

    for (const [form, why] of [[{ q_a: '' }, 'no quantity'], [{ q_a: '2.5' }, 'part of a pack'], [{ q_a: '-1' }, 'negative'], [{ q_a: '1', p_a: 'abc' }, 'bad cost']]) {
      r = await post('/admin/orders/record', { ...adams, number: '', ...form });
      assert.strictEqual(r.status, 400, why);
    }
    assert.strictEqual((await post('/admin/orders/record', { ...adams, deliver: 'soon', q_a: '1' })).status, 400, 'bad date');
    assert.strictEqual(orders.size, 2, 'rejected entries save nothing');

    // A line this screen does not list is kept; a received order cannot be rewritten.
    orders.get('dsdlink-12345678').enteredLines = [...orders.get('dsdlink-12345678').lines, { name: 'New Seltzer', code: '7', units: 24, lineTotalCents: 0 }];
    await post('/admin/orders/record', { ...adams, number: '12345678', q_a: '4' });
    assert.deepStrictEqual(orders.get('dsdlink-12345678').lines.map((l) => l.name), ['Ultra', 'New Seltzer']);
    orders.get('dsdlink-12345678').lines[0].receivedAt = 1;
    assert.strictEqual((await post('/admin/orders/record', { ...adams, number: '12345678', q_a: '1' })).status, 400);

    await post('/admin/orders/record/remove', { kind: 'liquor', vendor: 'ABC', id: 'abc-web-abc-2026-02-10' });
    assert.strictEqual(orders.size, 1, 'remove deletes the chosen order');
    assert.strictEqual((await post('/admin/orders/record', { kind: 'beer', vendor: 'Nobody', q_a: '1' })).status, 302, 'unknown supplier');
    console.log('order record: all checks passed');
  } catch (e) { console.error(e); process.exitCode = 1; }
  server.close();
});
