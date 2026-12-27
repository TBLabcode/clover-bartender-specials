// node scripts/order-report-test.js   (made-up data, no Clover, no texts)
process.env.TZ = 'America/New_York';
const assert = require('assert');
const R = require('../src/orderReport');

const cfg = { cushionPct: 10, hotPct: 15, defaultPoursPerBottle: 17, excludeWeeks: { '2026-01-19': 'event' }, firstWeek: '2025-12-01', skipNames: ['Gone'], liquorNames: [], beerNames: [], ignoreNames: ['Tip'],
  items: { Lager: { vendor: 'V', code: '1', units: 24, pack: '24' }, Hot: { vendor: 'V', code: '2', units: 24, pack: '24' }, Gin: { vendor: 'ABC', code: '9', units: 17, pack: 'bottle', liquor: true } } };
const today = '2026-02-09'; // a Monday
const beer = (id, name, stock, categories = ['Beer/Cider']) => ({ id, name, stock, categories });
const items = [beer('a', 'Lager', 10), beer('b', 'Hot', 60), beer('c', 'Mystery', 0), beer('d', 'House Red', 5, ['Wine']), beer('e', 'Gin', 40, ['Gin']), beer('f', 'Gone Ale', 0), beer('g', 'Nocat', 3, [])];
const sales = { a: {}, b: {}, c: {}, d: {}, e: {}, g: {} };
for (let d = '2025-12-29'; d < today; d = R.addDays(d, 1)) {
  if (d === '2026-01-14') continue; // closed: that week must not count as normal
  sales.a[d] = 10; sales.b[d] = d >= '2026-02-02' ? 14 : 5; sales.c[d] = 1; sales.d[d] = 2; sales.e[d] = 3;
}
sales.g['2026-02-05'] = 4;

const weeks = R.listWeeks({ sales, cfg, today });
assert.strictEqual(weeks[0].week, '2026-02-02');
assert.strictEqual(weeks.find((w) => w.week === '2026-01-12').normal, false, 'week with a closed day is skipped');
assert.strictEqual(weeks.find((w) => w.week === '2026-01-19').why, 'event');
const use = R.defaultWeeks(weeks);
assert.deepStrictEqual(use, ['2025-12-29', '2026-01-05', '2026-01-26', '2026-02-02']);

const avg = R.averages({ items, sales, cfg, weeks: use });
assert.strictEqual(avg.find((r) => r.name === 'Lager').avg, 70);
assert.strictEqual(avg.find((r) => r.name === 'House Red').section, 'wine');
assert(!avg.some((r) => r.name === 'Gone Ale'));

const run = (o = {}, orders = []) => R.buildReport({ items, sales, cfg, orders, opts: { sections: ['beer', 'wine'], today, deliver: '2026-02-10', until: '2026-02-17', weeks: use, ...o } });
let r = run();
const row = (n) => r.rows.find((x) => x.name === n);
assert.strictEqual(r.days, 7);
assert.strictEqual(Math.round(row('Lager').need), 70, 'steady seller needs no spare');
assert.strictEqual(row('Lager').qty, 3, '70 needed, none left on Tuesday, 24 a pack');
assert(row('Hot').spare > 25, 'an item that jumped 35 to 98 a week gets a big spare');
assert.strictEqual(R.weeklySwing([1, 2, 1, 2]), null, 'slow sellers use the flat cushion');
assert.strictEqual(R.weeklySwing([10, 20, 10, 20]).toFixed(2), '5.77');
assert(!row('Gin'), 'liquor stays off the beer report');
assert.deepStrictEqual(r.questions.count.map((q) => q.name), ['Mystery']);
assert(r.questions.supplier.some((q) => q.name === 'Nocat' && q.fixInClover));
assert(r.questions.supplier.some((q) => q.name === 'House Red'));
assert.strictEqual(r.questions.faster[0].name, 'Hot');
assert(r.questions.faster[0].fastQty > r.questions.faster[0].normalQty);

r = run({ closed: ['2026-02-13'], eventPct: 50, topN: 1 });
assert.strictEqual(r.days, 6);
assert.strictEqual(Math.round(row('Lager').need), 90, '60 x 1.5');
r = run({ counts: { a: 200, c: 9 }, sets: { b: 2 } });
assert.strictEqual(row('Lager').qty, 0);
assert.strictEqual(row('Hot').qty, 2);
assert(!r.questions.count.length && !r.questions.faster.length);

const order = (line, extra = {}) => [{ platform: 'dsdlink', vendor: 'V', expectedDelivery: '2026-02-10', lines: [{ name: 'Lager', units: 48, ...line }], ...extra }];
r = run({}, order({})); assert.strictEqual(row('Lager').coming, 48); assert.strictEqual(row('Lager').qty, 1);
r = run({}, order({ receivedAt: 1 })); assert.strictEqual(row('Lager').coming, 0, 'received beer is already in Clover');
r = run({}, order({}, { expectedDelivery: '2026-02-01' })); assert.strictEqual(row('Lager').coming, 0);
r = run({ sections: ['liquor'] }, [{ platform: 'abc', vendor: 'ABC', expectedDelivery: '2026-02-10', lines: [{ name: 'Gin', units: 2 }] }]);
assert.strictEqual(row('Gin').coming, 34, 'ABC bottles become pours');

for (const [o, m] of [[{ deliver: '' }, /both/], [{ deliver: '2026-02-01' }, /past/], [{ until: '2026-02-10' }, /after/], [{ until: '2026-05-01' }, /4 weeks/], [{ closed: ['x'] }, /not a date/], [{ eventPct: 900 }, /200/], [{ eventPct: NaN, topN: 1 }, null]]) if (m) assert.throws(() => run(o), m);
console.log('order report: all checks passed');
