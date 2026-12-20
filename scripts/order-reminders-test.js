// Tests cutoff reminders, the mailbox heartbeat and the owner-upload text (no network, no texts).
// Run: node scripts/order-reminders-test.js
const assert = require('assert');
const fs = require('fs'), path = require('path');
const { makeOrderMail, missingThisWeek, parseReminderSkip, mondayOf } = require('../src/orderMail');
const TZ = 'America/New_York';
const at = (y, mo, d, h, mi = 0) => new Date(`${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}T${String(h).padStart(2, '0')}:${String(mi).padStart(2, '0')}:00-05:00`).getTime(); // EST (December)

(async () => {
  // week math: Monday 12/21/2026 11:00 ET belongs to the week starting 2026-12-21; Sunday 12/20 11 PM ET to 12/14
  assert.strictEqual(mondayOf(at(2026, 12, 21, 11), TZ), '2026-12-21');
  assert.strictEqual(mondayOf(at(2026, 12, 20, 23), TZ), '2026-12-14');
  assert.strictEqual(mondayOf(at(2026, 12, 22, 9), TZ), '2026-12-21');

  const o = (vendor, platform, rec) => ({ vendor, platform, recordedAt: rec, expectedDelivery: '2026-12-24', lines: [] });
  const now = at(2026, 12, 21, 11);
  // nothing recorded
  assert.deepStrictEqual(missingThisWeek([], { now, tz: TZ }), ['ABC liquor', 'Adams beer', 'Coastal beer']);
  // ABC and Adams recorded this morning, Coastal not
  let orders = [o('NH County ABC', 'abc', at(2026, 12, 21, 9)), o('Adams Beverages - Leland', 'dsdlink', at(2026, 12, 21, 9, 30))];
  assert.deepStrictEqual(missingThisWeek(orders, { now, tz: TZ }), ['Coastal beer']);
  // an order recorded Sunday 11 PM ET (already Monday in UTC) is last week's: does not count
  orders = [o('NH County ABC', 'abc', at(2026, 12, 20, 23))];
  assert.deepStrictEqual(missingThisWeek(orders, { now, tz: TZ }), ['ABC liquor', 'Adams beer', 'Coastal beer'], 'Sunday-night order is last week');
  // skip list
  const skip = parseReminderSkip('2026-12-28:Adams beer,Coastal beer;2027-01-04');
  assert.deepStrictEqual(missingThisWeek([], { now: at(2026, 12, 28, 11), tz: TZ, skip }), ['ABC liquor'], 'beer skipped the week of 12/28');
  assert.deepStrictEqual(missingThisWeek([], { now: at(2027, 1, 4, 11), tz: TZ, skip }), [], 'whole week skipped');
  assert.deepStrictEqual(missingThisWeek([], { now, tz: TZ, skip }).length, 3, 'skip only applies to its week');

  // reminders: text once per call, with the right wording
  const sent = [];
  let clock = now;
  let placed = [];
  const mail = makeOrderMail({ db: { getPlacedOrders: () => placed }, extractLines: async () => [], notifyOwners: async (t) => sent.push(t), now: () => clock });
  let t = await mail.checkWeeklyOrders({ tz: TZ });
  assert(/^Order reminder: no ABC liquor, Adams beer, Coastal beer order has been recorded yet this week/.test(t));
  clock = at(2026, 12, 22, 9);
  placed = [o('NH County ABC', 'abc', at(2026, 12, 21, 9))];
  t = await mail.checkWeeklyOrders({ second: true, tz: TZ });
  assert(/^Order reminder \(second, last one\): no Adams beer, Coastal beer order/.test(t));
  placed = [o('NH County ABC', 'abc', at(2026, 12, 21, 9)), o('Adams Beverages - Leland', 'dsdlink', 1e12 * 1.79), o('Coastal Beverage of Wilmington', 'dsdlink', at(2026, 12, 21, 9))];
  placed[1].recordedAt = at(2026, 12, 21, 10);
  assert.strictEqual(await mail.checkWeeklyOrders({ second: true, tz: TZ }), null, 'all recorded: no text');
  assert.strictEqual(sent.length, 2);

  // mailbox heartbeat
  const env = { IMAP_HOST: process.env.IMAP_HOST, IMAP_USER: process.env.IMAP_USER, IMAP_PASS: process.env.IMAP_PASS };
  Object.assign(process.env, { IMAP_HOST: 'imap.example.com', IMAP_USER: 'x@example.com', IMAP_PASS: 'secret' });
  const sent2 = [];
  let c2 = at(2026, 12, 21, 8);
  const m2 = makeOrderMail({ db: { getPlacedOrders: () => [] }, extractLines: async () => [], notifyOwners: async (x) => sent2.push(x), now: () => c2 });
  assert.strictEqual(await m2.checkMailHealth(), null, 'fresh start: no alert');
  c2 += 30 * 6e4; assert.strictEqual(await m2.checkMailHealth(), null, '30 min: still quiet');
  m2.recordPollFail('Invalid credentials (Failure)');
  c2 += 31 * 6e4; // 61 min since start with no good poll
  let h = await m2.checkMailHealth();
  assert(/Orders mailbox problem.*61 minutes.*Invalid credentials.*NOT being checked/.test(h), h);
  c2 += 15 * 6e4; assert.strictEqual(await m2.checkMailHealth(), null, 'no repeat inside 24 h');
  c2 += 24 * 36e5; h = await m2.checkMailHealth();
  assert(/Orders mailbox problem/.test(h) && /hours/.test(h), 'repeats after a day');
  await m2.recordPollOk();
  assert(/working again/.test(sent2[sent2.length - 1]), 'recovery text');
  const n = sent2.length;
  c2 += 10 * 6e4; assert.strictEqual(await m2.checkMailHealth(), null, 'healthy again: quiet');
  assert.strictEqual(sent2.length, n);
  // not configured: never alerts
  for (const k of Object.keys(env)) delete process.env[k];
  const m3 = makeOrderMail({ db: { getPlacedOrders: () => [] }, extractLines: async () => [], notifyOwners: async (x) => sent2.push(x), now: () => c2 + 1e10 });
  assert.strictEqual(await m3.checkMailHealth(), null, 'mailbox not set up: no alert');
  Object.entries(env).forEach(([k, v]) => { if (v !== undefined) process.env[k] = v; });

  // owner uploads: the order-check text no longer skips owners
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert(/if \(orderResult\.issues\.length\) \{\s*\n\s*const alertText = orderCheck\.formatOrderCheckAlert/.test(server), 'order-check text is sent for any uploader');
  assert(!/orderResult\.issues\.length && !\(req\.actor && req\.actor\.isOwner\)/.test(server), 'no owner exclusion left');
  console.log('all reminder, heartbeat and owner-upload checks passed');
})().catch((e) => { console.error('FAIL', e.message); console.error(e.stack.split('\n').slice(1, 3).join('\n')); process.exit(1); });
