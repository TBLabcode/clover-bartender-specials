// Texts the scheduled day bartender and the owners at 1:30 PM if nothing has gone up on the bar's Facebook or
// Instagram yet today. It asks Facebook and Instagram directly, so a post made
// from a phone counts too, not only one made through this app.
const axios = require('axios');

const GRAPH_API_BASE = 'https://graph.facebook.com/v21.0';
const CHECK_CRON = '30 13 * * *';
// A night-shift post made after midnight belongs to the night before.
const DAY_STARTS_HOUR = 6;

function dayStart(now, tz) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(now));
  const get = (type) => Number(parts.find((p) => p.type === type).value);
  const sinceMidnight = ((get('hour') * 60 + get('minute')) * 60 + get('second')) * 1000 + (now % 1000);
  return now - sinceMidnight + DAY_STARTS_HOUR * 3600000;
}

async function anySince(path, timeField, since) {
  const { data } = await axios.get(`${GRAPH_API_BASE}/${path}`, {
    params: { fields: timeField, limit: 5, access_token: process.env.FB_PAGE_ACCESS_TOKEN },
    timeout: 20000,
  });
  return data.data.some((p) => Date.parse(p[timeField]) >= since);
}

const metaChecks = () => [
  { name: 'Facebook', postedSince: (since) => anySince(`${process.env.FB_PAGE_ID}/posts`, 'created_time', since) },
  { name: 'Instagram', postedSince: (since) => anySince(`${process.env.IG_BUSINESS_ACCOUNT_ID}/media`, 'timestamp', since) },
];

// 'posted', 'none', or 'unknown' (nothing seen, but a site couldn't be asked).
async function todaysPostStatus({ lastAppPostAt, now, tz, checks = metaChecks() }) {
  const since = dayStart(now, tz);
  if (lastAppPostAt >= since) return 'posted';
  const results = await Promise.allSettled(checks.map((c) => c.postedSince(since)));
  if (results.some((r) => r.status === 'fulfilled' && r.value)) return 'posted';
  results.forEach((r, i) => {
    // Graph's own message only: the request itself carries the access token.
    if (r.status === 'rejected') console.error(`[post-alert] could not check ${checks[i].name}:`, r.reason.response?.data?.error?.message || r.reason.message);
  });
  return results.every((r) => r.status === 'fulfilled') ? 'none' : 'unknown';
}

// Labels are "Venue: ", or empty where the texting code already adds the name.
function ownerText(status, label, note) {
  const what = status === 'none'
    ? 'No post on Facebook or Instagram yet today (checked at 1:30 PM).'
    : "No post from the app yet today (checked at 1:30 PM), and I couldn't check Facebook/Instagram directly.";
  return `${label}${what}${note ? ` ${note}` : ''}`;
}

function reminderText(status, label) {
  return status === 'none'
    ? `${label}Reminder: there has been no social media post yet today. Please post one.`
    : `${label}Reminder: no social media post from the app yet today. If you haven't posted on Facebook or Instagram, please do.`;
}

// The scheduled people, ready to text. ids may be empty or repeat.
function peopleFor(ids, bartenders, hasConsent) {
  return [...new Set(ids.filter(Boolean))]
    .map((id) => bartenders.find((b) => b.id === id))
    .filter(Boolean)
    .map((b) => ({ name: b.name, phone: b.phone, consented: hasConsent(b) }));
}

const last10 = (phone) => String(phone).replace(/\D/g, '').slice(-10);

// Texts whoever is on the schedule; returns what to tell the owners about it.
async function remindStaff(staff, ownerPhones, sendStaff, text) {
  if (!staff.length) return 'Nobody is on the schedule for the day shift.';
  const owners = new Set(ownerPhones.map(last10));
  const notes = [];
  for (const person of staff) {
    if (owners.has(last10(person.phone))) continue; // already gets the owner text
    if (!person.consented) { notes.push(`${person.name} hasn't agreed to texts, so no reminder went to them.`); continue; }
    try {
      await sendStaff(person.phone, text);
      notes.push(`Reminder sent to ${person.name}.`);
    } catch (err) {
      console.error(`[post-alert] could not text ${person.name}:`, err.message);
      notes.push(`The reminder to ${person.name} failed.`);
    }
  }
  return notes.join(' ');
}

async function runPostAlert({ getLastPostAt, getOnShift, ownerPhones, sendStaff, notifyOwners, ownerLabel = '', staffLabel = '', tz, now = Date.now(), checks }) {
  const status = await todaysPostStatus({ lastAppPostAt: getLastPostAt(), now, tz, checks });
  if (status !== 'posted') {
    const note = await remindStaff(getOnShift(), ownerPhones(), sendStaff, reminderText(status, staffLabel));
    await notifyOwners(ownerText(status, ownerLabel, note));
  }
  console.log(`[post-alert] ${status === 'posted' ? 'already posted today' : `reminders sent (${status})`}`);
  return status;
}

function startPostAlert(options) {
  if (!process.env.FB_PAGE_ID || process.env.SOCIAL_DRY_RUN === 'true') return;
  const cron = require('node-cron');
  const tz = process.env.APP_TIMEZONE || 'America/New_York';
  cron.schedule(CHECK_CRON, () => {
    runPostAlert({ ...options, tz }).catch((err) => console.error('[post-alert] failed:', err.message));
  }, { timezone: tz });
  console.log('Social post alert: the day bartender and owners are texted at 1:30 PM if nothing has been posted.');
}

module.exports = { startPostAlert, runPostAlert, todaysPostStatus, dayStart, peopleFor };
