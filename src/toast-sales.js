// Pulls what sold from Toast (Standard API, read-only) into the inventory
// database. By default it only records sales, for the "What sold" screen. With
// TOAST_SALES_TO_STOCK=true it also takes them off stock, one business day at a
// time, through the same importSales() path the Items.csv upload uses.
//
// Like Items.csv, stock counts menu items only. Add-ons (mixers, backs) are
// recorded and shown, but take nothing off stock.

const axios = require('axios');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS toast_sales (
  day TEXT NOT NULL,            -- Toast business date, YYYY-MM-DD
  kind TEXT NOT NULL,           -- item | addon
  name TEXT NOT NULL,
  qty REAL NOT NULL,
  PRIMARY KEY (day, kind, name)
);
CREATE TABLE IF NOT EXISTS toast_sales_days (
  day TEXT PRIMARY KEY,
  orders INTEGER NOT NULL,
  first_sale_at INTEGER,
  pulled_at INTEGER NOT NULL
);
`;

const PAGE_SIZE = 100;
const PAUSE_MS = 300; // between requests, to stay under Toast's rate limit
const REPULL_DAYS = 3; // late voids and edits
const DEFAULT_BACKFILL_DAYS = 14;
const MAX_APPLY_DAYS = 35;
// Selections that are not something poured or handed over.
const SKIP_TYPES = new Set(['SPECIAL_REQUEST', 'HOUSE_ACCOUNT_PAY_BALANCE']);

const addDays = (day, n) => new Date(Date.parse(`${day}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

