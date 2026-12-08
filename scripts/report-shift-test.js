// Run: node scripts/report-shift-test.js
const assert = require('assert');
const { splitNetSalesByShift, bartendersForBusinessDay } = require('../src/scheduler');

const at = (y, m, d, h, min = 0) => new Date(y, m - 1, d, h, min).getTime();
const order = (ms, price, discount = 0) => ({
  clientCreatedTime: ms,
  lineItems: { elements: [{ price, isRevenue: true }] },
  discounts: { elements: discount ? [{ amount: -discount }] : [] },
});

// Business day started Mon 11/30 9am. 6:59pm = Day, 7:00pm and 1am = Night.
const start = at(2026, 11, 30, 9);
const orders = [
  order(at(2026, 11, 30, 12), 1000),
  order(at(2026, 11, 30, 18, 59), 500, 100),
  order(at(2026, 11, 30, 19, 0), 2000),
  order(at(2026, 12, 1, 1), 300),
];
const { dayNet, nightNet } = splitNetSalesByShift(orders, start);
assert.strictEqual(dayNet, 1400);
assert.strictEqual(nightNet, 2300);

const bartenders = [{ id: 'a', name: 'Ann' }, { id: 'b', name: 'Bob' }, { id: 'c', name: 'Cy' }];
const schedule = { monday: { day: 'a', night: 'b', allDay: null }, tuesday: { day: null, night: null, allDay: 'c' } };
let r = bartendersForBusinessDay(start, { schedule, overrides: {}, bartenders });
assert.deepStrictEqual(r, { day: 'Ann', night: 'Bob' });
r = bartendersForBusinessDay(start, { schedule, overrides: { '2026-11-30': { night: 'c' } }, bartenders });
assert.deepStrictEqual(r, { day: 'Ann', night: 'Cy' });
r = bartendersForBusinessDay(at(2026, 12, 1, 9), { schedule, overrides: {}, bartenders });
assert.deepStrictEqual(r, { day: 'Cy', night: 'Cy' });
r = bartendersForBusinessDay(at(2026, 12, 2, 9), { schedule, overrides: {}, bartenders });
assert.deepStrictEqual(r, { day: null, night: null });
console.log('report-shift-test: all passed');
