// /admin/orders: the weekly order report. Reads Clover, never writes to it, and
// places nothing. "Record this order" saves what was ordered on the vendor's site,
// so deliveries can be checked against it. Step 1 shows the normal four-week average, step 2 asks whether
// this is a standard or holiday week, step 3 shows what is needed.
const fs = require('fs');
const path = require('path');
const R = require('./orderReport');

const FRESH_MS = 10 * 60 * 1000;
const HISTORY_DAYS = 98;
const KINDS = {
  beer: { label: 'Beer, cider & wine', sections: ['beer', 'wine'], day: 5, unit: 'cans, bottles or glasses', topN: 5 },
  liquor: { label: 'Liquor', sections: ['liquor'], day: 2, unit: 'pours', topN: 15 },
};
const SECTION_LABEL = { beer: 'Beer, cider & seltzer', wine: 'Wine', liquor: 'Liquor' };

// How each supplier's orders are recorded. ABC is counted in bottles; the beer
// distributors are entered in packs and saved as single cans or bottles.
const platformOf = (vendor) => (vendor === 'ABC' ? 'abc' : 'dsdlink');
const recordedName = (vendor) => (vendor === 'ABC' ? 'New Hanover County ABC Board' : vendor);
const shortName = (vendor) => String(vendor).split(/[\s-]/)[0];
const sameSupplier = (order, vendor) => (vendor === 'ABC' ? /abc/i.test(`${order.platform} ${order.vendor}`) : String(order.vendor || '').toLowerCase().startsWith(shortName(vendor).toLowerCase()));
// Orders saved without a number get a "web-" placeholder, which is not shown.
const shownNumber = (order) => (String(order.orderNumber).startsWith('web-') ? '' : order.orderNumber);
const plain = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();

// Suppliers for one tab, each with the Clover items that can be ordered from them.
function suppliers(items, cfg, sections) {
  const byName = new Map(items.map((i) => [plain(i.name), i]));
  const out = new Map();
  for (const [name, known] of Object.entries(cfg.items)) {
    const item = byName.get(plain(name));
    if (!item || !sections.includes(R.sectionOf(item, cfg))) continue;
    if (!out.has(known.vendor)) out.set(known.vendor, []);
    out.get(known.vendor).push({ ...known, id: item.id, name: item.name });
  }
  return out;
}

// Sales kept as counts per item per day (small), saved to disk so a restart does
// not have to re-read three months from Clover.
function createStore({ clover, file, now = () => Date.now() }) {
  let sales = null, items = [], loadedAt = 0, upTo = 0, running = null, error = '';
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (saved.version === 1) ({ sales, upTo } = saved);
  } catch (e) { /* first run */ }

  async function load() {
    const today = R.barDay(now());
    const oldest = R.addDays(today, -HISTORY_DAYS);
    // Re-read the last week every time: refunds and deleted tabs change past days.
    const from = sales && upTo ? R.addDays(R.barDay(upTo), -7) : oldest;
    const next = {};
    for (const [id, days] of Object.entries(sales || {})) {
      const keep = Object.entries(days).filter(([d]) => d >= oldest && d < from);
      if (keep.length) next[id] = Object.fromEntries(keep);
    }
    const start = (d) => { const t = R.noon(d); t.setHours(6, 0, 0, 0); return t.getTime(); };
    const end = now();
    for (let d = from; start(d) < end; d = R.addDays(d, 2)) {
      await clover.eachSaleBetween(start(d), Math.min(start(R.addDays(d, 2)), end), (id, at) => {
        const day = R.barDay(at);
        if (!next[id]) next[id] = {};
        next[id][day] = (next[id][day] || 0) + 1;
      });
    }
    const list = await clover.getItemsForOrdering();
    if (!list.length) throw new Error('Clover returned no items.');
    sales = next; items = list; upTo = end; loadedAt = now(); error = '';
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(`${file}.tmp`, JSON.stringify({ version: 1, upTo, sales }));
      fs.renameSync(`${file}.tmp`, file);
    } catch (e) { console.error('[order-report] could not save sales counts:', e.message); }
  }
  return {
    // Ready data, or null while it is being read in the background.
    get(force) {
      const fresh = loadedAt && now() - loadedAt < FRESH_MS;
      if (fresh && !force) return { sales, items, loadedAt };
      if (!running) {
        error = '';
        running = load().catch((e) => { error = 'Could not read Clover.'; console.error('[order-report]', e.response ? `Clover ${e.response.status}` : e.message); }).finally(() => { running = null; });
      }
      return null;
    },
    error: () => (running ? '' : error),
    wait: () => running || Promise.resolve(),
  };
}

