// /admin/orders: the weekly order report. Reads Clover, never writes to it, and
// places nothing. Step 1 shows the normal four-week average, step 2 asks whether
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

function registerOrderReport(app, { requireAuth, nav, escapeHtml: h, getOrders, store, cfg, now = () => Date.now() }) {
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

  app.get('/admin/orders', requireAuth, (req, res) => {
    res.set('Cache-Control', 'no-store');
    const kind = KINDS[one(req.query.kind)] ? one(req.query.kind) : 'beer', K = KINDS[kind];
    const tabs = `<nav class="tabs">${Object.entries(KINDS).map(([k, v]) => `<a href="/admin/orders?kind=${k}"${k === kind ? ' class="on" aria-current="page"' : ''}>${h(v.label)}</a>`).join('')}</nav>`;
    const top = `<h1>Order report</h1><p class="subtitle">Reads Clover only. It never changes stock or places an order.</p>${tabs}`;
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
${list('Could run out before this delivery', rep.notes.runOut)}${list('Clover count looks wrong', rep.notes.odd)}${list('Slow sellers at zero', rep.notes.zeroSlow)}</div>`;
      } catch (e) {
        if (e.response || e instanceof TypeError || e instanceof ReferenceError) throw e;
        step3 = `<div id="needs" class="error-banner" role="alert" style="margin-top:20px">${h(e.message)}</div>`;
      }
    }

    res.send(page(`${top}<p class="subtitle">Clover read at ${new Date(data.loadedAt).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })} bar time.</p>
<form method="GET" action="/admin/orders#needs" id="f"><input type="hidden" name="kind" value="${kind}" />${step1}${step2}${step3}
<button type="submit">${type ? 'Update the report' : "Show what's needed"}</button></form>
<a class="menu-link" href="/admin/orders?kind=${kind}">Start over</a>${nav()}
<script>(function(){var f=document.getElementById('f'),b=document.getElementById('hol');function s(){var c=f.querySelector('input[name=type]:checked'),on=!!c&&c.value==='holiday';b.hidden=!on;document.getElementById('deliver').required=on;document.getElementById('until').required=on}f.addEventListener('change',s);s();f.addEventListener('submit',function(){f.querySelectorAll('input[type=number],input[type=date],input[type=hidden]').forEach(function(i){if(!i.value)i.disabled=true})});window.addEventListener('pageshow',function(){f.querySelectorAll('input:disabled').forEach(function(i){i.disabled=false})})})();</script>`));
  });
}

module.exports = { createStore, registerOrderReport };
