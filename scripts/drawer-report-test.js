// node scripts/drawer-report-test.js   (made-up data, no Toast, no texts)
const assert = require('assert');
const { summarize, format, makeDrawerReport } = require('../src/drawer-report');

const at = (iso) => Date.parse(iso);
const entry = (guid, type, amount, date, undoes = null) => ({ guid, type, amount, date, undoes });
// Toast stamps UTC: 00:00 on the 3rd is 7pm on the 2nd in New York, 07:30 is 2:30am.
const entries = [
  entry('a', 'TIP_OUT', -50, '2026-03-02T23:55:00.000+0000'),
  entry('b', 'CLOSE_OUT_EXACT', 0, '2026-03-03T00:00:00.000+0000'),
  entry('c', 'PAY_OUT', -20, '2026-03-03T07:00:00.000+0000'),
  entry('d', 'TIP_OUT', -300, '2026-03-03T07:10:00.000+0000'),
  entry('e', 'CASH_COLLECTED', 999, '2026-03-03T07:12:00.000+0000'),
  entry('f', 'CLOSE_OUT_SHORTAGE', -1.5, '2026-03-03T07:30:00.000+0000'),
];
const payments = [{ at: at('2026-03-02T20:00:00Z'), amount: 80 }, { at: at('2026-03-03T02:00:00Z'), amount: 150.25 }];

const s = summarize(entries, payments);
assert.deepStrictEqual([s.day.moved, s.day.over, s.night.moved, s.night.over, s.open], [3000, 0, -16975, -150, false]);
const text = format('2026-03-02', s, { day: { cents: 20000 }, night: { cents: 50000 } });
assert.strictEqual(text, `Cash report, Mon, 3/2
DAY (closed 7:00 PM)
Starting count: $200.00
Expected closeout cash: $230.00
Toast expected deposit: $30.00

NIGHT (closed 2:30 AM)
Starting count: $500.00
Expected closeout cash: $330.25
Toast expected deposit: -$171.25`);

const missing = format('2026-03-02', s, { night: { cents: 50000 } });
assert(/Starting count: not entered\nExpected closeout cash: needs starting count\nToast expected deposit: \$30\.00/.test(missing));

// An undone tip-out comes back as "cash collected" with undoes set, and counts.
const undone = summarize([...entries, entry('g', 'CASH_COLLECTED', 300, '2026-03-03T07:11:00.000+0000', 'd')], payments);
assert.strictEqual(undone.night.moved, 13025);

const open = summarize(entries.slice(0, 2), payments);
assert.strictEqual(open.night, null);
assert.strictEqual(open.open, true);
assert(/NIGHT \(no close-out\)[\s\S]*may still be open/.test(format('2026-03-02', open)));
assert.strictEqual(format('2026-03-02', summarize([], [])), 'Cash report, Mon, 3/2: no drawer activity.');

// The pull: asks for yesterday, keeps only cash that was not voided.
(async () => {
  const pays = { p1: { type: 'CASH', amount: 80, paidDate: '2026-03-02T20:00:00.000+0000' }, p2: { type: 'CREDIT', amount: 500 }, p3: { type: 'CASH', paymentStatus: 'VOIDED', amount: 70 } };
  const asked = [];
  const http = {
    post: async () => ({ data: { token: { accessToken: 't' } } }),
    get: async (url, o) => {
      asked.push([url.replace('https://toast.test', ''), o.params]);
      if (url.endsWith('/entries')) return { data: entries.slice(0, 2) };
      if (url.endsWith('/payments')) return { data: Object.keys(pays) };
      return { data: pays[url.split('/').pop()] };
    },
  };
  const env = { TOAST_API_HOSTNAME: 'toast.test', TOAST_CLIENT_ID: 'i', TOAST_CLIENT_SECRET: 's', TOAST_RESTAURANT_GUID: 'g' };
  const report = makeDrawerReport({ env, http, pause: 0, now: () => at('2026-03-03T14:00:00Z') });
  const out = await report.build({ startsFor: (d) => (d === '2026-03-02' ? { day: { cents: 20000 } } : {}) });
  assert.deepStrictEqual(asked[0][1], { businessDate: '20260302' });
  assert(/Expected closeout cash: \$230\.00/.test(out), out);
  assert.strictEqual(makeDrawerReport({ env: {} }).configured(), false);
  console.log('drawer report: all checks passed');
})().catch((e) => { console.error(e); process.exit(1); });
