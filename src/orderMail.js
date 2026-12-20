// The orders mailbox for the Last Resort. DSDLink (beer) and the other ordering
// platforms email their order confirmations to one dedicated address. This reads
// them and keeps three records lined up:
//
//   1. what was ENTERED   (POST /api/placed-orders, when the order is built/placed)
//   2. what the platform CONFIRMED (the email, read here)
//   3. what ARRIVED        (the invoice photo the manager uploads, checked in server.js)
//
// A confirmation that differs from what was entered texts the owners. The confirmed
// lines are what the delivery invoice is later checked against. Orders that were never
// entered (placed by hand) are recorded from the email alone, with no comparison.
//
// Everything in an email is untrusted data: it is only used to read quantities, prices
// and a vendor name, never as instructions. Mail that fails the sender checks Gmail
// stamps on it (DKIM/SPF) is ignored.
//
// Settings (Render env): IMAP_HOST (imap.gmail.com), IMAP_PORT (993), IMAP_USER, IMAP_PASS
// (a Gmail app password), IMAP_FOLDER (INBOX). processMessage() takes an already-parsed
// message so it can be tested without a mail server.

const KEYWORDS = /(order|confirm|invoice|delivery|deliver|dsdlink|shipment|shipping|backorder|out of stock|pick ?up|purchase order)/i;

const money = (cents) => `$${(cents / 100).toFixed(2)}`;
const ymdLocal = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const norm = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const words = (s) => new Set(norm(s).split(' ').filter(Boolean));
const MAX_LINES_IN_TEXT = 8;

function htmlToText(html) {
  return String(html || '')
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/(p|div|tr|li|h\d|table)>|<br\s*\/?>/gi, '\n')
    .replace(/<\/t[dh]>/gi, '\t')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
}

// Does `a` (a line from one side) match `b` (a line from the other)? Distributor
// code first, then names. Returns a 0..1 score (1 = certain).
function lineScore(a, b) {
  const ca = norm(a.code), cb = norm(b.code);
  if (ca && cb && ca === cb) return 1;
  const na = norm(a.name), nb = norm(b.name);
  if (!na || !nb) return 0;
  if (na === nb) return 0.95;
  if (na.includes(nb) || nb.includes(na)) return 0.8;
  const wa = words(a.name), wb = words(b.name);
  let both = 0;
  for (const w of wa) if (wb.has(w)) both++;
  const jac = both / (wa.size + wb.size - both || 1);
  return jac >= 0.5 ? jac : 0;
}

// entered: [{ name, code, units, lineTotalCents }]; confirmed: same shape.
// Returns { pairs: [[enteredIdx, confirmedIdx|null]], issues }.
function compareEnteredToConfirmed(entered, confirmed) {
  const used = new Set();
  const pairs = [];
  const issues = [];
  entered.forEach((e, i) => {
    let best = -1, bestScore = 0;
    confirmed.forEach((c, j) => {
      if (used.has(j)) return;
      const sc = lineScore(e, c);
      if (sc > bestScore) { best = j; bestScore = sc; }
    });
    if (best < 0) {
      pairs.push([i, null]);
      issues.push({ type: 'missing', name: e.name, ordered: e.units });
      return;
    }
    used.add(best);
    pairs.push([i, best]);
    const c = confirmed[best];
    if (c.units !== e.units) issues.push({ type: 'qty', name: e.name, ordered: e.units, confirmed: c.units });
    if (e.lineTotalCents > 0 && c.lineTotalCents > 0 && e.units > 0 && c.units > 0) {
      const eu = e.lineTotalCents / e.units, cu = c.lineTotalCents / c.units;
      const off = Math.abs(cu - eu);
      if (off / eu > 0.01 && off * c.units >= 50) issues.push({ type: 'price', name: e.name, enteredUnitCents: Math.round(eu), confirmedUnitCents: Math.round(cu) });
    }
  });
  confirmed.forEach((c, j) => { if (!used.has(j)) issues.push({ type: 'extra', name: c.name, count: c.units }); });
  return { pairs, issues };
}

