// Works out what to order. Pure calculation: no Clover calls, no database, no
// web pages, so it can be tested with saved data (scripts/order-report-test.js).
//
// Baseline = the average of the chosen "normal" weeks (four by default), day of
// the week by day of the week. A bar day runs 6 am to 6 am; weeks run Mon-Sun.

const DAY_MS = 86400000;
const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const noon = (s) => new Date(`${s}T12:00:00`);
const addDays = (s, n) => { const d = noon(s); d.setDate(d.getDate() + n); return ymd(d); };
const barDay = (ms) => ymd(new Date(ms - 6 * 3600000));
const mondayOf = (s) => addDays(s, -((noon(s).getDay() + 6) % 7));
const weekDays = (w) => [0, 1, 2, 3, 4, 5, 6].map((i) => addDays(w, i));
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || '') && !Number.isNaN(noon(s).getTime()) && ymd(noon(s)) === s;
const daysBetween = (a, b) => Math.round((noon(b) - noon(a)) / DAY_MS);
const norm = (s) => String(s).toLowerCase().replace(/[\u2018\u2019]/g, "'").trim();
const sum = (a) => a.reduce((x, y) => x + y, 0);

const LIQUOR = ['Bourbon/Whiskey', 'Rum', 'Tequlia', 'Vodka', 'Gin', 'Brandy', 'Cordials', 'Shortcut'];
const DRINKS = ['Beer/Cider', 'Seltzers/THC', 'Mixers/Water'];

// 'beer' (beer, cider, seltzer, mixers), 'wine', 'liquor', 'unknown' or null
function sectionOf(item, cfg) {
  const inList = (list) => list.some((x) => norm(x) === norm(item.name));
  if (inList(cfg.ignoreNames) || cfg.skipNames.some((x) => norm(item.name).startsWith(norm(x)))) return null;
  const known = lookup(cfg, item.name);
  if (known && known.liquor) return 'liquor';
  if (item.categories.includes('Wine')) return 'wine';
  if (item.categories.some((c) => DRINKS.includes(c)) || inList(cfg.beerNames)) return 'beer';
  if (item.categories.some((c) => LIQUOR.includes(c)) || inList(cfg.liquorNames)) return 'liquor';
  return item.categories.length ? null : 'unknown';
}
function lookup(cfg, name) {
  if (!cfg._byName) Object.defineProperty(cfg, '_byName', { value: new Map(Object.entries(cfg.items).map(([k, v]) => [norm(k), v])) });
  return cfg._byName.get(norm(name)) || null;
}

// sales: { itemId: { 'YYYY-MM-DD': count } }
function dayTotals(sales) {
  const t = {};
  for (const days of Object.values(sales)) for (const [d, n] of Object.entries(days)) t[d] = (t[d] || 0) + n;
  return t;
}

// The last complete weeks, newest first, saying which are normal and why not.
function listWeeks({ sales, cfg, today, count = 10 }) {
  const totals = dayTotals(sales), weeks = [];
  for (let w = addDays(mondayOf(today), -7); w >= cfg.firstWeek && weeks.length < count; w = addDays(w, -7)) {
    const shut = weekDays(w).filter((d) => (totals[d] || 0) < 10);
    const why = cfg.excludeWeeks[w] || (shut.length ? `closed or no sales ${shut.join(', ')}` : '');
    weeks.push({ week: w, total: sum(weekDays(w).map((d) => totals[d] || 0)), normal: !why, why });
  }
  return weeks;
}
const defaultWeeks = (weeks) => weeks.filter((w) => w.normal).slice(0, 4).map((w) => w.week).sort();

// Spare stock for one week: how far this item's weekly sales usually land from
// their average (standard deviation). Slow sellers and short histories return
// null and get the flat cushionPct instead.
function weeklySwing(weekly, minAvg = 4) {
  if (weekly.length < 4) return null;
  const m = sum(weekly) / weekly.length;
  if (m < minAvg) return null;
  return Math.sqrt(sum(weekly.map((n) => (n - m) ** 2)) / (weekly.length - 1));
}

