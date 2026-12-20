// Tests the weekly order scorecard (no network, no texts). Run: node scripts/order-scorecard-test.js
const assert = require('assert');
const { buildScorecard, makeOrderMail } = require('../src/orderMail');

const now = new Date(2026, 11, 21, 8, 0, 0).getTime(); // Mon 12/21/2026 8:00 AM local -> window 12/14 to 12/20
const line = (name, units, received) => ({ name, code: '', units, lineTotalCents: 1000, receivedAt: received ? 1 : undefined });
// By default the entered lines are the same as the confirmed lines (a clean order).
const order = (o) => ({ platform: 'dsdlink', confirmation: { at: 1 }, ...o, enteredLines: 'enteredLines' in o ? o.enteredLines : (o.lines || []).map((l) => ({ ...l, receivedAt: undefined })) });

// 1. A mix of good and bad orders
const orders = [
  order({ id: 'abc-877', platform: 'abc', vendor: 'NH County ABC', orderNumber: '877', expectedDelivery: '2026-12-15', lines: [line('Tito', 3, true), line('Fireball', 6, true)] }),
  order({ id: 'd-1', vendor: 'Adams Beverages - Leland', orderNumber: '38150397', expectedDelivery: '2026-12-18', confirmation: null, lines: [line('Ultra', 5, false), line('Bud Light', 4, false)] }),
  order({ id: 'd-2', vendor: 'Coastal Beverage of Wilmington', orderNumber: '38534980', expectedDelivery: '2026-12-18', lines: [line('Coors Light', 2, true), line('Miller Lite', 2, false), line('PBR', 3, false)] }),
  order({ id: 'old', vendor: 'Adams Beverages - Leland', orderNumber: '111', expectedDelivery: '2026-12-10', lines: [line('Stella', 1, false)] }),
  order({ id: 'future', vendor: 'Adams Beverages - Leland', orderNumber: '999', expectedDelivery: '2026-12-24', lines: [line('Ultra', 3, false)] }),
];
let sc = buildScorecard(orders, { now, mailbox: true });
console.log(sc.text + '\n');
assert(/deliveries 12\/14 to 12\/20/.test(sc.text), 'window');
assert(/ABC #877 \(due 12\/15\): entered, confirmed, invoice in/.test(sc.text), 'good order reads clean');
assert(/Adams #38150397 \(due 12\/18\): entered, NO CONFIRMATION, NO INVOICE/.test(sc.text), 'missing confirmation + invoice');
assert(/Coastal #38534980 .*invoice PARTIAL, 2 of 3 lines not covered: Miller Lite, PBR/.test(sc.text), 'partial invoice');
assert(/Adams #111 \(due 12\/10\)/.test(sc.text), 'older order still open is shown');
assert(!/#999/.test(sc.text), 'a future delivery is not scored yet');
assert(!/No order recorded for/.test(sc.text), 'all three usual vendors have an order');
assert(/follow up/.test(sc.text) && sc.problems >= 3, 'problems counted');

// 2. Mailbox not set up: no confirmation column, no false NO CONFIRMATION
sc = buildScorecard(orders, { now, mailbox: false });
assert(!/CONFIRMATION|confirmed/.test(sc.text), 'no confirmation talk without a mailbox');

// 3. Everything fine
const good = [
  order({ id: 'a', platform: 'abc', vendor: 'NH County ABC', orderNumber: '1', expectedDelivery: '2026-12-15', lines: [line('x', 1, true)] }),
  order({ id: 'b', vendor: 'Adams Beverages - Leland', orderNumber: '2', expectedDelivery: '2026-12-18', lines: [line('x', 1, true)] }),
  order({ id: 'c', vendor: 'Coastal Beverage of Wilmington', orderNumber: '3', expectedDelivery: '2026-12-18', lines: [line('x', 1, true)] }),
];
sc = buildScorecard(good, { now, mailbox: true });
assert(/Everything lines up\./.test(sc.text) && sc.problems === 0, 'clean week');

// 4. A week with no orders at all
sc = buildScorecard([], { now, mailbox: true });
assert(/No orders recorded\./.test(sc.text) && /No order recorded for: ABC liquor, Adams beer, Coastal beer/.test(sc.text), 'empty week names every vendor');

// 5. Entered vs confirmed differ -> flagged
const differ = [order({ id: 'e', vendor: 'Coastal Beverage of Wilmington', orderNumber: '5', expectedDelivery: '2026-12-18',
  enteredLines: [{ name: 'Coors Light', code: '', units: 4, lineTotalCents: 4000 }], lines: [{ name: 'Coors Light', code: '', units: 2, lineTotalCents: 2000, receivedAt: 1 }] })];
sc = buildScorecard(differ, { now, mailbox: true });
assert(/confirmation differs/.test(sc.text), 'entered vs confirmed mismatch is flagged');

// 6. sendScorecard texts exactly once through notifyOwners
(async () => {
  const sent = [];
  const mail = makeOrderMail({ db: { getPlacedOrders: () => good }, extractLines: async () => [], notifyOwners: async (t) => sent.push(t), now: () => now });
  const r = await mail.sendScorecard();
  assert.strictEqual(sent.length, 1);
  assert(sent[0].startsWith('Weekly order check'));
  assert.strictEqual(r.problems, 0);
  console.log('all scorecard checks passed');
})().catch((e) => { console.error('FAIL', e.message); process.exit(1); });