function describeIssue(c) {
  if (c.type === 'missing') return `${c.name}: entered ${c.ordered}, not on the confirmation`;
  if (c.type === 'qty') return `${c.name}: entered ${c.ordered}, confirmation says ${c.confirmed}`;
  if (c.type === 'price') return `${c.name}: entered at ${money(c.enteredUnitCents)} each, confirmation ${money(c.confirmedUnitCents)} each`;
  return `${c.name}: on the confirmation (${c.count}) but not entered`;
}

function formatConfirmationAlert(order, issues) {
  const lines = issues.map(describeIssue);
  const shown = lines.slice(0, MAX_LINES_IN_TEXT);
  if (lines.length > shown.length) shown.push(`+${lines.length - shown.length} more`);
  return `Order check: the ${order.vendor} confirmation for order #${order.orderNumber} (delivery ${order.expectedDelivery}) doesn't match what was entered:\n${shown.join('\n')}`;
}

// "Order placed" text: sent once when the vendor's confirmation email arrives and
// matches what was entered. This is the owners' proof that the order went through.
function formatPlacedNotice(order, { matched = true } = {}) {
  const isLiquor = /abc/i.test(`${order.platform || ''} ${order.vendor || ''}`);
  const label = isLiquor ? 'Liquor' : `DSDLink${order.vendor ? ` (${String(order.vendor).split(/\s+-\s+|\s+of\s+/i)[0]})` : ''}`;
  const lines = order.lines || [];
  const units = lines.reduce((n, l) => n + (Number(l.units) || 0), 0);
  const cents = lines.reduce((n, l) => n + (Number(l.lineTotalCents) || 0), 0);
  const total = cents > 0 ? `, ${money(cents)}` : '';
  const when = order.expectedDelivery ? ` for ${order.expectedDelivery}` : '';
  return `${label} order placed: #${order.orderNumber}${when}, ${lines.length} item${lines.length === 1 ? '' : 's'}, ${units} ${isLiquor ? 'bottles' : 'units'}${total}. The vendor's confirmation email matches${matched ? ' what was entered' : ' (no entered copy to compare)'}.`;
}

// 'dsdlink' / 'abc' if the email says so, else the sender's domain word.
function detectPlatform(msg) {
  const hay = `${msg.from} ${msg.subject} ${String(msg.text || '').slice(0, 3000)}`;
  if (/dsd\s*link/i.test(hay)) return 'dsdlink';
  if (/alcoholic beverage control|\babc\b/i.test(hay)) return 'abc';
  const dom = String(msg.from).split('@')[1] || 'email';
  return dom.split('.')[0].toLowerCase();
}

// Gmail stamps every message it receives with an Authentication-Results header.
function passedSenderChecks(authHeader) {
  const h = String(authHeader || '').toLowerCase();
  return /dkim=pass/.test(h) || /spf=pass/.test(h);
}

// --- Weekly scorecard -------------------------------------------------------
// Every Monday the owners get one text: for each order due last week, was it
// entered, did the vendor confirm it, and has the invoice been uploaded. It also
// says which usual vendors had no order recorded at all. Editable list below.
const EXPECTED_WEEKLY = [
  { label: 'ABC liquor', test: (o) => /abc/i.test(`${o.platform || ''} ${o.vendor || ''}`) },
  { label: 'Adams beer', test: (o) => /adams/i.test(o.vendor || '') },
  { label: 'Coastal beer', test: (o) => /coastal/i.test(o.vendor || '') },
];
const shortVendor = (o) => (/abc/i.test(`${o.platform || ''} ${o.vendor || ''}`) ? 'ABC' : String(o.vendor || o.platform || 'Order').split(/[\s-]/)[0]);
const mdLabel = (ymd) => { const m = String(ymd || '').match(/^\d{4}-(\d{2})-(\d{2})$/); return m ? `${Number(m[1])}/${Number(m[2])}` : '?'; };

