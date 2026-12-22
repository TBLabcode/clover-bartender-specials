// Toast sales feed against a fake Toast: node scripts/toast-sales-test.js
const assert = require('assert');
const path = require('path');
const ledger = require(path.join(__dirname, '..', 'src', 'ledger')).open(':memory:');
const { makeToastSales } = require(path.join(__dirname, '..', 'src', 'toast-sales'));

const sel = (name, quantity, extra = {}) => ({ displayName: name, quantity, selectionType: 'NONE', ...extra });
const order = (day, hour, selections, extra = {}) => ({ openedDate: `${day}T${hour}:00:00.000-0500`, checks: [{ selections }], ...extra });

const DAYS = {
  // 150 one-beer orders force a second page
  '20261210': [
    ...Array.from({ length: 150 }, () => order('2026-12-10', 18, [sel('Bud Light', 1)])),
    order('2026-12-10', 19, [sel('Well Vodka', 2, { modifiers: [{ displayName: 'Red Bull Drink', quantity: 1 }] }), sel('Well Vodka', 5, { voided: true })]),
    order('2026-12-10', 20, [sel('Well Vodka', 9)], { voided: true }),
    { openedDate: '2026-12-10T20:00:00.000-0500', checks: [{ voided: true, selections: [sel('Well Vodka', 9)] }] },
  ],
  '20261211': [order('2026-12-11', 18, [sel('Bud Light', 3), sel('Nachos', 1)])],
  '20261212': [order('2026-12-12', 18, [sel('Bud Light', 4)])],
};

let failDay = null;
const calls = { login: 0 };
const http = {
  post: async () => { calls.login++; return { data: { token: { accessToken: 't', expiresIn: 86400 } } }; },
  get: async (url, { params }) => {
    if (params.businessDate === failDay) { const e = new Error('boom'); e.response = { status: 500, data: { message: 'down' } }; e.config = { data: 'SECRET' }; throw e; }
    const all = DAYS[params.businessDate] || [];
    return { data: all.slice((params.page - 1) * 100, params.page * 100) };
  },
};
const env = { TOAST_API_HOSTNAME: 'x', TOAST_CLIENT_ID: 'x', TOAST_CLIENT_SECRET: 'SECRET', TOAST_RESTAURANT_GUID: 'x' };
const now = () => Date.parse('2026-12-13T12:00:00-05:00'); // last full business day: 12/12
const make = (extra = {}) => makeToastSales(ledger, { env: { ...env, ...extra }, http, now, pause: 0 });

const can = ledger.addProduct({ name: 'Bud Light can', category: 'beer', servingsPerUnit: 1, costCentsPerUnit: 100 });
ledger.mapPosItem('Bud Light', can, 1);
const sold = (s, name) => (s.items.find((i) => i.name === name) || {}).qty;

(async () => {
  assert.strictEqual(makeToastSales(ledger, { env: {}, http, now }).configured(), false);
  await assert.rejects(makeToastSales(ledger, { env: {}, http, now }).run(), /not set up/);

  // view only: records sales, touches no stock
  const view = make();
  const r = await view.run({ backfillDays: 3 });
  assert.strictEqual(r.through, '2026-12-12'); assert.deepStrictEqual(r.applied, []); assert.strictEqual(calls.login, 1);
  let s = view.summary(7);
  assert.strictEqual(sold(s, 'Bud Light'), 157, 'both pages counted');
  assert.strictEqual(sold(s, 'Well Vodka'), 2, 'voided selections, checks and orders left out');
  assert.deepStrictEqual(s.addons.map((a) => [a.name, a.qty]), [['Red Bull Drink', 2]]);
  assert.strictEqual(ledger.stockOf(can), 0); assert.strictEqual(ledger.listSalesImports().length, 0);
  await view.run({ backfillDays: 3 });
  assert.strictEqual(sold(view.summary(7), 'Bud Light'), 157, 'pulling again replaces, never adds');

  // a failed pull keeps what was there and never leaks the secret
  failDay = '20261212';
  await assert.rejects(view.run({ backfillDays: 3 }), (e) => /2026-12-12 failed: 500 down/.test(e.message) && !e.message.includes('SECRET'));
  assert.strictEqual(sold(view.summary(1), 'Bud Light'), 4);
  failDay = null;

  // stock switched on but no count yet
  const live = make({ TOAST_SALES_TO_STOCK: 'true' });
  assert.match((await live.run({ backfillDays: 3 })).skipped, /starting count/);

  // count done at noon on 12/10, before the first sale: 12/10 onward comes off
  const c = ledger.startCount({ kind: 'opening', user: 'Todd' });
  ledger.saveCountLine(c, can, 500); ledger.finalizeCount(c, { user: 'Todd' });
  const countAt = (iso) => ledger.db.prepare('UPDATE counts SET finalized_at = ? WHERE id = ?').run(Date.parse(iso), c);
  countAt('2026-12-10T12:00:00-05:00');
  const first = await live.run({ backfillDays: 3 });
  assert.deepStrictEqual(first.applied.map((a) => a.day), ['2026-12-10', '2026-12-11', '2026-12-12']);
  assert.strictEqual(ledger.stockOf(can), 500 - 157);
  assert.deepStrictEqual(ledger.pendingSales().map((p) => p.name).sort(), ['Nachos', 'Well Vodka'], 'unlinked items wait for a link');
  assert.deepStrictEqual((await live.run({ backfillDays: 3 })).applied, [], 'never taken off twice');
  assert.strictEqual(ledger.stockOf(can), 500 - 157);

  // count done in the middle of 12/10's sales: that day is already in the count
  for (const i of ledger.listSalesImports()) ledger.undoSalesImport(i.id);
  countAt('2026-12-10T19:30:00-05:00');
  assert.deepStrictEqual((await live.run({ backfillDays: 3 })).applied.map((a) => a.day), ['2026-12-11', '2026-12-12']);

  // after-midnight counts belong to the night before (5 AM closeout)
  assert.strictEqual(live.businessDay(Date.parse('2026-12-11T02:00:00-05:00')), '2026-12-10');

  console.log('toast-sales: all tests passed');
})().catch((e) => { console.error(e); process.exit(1); });