function registerOrderReport(app, { requireAuth, nav, escapeHtml: h, getOrders, saveOrder, removeOrder, store, cfg, now = () => Date.now() }) {
  const nice = (d) => R.noon(d).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
  const short = (d) => R.noon(d).toLocaleDateString('en-US', { month: 'numeric', day: 'numeric' });
  const one = (v) => (Array.isArray(v) ? v[0] : v) || '';
  const many = (v) => (v === undefined ? [] : [].concat(v)).filter((x) => typeof x === 'string');

  const page = (body, head = '') => `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Order report</title><link rel="stylesheet" href="/style.css" />${head}
<style>
.card.wide{max-width:860px}.card.wide h2{font-size:1.1rem;margin:32px 0 6px}
.tabs{display:flex;gap:8px;margin:0 0 20px}.tabs a{flex:1;text-align:center;padding:12px 8px;border-radius:10px;border:1px solid #3d4349;text-decoration:none;color:var(--text)}
.tabs a.on{background:var(--accent);color:var(--accent-text);border-color:var(--accent);font-weight:600}
.scroll{overflow-x:auto}.rep{width:100%;border-collapse:collapse;font-size:.92rem;font-variant-numeric:tabular-nums}
.rep th{color:var(--muted);font-weight:500;font-size:.8rem;text-align:right;padding:6px 8px;vertical-align:bottom}.rep td{padding:9px 8px;border-top:1px solid #33383d;text-align:right}
.rep th:first-child,.rep td:first-child{text-align:left}.rep .big{font-weight:700;color:var(--accent);font-size:1.05rem}.rep .sub{display:block;color:var(--muted);font-size:.8rem}
.pick{display:flex;gap:10px;align-items:flex-start;color:var(--text);font-size:.95rem;margin:0;padding:9px 0}.pick input{width:20px;height:20px;margin:1px 0 0;accent-color:var(--accent);flex:none}.pick small{color:var(--muted);display:block}
.two{display:grid;grid-template-columns:1fr 1fr;gap:0 14px}input[type="date"]{width:100%;padding:13px;font-size:1rem;border-radius:10px;border:1px solid #33383d;background:#14171a;color:var(--text);font-family:inherit;color-scheme:dark}
.state{border-radius:10px;padding:14px;margin:18px 0;border:1px solid var(--accent)}.state.ok{border-color:#5fb878}
.q{border-top:1px solid #33383d;padding:12px 0}.q p{margin:2px 0 8px;color:var(--muted);font-size:.9rem}.q .row{display:flex;gap:12px;flex-wrap:wrap}.q .row label{margin:0;flex:1;min-width:130px}
.rep input[type="number"]{width:74px;padding:9px;text-align:right}
ul.plain{margin:6px 0;padding-left:18px;color:var(--muted);font-size:.9rem}
@media (max-width:560px){.two{grid-template-columns:1fr}.card.wide{padding:22px 16px}.wk{display:none}}
</style></head><body><div class="card wide">${body}</div></body></html>`;

  // Everything the record screen needs for one supplier, or null if the request
  // is not for a supplier this tab has (or Clover has not been read yet).
  const recordContext = (source) => {
    const kind = KINDS[one(source.kind)] ? one(source.kind) : 'beer';
    const data = store.get(false);
    if (!data) return { kind };
    const vendor = one(source.vendor);
    const products = suppliers(data.items, cfg, KINDS[kind].sections).get(vendor);
    return { kind, vendor, products };
  };
  const ordersFor = (vendor, deliver) => getOrders().filter((o) => sameSupplier(o, vendor) && o.expectedDelivery === deliver);

  const recordScreen = (req, res, { kind, vendor, products }, { values, error = '', status = 200 }) => {
    const abc = vendor === 'ABC', { deliver } = values;
    const recorded = getOrders().filter((o) => sameSupplier(o, vendor) && o.expectedDelivery >= R.addDays(R.barDay(now()), -7))
      .sort((a, b) => String(b.expectedDelivery).localeCompare(String(a.expectedDelivery)));
    const has = (p) => values.qty[p.id] !== undefined && values.qty[p.id] !== '';
    const sorted = [...products].sort((a, b) => has(b) - has(a) || a.name.localeCompare(b.name));
    const rows = sorted.map((p) => `<tr><td>${h(p.name)}<span class="sub">${h(p.pack)}, no. ${h(p.code)}</span></td><td><input type="number" name="q_${h(p.id)}" min="0" max="999" step="1" inputmode="numeric" aria-label="${h(p.name)} quantity" value="${h(values.qty[p.id] ?? '')}" /></td><td><input type="number" name="p_${h(p.id)}" min="0" step="0.01" inputmode="decimal" aria-label="${h(p.name)} cost" value="${h(values.cost[p.id] ?? '')}" /></td></tr>`).join('');
    const list = recorded.length ? `<h2>Recorded ${h(shortName(vendor))} orders</h2>${recorded.map((o) => {
      const received = o.lines.some((l) => l.receivedAt);
      return `<div class="q"><strong>Arriving ${nice(o.expectedDelivery)}</strong><p>${shownNumber(o) ? `Order ${h(shownNumber(o))}: ` : ''}${o.lines.map((l) => `${h(l.name)} ${l.units}`).join(', ')} (${abc ? 'bottles' : 'cans or bottles'}).${received ? ' Delivery received.' : ''}</p>${received ? '' : `<form method="POST" action="/admin/orders/record/remove" onsubmit="return confirm('Remove this recorded order?')"><input type="hidden" name="kind" value="${kind}" /><input type="hidden" name="vendor" value="${h(vendor)}" /><input type="hidden" name="id" value="${h(o.id)}" /><button type="submit" class="danger">Remove</button></form>`}</div>`;
    }).join('')}` : '';
    res.set('Cache-Control', 'no-store').status(status).send(page(`<h1>Record ${h(shortName(vendor))} order</h1>
<p class="subtitle">Enter what you actually ordered, in ${abc ? 'bottles' : 'packs or cases'}. This does not place or change an order with the vendor.</p>
${req.query.saved ? `<div class="state ok" role="status"><strong>Saved.</strong> ${ordersFor(vendor, deliver).some((o) => o.confirmation) ? "The vendor's confirmation email is already in, so the delivery is checked against that." : 'The delivery will be checked against this order.'}</div>` : ''}
${req.query.removed ? '<div class="state ok" role="status">Order removed.</div>' : ''}
${error ? `<div class="error-banner" role="alert">${h(error)}</div>` : ''}
${ordersFor(vendor, deliver).length && !req.query.saved ? '<div class="state" role="status">An order for this delivery date is already recorded. Saving replaces it, so enter the whole order.</div>' : ''}
<form method="POST" action="/admin/orders/record"><input type="hidden" name="kind" value="${kind}" /><input type="hidden" name="vendor" value="${h(vendor)}" />
<div class="two"><div><label for="deliver">Delivery or pickup date</label><input type="date" id="deliver" name="deliver" value="${h(deliver)}" required /></div>
<div><label for="number">Order number (if you have one)</label><input type="text" id="number" name="number" maxlength="40" value="${h(values.number)}" /></div></div>
<div class="scroll"><table class="rep"><thead><tr><th>Item</th><th>${abc ? 'Bottles' : 'Packs'}</th><th>Cost for the line, $<br>(optional)</th></tr></thead><tbody>${rows}</tbody></table></div>
<button type="submit">Save order</button></form>
${list}
<a class="menu-link" href="/admin/orders?kind=${kind}">Back to the report</a>${nav()}`));
  };

  app.get('/admin/orders/record', requireAuth, (req, res) => {
    const ctx = recordContext(req.query);
    if (!ctx.products) return res.redirect(`/admin/orders?kind=${ctx.kind}`);
    const today = R.barDay(now());
    let deliver = one(req.query.deliver);
    if (!R.isDate(deliver)) {
      deliver = R.addDays(today, 1);
      while (R.noon(deliver).getDay() !== KINDS[ctx.kind].day) deliver = R.addDays(deliver, 1);
      // Reopened after recording: start from the order that is still coming.
      const next = getOrders().filter((o) => sameSupplier(o, ctx.vendor) && o.expectedDelivery >= today).map((o) => o.expectedDelivery).sort()[0];
      if (next) deliver = next;
    }
    const values = { deliver, number: '', qty: {}, cost: {} };
    for (const p of ctx.products) if (req.query[`q_${p.id}`] !== undefined) values.qty[p.id] = one(req.query[`q_${p.id}`]);
    const existing = ordersFor(ctx.vendor, deliver);
    if (existing.length === 1 && !Object.keys(values.qty).length) {
      const o = existing[0];
      values.number = shownNumber(o);
      for (const l of o.enteredLines || o.lines) {
        const p = ctx.products.find((x) => plain(x.name) === plain(l.name));
        if (!p) continue;
        values.qty[p.id] = String(ctx.vendor === 'ABC' ? l.units : l.units / p.units);
        if (l.lineTotalCents > 0) values.cost[p.id] = (l.lineTotalCents / 100).toFixed(2);
      }
    }
    recordScreen(req, res, ctx, { values });
  });

  app.post('/admin/orders/record', requireAuth, (req, res) => {
    const body = req.body || {}, ctx = recordContext(body);
    if (!ctx.products) return res.redirect(`/admin/orders?kind=${ctx.kind}`);
    const values = { deliver: one(body.deliver), number: one(body.number).trim().slice(0, 40), qty: {}, cost: {} };
    const lines = [];
    let error = R.isDate(values.deliver) ? '' : 'Enter the delivery or pickup date.';
    for (const p of ctx.products) {
      const q = one(body[`q_${p.id}`]).trim(), c = one(body[`p_${p.id}`]).trim();
      values.qty[p.id] = q; values.cost[p.id] = c;
      if (q === '' || Number(q) === 0) continue;
      const n = Number(q), cost = c === '' ? 0 : Number(c);
      if (!Number.isInteger(n) || n < 0 || n > 999) error = error || `${p.name}: the quantity must be a whole number.`;
      else if (!Number.isFinite(cost) || cost < 0 || cost > 100000) error = error || `${p.name}: the cost must be a dollar amount.`;
      else lines.push({ name: p.name, code: p.code, units: ctx.vendor === 'ABC' ? n : n * p.units, lineTotalCents: Math.round(cost * 100) });
    }
    if (!error && !lines.length) error = 'Enter a quantity for at least one item.';
    const existing = error ? [] : ordersFor(ctx.vendor, values.deliver);
    if (!error && !values.number && existing.length > 1) error = 'Two orders are recorded for that date. Enter the order number of the one you mean.';
    // A blank number means "the order for that date", so saving twice never doubles it.
    const match = existing.find((o) => o.orderNumber === values.number) || (!values.number && existing[0]);
    if (!error && match && match.lines.some((l) => l.receivedAt)) error = 'That delivery has already been received, so the order cannot be changed.';
    if (error) return recordScreen(req, res, ctx, { values, error, status: 400 });
    if (match) {
      const listed = new Set(ctx.products.map((p) => plain(p.name)));
      lines.push(...(match.enteredLines || match.lines).filter((l) => !listed.has(plain(l.name))).map(({ name, code, units, lineTotalCents }) => ({ name, code, units, lineTotalCents })));
    }
    const orderNumber = (match && match.orderNumber) || values.number || `web-${shortName(ctx.vendor).toLowerCase()}-${values.deliver}`;
    // A corrected order number replaces the placeholder instead of adding a second order.
    if (!match) existing.filter((o) => String(o.orderNumber).startsWith('web-') && !o.confirmation).forEach((o) => removeOrder(o.id));
    saveOrder({ platform: (match && match.platform) || platformOf(ctx.vendor), vendor: (match && match.vendor) || recordedName(ctx.vendor), orderNumber, expectedDelivery: values.deliver, lines });
    console.log(`[orders] Recorded ${shortName(ctx.vendor)} order ${orderNumber} from the report page (${lines.length} lines, delivery ${values.deliver}).`);
    res.redirect(303, `/admin/orders/record?kind=${ctx.kind}&vendor=${encodeURIComponent(ctx.vendor)}&deliver=${values.deliver}&saved=1`);
  });

  app.post('/admin/orders/record/remove', requireAuth, (req, res) => {
    const body = req.body || {}, ctx = recordContext(body);
    if (!ctx.products) return res.redirect(`/admin/orders?kind=${ctx.kind}`);
    const order = getOrders().find((o) => o.id === one(body.id) && sameSupplier(o, ctx.vendor));
    const removed = order && removeOrder(order.id);
    if (removed) console.log(`[orders] Removed recorded order ${order.orderNumber} from the report page.`);
    res.redirect(303, `/admin/orders/record?kind=${ctx.kind}&vendor=${encodeURIComponent(ctx.vendor)}${removed ? '&removed=1' : ''}`);
  });

  app.get('/admin/orders', requireAuth, (req, res) => {
    res.set('Cache-Control', 'no-store');
    const kind = KINDS[one(req.query.kind)] ? one(req.query.kind) : 'beer', K = KINDS[kind];
    const tabs = `<nav class="tabs">${Object.entries(KINDS).map(([k, v]) => `<a href="/admin/orders?kind=${k}"${k === kind ? ' class="on" aria-current="page"' : ''}>${h(v.label)}</a>`).join('')}</nav>`;
    const top = `<h1>Order report</h1><p class="subtitle">It never changes stock or places an order.</p>${tabs}`;
    const data = store.get(false);
    if (!data) {
      const err = store.error();
      if (err) return res.status(502).send(page(`${top}<div class="error-banner">${h(err)} Try again in a minute.</div><a class="menu-link" href="/admin/orders?kind=${kind}">Try again</a>${nav()}`));
      return res.send(page(`${top}<div class="state" role="status">Reading sales from Clover. This page refreshes itself. The first time can take a minute or two.</div>`, '<meta http-equiv="refresh" content="4" />'));
    }

    const { sales, items } = data, today = R.barDay(now());
    const weeks = R.listWeeks({ sales, cfg, today }), valid = new Set(weeks.map((w) => w.week));
    const asked = many(req.query.week).filter((w) => valid.has(w)).sort();
    const use = asked.length ? asked : R.defaultWeeks(weeks);
    const type = ['standard', 'holiday'].includes(one(req.query.type)) ? one(req.query.type) : '';

    let stdDeliver = R.addDays(today, 1);
    while (R.noon(stdDeliver).getDay() !== K.day) stdDeliver = R.addDays(stdDeliver, 1);
    const stdUntil = R.addDays(stdDeliver, 7);
    const holiday = type === 'holiday';
    const deliver = holiday ? one(req.query.deliver) : stdDeliver, until = holiday ? one(req.query.until) : stdUntil;

    // Step 1: the averages
    const avg = R.averages({ items, sales, cfg, weeks: use });
    const avgTable = (section) => {
      const rows = avg.filter((r) => r.section === section);
      const shown = rows.filter((r) => r.avg >= 1), rest = rows.length - shown.length;
      const total = use.map((_, i) => rows.reduce((a, r) => a + r.byWeek[i], 0));
      return `<h2>${h(SECTION_LABEL[section])}</h2><div class="scroll"><table class="rep"><thead><tr><th>Item</th>${use.map((w) => `<th class="wk">Week of ${short(w)}</th>`).join('')}<th>Average<br>a week</th><th>On hand</th></tr></thead><tbody>
${shown.map((r) => `<tr><td>${h(r.name)}</td>${r.byWeek.map((n) => `<td class="wk">${n}</td>`).join('')}<td class="big">${r.avg.toFixed(1)}</td><td>${r.stock}</td></tr>`).join('')}
<tr><td><strong>Total</strong></td>${total.map((n) => `<td class="wk">${n}</td>`).join('')}<td><strong>${(total.reduce((a, b) => a + b, 0) / use.length).toFixed(1)}</strong></td><td></td></tr></tbody></table></div>${rest ? `<p class="subtitle" style="margin-top:8px">Total includes ${rest} item${rest > 1 ? 's' : ''} selling less than 1 a week.</p>` : ''}`;
    };
    const step1 = `<h2>1. ${use.length}-week average</h2><p class="subtitle" style="margin-bottom:8px">Sales in ${h(K.unit)}, for the weeks of ${use.map(short).join(', ')}.</p>
<details${asked.length ? ' open' : ''}><summary>Change which weeks count as normal</summary>${weeks.map((w) => `<label class="pick"><input type="checkbox" name="week" value="${w.week}"${use.includes(w.week) ? ' checked' : ''} /><span>Week of ${short(w.week)}: ${w.total.toLocaleString('en-US')} drinks${w.why ? `<small>Skipped: ${h(w.why)}</small>` : ''}</span></label>`).join('')}</details>
${K.sections.map(avgTable).join('')}`;

    // Step 2: the question
    const val = (n) => h(one(req.query[n]));
    const step2 = `<h2>2. What kind of week is it?</h2>
<label class="pick"><input type="radio" name="type" value="standard"${type === 'standard' ? ' checked' : ''} required /><span>Standard week<small>Arrives ${nice(stdDeliver)}, lasts until ${nice(stdUntil)}</small></span></label>
<label class="pick"><input type="radio" name="type" value="holiday"${holiday ? ' checked' : ''} /><span>Holiday or changed schedule<small>Enter the real dates from the vendor</small></span></label>
<div id="hol"><div class="two"><div><label for="deliver">This order arrives</label><input type="date" id="deliver" name="deliver" value="${val('deliver')}" min="${today}" /></div>
<div><label for="until">The next order arrives</label><input type="date" id="until" name="until" value="${val('until')}" min="${today}" /></div>
<div><label for="closed">Day closed (optional)</label><input type="date" id="closed" name="closed" value="${h(many(req.query.closed)[0] || '')}" /></div>
<div><label for="closed2">Second day closed (optional)</label><input type="date" id="closed2" name="closed" value="${h(many(req.query.closed)[1] || '')}" /></div>
<div><label for="event">Extra for the holiday, %</label><input type="number" id="event" name="event" min="0" max="200" inputmode="numeric" placeholder="0" value="${val('event')}" /></div>
<div><label for="top">On how many top sellers</label><input type="number" id="top" name="top" min="1" max="50" inputmode="numeric" placeholder="${K.topN}" value="${val('top')}" /></div></div></div>`;

    const bySupplier = suppliers(items, cfg, K.sections);
    const recordLinks = `<p class="subtitle">Already ordered? Record it: ${[...bySupplier.keys()].sort().map((v) => `<a href="/admin/orders/record?kind=${kind}&vendor=${encodeURIComponent(v)}">${h(shortName(v))}</a>`).join(' · ')}</p>`;
    let recordForms = '';

    // Step 3: what is needed
    let step3 = '';
    if (type) {
      try {
        const known = new Set(items.map((i) => i.id)), read = (prefix) => {
          const out = {};
          for (const [k, v] of Object.entries(req.query)) {
            if (!k.startsWith(prefix) || one(v) === '') continue;
            const id = k.slice(prefix.length), n = Number(one(v));
            if (!known.has(id)) continue;
            if (!Number.isInteger(n) || n < 0 || n > 9999) throw new Error('Counts and order amounts must be whole numbers, 0 or more.');
            out[id] = n;
          }
          return out;
        };
        const counts = read('c_'), sets = read('s_');
        const rep = R.buildReport({ items, sales, cfg, orders: getOrders(), opts: { sections: K.sections, today, deliver, until, weeks: use, swingWeeks: weeks.filter((w) => w.normal || use.includes(w.week)).slice(0, 6).map((w) => w.week), closed: holiday ? many(req.query.closed).filter(Boolean) : [], eventPct: holiday ? Number(one(req.query.event) || 0) : 0, topN: holiday ? Number(one(req.query.top) || K.topN) : K.topN, counts, sets } });
        const inQ = new Set([...rep.questions.count, ...rep.questions.supplier, ...rep.questions.faster].map((q) => q.id));
        const countBox = (r) => `<label>Shelf count<input type="number" name="c_${h(r.id)}" min="0" step="1" inputmode="numeric" placeholder="${r.cloverStock}" value="${r.id in counts ? counts[r.id] : ''}" /></label>`;
        const qtyBox = (r, ph) => `<label>Order how many<input type="number" name="s_${h(r.id)}" min="0" step="1" inputmode="numeric" placeholder="${h(ph)}" value="${r.id in sets ? sets[r.id] : ''}" /></label>`;
        const seen = new Set();
        const block = (title, list, boxes) => {
          const l = list.filter((q) => !seen.has(q.id)); l.forEach((q) => seen.add(q.id));
          return l.length ? `<h2>${title}</h2>${l.map((q) => `<div class="q"><strong>${h(q.name)}</strong><p>${h(q.text)}</p>${q.fixInClover ? '' : `<div class="row">${boxes(q)}</div>`}</div>`).join('')}` : '';
        };
        // Answered items keep their boxes so the answers are sent again.
        const answered = rep.rows.filter((r) => !inQ.has(r.id) && (r.id in counts || r.id in sets) && r.qty === 0);
        const settle = (q) => `<label class="pick" style="align-self:end"><input type="checkbox" name="s_${h(q.id)}" value="0" /><span>Not ordering it here</span></label>`;
        const noSupplier = new Set(rep.questions.supplier.map((q) => q.id));
        const vendors = [...new Set(rep.rows.filter((r) => r.qty > 0).map((r) => r.vendor))].sort();
        const needTable = (section) => vendors.map((v) => {
          const l = rep.rows.filter((r) => r.section === section && r.vendor === v && r.qty > 0).sort((a, b) => b.qty - a.qty);
          return l.length ? `<h2>${h(v)}: ${l.reduce((a, r) => a + r.qty, 0)}</h2><div class="scroll"><table class="rep"><thead><tr><th>Item</th><th>Order</th><th>On hand</th><th class="wk">Coming</th><th>Need</th><th>Change to</th></tr></thead><tbody>${l.map((r) => `<tr><td>${h(r.name)}<span class="sub">${h(r.pack)}, no. ${h(r.code)}${r.note ? `, ${h(r.note)}` : ''}</span></td><td class="big">${r.qty}</td><td>${r.stock}</td><td class="wk">${r.coming}</td><td>${Math.ceil(r.need)}<span class="sub">${Math.round(r.spare)} spare</span></td><td>${inQ.has(r.id) ? 'above' : `<input type="number" name="s_${h(r.id)}" min="0" step="1" inputmode="numeric" aria-label="Change ${h(r.name)} order" value="${r.id in sets ? sets[r.id] : ''}" />${r.id in counts ? `<input type="hidden" name="c_${h(r.id)}" value="${counts[r.id]}" />` : ''}`}</td></tr>`).join('')}</tbody></table></div>` : '';
        }).join('');
        const list = (t, a) => (a.length ? `<h2>${t}</h2><ul class="plain">${a.map((x) => `<li>${h(x)}</li>`).join('')}</ul>` : '');
        const order = K.sections.map((s) => { const t = needTable(s); const label = K.sections.length > 1 ? `<h2 style="color:var(--accent)">${h(SECTION_LABEL[s])}</h2>` : ''; return t ? label + t : `${label}<p class="subtitle" style="margin:0">Nothing to order right now.</p>`; }).join('');
        step3 = `<div id="needs"><h2>3. What's needed</h2><p class="subtitle" style="margin-bottom:0">Arrives ${nice(deliver)} and must last until ${nice(until)}: ${rep.days} open day${rep.days === 1 ? '' : 's'}. Need includes spare stock sized to how much each item's sales swing week to week${rep.eventPct ? `, and ${rep.eventPct}% extra on the top ${rep.topN} sellers` : ''}. ${rep.counted.length ? `Already on order and counted: ${h(rep.counted.join('; '))}.` : 'Nothing already on order was found.'}</p>
<div class="state${rep.open ? '' : ' ok'}" role="status">${rep.open ? `<strong>Not ready.</strong> ${rep.open} question${rep.open > 1 ? 's' : ''} to settle before you order.` : '<strong>Ready to order.</strong> Check prices and the delivery date on the vendor site first.'}</div>
${block('Count the shelf', rep.questions.count, (q) => countBox(q) + (noSupplier.has(q.id) ? settle(q) : ''))}${block('No supplier set up', rep.questions.supplier, (q) => countBox(q) + settle(q))}${block('Selling faster than normal', rep.questions.faster, (q) => countBox(q) + qtyBox(q, `${q.normalQty} normal, ${q.fastQty} if it holds`))}
${order}${answered.length ? `<h2>Your answers</h2>${answered.map((r) => `<div class="q"><strong>${h(r.name)}</strong><div class="row">${countBox(r)}${r.code ? qtyBox(r, '0') : `<input type="hidden" name="s_${h(r.id)}" value="${r.id in sets ? 0 : ''}" />`}</div></div>`).join('')}` : ''}
<h2>4. After you order</h2><p class="subtitle" style="margin-bottom:8px">Place the order on the vendor's site, then record what you actually ordered.</p>${[...bySupplier.keys()].sort().map((v, i) => `<button type="submit" form="rec${i}" class="secondary-btn" style="margin-top:8px">Record ${h(shortName(v))} order</button>`).join('')}
${list('Could run out before this delivery', rep.notes.runOut)}${list('Clover count looks wrong', rep.notes.odd)}${list('Slow sellers at zero', rep.notes.zeroSlow)}</div>`;
        recordForms = [...bySupplier.keys()].sort().map((v, i) => `<form id="rec${i}" method="GET" action="/admin/orders/record"><input type="hidden" name="kind" value="${kind}" /><input type="hidden" name="vendor" value="${h(v)}" /><input type="hidden" name="deliver" value="${h(deliver)}" />${rep.rows.filter((r) => r.vendor === v && r.qty > 0).map((r) => `<input type="hidden" name="q_${h(r.id)}" value="${r.qty}" />`).join('')}</form>`).join('');
      } catch (e) {
        if (e.response || e instanceof TypeError || e instanceof ReferenceError) throw e;
        step3 = `<div id="needs" class="error-banner" role="alert" style="margin-top:20px">${h(e.message)}</div>`;
      }
    }

    res.send(page(`${top}<p class="subtitle">Clover read at ${new Date(data.loadedAt).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })} bar time.</p>
${recordLinks}<form method="GET" action="/admin/orders#needs" id="f"><input type="hidden" name="kind" value="${kind}" />${step1}${step2}${step3}
<button type="submit">${type ? 'Update the report' : "Show what's needed"}</button></form>${recordForms}
<a class="menu-link" href="/admin/orders?kind=${kind}">Start over</a>${nav()}
<script>(function(){var f=document.getElementById('f'),b=document.getElementById('hol');function s(){var c=f.querySelector('input[name=type]:checked'),on=!!c&&c.value==='holiday';b.hidden=!on;document.getElementById('deliver').required=on;document.getElementById('until').required=on}f.addEventListener('change',s);s();f.addEventListener('submit',function(){f.querySelectorAll('input[type=number],input[type=date],input[type=hidden]').forEach(function(i){if(!i.value)i.disabled=true})});window.addEventListener('pageshow',function(){f.querySelectorAll('input:disabled').forEach(function(i){i.disabled=false})})})();</script>`));
  });
}

module.exports = { createStore, registerOrderReport };