function makeToastSales(ledger, { env = process.env, http = axios, now = Date.now, pause = PAUSE_MS } = {}) {
  const db = ledger.db;
  db.exec(SCHEMA);

  const tz = env.APP_TIMEZONE || 'America/New_York';
  // The bar's business day rolls over at the Toast closeout hour, not midnight.
  const closeoutHour = Number(env.TOAST_CLOSEOUT_HOUR || 5);
  const toStock = String(env.TOAST_SALES_TO_STOCK || '').toLowerCase() === 'true';
  const need = ['TOAST_API_HOSTNAME', 'TOAST_CLIENT_ID', 'TOAST_CLIENT_SECRET', 'TOAST_RESTAURANT_GUID'];
  const configured = () => need.every((k) => String(env[k] || '').trim());

  const dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
  const businessDay = (ms) => dayFmt.format(new Date(ms - closeoutHour * 3600000));
  const lastFullDay = () => addDays(businessDay(now()), -1);

  let token = null;
  let tokenUntil = 0;
  const base = () => `https://${String(env.TOAST_API_HOSTNAME).trim()}`;

  // Axios errors carry the request body (which holds the client secret), so
  // only the status and Toast's own message ever leave this module.
  const safeError = (what, err) => {
    const r = err.response;
    return new Error(`Toast ${what} failed: ${r ? `${r.status} ${(r.data && r.data.message) || ''}`.trim() : err.message}`);
  };

  async function headers() {
    if (!token || now() >= tokenUntil) {
      let res;
      try {
        res = await http.post(`${base()}/authentication/v1/authentication/login`, {
          clientId: env.TOAST_CLIENT_ID, clientSecret: env.TOAST_CLIENT_SECRET, userAccessType: 'TOAST_MACHINE_CLIENT',
        }, { timeout: 30000 });
      } catch (err) { throw safeError('sign-in', err); }
      token = res.data.token.accessToken;
      tokenUntil = now() + (res.data.token.expiresIn - 300) * 1000;
    }
    return { Authorization: `Bearer ${token}`, 'Toast-Restaurant-External-ID': env.TOAST_RESTAURANT_GUID };
  }

  function totals(orders, into) {
    const add = (map, name, qty) => { const n = String(name || '').trim(); if (n && qty) map.set(n, (map.get(n) || 0) + qty); };
    for (const o of orders) {
      if (o.voided || o.deleted) continue;
      into.orders++;
      for (const c of o.checks || []) {
        if (c.voided || c.deleted) continue;
        for (const s of c.selections || []) {
          if (s.voided || SKIP_TYPES.has(s.selectionType)) continue;
          add(into.items, s.displayName, s.quantity);
          const at = Date.parse(s.createdDate || o.openedDate || '');
          if (at && (!into.firstSaleAt || at < into.firstSaleAt)) into.firstSaleAt = at;
          for (const m of s.modifiers || []) if (!m.voided) add(into.addons, m.displayName, (m.quantity || 1) * s.quantity);
        }
      }
    }
  }

  // Fetch one business day and replace what is stored for it. Nothing is saved
  // unless every page arrives.
  async function pullDay(day) {
    const sum = { orders: 0, items: new Map(), addons: new Map(), firstSaleAt: null };
    for (let page = 1; ; page++) {
      const auth = await headers();
      let res;
      try {
        res = await http.get(`${base()}/orders/v2/ordersBulk`, {
          headers: auth, params: { businessDate: day.replace(/-/g, ''), page, pageSize: PAGE_SIZE }, timeout: 60000,
        });
      } catch (err) { throw safeError(`sales for ${day}`, err); }
      if (!Array.isArray(res.data)) throw new Error(`Toast sales for ${day} failed: unexpected answer.`);
      totals(res.data, sum);
      await new Promise((r) => setTimeout(r, pause));
      if (res.data.length < PAGE_SIZE) break;
    }
    db.transaction(() => {
      db.prepare('DELETE FROM toast_sales WHERE day = ?').run(day);
      const ins = db.prepare('INSERT INTO toast_sales (day, kind, name, qty) VALUES (?,?,?,?)');
      for (const [name, qty] of sum.items) ins.run(day, 'item', name, qty);
      for (const [name, qty] of sum.addons) ins.run(day, 'addon', name, qty);
      db.prepare('INSERT OR REPLACE INTO toast_sales_days (day, orders, first_sale_at, pulled_at) VALUES (?,?,?,?)')
        .run(day, sum.orders, sum.firstSaleAt, now());
    })();
    return { day, orders: sum.orders, items: sum.items.size };
  }

  const dayRow = (day) => db.prepare('SELECT * FROM toast_sales_days WHERE day = ?').get(day);

  // Take each finished day off stock once, starting after the last count and
  // after whatever has already been imported (API or Items.csv).
  async function applyToStock() {
    const count = ledger.lastFinalizedCount();
    if (!count) return { applied: [], skipped: 'No starting count yet, so nothing was taken off stock.' };
    const through = lastFullDay();
    const countDay = businessDay(count.finalized_at);
    // The count day's sales still need taking off only if the count was done
    // before the first sale that day.
    let from = addDays(countDay, 1);
    if (countDay <= through) {
      if (!dayRow(countDay)) await pullDay(countDay);
      const first = dayRow(countDay).first_sale_at;
      if (!first || count.finalized_at <= first) from = countDay;
    }
    const last = ledger.lastSalesImport();
    if (last && addDays(last.range_end, 1) > from) from = addDays(last.range_end, 1);
    if (from < addDays(through, -(MAX_APPLY_DAYS - 1))) {
      return { applied: [], skipped: `More than ${MAX_APPLY_DAYS} days are missing (since ${from}). Import those with Items.csv first.` };
    }
    const applied = [];
    for (let d = from; d <= through; d = addDays(d, 1)) {
      if (!dayRow(d)) await pullDay(d);
      const rows = db.prepare("SELECT name, qty FROM toast_sales WHERE day = ? AND kind = 'item'").all(d);
      const r = ledger.importSales({ rows, rangeStart: d, rangeEnd: d, source: 'toast-api', user: 'Toast', allowBeforeCount: true });
      applied.push({ day: d, matched: r.matched, waiting: r.unmatched.length });
    }
    return { applied, skipped: null };
  }

  let running = null;
  // Pull recent and missing days, then (if switched on) apply them to stock.
  function run({ backfillDays = DEFAULT_BACKFILL_DAYS } = {}) {
    if (!configured()) return Promise.reject(new Error('Toast is not set up.'));
    if (running) return running;
    running = (async () => {
      const through = lastFullDay();
      const pulled = [];
      for (let i = 0; i < backfillDays; i++) { // newest first, so recent sales show soonest
        const d = addDays(through, -i);
        if (i < REPULL_DAYS || !dayRow(d)) pulled.push(await pullDay(d));
      }
      const stock = toStock ? await applyToStock() : { applied: [], skipped: null };
      return { through, pulled, ...stock };
    })().finally(() => { running = null; });
    return running;
  }

  function summary(days) {
    const through = lastFullDay();
    const from = addDays(through, -(days - 1));
    const rows = (kind) => db.prepare(`SELECT name, SUM(qty) AS qty FROM toast_sales WHERE kind = ? AND day BETWEEN ? AND ?
      GROUP BY name ORDER BY qty DESC, name`).all(kind, from, through);
    const info = db.prepare(`SELECT COUNT(*) AS days, COALESCE(SUM(orders),0) AS orders, MAX(pulled_at) AS pulledAt
      FROM toast_sales_days WHERE day BETWEEN ? AND ?`).get(from, through);
    return { from, through, items: rows('item'), addons: rows('addon'), daysPulled: info.days, orders: info.orders, pulledAt: info.pulledAt };
  }

  const needsCatchUp = () => !dayRow(lastFullDay());

  return { configured, toStock, run, pullDay, applyToStock, summary, needsCatchUp, businessDay };
}

module.exports = { makeToastSales, addDays };