// Average per week for every item, in the chosen weeks.
function averages({ items, sales, cfg, weeks }) {
  const rows = [];
  for (const item of items) {
    const section = sectionOf(item, cfg);
    if (!section || section === 'unknown') continue;
    const byWeek = weeks.map((w) => sum(weekDays(w).map((d) => (sales[item.id] && sales[item.id][d]) || 0)));
    const avg = sum(byWeek) / (weeks.length || 1);
    if (avg > 0) rows.push({ id: item.id, name: item.name, section, byWeek, avg, stock: item.stock });
  }
  return rows.sort((a, b) => b.avg - a.avg);
}

// opts: { sections, today, deliver, until, closed: [], eventPct, topN, weeks: [], swingWeeks: [], counts: {id:n}, sets: {id:n} }
function buildReport({ items, sales, cfg, orders, opts }) {
  const { sections, today, deliver, until, weeks } = opts;
  const swingWeeks = opts.swingWeeks || weeks;
  const closed = opts.closed || [], counts = opts.counts || {}, sets = opts.sets || {};
  if (!isDate(deliver) || !isDate(until)) throw new Error('Enter both delivery dates.');
  if (deliver < today) throw new Error('This delivery date is in the past.');
  if (until <= deliver) throw new Error('The next delivery must be after this one.');
  if (daysBetween(deliver, until) > 28) throw new Error('The next delivery is more than 4 weeks after this one. Check the dates.');
  if (!weeks.length) throw new Error('Pick at least one normal week.');
  const bad = closed.find((d) => !isDate(d));
  if (bad !== undefined) throw new Error(`"${bad}" is not a date. Use YYYY-MM-DD.`);
  const eventPct = opts.eventPct || 0, topN = opts.topN || 5;
  if (!(eventPct >= 0 && eventPct <= 200)) throw new Error('Event extra must be between 0 and 200%.');

  const totals = dayTotals(sales), isOpen = (d) => (totals[d] || 0) >= 10, dow = (d) => noon(d).getDay();
  const recent = (n) => Array.from({ length: n }, (_, i) => addDays(today, -1 - i)).filter(isOpen);
  const last28 = recent(28), last7 = recent(7);
  const range = (a, b) => { const o = []; for (let d = a; d < b; d = addDays(d, 1)) if (!closed.includes(d)) o.push(d); return o; };
  const before = range(today, deliver), after = range(deliver, until);

  // Orders placed and not received yet, in the units Clover counts.
  const onOrder = {}, counted = [];
  for (const o of orders || []) {
    if (o.expectedDelivery < today || o.expectedDelivery >= until) continue;
    let used = false;
    for (const l of o.lines) {
      if (l.receivedAt) continue;
      const item = items.find((i) => norm(i.name) === norm(l.name));
      if (!item || !sections.includes(sectionOf(item, cfg))) continue;
      const known = lookup(cfg, l.name);
      onOrder[item.id] = (onOrder[item.id] || 0) + l.units * (o.platform === 'abc' ? (known ? known.units : cfg.defaultPoursPerBottle) : 1);
      used = true;
    }
    if (used) counted.push(`${o.vendor}, arriving ${noon(o.expectedDelivery).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}`);
  }

  const mine = items.filter((i) => sections.includes(sectionOf(i, cfg))).map((item) => {
    const s = (d) => (sales[item.id] && sales[item.id][d]) || 0;
    const normal = [0, 0, 0, 0, 0, 0, 0];
    weeks.forEach((w) => weekDays(w).forEach((d) => { normal[dow(d)] += s(d) / weeks.length; }));
    const month = normal.map((v, k) => { const ds = last28.filter((d) => dow(d) === k); return ds.length ? sum(ds.map(s)) / ds.length : v; });
    const week = last7.length ? sum(last7.map(s)) / last7.length : 0;
    const swing = weeklySwing(swingWeeks.map((w) => sum(weekDays(w).map(s))));
    return {
      item, swing, avg: sum(normal), sold28: sum(last28.map(s)), sold7: sum(last7.map(s)),
      paces: { normal: (ds) => sum(ds.map((d) => normal[dow(d)])), month: (ds) => sum(ds.map((d) => month[dow(d)])), week: (ds) => week * ds.length },
    };
  });
  const top = new Set(mine.slice().sort((a, b) => b.avg - a.avg).slice(0, topN).map((x) => x.item.id));

  const rows = [], questions = { count: [], supplier: [], faster: [] }, notes = { runOut: [], zeroSlow: [], odd: [] };
  for (const { item, avg, swing, sold28, sold7, paces } of mine) {
    if (!avg && !sold28) continue;
    const known = lookup(cfg, item.name), hasCount = item.id in counts, isSet = item.id in sets;
    const stock = hasCount ? counts[item.id] : item.stock, coming = onOrder[item.id] || 0;
    const lift = 1 + (top.has(item.id) ? eventPct / 100 : 0);
    // Swings partly cancel out over more days, so spare stock grows with the square root of time.
    const spare = (p) => lift * (swing === null ? p(after) * cfg.cushionPct / 100 : swing * Math.sqrt(after.length / 7));
    const need = (p) => p(after) * lift + spare(p), left = (p) => Math.max(0, stock - p(before)) + coming;
    const packs = (p) => (known ? Math.max(0, Math.ceil((need(p) - left(p)) / known.units - 1e-9)) : 0);

    let qty = avg >= 1 ? packs(paces.normal) : 0;
    let note = '';
    if (known && !qty && avg >= 1 && left(paces.normal) < avg) { qty = 1; note = 'minimum 1'; }
    const fast = paces.week(after) > paces.month(after) ? 'week' : 'month', fastQty = Math.max(qty, packs(paces[fast]));
    const isFast = fastQty > qty && paces[fast](after) > paces.normal(after) * (1 + cfg.hotPct / 100) && paces[fast](after) - paces.normal(after) >= 2;
    const normalQty = qty;
    if (isSet) { qty = known ? sets[item.id] : 0; note = 'your number'; }

    const row = { id: item.id, name: item.name, section: sectionOf(item, cfg), vendor: known ? known.vendor : '', code: known ? known.code : '', pack: known ? known.pack : '', units: known ? known.units : 0, stock, cloverStock: item.stock, coming, avg, need: need(paces.normal), spare: spare(paces.normal), qty, note, sold7, sold28 };
    rows.push(row);

    if (stock <= 0 && !hasCount && !isSet && (sold28 > 0 || avg >= 1)) questions.count.push({ ...row, text: `Clover says ${stock}, but ${sold28} sold in the last 28 days.` });
    const worst = Math.max(need(paces.normal) - left(paces.normal), need(paces[fast]) - left(paces[fast]));
    if (!known && !isSet && worst > 0 && (sold28 >= 3 || avg >= 1)) questions.supplier.push({ ...row, text: `About ${Math.ceil(worst)} short, and no supplier is set up for it.` });
    if (isFast && !isSet) questions.faster.push({ ...row, normalQty, fastQty, text: `${fast === 'week' ? `${sold7} sold in the last ${last7.length} open days` : `${sold28} sold in the last 28 days`}; a normal week is ${Math.round(avg)}.` });
    const preNeed = Math.max(paces.normal(before), paces[fast](before));
    if (before.length && preNeed >= 2 && stock < preNeed) notes.runOut.push(`${item.name}: ${stock} on hand, may sell ${Math.ceil(preNeed)} before this delivery`);
    if (stock <= 0 && avg < 1 && !sold28) notes.zeroSlow.push(item.name);
    if (avg > 0 && stock > 100 && stock / avg > 100) notes.odd.push(`${item.name}: ${stock} on hand is about ${Math.round(stock / avg)} weeks of sales`);
  }
  for (const i of items) {
    if (sectionOf(i, cfg) !== 'unknown') continue;
    const n = sum(last28.map((d) => (sales[i.id] && sales[i.id][d]) || 0));
    if (n) questions.supplier.push({ id: i.id, name: i.name, section: 'unknown', text: `${n} sold in 28 days, but it has no Clover category, so no report covers it. Add one in Clover.`, fixInClover: true });
  }
  rows.sort((a, b) => b.need - a.need);
  return { rows, questions, notes, counted, days: after.length, open: questions.count.length + questions.supplier.length + questions.faster.length, eventPct, topN };
}

module.exports = { addDays, averages, barDay, buildReport, defaultWeeks, isDate, listWeeks, mondayOf, noon, sectionOf, weeklySwing };