// orders: placed orders (db.getPlacedOrders()). Returns { text, problems }.
function buildScorecard(orders, { now = Date.now(), mailbox = false } = {}) {
  const dayMs = 864e5;
  const start = ymdLocal(new Date(now - 7 * dayMs));
  const end = ymdLocal(new Date(now - 1 * dayMs));
  const inWeek = (o) => o.expectedDelivery >= start && o.expectedDelivery <= end;
  const stale = (o) => o.expectedDelivery < start && (now - Date.parse(o.expectedDelivery)) / dayMs < 21 && (o.lines || []).some((l) => !l.receivedAt);
  const shown = (orders || []).filter((o) => o.expectedDelivery && (inWeek(o) || stale(o)))
    .sort((a, b) => String(a.expectedDelivery).localeCompare(String(b.expectedDelivery)));
  const out = [];
  let problems = 0;
  for (const o of shown) {
    const parts = [];
    const bad = [];
    parts.push(o.enteredLines ? 'entered' : 'not entered here');
    if (mailbox) {
      if (!o.confirmation) { parts.push('NO CONFIRMATION'); bad.push(1); }
      else if (o.enteredLines && compareEnteredToConfirmed(o.enteredLines, o.lines).issues.length) {
        parts.push(`confirmation differs (${compareEnteredToConfirmed(o.enteredLines, o.lines).issues.length})`); bad.push(1);
      } else parts.push('confirmed');
    }
    const lines = o.lines || [];
    const missing = lines.filter((l) => !l.receivedAt);
    if (!lines.length || missing.length === 0) parts.push('invoice in');
    else if (missing.length === lines.length) { parts.push('NO INVOICE'); bad.push(1); }
    else {
      const names = missing.slice(0, 3).map((l) => l.name);
      parts.push(`invoice PARTIAL, ${missing.length} of ${lines.length} lines not covered: ${names.join(', ')}${missing.length > names.length ? ', ...' : ''}`);
      bad.push(1);
    }
    if (bad.length) problems++;
    out.push(`${shortVendor(o)} #${o.orderNumber} (due ${mdLabel(o.expectedDelivery)}): ${parts.join(', ')}`);
  }
  const noOrder = EXPECTED_WEEKLY.filter((e) => !(orders || []).some((o) => e.test(o) && o.expectedDelivery >= start && o.expectedDelivery <= end)).map((e) => e.label);
  problems += noOrder.length;
  const head = `Weekly order check, deliveries ${mdLabel(start)} to ${mdLabel(end)}:`;
  const tail = [];
  if (noOrder.length) tail.push(`No order recorded for: ${noOrder.join(', ')}. If one was placed, it was not entered here.`);
  tail.push(problems ? 'Please follow up on the items above.' : 'Everything lines up.');
  return { text: [head, ...(out.length ? out : ['No orders recorded.']), ...tail].join('\n'), problems };
}

// --- Cutoff reminders -------------------------------------------------------
// Monday 11 AM and Tuesday 9 AM: text the owners if a usual weekly order has not been
// recorded yet this week (an order counts once it is entered here or its confirmation
// email is read). Skip list for weeks a vendor is not ordered, in Render env:
//   ORDER_REMINDER_SKIP="2026-12-28:Adams beer,Coastal beer;2027-01-04"
// (the date is that week's Monday; a date alone skips every vendor that week).
function zonedParts(ms, tz) {
  const p = {};
  for (const x of new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short', hour: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(ms))) p[x.type] = x.value;
  return { ymd: `${p.year}-${p.month}-${p.day}`, dow: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(p.weekday) + 1, hour: Number(p.hour) };
}
function mondayOf(ms, tz) {
  const z = zonedParts(ms, tz);
  const [y, m, d] = z.ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d - (z.dow - 1)));
  return dt.toISOString().slice(0, 10);
}
function parseReminderSkip(str) {
  const out = {};
  for (const part of String(str || '').split(';').map((x) => x.trim()).filter(Boolean)) {
    const [date, rest] = part.split(':');
    out[date.trim()] = rest ? rest.split(',').map((x) => x.trim().toLowerCase()).filter(Boolean) : 'all';
  }
  return out;
}
// orders: db.getPlacedOrders(). Returns the usual vendors with nothing recorded this week.
function missingThisWeek(orders, { now = Date.now(), tz = 'America/New_York', skip = {} } = {}) {
  const monday = mondayOf(now, tz);
  const sk = skip[monday];
  if (sk === 'all') return [];
  return EXPECTED_WEEKLY.filter((e) => !(Array.isArray(sk) && sk.includes(e.label.toLowerCase())))
    .filter((e) => !(orders || []).some((o) => e.test(o) && o.recordedAt && zonedParts(o.recordedAt, tz).ymd >= monday))
    .map((e) => e.label);
}
function formatReminder(missing, second) {
  return `Order reminder${second ? ' (second, last one)' : ''}: no ${missing.join(', ')} order has been recorded yet this week. Place it before the vendor's cutoff, or ignore this if it is being skipped this week.`;
}

