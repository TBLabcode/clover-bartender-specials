// Run: node scripts/report-shift-test.js
const assert = require('assert');
const { splitNetSalesByShift, bartendersForBusinessDay, expectedDeposit, startingCountLine } = require('../src/scheduler');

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
// Expected deposit: drawer movements less card tips (made-up figures).
const pay = (labelKey, amount, tipAmount = 0, result = 'SUCCESS') => ({ tender: { labelKey: `com.clover.tender.${labelKey}` }, amount, tipAmount, result });
const drawer = [50000, -1000, -2000, 30000].map((amountChange) => ({ amountChange }));
assert.strictEqual(expectedDeposit([pay('cash', 30000), pay('credit_card', 40000, 8000), pay('debit_card', 20000, 4000), pay('credit_card', 900, 900, 'FAIL')], drawer), 65000);
assert.strictEqual(expectedDeposit([], []), 0, 'closed day');
const adj = (amountChange) => ({ type: 'ADJUSTMENT', amountChange });
assert.strictEqual(startingCountLine([adj(50000), adj(-1000), { type: 'TRANSACTION', amountChange: 30000 }]), 'Starting count: $500.00');
assert.strictEqual(startingCountLine([adj(-1000)]), 'Starting count: not entered');
console.log('report-shift-test: all passed');
