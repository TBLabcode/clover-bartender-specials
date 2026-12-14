// Run: node scripts/post-alert-test.js  — the 1:30 PM "nothing posted yet" text (no real calls).
const { runPostAlert, dayStart, peopleFor } = require('../src/post-alert');
let fails = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
const tz = 'America/New_York';
const at = (iso) => Date.parse(iso);
const site = (name, when) => ({ name, postedSince: async (since) => { if (when === 'down') throw new Error('down'); return !!when && at(when) >= since; } });
const sam = { name: 'Sam', phone: '9105550111', consented: true };
const run = async ({ app = 0, fb, ig, now = '2026-12-14T13:30:00-05:00', staff = [sam], owners = ['+19105550199'], failStaff = false }) => {
  const texts = []; const reminders = [];
  const status = await runPostAlert({
    getLastPostAt: () => app, getOnShift: () => staff, ownerPhones: () => owners,
    sendStaff: async (phone, t) => { if (failStaff) throw new Error('nope'); reminders.push({ phone, t }); },
    notifyOwners: async (t) => texts.push(t), ownerLabel: 'Bar: ', staffLabel: 'Bar: ', tz, now: at(now), checks: [site('Facebook', fb), site('Instagram', ig)],
  });
  return { status, texts, reminders };
};
(async () => {
  ok(dayStart(at('2026-12-14T13:30:00-05:00'), tz) === at('2026-12-14T06:00:00-05:00'), 'the day starts at 6 AM Eastern');
  ok(dayStart(at('2026-07-04T13:30:00-04:00'), tz) === at('2026-07-04T06:00:00-04:00'), 'and in summer time too');
  let r = await run({});
  ok(r.status === 'none' && r.texts.length === 1 && r.texts[0].startsWith('Bar: No post on Facebook or Instagram'), 'nothing posted: owners get a text');
  ok(r.reminders.length === 1 && r.reminders[0].phone === sam.phone && /Reminder: there has been no social media post/.test(r.reminders[0].t), 'and the scheduled bartender gets a reminder');
  ok(r.texts[0].endsWith('Reminder sent to Sam.'), 'the owners are told who was reminded');
  r = await run({ staff: [] });
  ok(!r.reminders.length && /Nobody is on the schedule/.test(r.texts[0]), 'nobody scheduled: only the owners, and they are told');
  r = await run({ staff: [{ ...sam, consented: false }] });
  ok(!r.reminders.length && /Sam hasn't agreed to texts/.test(r.texts[0]), 'no reminder to someone who has not agreed to texts');
  r = await run({ owners: ['910-555-0111'] });
  ok(!r.reminders.length && r.texts.length === 1, 'an owner who is on shift gets one text, not two');
  r = await run({ failStaff: true });
  ok(r.texts.length === 1 && /reminder to Sam failed/.test(r.texts[0]), 'a failed reminder still reaches the owners');
  const people = peopleFor(['a', null, 'a', 'gone'], [{ id: 'a', name: 'Sam', phone: '1' }], () => true);
  ok(people.length === 1 && people[0].name === 'Sam', 'each scheduled person is listed once');
  r = await run({ app: at('2026-12-14T11:00:00-05:00'), fb: 'down', ig: 'down' });
  ok(r.status === 'posted' && !r.texts.length && !r.reminders.length, 'posted through the app: no texts');
  r = await run({ fb: '2026-12-14T09:15:00-05:00' });
  ok(r.status === 'posted' && !r.texts.length, 'posted straight on Facebook: no text');
  r = await run({ ig: '2026-12-14T12:00:00+0000'.replace('12:00', '17:00') });
  ok(r.status === 'posted' && !r.texts.length, 'posted straight on Instagram (Meta time format): no text');
  r = await run({ app: at('2026-12-14T01:00:00-05:00'), fb: '2026-12-13T15:00:00-05:00' });
  ok(r.status === 'none' && r.texts.length === 1, 'last night and yesterday do not count as today');
  r = await run({ fb: 'down' });
  ok(r.status === 'unknown' && r.texts[0].includes("couldn't check"), 'a site that cannot be checked: the text says so');
  console.log(fails ? `\n${fails} FAILED` : '\nall post alert checks passed'); process.exit(fails ? 1 : 0);
})();
