// The 9am cash drawer report, day and night, from Toast (read-only) plus the
// starting cash bartenders type into the app (Toast does not share it).
//
// Toast's close-out entries split the business day into drawers. For each:
//   expected closeout cash = starting cash + cash payments + cash in/out
//   expected deposit       = counted cash - starting cash, which is the same
//                            as cash payments + cash in/out + over/short
// https://doc.toasttab.com/doc/devguide/apiCalculatingExpectedCashDeposits.html
const axios = require('axios');

const NEED = ['TOAST_API_HOSTNAME', 'TOAST_CLIENT_ID', 'TOAST_CLIENT_SECRET', 'TOAST_RESTAURANT_GUID'];
const PAUSE_MS = 220; // between requests, to stay under Toast's rate limit
const SLOTS = ['day', 'night'];

const parseTime = (s) => Date.parse(String(s).replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
const cents = (dollars) => Math.round((Number(dollars) || 0) * 100);
const money = (c) => `${c < 0 ? '-' : ''}$${(Math.abs(c) / 100).toFixed(2)}`;
const isClose = (e) => /^CLOSE_OUT/.test(e.type);

// A drawer closed between 9am and 10pm is the day drawer; otherwise night.
function slotFor(ms, tz) {
  const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', hourCycle: 'h23' }).format(ms));
  return hour >= 9 && hour < 22 ? 'day' : 'night';
}

// entries: Toast cash entries. payments: [{ at (ms), amount (dollars) }], cash only.
// Returns { day, night, open }: each slot is { closedAt, moved, over } in cents
// or null; open is true when money moved after the last close-out.
function summarize(entries, payments, tz = 'America/New_York') {
  const all = entries.map((e) => ({ ...e, at: parseTime(e.date) }));
  const byGuid = new Map(all.map((e) => [e.guid, e]));
  // "Cash collected" repeats cash already counted as payments, except when it
  // puts back an undone tip-out (and undoing one of those is skipped too).
  const moves = all.filter((e) => {
    if (isClose(e)) return false;
    if (e.type === 'CASH_COLLECTED') return !!e.undoes;
    return !(e.type === 'TIP_OUT' && e.undoes && (byGuid.get(e.undoes) || {}).type === 'CASH_COLLECTED');
  });
  const flows = [...moves, ...payments].map((m) => ({ at: m.at, c: cents(m.amount) })).filter((m) => m.c !== 0);

  const out = { day: null, night: null, open: false };
  let from = -Infinity;
  for (const close of all.filter(isClose).sort((a, b) => a.at - b.at)) {
    const slot = slotFor(close.at, tz);
    const s = out[slot] || { closedAt: close.at, moved: 0, over: 0 };
    s.closedAt = close.at;
    s.moved += flows.filter((m) => m.at > from && m.at <= close.at).reduce((a, m) => a + m.c, 0);
    s.over += cents(close.amount);
    out[slot] = s;
    from = close.at;
  }
  out.open = flows.some((m) => m.at > from);
  return out;
}

// day: 'YYYY-MM-DD'. starts: { day: { cents }, night: { cents } } (either may be missing).
function format(day, summary, starts = {}, tz = 'America/New_York') {
  const label = new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short', month: 'numeric', day: 'numeric' });
  const time = (ms) => new Date(ms).toLocaleTimeString('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' });
  if (!summary.day && !summary.night && !summary.open) return `Cash report, ${label}: no drawer activity.`;
  const blocks = SLOTS.map((slot) => {
    const s = summary[slot];
    const start = starts[slot] && Number.isInteger(starts[slot].cents) ? starts[slot].cents : null;
    const head = `${slot.toUpperCase()} (${s ? `closed ${time(s.closedAt)}` : 'no close-out'})`;
    const lines = [head, `Starting count: ${start === null ? 'not entered' : money(start)}`];
    if (s) {
      lines.push(`Expected closeout cash: ${start === null ? 'needs starting count' : money(start + s.moved)}`);
      lines.push(`Toast expected deposit: ${money(s.moved + s.over)}`);
    }
    return lines.join('\n');
  });
  const warning = summary.open ? '\n\nCash moved after the last close-out. A drawer may still be open in Toast.' : '';
  return `Cash report, ${label}\n${blocks.join('\n\n')}${warning}`;
}

function makeDrawerReport({ env = process.env, http = axios, now = Date.now, pause = PAUSE_MS } = {}) {
  const tz = env.APP_TIMEZONE || 'America/New_York';
  const configured = () => NEED.every((k) => String(env[k] || '').trim());
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
  // The business day before the one in progress (Toast closes out around 5am).
  const yesterday = () => {
    const today = dayFmt.format(new Date(now() - Number(env.TOAST_CLOSEOUT_HOUR || 5) * 3600000));
    return new Date(Date.parse(`${today}T12:00:00Z`) - 86400000).toISOString().slice(0, 10);
  };

  // Only the status and Toast's own message are passed on: an axios error
  // also carries the request, which holds the client secret and the token.
  const safe = (what, err) => new Error(`Toast ${what} failed: ${err.response ? `${err.response.status} ${(err.response.data && err.response.data.message) || ''}`.trim() : err.message}`);

  async function pull(day) {
    const base = `https://${String(env.TOAST_API_HOSTNAME).trim()}`;
    let token;
    try {
      const res = await http.post(`${base}/authentication/v1/authentication/login`, {
        clientId: env.TOAST_CLIENT_ID, clientSecret: env.TOAST_CLIENT_SECRET, userAccessType: 'TOAST_MACHINE_CLIENT',
      }, { timeout: 30000 });
      token = res.data.token.accessToken;
    } catch (err) { throw safe('sign-in', err); }
    const headers = { Authorization: `Bearer ${token}`, 'Toast-Restaurant-External-ID': String(env.TOAST_RESTAURANT_GUID).trim() };
    const get = async (path, params) => {
      for (let attempt = 1; ; attempt++) {
        try { return (await http.get(base + path, { headers, params, timeout: 30000 })).data; } catch (err) {
          const status = err.response && err.response.status;
          if (attempt >= 4 || (status && status !== 429 && status < 500)) throw safe(path.split('/')[1], err);
          await sleep(attempt * 2000);
        }
      }
    };
    const businessDate = day.replace(/-/g, '');
    const entries = await get('/cashmgmt/v1/entries', { businessDate });
    const payments = [];
    for (const id of await get('/orders/v2/payments', { paidBusinessDate: businessDate })) {
      const p = await get(`/orders/v2/payments/${id}`);
      if (p.type === 'CASH' && p.paymentStatus !== 'VOIDED') payments.push({ at: parseTime(p.paidDate), amount: p.amount || 0 });
      await sleep(pause);
    }
    return { entries, payments };
  }

  // The report text for a business day (yesterday unless told otherwise).
  async function build({ day = yesterday(), startsFor = () => ({}) } = {}) {
    const { entries, payments } = await pull(day);
    return format(day, summarize(entries, payments, tz), startsFor(day), tz);
  }

  return { configured, build, yesterday };
}

module.exports = { makeDrawerReport, summarize, format };