function makeOrderMail({ db, extractLines, notifyOwners = null, now = () => Date.now() } = {}) {
  async function tell(text) {
    console.log(`[orders-mail] ${text.replace(/\n/g, ' | ')}`);
    if (notifyOwners) await Promise.resolve(notifyOwners(text)).catch((e) => console.error('[orders-mail] notify failed:', e.message));
  }

  function findEntered(parsed) {
    const open = db.getPlacedOrders().filter((o) => o.enteredLines && !o.confirmation);
    const num = norm(parsed.orderNumber);
    if (num) {
      const hit = open.find((o) => norm(o.orderNumber) === num);
      if (hit) return hit;
    }
    // No matching number: the same vendor, delivering on (about) the same day.
    const vn = norm(parsed.vendor);
    const near = open.filter((o) => {
      const ov = norm(o.vendor);
      const sameVendor = vn && ov && (ov.includes(vn) || vn.includes(ov) || lineScore({ name: o.vendor }, { name: parsed.vendor }) >= 0.5);
      if (!sameVendor || !parsed.deliveryDate || !o.expectedDelivery) return false;
      return Math.abs(Date.parse(o.expectedDelivery) - Date.parse(parsed.deliveryDate)) <= 864e5;
    });
    return near.length === 1 ? near[0] : null;
  }

  // msg: { messageId, from, subject, date, text, html, attachments:[{contentType, content}], authOk }
  async function processMessage(msg) {
    msg = { ...msg, from: String(msg.from || '').trim().toLowerCase() };
    if (msg.messageId && db.isMailProcessed(msg.messageId)) return { status: 'duplicate' };
    const done = (status, extra = {}) => { db.markMailProcessed(msg.messageId, status); return { status, ...extra }; };

    const own = String(process.env.IMAP_USER || '').trim().toLowerCase();
    if (own && msg.from === own) return done('ignored');
    const body = (msg.text && msg.text.trim().length > 40 ? msg.text : htmlToText(msg.html)).slice(0, 60000);
    if (!KEYWORDS.test(`${msg.subject || ''}\n${body.slice(0, 4000)}`)) return done('ignored');
    if (msg.authOk === false) {
      await tell(`Order check: an email in the orders inbox from ${msg.from} ("${String(msg.subject || '').slice(0, 80)}") didn't pass sender verification, so I ignored it.`);
      return done('unauthenticated');
    }

    let rows;
    try { rows = await extractLines(msg, body); }
    catch (err) {
      console.error('[orders-mail] could not read email:', err.message);
      await tell(`Order check: I couldn't read the email "${String(msg.subject || '').slice(0, 80)}" from ${msg.from} in the orders inbox. Check it by hand.`);
      return done('error');
    }
    const lines = (rows || [])
      .filter((l) => Number.isFinite(Number(l.count)) && Number(l.count) > 0)
      .map((l) => ({
        name: String(l.displayName || l.name || '').trim().slice(0, 100),
        code: String(l.code || '').trim().slice(0, 30),
        units: Math.round(Number(l.count)),
        lineTotalCents: Number.isFinite(Number(l.lineTotal)) && Number(l.lineTotal) > 0 ? Math.round(Number(l.lineTotal) * 100) : 0,
      }))
      .filter((l) => l.name);
    if (!lines.length) return done('no_lines');

    const first = rows.find((l) => l.orderNumber || l.deliveryDate || l.vendor) || {};
    const parsed = {
      orderNumber: String(first.orderNumber || '').trim().slice(0, 40),
      vendor: String(first.vendor || '').trim().slice(0, 80),
      deliveryDate: /^\d{4}-\d{2}-\d{2}$/.test(first.deliveryDate || '') ? first.deliveryDate : '',
    };

    const entered = findEntered(parsed);
    if (!entered && !parsed.orderNumber && !parsed.deliveryDate) {
      await tell(`Order check: a confirmation email from ${msg.from} had no order number or delivery date, so I couldn't match it to an order. Check it by hand.`);
      return done('unmatched');
    }

    const platform = entered ? entered.platform : detectPlatform(msg);
    const orderNumber = (entered && entered.orderNumber) || parsed.orderNumber || `${norm(parsed.vendor).replace(/ /g, '-') || 'order'}-${parsed.deliveryDate}`;
    const vendor = (entered && entered.vendor) || parsed.vendor || msg.from;

    let issues = [];
    let confirmedLines = lines;
    if (entered) {
      const cmp = compareEnteredToConfirmed(entered.enteredLines, lines);
      issues = cmp.issues;
      // Keep the names used when the order was entered (they are the real item names).
      confirmedLines = lines.map((l) => {
        const pair = cmp.pairs.find((p) => p[1] === lines.indexOf(l));
        return pair ? { ...l, name: entered.enteredLines[pair[0]].name, code: l.code || entered.enteredLines[pair[0]].code } : l;
      });
    }
    const saved = db.confirmPlacedOrder({
      platform, orderNumber, vendor,
      expectedDelivery: parsed.deliveryDate || (entered && entered.expectedDelivery) || ymdLocal(new Date(now())),
      lines: confirmedLines, messageId: msg.messageId,
    });
    if (issues.length) await tell(formatConfirmationAlert(saved, issues));
    else await tell(formatPlacedNotice(saved, { matched: !!entered }));
    return done('confirmed', { orderId: saved.id, entered: !!entered, issues: issues.length });
  }

  // ----- the mailbox (IMAP) -----
  const configured = () => !!(process.env.IMAP_HOST && process.env.IMAP_USER && process.env.IMAP_PASS);
  let polling = false; let lastPoll = null;
  // Mailbox health: when it last read mail successfully, and whether a problem has been texted.
  const startedAt = now();
  const health = { lastOkAt: null, failingSince: null, alertedAt: null, lastError: '' };
  async function recordPollOk() {
    health.lastOkAt = now();
    if (health.alertedAt) await tell('Orders mailbox is working again. Confirmations are being read and checked.');
    health.failingSince = null; health.alertedAt = null; health.lastError = '';
  }
  function recordPollFail(err) {
    if (!health.failingSince) health.failingSince = now();
    health.lastError = String(err || '').slice(0, 120);
  }

  function fromParsed(m) {
    // Only the verdict Gmail itself wrote counts; a sender can fake any other header.
    const gmailVerdict = (m.headerLines || []).filter((h) => /^authentication-results:\s*mx\.google\.com/i.test(h.line)).map((h) => h.line).join(' ');
    return {
      messageId: m.messageId || null,
      from: (m.from && m.from.value && m.from.value[0] && m.from.value[0].address) || '',
      subject: m.subject || '',
      date: m.date ? m.date.getTime() : now(),
      text: m.text || '',
      html: typeof m.html === 'string' ? m.html : '',
      attachments: (m.attachments || []).map((a) => ({ contentType: a.contentType, content: a.content })),
      authOk: passedSenderChecks(gmailVerdict),
    };
  }

  // Reads unseen mail, processes each, then marks it read. Safe to call repeatedly.
  async function pollOnce({ max = 25 } = {}) {
    if (!configured()) return { ok: false, error: 'The orders mailbox is not set up (IMAP_HOST, IMAP_USER and IMAP_PASS).' };
    if (polling) return { ok: true, skipped: true };
    polling = true;
    const { ImapFlow } = require('imapflow'); const { simpleParser } = require('mailparser');
    const client = new ImapFlow({
      host: process.env.IMAP_HOST, port: Number(process.env.IMAP_PORT) || 993, secure: process.env.IMAP_SECURE !== 'false',
      auth: { user: process.env.IMAP_USER, pass: process.env.IMAP_PASS }, logger: false,
    });
    client.on('error', (e) => console.error('[orders-mail] imap error:', e.message));
    const results = [];
    try {
      await client.connect();
      const lock = await client.getMailboxLock(process.env.IMAP_FOLDER || 'INBOX');
      try {
        const uids = (await client.search({ seen: false }, { uid: true })) || [];
        for (const uid of uids.slice(0, max)) {
          try {
            const dl = await client.fetchOne(String(uid), { source: true }, { uid: true });
            const r = await processMessage(fromParsed(await simpleParser(dl.source)));
            results.push({ uid, status: r.status });
            await client.messageFlagsAdd(String(uid), ['\\Seen'], { uid: true });
          } catch (err) {
            console.error(`[orders-mail] message ${uid} failed:`, err.message);
            results.push({ uid, status: 'error', error: err.message });
          }
        }
      } finally { lock.release(); }
      await client.logout();
    } catch (err) {
      console.error('[orders-mail] poll failed:', err.message);
      try { await client.close(); } catch (e) { /* ignore */ }
      polling = false; lastPoll = { at: now(), error: err.message };
      recordPollFail(err.message);
      return { ok: false, error: err.message };
    }
    polling = false; lastPoll = { at: now(), count: results.length };
    await recordPollOk();
    return { ok: true, results };
  }

  // Hourly. Two one-time warnings per order:
  //  - entered but no confirmation email after a few hours (only if the mailbox is set up)
  //  - past its delivery date with lines no invoice has covered
  async function checkOrders({ confirmWaitHours = Number(process.env.CONFIRM_WAIT_HOURS) || 6, mailbox = configured() } = {}) {
    const t = new Date(now());
    const today = ymdLocal(t);
    const raised = [];
    for (const o of db.getPlacedOrders()) {
      if (mailbox && o.enteredLines && !o.confirmation && o.recordedAt < now() - confirmWaitHours * 36e5 && o.expectedDelivery >= today) {
        if (db.flagPlacedOrder(o.id, 'noConfirmation')) {
          await tell(`Order check: no confirmation email has come in yet for the ${o.vendor} order #${o.orderNumber} (delivery ${o.expectedDelivery}). Check that it went through on ${o.platform}.`);
          raised.push([o.id, 'noConfirmation']);
        }
      }
      const age = (now() - Date.parse(o.expectedDelivery)) / 864e5;
      const missing = o.lines.filter((l) => !l.receivedAt);
      // After 10 AM the day after it was due, and not for old history.
      if (o.expectedDelivery < today && t.getHours() >= 10 && age < 10 && missing.length) {
        if (db.flagPlacedOrder(o.id, 'notReceived')) {
          const shown = missing.slice(0, 6).map((l) => `${l.name} (${l.units})`);
          if (missing.length > shown.length) shown.push(`+${missing.length - shown.length} more`);
          await tell(`Order check: the ${o.vendor} order #${o.orderNumber} was due ${o.expectedDelivery} and no invoice has been uploaded for: ${shown.join(', ')}. If it arrived, upload the invoice; if not, call the vendor.`);
          raised.push([o.id, 'notReceived']);
        }
      }
    }
    return raised;
  }

  // Every 15 minutes. If the mailbox has not been read for an hour, text the owners once
  // (again after a day if it is still down). Without this, a revoked app password would
  // silently stop all confirmation checking.
  async function checkMailHealth({ staleMinutes = Number(process.env.MAIL_STALE_MINUTES) || 60 } = {}) {
    if (!configured()) return null;
    const last = health.lastOkAt || startedAt;
    if (now() - last < staleMinutes * 6e4) return null;
    if (health.alertedAt && now() - health.alertedAt < 864e5) return null;
    health.alertedAt = now();
    const mins = Math.round((now() - last) / 6e4);
    const why = health.lastError ? ` The last error was: ${health.lastError}.` : '';
    const text = `Orders mailbox problem: the app has not been able to read the orders inbox for ${mins >= 120 ? Math.round(mins / 60) + ' hours' : mins + ' minutes'}.${why} Order confirmations are NOT being checked until this is fixed (the Gmail app password may have been revoked or changed).`;
    await tell(text);
    return text;
  }

  // Monday 11 AM / Tuesday 9 AM: remind the owners of weekly orders not yet recorded.
  async function checkWeeklyOrders({ second = false, tz = process.env.APP_TIMEZONE || 'America/New_York' } = {}) {
    const missing = missingThisWeek(db.getPlacedOrders(), { now: now(), tz, skip: parseReminderSkip(process.env.ORDER_REMINDER_SKIP) });
    if (!missing.length) return null;
    const text = formatReminder(missing, second);
    await tell(text);
    return text;
  }

  // Builds (and optionally texts) the weekly scorecard.
  function scorecard() { return buildScorecard(db.getPlacedOrders(), { now: now(), mailbox: configured() }); }
  async function sendScorecard() {
    const sc = scorecard();
    // Until the first order has ever been recorded, the system is not in use yet: say nothing.
    if (!db.getPlacedOrders().length) { console.log('[orders-mail] scorecard skipped: no orders recorded yet.'); return { ...sc, skipped: true }; }
    await tell(sc.text);
    return sc;
  }

  return { processMessage, pollOnce, checkOrders, checkMailHealth, checkWeeklyOrders, health, recordPollOk, recordPollFail, scorecard, sendScorecard, configured, status: () => ({ configured: configured(), lastPoll }), fromParsed };
}

