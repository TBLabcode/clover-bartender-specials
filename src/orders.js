// Weekly order suggestions and saved purchase orders, built on the ledger.
//
// Rule of thumb: one order per vendor per week. For each product we want enough
// on the shelf to last until the NEXT delivery, so the target is
//   weekly par (if the owner set one), otherwise
//   average daily sales x (7 days + the vendor's delivery lead days) x 1.1
// and the suggestion is target - (on hand + already on order), in whole units
// (whole cases for canned/bottled beer that is bought by the case).

const SAFETY = 1.1;
const MIN_HISTORY_DAYS = 7;       // need a week of sales before trusting usage
const USAGE_WINDOW_DAYS = 56;     // look at the last eight weeks of imports
const CASE_CATEGORIES = ['beer', 'cider'];

function makeOrders(ledger, { mailer = null, venueName = '', ownerCount = () => 2 } = {}) {
  const db = ledger.db;
  const now = () => Date.now();
  const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);

  // Servings sold per product over the recent imports, and how many days they cover.
  function usage(nowMs = now()) {
    const cutoff = isoDay(nowMs - USAGE_WINDOW_DAYS * 86400000);
    const imports = db.prepare(`SELECT id, range_start, range_end FROM sales_imports
      WHERE voided_at IS NULL AND range_end >= ?`).all(cutoff);
    const days = imports.reduce((n, i) => n + Math.round((Date.parse(i.range_end) - Date.parse(i.range_start)) / 86400000) + 1, 0);
    const perProduct = new Map();
    if (imports.length) {
      const ids = imports.map((i) => i.id).join(',');
      const rows = db.prepare(`SELECT product_id, -SUM(qty) AS sold FROM movements
        WHERE ref_type = 'sales_import' AND type = 'sale' AND ref_id IN (${ids}) GROUP BY product_id`).all();
      for (const r of rows) perProduct.set(r.product_id, Math.max(0, r.sold));
    }
    return { days, perProduct };
  }

  // Servings already ordered and not yet delivered.
  function onOrder() {
    const map = new Map();
    const rows = db.prepare(`SELECT l.product_id, SUM(l.units * p.servings_per_unit) AS servings
      FROM order_lines l JOIN orders o ON o.id = l.order_id JOIN products p ON p.id = l.product_id
      WHERE o.status IN ('pending','approved','placed') GROUP BY l.product_id`).all();
    for (const r of rows) map.set(r.product_id, r.servings);
    return map;
  }

  function lineFor(p, daily, useUsage, lead, onOrderServings) {
    const fromUsage = useUsage ? daily * (7 + lead) * SAFETY : 0;
    const target = p.par_servings != null ? p.par_servings : fromUsage;
    if (!(target > 0)) return null;
    const have = Math.max(p.stock_servings, 0) + onOrderServings;
    const deficit = target - have;
    if (deficit <= 0) return null;
    const spu = p.servings_per_unit;
    let units = Math.round(deficit / spu);
    // About to run dry before the next delivery: order at least one.
    if (units === 0 && daily > 0 && have < daily * (lead + 1)) units = 1;
    if (units <= 0) return null;
    let cases = null;
    if (p.units_per_case && CASE_CATEGORIES.includes(p.category)) {
      cases = Math.ceil(units / p.units_per_case);
      units = cases * p.units_per_case;
    }
    return {
      productId: p.id, name: p.name, category: p.category, unitLabel: p.unit_label, unitsPerCase: p.units_per_case || null,
      stockUnits: p.stock_servings / spu, onOrderUnits: onOrderServings / spu, dailyUsageServings: daily,
      weeklyUsageUnits: (daily * 7) / spu, targetUnits: target / spu, basis: p.par_servings != null ? 'par' : 'sales',
      units, cases, unitCostCents: p.cost_cents_per_unit,
      lineCents: p.cost_cents_per_unit != null ? Math.round(units * p.cost_cents_per_unit) : null,
    };
  }

  // { historyDays, vendors: [{ vendor, lines, totalCents, unknownCost, shortOfMinimumCents }], noVendor: [lines] }
  function suggest(nowMs = now()) {
    const { days, perProduct } = usage(nowMs);
    const useUsage = days >= MIN_HISTORY_DAYS;
    const placed = onOrder();
    const vendors = new Map(ledger.listVendors().map((v) => [v.id, { vendor: v, lines: [], totalCents: 0, unknownCost: 0, shortOfMinimumCents: 0 }]));
    const noVendor = [];
    let needsPar = 0;
    for (const p of ledger.listProducts()) {
      const v = p.vendor_id ? vendors.get(p.vendor_id) : null;
      const lead = v ? v.vendor.lead_days : 2;
      const daily = days > 0 ? (perProduct.get(p.id) || 0) / days : 0;
      const line = lineFor(p, daily, useUsage, lead, placed.get(p.id) || 0);
      if (!line) { if (p.par_servings == null && daily === 0) needsPar++; continue; }
      if (v) {
        v.lines.push(line);
        if (line.lineCents == null) v.unknownCost++; else v.totalCents += line.lineCents;
      } else noVendor.push(line);
    }
    const out = [...vendors.values()].filter((v) => v.lines.length);
    for (const v of out) {
      v.shortOfMinimumCents = v.vendor.minimum_cents > v.totalCents ? v.vendor.minimum_cents - v.totalCents : 0;
    }
    return { historyDays: days, usingSales: useUsage, vendors: out, noVendor, needsPar };
  }

  // ---------- saved orders ----------
  // ---------- safety rails: away mode, heavy-weekend boost, unusual-order checks ----------
  const cfg = () => ({
    limitMultiple: Number(process.env.ORDER_LIMIT_MULTIPLE) || 1.5,      // total vs this vendor's usual weekly spend
    lineMultiple: Number(process.env.ORDER_LINE_MULTIPLE) || 2,          // one item vs its usual quantity
    hardCapCents: process.env.ORDER_HARD_CAP_DOLLARS ? Math.round(Number(process.env.ORDER_HARD_CAP_DOLLARS) * 100) : null,
    awayMaxBoost: process.env.AWAY_MAX_BOOST != null && process.env.AWAY_MAX_BOOST !== '' ? Number(process.env.AWAY_MAX_BOOST) : 50,
    maxBoost: 200,
  });
  const todayStr = (ms = now()) => new Date(ms).toISOString().slice(0, 10);

  // Away mode: while it is on, the text messages about orders, deliveries, confirmations and follow-ups
  // go to the owner who is covering (the delegate), with a copy to the others if asked. Optionally,
  // orders are also locked to exactly what the app suggests (plus a capped boost).
  function getAway() {
    let a = null; try { a = JSON.parse(ledger.getSetting('away') || 'null'); } catch (e) { a = null; }
    if (!a || !a.on) return { on: false };
    if (a.until && a.until < todayStr()) { ledger.setSetting('away', null); return { on: false, expired: true }; }
    return a;
  }
  function setAway(on, { user = null, until = null, delegateId = null, delegateName = null, copyMe = true, lock = true } = {}) {
    if (!on) { ledger.setSetting('away', null); return { on: false }; }
    if (until && !/^\d{4}-\d{2}-\d{2}$/.test(until)) throw new Error('Enter the return date as yyyy-mm-dd, or leave it empty.');
    if (until && until < todayStr()) throw new Error('The return date has already passed.');
    if (!delegateId) throw new Error('Pick the owner who will cover for you.');
    const a = { on: true, by: user, since: now(), until: until || null, delegateId, delegateName, copyMe: !!copyMe, lock: !!lock };
    ledger.setSetting('away', JSON.stringify(a)); return a;
  }
  // Which owners should be texted right now (null = everyone, the normal case).
  function routedOwnerIds(allOwnerIds) {
    const a = getAway();
    if (!a.on || !a.delegateId || !allOwnerIds.includes(a.delegateId)) return null;
    return a.copyMe ? allOwnerIds : [a.delegateId];
  }

  // What the app would order for one vendor right now: Map(productId -> units).
  function suggestedFor(vendorId, sug = suggest()) {
    const v = sug.vendors.find((x) => x.vendor.id === vendorId);
    return new Map((v ? v.lines : []).map((l) => [l.productId, l.units]));
  }

  function createOrder({ vendorId, lines, user = null, note = null }) {
    if (!ledger.getVendor(vendorId)) throw new Error('Pick a vendor.');
    const sug = suggest();
    const sugMap = suggestedFor(vendorId, sug);
    const away = getAway();
    let keep = (lines || []).filter((l) => Number(l.units) > 0);
    if (away.on && away.lock) {
      // Whatever was typed is ignored: locked orders are exactly what the app suggests.
      keep = [...sugMap].map(([productId, units]) => ({ productId, units }));
      if (!keep.length) throw new Error('Away mode locks orders to the app suggestion, and the app has nothing to suggest for this vendor right now.');
      note = [note, 'Away mode: quantities locked to the app suggestion.'].filter(Boolean).join(' ');
    }
    if (!keep.length) throw new Error('An order needs at least one item.');
    const id = db.transaction(() => {
      const oid = db.prepare('INSERT INTO orders (vendor_id, note, created_by, created_at, away_made) VALUES (?,?,?,?,?)')
        .run(vendorId, note, user, now(), away.on && away.lock ? 1 : 0).lastInsertRowid;
      for (const l of keep) {
        const p = ledger.getProduct(Number(l.productId));
        if (!p) throw new Error('Unknown product in the order.');
        db.prepare('INSERT INTO order_lines (order_id, product_id, units, unit_cost_cents, suggested_units) VALUES (?,?,?,?,?)')
          .run(oid, p.id, Number(l.units), p.cost_cents_per_unit, sugMap.get(p.id) ?? 0);
      }
      return oid;
    })();
    evaluate(id);
    return id;
  }

  const orderTotal = (lines) => lines.reduce((s, l) => s + (l.unit_cost_cents != null ? Math.round(l.units * l.unit_cost_cents) : 0), 0);

  // Past orders from this vendor that were actually sent on (the "usual" to compare against).
  function history(vendorId, excludeId) {
    const ids = db.prepare(`SELECT id FROM orders WHERE vendor_id = ? AND id <> ? AND status IN ('approved','placed','received') AND created_at > ? ORDER BY id DESC LIMIT 8`)
      .all(vendorId, excludeId, now() - 120 * 86400000).map((r) => r.id);
    return ids.map((id) => db.prepare('SELECT product_id, units, unit_cost_cents FROM order_lines WHERE order_id = ?').all(id));
  }

  // Looks for anything out of the ordinary and stores it on the order. Cheap enough to run on every change.
  function evaluate(orderId) {
    const o = getOrder(orderId);
    if (!o) return null;
    const c = cfg(); const away = getAway();
    const boost = 1 + (o.boost_pct || 0) / 100;
    const flags = [];
    const hist = history(o.vendor_id, orderId);
    const totals = hist.map(orderTotal).filter((t) => t > 0);
    let typical = null; let basis = '';
    if (totals.length >= 3) { typical = totals.reduce((a, b) => a + b, 0) / totals.length; basis = `your last ${totals.length} orders from them`; }
    else {
      // Not enough history yet: compare with what the app itself suggested when the order was built.
      const sugTotal = o.lines.reduce((t, l) => t + (l.suggested_units > 0 && l.unit_cost_cents != null ? Math.round(l.suggested_units * l.unit_cost_cents) : 0), 0);
      if (sugTotal > 0) { typical = sugTotal; basis = "the app's own suggestion"; }
    }
    if (typical && o.totalCents > typical * c.limitMultiple * boost) {
      flags.push({ kind: 'total', text: `Total $${(o.totalCents / 100).toFixed(0)} is well above the usual $${(typical / 100).toFixed(0)} (${basis}).` });
    }
    if (c.hardCapCents && o.totalCents > c.hardCapCents) {
      flags.push({ kind: 'cap', hard: true, text: `Total $${(o.totalCents / 100).toFixed(0)} is over the hard limit of $${(c.hardCapCents / 100).toFixed(0)}.` });
    }
    for (const l of o.lines) {
      const past = hist.map((h) => h.find((x) => x.product_id === l.product_id)).filter(Boolean).map((x) => x.units);
      const ref = past.length >= 2 ? past.reduce((a, b) => a + b, 0) / past.length : (l.suggested_units > 0 ? l.suggested_units : null);
      const step = l.units_per_case && CASE_CATEGORIES.includes(l.category) ? l.units_per_case : 1;
      if (ref && l.units > ref * c.lineMultiple * boost && l.units - ref > step) {
        flags.push({ kind: 'line', productId: l.product_id, text: `${l.name}: ${l.units} is far more than the usual ${Math.round(ref)}.` });
      }
    }
    const hard = flags.some((f) => f.hard);
    const blocked = hard ? 1 : 0;
    const needed = flags.length ? Math.max(1, Math.min(2, ownerCount())) : 1;
    db.prepare('UPDATE orders SET flags = ?, blocked = ?, approvals_needed = ? WHERE id = ?').run(JSON.stringify(flags), blocked, needed, orderId);
    return { flags, blocked: !!blocked, approvalsNeeded: needed };
  }

  // "Heavy weekend": scale every line up by pct percent (0 puts it back). Only before approval.
  function applyBoost(id, pct, { note = null, user = null } = {}) {
    const o = getOrder(id);
    if (!o) throw new Error('Order not found.');
    if (!['draft', 'pending'].includes(o.status)) throw new Error(`Only a draft or waiting order can be boosted (this one is ${o.status}).`);
    const c = cfg(); const p = Number(pct);
    if (!Number.isFinite(p) || p < 0) throw new Error('The boost must be a percentage like 25, 50 or 100 (0 removes it).');
    if (p > c.maxBoost) throw new Error(`The most you can boost an order is ${c.maxBoost}%.`);
    const away = getAway();
    if (away.on && away.lock && p > c.awayMaxBoost) throw new Error(`Away mode caps the boost at ${c.awayMaxBoost}%.`);
    db.transaction(() => {
      for (const l of o.lines) {
        const base = l.base_units != null ? l.base_units : l.units;
        const scaled = p === 0 ? base : Math.max(base, Math.round(base * (1 + p / 100)));
        db.prepare('UPDATE order_lines SET base_units = ?, units = ? WHERE id = ?').run(base, scaled, l.id);
      }
      // A changed order voids any approval already given.
      db.prepare('UPDATE orders SET boost_pct = ?, boost_note = ?, first_approver = NULL, first_approved_at = NULL WHERE id = ?')
        .run(p === 0 ? null : p, p === 0 ? null : (note || null), id);
    })();
    evaluate(id);
    return getOrder(id);
  }

  function getOrder(id) {
    const o = db.prepare(`SELECT o.*, v.name AS vendor_name, v.order_method, v.order_day, v.minimum_cents, v.rep_email, v.account_number, v.confirmation_trust FROM orders o
      JOIN vendors v ON v.id = o.vendor_id WHERE o.id = ?`).get(id);
    if (!o) return null;
    const lines = db.prepare(`SELECT l.*, p.name, p.unit_label, p.units_per_case, p.category FROM order_lines l
      JOIN products p ON p.id = l.product_id WHERE l.order_id = ? ORDER BY p.category, lower(p.name)`).all(id);
    for (const l of lines) { const k = db.prepare('SELECT sku, description FROM product_skus WHERE product_id = ? AND vendor_id = ? ORDER BY preferred DESC, times_ordered DESC, sku LIMIT 1').get(l.product_id, o.vendor_id); l.sku = k ? k.sku : null; l.sku_description = k ? k.description : null; }
    const totalCents = lines.reduce((s, l) => s + (l.unit_cost_cents != null ? Math.round(l.units * l.unit_cost_cents) : 0), 0);
    let flagList = []; try { flagList = o.flags ? JSON.parse(o.flags) : []; } catch (e) { flagList = []; }
    return { ...o, lines, totalCents, unknownCost: lines.filter((l) => l.unit_cost_cents == null).length, flagList };
  }

  const listOrders = (limit = 20) => db.prepare(`SELECT o.*, v.name AS vendor_name,
      (SELECT COUNT(*) FROM order_lines l WHERE l.order_id = o.id) AS line_count
    FROM orders o JOIN vendors v ON v.id = o.vendor_id ORDER BY o.id DESC LIMIT ?`).all(limit);

  // Manual orders (portal / phone) are placed by a person; this records that they did.
  function markPlaced(id, user = null) {
    const r = db.prepare("UPDATE orders SET status = 'placed', placed_by = ?, placed_at = ? WHERE id = ? AND status IN ('draft','approved')").run(user, now(), id);
    if (!r.changes) throw new Error('Only a draft or approved order can be marked as placed.');
  }
  function cancelOrder(id) {
    const r = db.prepare("UPDATE orders SET status = 'cancelled' WHERE id = ? AND status IN ('draft','pending','approved','placed')").run(id);
    if (!r.changes) throw new Error('That order cannot be cancelled.');
  }
  // Marks an order delivered by hand (no invoice photo).
  function markReceived(id) {
    const r = db.prepare("UPDATE orders SET status = 'received', received_at = ? WHERE id = ? AND status IN ('approved','placed')").run(now(), id);
    if (!r.changes) throw new Error('Only an approved or placed order can be marked as received.');
  }

  // ---------- approval ----------
  function requestApproval(id, user = null) {
    const o = getOrder(id);
    if (!o) throw new Error('Order not found.');
    if (o.lines.length === 0) throw new Error('That order has no items.');
    const ev = evaluate(id);
    if (ev && ev.blocked) throw new Error(`This order is blocked: ${ev.flags.map((f) => f.text).join(' ')}`);
    const r = db.prepare("UPDATE orders SET status = 'pending', requested_by = ?, requested_at = ?, first_approver = NULL, first_approved_at = NULL WHERE id = ? AND status = 'draft'").run(user, now(), id);
    if (!r.changes) throw new Error('Only a draft order can be sent for approval.');
    return getOrder(id);
  }

  // The text owners receive. link is optional (the order page).
  function approvalText(order, link = '') {
    const qty = (l) => (l.units_per_case && CASE_CATEGORIES.includes(l.category) && l.units % l.units_per_case === 0
      ? `${l.units / l.units_per_case}cs` : `${l.units}`);
    const top = order.lines.slice(0, 6).map((l) => `${qty(l)} ${l.name}`).join(', ');
    const more = order.lines.length > 6 ? ` +${order.lines.length - 6} more` : '';
    const how = order.order_method === 'email' && order.rep_email ? `emails it to ${order.rep_email}` : 'marks it approved (you place it)';
    const extra = [];
    if (order.boost_pct) extra.push(`Heavy weekend +${order.boost_pct}%${order.boost_note ? ` (${order.boost_note})` : ''}.`);
    if (order.flagList && order.flagList.length) extra.push(`WARNING, this looks unusual: ${order.flagList.slice(0, 4).map((f) => f.text).join(' ')}`);
    if (order.approvals_needed > 1) extra.push(`It needs TWO owners to approve${order.first_approver ? ` (${order.first_approver} has, one more needed)` : ''}.`);
    const needMore = order.approvals_needed > 1 && order.first_approver;
    return `${venueName ? `${venueName}: ` : ''}Order ${codeOf(order.id)} for ${order.vendor_name}: ${order.lines.length} items, about $${(order.totalCents / 100).toFixed(2)}${order.unknownCost ? ` (+${order.unknownCost} with no cost)` : ''}.\n${top}${more}\n` +
      `${extra.length ? `${extra.join(' ')}\n` : ''}${link ? `Review: ${link}\n` : ''}Reply YES ${codeOf(order.id)} to approve (${needMore ? 'this sends it' : how}) or NO ${codeOf(order.id)} to cancel. ` +
      `Busy weekend? Reply BOOST ${codeOf(order.id)} 25 (or 50, 100) first.`;
  }
  const codeOf = (id) => `O${id}`;

  function composeEmail(order) {
    const v = order;
    const body = [
      'Hello,', '',
      `Please place this order for ${venueName || 'us'}${v.account_number ? ` (account ${v.account_number})` : ''}:`, '',
      ...order.lines.map((l) => `${lineQtyText(l)} - ${l.name}`), '',
      'Please reply to confirm, and let us know about anything out of stock or on allocation.', '',
      'Thank you,', venueName || '',
    ].join('\n');
    return { to: order.rep_email, cc: process.env.ORDER_EMAIL_CC || '', subject: `Order from ${venueName || 'our bar'} - ${new Date().toISOString().slice(0, 10)}`, text: body };
  }
  function lineQtyText(l) {
    if (l.units_per_case && CASE_CATEGORIES.includes(l.category) && l.units % l.units_per_case === 0) {
      const c = l.units / l.units_per_case;
      return `${c} case${c === 1 ? '' : 's'} (${l.units} ${l.unit_label}s)`;
    }
    return `${l.units} ${l.unit_label}${l.units === 1 ? '' : 's'}`;
  }

  // Owner said yes. Marks it approved, then emails the rep when the vendor takes email orders.
  // Exactly one caller can win the pending -> approved step, so an order is never sent twice.
  async function approve(id, user = null) {
    let o = getOrder(id);
    if (!o) return { ok: false, error: 'Order not found.' };
    if (['draft', 'pending'].includes(o.status) && o.blocked) return { ok: false, error: `Order ${codeOf(id)} is blocked and cannot be approved: ${o.flagList.map((f) => f.text).join(' ')}`, order: o };
    // Unusual orders need two different owners. The first YES is recorded; the second one sends it.
    if (o.status === 'pending' && o.approvals_needed > 1) {
      for (let tries = 0; tries < 3 && o.status === 'pending' && !o.first_approver; tries++) {
        const first = db.prepare("UPDATE orders SET first_approver = ?, first_approved_at = ? WHERE id = ? AND status = 'pending' AND first_approver IS NULL").run(user, now(), id);
        o = getOrder(id);
        if (first.changes) return { ok: true, waiting: true, order: o };
      }
      if (o.status === 'pending' && o.first_approver === user) return { ok: false, waiting: true, error: `You already approved order ${codeOf(id)}. It needs a different owner to say YES too.`, order: o };
    }
    const by = o.approvals_needed > 1 && o.first_approver && o.first_approver !== user ? `${o.first_approver} & ${user}` : user;
    const claimed = db.prepare("UPDATE orders SET status = 'approved', approved_by = ?, approved_at = ?, send_error = NULL WHERE id = ? AND status = 'pending'").run(by, now(), id);
    o = getOrder(id);
    if (!claimed.changes) return { ok: false, already: o.status, by: o.approved_by, order: o };
    return dispatch(id, user);
  }

  // Sends an approved order to the rep (also used to retry after a failure).
  async function dispatch(id, user = null) {
    const o = getOrder(id);
    if (!o || o.status !== 'approved') return { ok: false, error: 'Only an approved order can be sent.', order: o };
    if (o.order_method !== 'email' || !o.rep_email) return { ok: true, sent: false, manual: true, order: o };
    if (!mailer) return { ok: true, sent: false, order: o, error: 'Email is not available on this server.' };
    // One sender at a time: a second tap (or text) while the email is going out does nothing.
    const claim = db.prepare("UPDATE orders SET send_error = '__sending__' WHERE id = ? AND status = 'approved' AND sent_at IS NULL AND COALESCE(send_error, '') <> '__sending__'").run(id);
    if (!claim.changes) return { ok: false, error: 'That order is already being sent or was sent.', order: o };
    const res = await mailer.sendMail({ ...composeEmail(o), replyTo: process.env.ORDER_REPLY_TO || undefined });
    if (!res.ok) {
      db.prepare('UPDATE orders SET send_error = ? WHERE id = ?').run(res.error, id);
      return { ok: true, sent: false, error: res.error, order: getOrder(id) };
    }
    db.prepare("UPDATE orders SET status = 'placed', placed_by = ?, placed_at = ?, sent_at = ?, send_error = NULL WHERE id = ?").run(user, now(), now(), id);
    return { ok: true, sent: true, order: getOrder(id) };
  }

  // One line for everyone who needs to know how an approval or denial turned out.
  function outcomeText(result, decision, who) {
    if (result.already) return `Order ${codeOf(result.order.id)} was already ${result.already}${result.by ? ` by ${result.by}` : ''}.`;
    if (result.waiting && result.ok) return `Order ${codeOf(result.order.id)} (${result.order.vendor_name}): ${who} approved. This order looks unusual, so one more owner must reply YES ${codeOf(result.order.id)} before it is sent.`;
    if (!result.ok) return result.error;
    const o = result.order; const tag = `Order ${codeOf(o.id)} (${o.vendor_name})`;
    if (decision === 'NO') return `${tag} was cancelled by ${who}.`;
    if (result.sent) return `${tag} approved by ${who} and emailed to ${o.rep_email}.`;
    if (result.manual) return `${tag} approved by ${who}. ${o.vendor_name} takes ${o.order_method === 'portal' ? 'portal' : o.order_method === 'phone' ? 'phone' : 'email'} orders, so place it yourself, then mark it placed on the order page.\n\n${orderText(o)}`;
    return `${tag} approved by ${who}, but it was NOT emailed: ${result.error || 'unknown problem'} Open the order page to try again.`;
  }

  function deny(id, user = null) {
    const o = getOrder(id);
    if (!o) return { ok: false, error: 'Order not found.' };
    const r = db.prepare("UPDATE orders SET status = 'cancelled', approved_by = ?, approved_at = ? WHERE id = ? AND status = 'pending'").run(user, now(), id);
    if (!r.changes) return { ok: false, already: o.status, by: o.approved_by, order: o };
    return { ok: true, order: getOrder(id) };
  }

  // Plain text to paste into an email or read to a rep.
  function orderText(order) {
    const qty = (l) => {
      if (l.units_per_case && CASE_CATEGORIES.includes(l.category) && l.units % l.units_per_case === 0) {
        const c = l.units / l.units_per_case;
        return `${c} case${c === 1 ? '' : 's'} (${l.units} ${l.unit_label}s)`;
      }
      return `${l.units} ${l.unit_label}${l.units === 1 ? '' : 's'}`;
    };
    return [`Order for ${order.vendor_name}`, '', ...order.lines.map((l) => `${qty(l)} - ${l.name}${l.sku ? ` (item ${l.sku})` : ''}`)].join('\n');
  }

  // ---------- vendor confirmations and delivery checks ----------
  // A confirmation says what the vendor intends to send. We keep the latest one per
  // order, compare it with what was ordered, and use it as the "expected" list when
  // the truck arrives. What actually arrives is counted at the door.
  function latestConfirmation(orderId) {
    const c = db.prepare('SELECT * FROM order_confirmations WHERE order_id = ? ORDER BY id DESC LIMIT 1').get(orderId);
    if (!c) return null;
    const lines = db.prepare(`SELECT l.*, p.name FROM order_confirmation_lines l JOIN products p ON p.id = l.product_id
      WHERE l.confirmation_id = ? ORDER BY lower(p.name)`).all(c.id);
    return { ...c, lines };
  }

  function saveConfirmation(orderId, { number = null, imagePath = null, lines, user = null }) {
    const o = getOrder(orderId);
    if (!o) throw new Error('Order not found.');
    if (!['approved', 'placed'].includes(o.status)) throw new Error('A confirmation can only be added to an approved or placed order.');
    const merged = new Map();
    for (const l of lines || []) {
      const units = Number(l.units);
      if (!l.productId || !Number.isFinite(units) || units < 0) continue;
      const m = merged.get(l.productId) || { productId: l.productId, units: 0, rawName: l.rawName || null };
      m.units += units; merged.set(l.productId, m);
    }
    if (!merged.size) throw new Error('No confirmation lines were matched to products.');
    return db.transaction(() => {
      const id = db.prepare('INSERT INTO order_confirmations (order_id, confirmation_number, image_path, created_by, created_at) VALUES (?,?,?,?,?)')
        .run(orderId, number || null, imagePath, user, now()).lastInsertRowid;
      for (const m of merged.values()) {
        if (!ledger.getProduct(m.productId)) throw new Error('Unknown product on the confirmation.');
        db.prepare('INSERT INTO order_confirmation_lines (confirmation_id, product_id, raw_name, units) VALUES (?,?,?,?)').run(id, m.productId, m.rawName, m.units);
      }
      return id;
    })();
  }

  // Every product on the order and/or its confirmation, with what was asked, what the
  // vendor confirmed, and what we expect to see on the truck.
  function expectedLines(orderId) {
    const o = getOrder(orderId);
    if (!o) return [];
    const conf = latestConfirmation(orderId);
    const rows = new Map();
    for (const l of o.lines) {
      rows.set(l.product_id, { productId: l.product_id, name: l.name, unitLabel: l.unit_label, unitsPerCase: l.units_per_case, category: l.category,
        ordered: l.units, confirmed: conf ? 0 : null, unitCostCents: l.unit_cost_cents });
    }
    if (conf) {
      for (const l of conf.lines) {
        const p = ledger.getProduct(l.product_id);
        const r = rows.get(l.product_id) || { productId: l.product_id, name: p.name, unitLabel: p.unit_label, unitsPerCase: p.units_per_case, category: p.category,
          ordered: 0, confirmed: 0, unitCostCents: p.cost_cents_per_unit };
        r.confirmed = l.units; rows.set(l.product_id, r);
      }
    }
    return [...rows.values()].map((r) => {
      const expected = r.confirmed != null ? r.confirmed : r.ordered;
      let change = null;
      if (r.confirmed != null) {
        if (r.ordered === 0) change = 'added';
        else if (r.confirmed === 0) change = 'removed';
        else if (r.confirmed < r.ordered) change = 'less';
        else if (r.confirmed > r.ordered) change = 'more';
      }
      return { ...r, expected, change };
    }).sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name));
  }

  // Stock goes up by what actually arrived undamaged. Shortages, damage and surprise
  // extras are written down as issues so credits can be claimed.
  // lines: [{ productId, arrived, damaged, checked }]
  function receiveDelivery(orderId, lines, { user = null, requireChecked = false, imagePath = null } = {}) {
    return db.transaction(() => {
      const o = getOrder(orderId);
      if (!o) throw new Error('Order not found.');
      if (!['approved', 'placed'].includes(o.status)) throw new Error(`This order is ${o.status}, so it cannot be received.`);
      const expected = expectedLines(orderId);
      const byId = new Map((lines || []).map((l) => [Number(l.productId), l]));
      const summary = []; const issues = [];
      for (const e of expected) {
        const l = byId.get(e.productId);
        if (!l) throw new Error(`${e.name} is missing from the check. Enter how many arrived (0 if none).`);
        if (requireChecked && !l.checked) throw new Error(`Tick ${e.name} once you have checked it against the delivery.`);
        const arrived = Number(l.arrived); const damaged = Number(l.damaged || 0);
        if (!(arrived >= 0) || !(damaged >= 0)) throw new Error(`${e.name}: quantities cannot be negative.`);
        if (damaged > arrived) throw new Error(`${e.name}: more damaged than arrived.`);
        const product = ledger.getProduct(e.productId);
        const good = arrived - damaged;
        if (good > 0) {
          ledger.recordMovement({ productId: product.id, qty: good * product.servings_per_unit, type: 'receipt', refType: 'order', refId: orderId, user,
            note: `Delivery check: ${good} of ${e.expected} expected` });
        }
        const add = (kind, units) => {
          db.prepare('INSERT INTO order_issues (order_id, vendor_id, product_id, kind, units, unit_cost_cents, created_by, created_at) VALUES (?,?,?,?,?,?,?,?)')
            .run(orderId, o.vendor_id, product.id, kind, units, e.unitCostCents ?? product.cost_cents_per_unit, user, now());
          issues.push({ kind, units, name: product.name, unitLabel: product.unit_label });
        };
        if (arrived < e.expected) add('short', e.expected - arrived);
        if (damaged > 0) add('damaged', damaged);
        if (arrived > e.expected) add('extra', arrived - e.expected);
        summary.push({ productId: product.id, name: product.name, expected: e.expected, arrived, damaged, stock: ledger.stockOf(product.id) / product.servings_per_unit });
      }
      db.prepare("UPDATE orders SET status = 'received', received_at = ?, received_by = ? WHERE id = ?").run(now(), user, orderId);
      return { summary, issues };
    })();
  }

  // An order whose stock was already added by a delivery check recently (so its invoice should only record prices).
  const recentDelivery = (vendorName, days = 7) => db.prepare(`SELECT o.id, o.received_at FROM orders o JOIN vendors v ON v.id = o.vendor_id
    WHERE v.name = ? AND o.status = 'received' AND o.received_by IS NOT NULL AND o.received_at > ? ORDER BY o.received_at DESC LIMIT 1`)
    .get(vendorName, now() - days * 86400000) || null;

  const listIssues = ({ status = 'open', vendorId = null } = {}) => db.prepare(`SELECT i.*, p.name, p.unit_label, v.name AS vendor_name, o.received_at
    FROM order_issues i JOIN products p ON p.id = i.product_id LEFT JOIN vendors v ON v.id = i.vendor_id JOIN orders o ON o.id = i.order_id
    WHERE i.status = ? ${vendorId ? 'AND i.vendor_id = ?' : ''} ORDER BY v.name, i.id DESC`).all(...(vendorId ? [status, vendorId] : [status]));

  function resolveIssue(id, status, user = null) {
    if (!['credited', 'dismissed'].includes(status)) throw new Error('Unknown status.');
    const r = db.prepare("UPDATE order_issues SET status = ?, resolved_by = ?, resolved_at = ? WHERE id = ? AND status = 'open'").run(status, user, now(), id);
    if (!r.changes) throw new Error('That issue was already settled.');
  }

  // Text to paste to a rep when asking for credit.
  function claimText(vendorId) {
    const rows = listIssues({ status: 'open', vendorId }).filter((i) => i.kind !== 'extra');
    if (!rows.length) return '';
    const v = ledger.getVendor(vendorId);
    const kind = { short: 'short-shipped (not delivered)', damaged: 'damaged on delivery' };
    const byOrder = new Map();
    for (const r of rows) (byOrder.get(r.order_id) || byOrder.set(r.order_id, []).get(r.order_id)).push(r);
    const parts = [];
    for (const [orderId, list] of byOrder) {
      parts.push(`Order #${orderId} (received ${new Date(list[0].received_at).toISOString().slice(0, 10)}):`);
      for (const r of list) parts.push(`- ${r.units} ${r.unit_label}${r.units === 1 ? '' : 's'} ${r.name}: ${kind[r.kind]}`);
    }
    return `Hello ${v ? v.name : ''},\n\nThese items on our recent deliveries did not arrive as expected. Please credit our account:\n\n${parts.join('\n')}\n\nThank you,\n${venueName}`;
  }


  // ---------- confirmation check: did the order really go through? ----------
  // Compares what we asked for with what the vendor confirmed. Anything the vendor
  // left off or cut back becomes a follow-up the owners can send to the rep with one reply.
  const FOLLOWUP_KINDS = ['mismatch', 'no_confirmation'];
  const followupCode = (id) => `F${id}`;

  function getFollowup(id) {
    const f = db.prepare(`SELECT f.*, o.vendor_id, o.placed_at, o.approved_at, v.name AS vendor_name, v.rep_email, v.account_number
      FROM order_followups f JOIN orders o ON o.id = f.order_id JOIN vendors v ON v.id = o.vendor_id WHERE f.id = ?`).get(id);
    if (!f) return null;
    let detail = []; try { detail = f.detail ? JSON.parse(f.detail) : []; } catch (e) { detail = []; }
    return { ...f, detail };
  }
  const listFollowups = ({ status = null, orderId = null, limit = 50 } = {}) => {
    const where = []; const args = [];
    if (status) { where.push('f.status = ?'); args.push(status); }
    if (orderId) { where.push('f.order_id = ?'); args.push(orderId); }
    return db.prepare(`SELECT f.id FROM order_followups f ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY f.id DESC LIMIT ?`)
      .all(...args, limit).map((r) => getFollowup(r.id));
  };

  // Items the vendor cut or left off, plus things they added. Only the first kind is a problem.
  function confirmationProblems(orderId) {
    const rows = expectedLines(orderId).filter((r) => r.change);
    const missing = rows.filter((r) => r.change === 'removed' || r.change === 'less')
      .map((r) => ({ productId: r.productId, name: r.name, ordered: r.ordered, confirmed: r.confirmed, unitLabel: r.unitLabel }));
    const extra = rows.filter((r) => r.change === 'more' || r.change === 'added')
      .map((r) => ({ productId: r.productId, name: r.name, ordered: r.ordered, confirmed: r.confirmed, unitLabel: r.unitLabel }));
    return { missing, extra };
  }

  // Runs after a confirmation is saved. Creates (at most one open) mismatch follow-up.
  function verifyConfirmation(orderId) {
    // A confirmation arrived, so any earlier "no confirmation yet" question is moot.
    db.prepare("UPDATE order_followups SET status = 'dismissed', resolved_by = 'confirmation arrived', resolved_at = ? WHERE order_id = ? AND kind = 'no_confirmation' AND status IN ('pending','failed')").run(now(), orderId);
    const { missing, extra } = confirmationProblems(orderId);
    if (!missing.length) return { ok: true, missing, extra, followup: null };
    const detail = JSON.stringify(missing);
    const open = db.prepare("SELECT id FROM order_followups WHERE order_id = ? AND kind = 'mismatch' AND status IN ('pending','sending')").get(orderId);
    if (open) {
      db.prepare('UPDATE order_followups SET detail = ? WHERE id = ?').run(detail, open.id);
      return { ok: false, missing, extra, followup: getFollowup(open.id), repeat: true };
    }
    const id = db.prepare("INSERT INTO order_followups (order_id, kind, detail, status, created_at) VALUES (?,?,?,'pending',?)").run(orderId, 'mismatch', detail, now()).lastInsertRowid;
    return { ok: false, missing, extra, followup: getFollowup(id) };
  }

  const qtyWord = (n, label) => `${n} ${label || 'unit'}${Number(n) === 1 ? '' : 's'}`;

  function followupOwnerText(f, link = '') {
    const tag = `${venueName ? `${venueName}: ` : ''}${f.vendor_name} order ${codeOf(f.order_id)}`;
    let body;
    if (f.kind === 'no_confirmation') {
      body = `${tag} has no confirmation yet (placed ${new Date(f.placed_at || f.approved_at || f.created_at).toISOString().slice(0, 10)}). It may not have gone through. Check DSDLink or the vendor's order page.`;
    } else {
      const lines = f.detail.slice(0, 8).map((d) => (d.confirmed ? `${d.name}: ordered ${d.ordered}, confirmed ${d.confirmed}` : `${d.name}: ordered ${d.ordered}, NOT on the confirmation`));
      body = `${tag} confirmation is missing items:\n${lines.join('\n')}${f.detail.length > 8 ? `\n+${f.detail.length - 8} more` : ''}`;
    }
    const how = f.rep_email
      ? `Reply YES ${followupCode(f.id)} to email ${f.rep_email} asking about it, or NO ${followupCode(f.id)} to ignore.`
      : `No rep email is saved for ${f.vendor_name}, so contact them yourself.`;
    return `${body}\n${link ? `Details: ${link}\n` : ''}${how}`;
  }

  function followupEmail(f) {
    const placed = new Date(f.placed_at || f.approved_at || f.created_at).toISOString().slice(0, 10);
    const lines = f.kind === 'no_confirmation'
      ? [`We placed an order on ${placed}${f.account_number ? ` (account ${f.account_number})` : ''} and have not received a confirmation. Can you please check that it came through and send us a confirmation?`]
      : [`We placed an order on ${placed}${f.account_number ? ` (account ${f.account_number})` : ''}. The confirmation we received is missing the following:`, '',
        ...f.detail.map((d) => (d.confirmed ? `- ${d.name}: we ordered ${d.ordered}, the confirmation shows ${d.confirmed}` : `- ${d.name}: we ordered ${d.ordered}, not on the confirmation`)), '',
        'Please let us know whether these are on the truck, out of stock, or need to be re-entered.'];
    return {
      to: f.rep_email, cc: process.env.ORDER_EMAIL_CC || '',
      subject: `Question about our order of ${placed} - ${venueName || 'our bar'}`,
      text: ['Hello,', '', ...lines, '', 'Thank you,', venueName || ''].join('\n'),
    };
  }

  // Owner decision on a follow-up. YES emails the rep (only here, only after an owner says so).
  async function resolveFollowup(id, decision, user = null) {
    const f = getFollowup(id);
    if (!f) return { ok: false, error: 'Follow-up not found.' };
    if (decision === 'NO') {
      const r = db.prepare("UPDATE order_followups SET status = 'dismissed', resolved_by = ?, resolved_at = ? WHERE id = ? AND status IN ('pending','failed')").run(user, now(), id);
      if (!r.changes) return { ok: false, already: f.status, by: f.resolved_by, followup: f };
      return { ok: true, followup: getFollowup(id), decision };
    }
    if (!f.rep_email) return { ok: false, error: `No rep email is saved for ${f.vendor_name}.`, followup: f };
    if (!mailer) return { ok: false, error: 'Email is not available on this server.', followup: f };
    const claim = db.prepare("UPDATE order_followups SET status = 'sending', resolved_by = ? WHERE id = ? AND status IN ('pending','failed')").run(user, id);
    if (!claim.changes) return { ok: false, already: f.status, by: f.resolved_by, followup: f };
    const res = await mailer.sendMail({ ...followupEmail(f), replyTo: process.env.ORDER_REPLY_TO || undefined });
    if (!res.ok) {
      db.prepare("UPDATE order_followups SET status = 'failed', error = ? WHERE id = ?").run(res.error, id);
      return { ok: false, error: res.error, followup: getFollowup(id) };
    }
    db.prepare("UPDATE order_followups SET status = 'sent', resolved_by = ?, resolved_at = ?, error = NULL WHERE id = ?").run(user, now(), id);
    return { ok: true, sent: true, followup: getFollowup(id), decision };
  }
  function followupOutcomeText(r, decision, who) {
    if (r.already) return `Follow-up ${followupCode(r.followup.id)} was already ${r.already}${r.by ? ` by ${r.by}` : ''}.`;
    if (!r.ok) return `Follow-up ${r.followup ? followupCode(r.followup.id) : ''}: ${r.error}`;
    const f = r.followup;
    return decision === 'NO' ? `Follow-up ${followupCode(f.id)} (${f.vendor_name}) dismissed by ${who}.` : `Emailed ${f.rep_email} about ${f.vendor_name} order ${codeOf(f.order_id)} (approved by ${who}).`;
  }

  // Placed orders that nobody has confirmed after a few hours. Each is reported once.
  function awaitingConfirmation({ hours = 4, nowMs = now(), maxDays = 7 } = {}) {
    return db.prepare(`SELECT o.id FROM orders o
      WHERE o.status IN ('approved','placed') AND o.confirm_alerted_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM order_confirmations c WHERE c.order_id = o.id)
        AND COALESCE(o.placed_at, o.approved_at) IS NOT NULL
        AND COALESCE(o.placed_at, o.approved_at) <= ? AND COALESCE(o.placed_at, o.approved_at) > ?
      ORDER BY o.id`).all(nowMs - hours * 3600000, nowMs - maxDays * 86400000).map((r) => getOrder(r.id));
  }
  // Claims the alert (so two checks never text twice) and records the follow-up.
  function raiseNoConfirmation(orderId) {
    const r = db.prepare('UPDATE orders SET confirm_alerted_at = ? WHERE id = ? AND confirm_alerted_at IS NULL').run(now(), orderId);
    if (!r.changes) return null;
    const id = db.prepare("INSERT INTO order_followups (order_id, kind, detail, status, created_at) VALUES (?,?,?,'pending',?)").run(orderId, 'no_confirmation', '[]', now()).lastInsertRowid;
    return getFollowup(id);
  }

  // One-word state for the order list / page.
  function confirmationState(orderId) {
    const o = db.prepare('SELECT status, placed_at, approved_at FROM orders WHERE id = ?').get(orderId);
    if (!o || !['approved', 'placed', 'received'].includes(o.status)) return null;
    const conf = db.prepare('SELECT id FROM order_confirmations WHERE order_id = ? LIMIT 1').get(orderId);
    if (!conf) {
      const since = o.placed_at || o.approved_at;
      return { state: 'waiting', hours: since ? Math.floor((now() - since) / 3600000) : null };
    }
    const { missing } = confirmationProblems(orderId);
    return missing.length ? { state: 'missing', count: missing.length } : { state: 'ok' };
  }

  return { suggest, usage, createOrder, getOrder, listOrders, markPlaced, cancelOrder, markReceived, orderText, requestApproval, approvalText, outcomeText, approve, dispatch, deny, codeOf,
    latestConfirmation, saveConfirmation, expectedLines, receiveDelivery, listIssues, resolveIssue, claimText, recentDelivery,
    verifyConfirmation, confirmationProblems, confirmationState, getFollowup, listFollowups, followupOwnerText, followupEmail, resolveFollowup, followupOutcomeText, followupCode,
    awaitingConfirmation, raiseNoConfirmation, getAway, setAway, routedOwnerIds, applyBoost, evaluate, cfg, SAFETY, MIN_HISTORY_DAYS };
}

module.exports = { makeOrders };