// The default reader: pasted text first, a PDF or photo attachment as the fallback.
function makeExtractor(receipt) {
  return async function extract(msg, body) {
    if (body.length > 40) {
      const lines = await receipt.extractReceiptLines(null, null, { confirmation: true, text: body });
      if (lines.length) return lines;
    }
    for (const a of msg.attachments || []) {
      const type = String(a.contentType || '').toLowerCase();
      if (type === 'application/pdf') {
        const lines = await receipt.extractReceiptLines(null, null, { confirmation: true, pdf: a.content });
        if (lines.length) return lines;
      } else if (type === 'image/jpeg' || type === 'image/png') {
        const lines = await receipt.extractReceiptLines(a.content, type, { confirmation: true });
        if (lines.length) return lines;
      }
    }
    return [];
  };
}

// Starts the 5-minute mailbox poll and the hourly order check.
function start({ db, receipt, notifyOwners }) {
  const cron = require('node-cron');
  const tz = process.env.APP_TIMEZONE || 'America/New_York';
  const mail = makeOrderMail({ db, extractLines: makeExtractor(receipt), notifyOwners });
  if (mail.configured()) {
    cron.schedule('*/5 * * * *', () => {
      mail.pollOnce().then((r) => { if (r.results && r.results.length) console.log(`[orders-mail] processed ${r.results.length}:`, r.results.map((x) => x.status).join(',')); })
        .catch((err) => console.error('[orders-mail] poll error:', err.message));
    }, { timezone: tz });
    console.log('Orders mailbox: reading confirmations every 5 minutes.');
  } else {
    console.log('Orders mailbox is not set up (IMAP_HOST / IMAP_USER / IMAP_PASS).');
  }
  cron.schedule('5 * * * *', () => {
    mail.checkOrders().catch((err) => console.error('[orders-mail] order check error:', err.message));
  }, { timezone: tz });
  cron.schedule('*/15 * * * *', () => {
    mail.checkMailHealth().catch((err) => console.error('[orders-mail] health check error:', err.message));
  }, { timezone: tz });
  cron.schedule('0 11 * * 1', () => {
    mail.checkWeeklyOrders().catch((err) => console.error('[orders-mail] reminder error:', err.message));
  }, { timezone: tz });
  cron.schedule('0 9 * * 2', () => {
    mail.checkWeeklyOrders({ second: true }).catch((err) => console.error('[orders-mail] reminder error:', err.message));
  }, { timezone: tz });
  // Monday 8 AM: one weekly accountability text to the owners (ORDER_SCORECARD_CRON to change).
  cron.schedule(process.env.ORDER_SCORECARD_CRON || '0 8 * * 1', () => {
    mail.sendScorecard().catch((err) => console.error('[orders-mail] scorecard error:', err.message));
  }, { timezone: tz });
  return mail;
}

module.exports = { missingThisWeek, parseReminderSkip, formatReminder, mondayOf, formatPlacedNotice, buildScorecard, makeOrderMail, makeExtractor, start, compareEnteredToConfirmed, describeIssue, formatConfirmationAlert, htmlToText, lineScore };
