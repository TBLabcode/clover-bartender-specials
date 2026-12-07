// Run: node scripts/order-safety-test.js  — boost, unusual-order limits, two-owner approval, away mode.
const { makeOrders } = require('../src/orders'); const ledgerMod = require('../src/ledger');
let fails = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
const fresh = (owners = 2) => {
  const ledger = ledgerMod.open(':memory:'); const sent = [];
  const orders = makeOrders(ledger, { mailer: { sendMail: async (m) => { sent.push(m); return { ok: true }; } }, venueName: 'D&D', ownerCount: () => owners });
  const vid = ledger.upsertVendor({ name: 'Atlantic', repEmail: 'rep@a.test' });
  const coors = ledger.addProduct({ name: 'Coors 24pk', category: 'beer', unitLabel: 'can', unitsPerCase: 24, servingsPerUnit: 1, costCentsPerUnit: 100, parServings: 96, vendorId: vid });
  const keg = ledger.addProduct({ name: 'Yuengling keg', category: 'draft', unitLabel: 'keg', servingsPerUnit: 34, costCentsPerUnit: 14000, parServings: 68, vendorId: vid });
  return { ledger, orders, vid, coors, keg, sent };
};
// past orders so there is a "usual": 3 orders of 96 cans + 2 kegs = $96 + $280
const addHistory = (ledger, vid, coors, keg, n = 3) => { for (let i = 0; i < n; i++) {
  const id = ledger.db.prepare("INSERT INTO orders (vendor_id, status, created_at, placed_at) VALUES (?, 'received', ?, ?)").run(vid, Date.now() - (i + 1) * 7 * 86400000, Date.now()).lastInsertRowid;
  ledger.db.prepare('INSERT INTO order_lines (order_id, product_id, units, unit_cost_cents) VALUES (?,?,?,?)').run(id, coors, 96, 100);
  ledger.db.prepare('INSERT INTO order_lines (order_id, product_id, units, unit_cost_cents) VALUES (?,?,?,?)').run(id, keg, 2, 14000); } };

(async () => {
  // ---- normal order: suggestion recorded, nothing flagged ----
  let t = fresh(); let { orders, ledger, vid, coors, keg } = t;
  addHistory(ledger, vid, coors, keg);
  const sug = orders.suggest(); const sl = sug.vendors[0].lines;
  ok(sl.find((l) => l.productId === coors).units === 96 && sl.find((l) => l.productId === keg).units === 2, 'suggestion is 96 cans (4 cases) and 2 kegs from the pars');
  let id = orders.createOrder({ vendorId: vid, user: 'Mgr', lines: sl.map((l) => ({ productId: l.productId, units: l.units })) });
  let o = orders.getOrder(id);
  ok(o.flagList.length === 0 && o.approvals_needed === 1 && !o.blocked && o.lines.every((l) => l.suggested_units > 0), 'an order matching the usual is not flagged, one approval, suggestions stored');

  // ---- boost ----
  let b = orders.applyBoost(id, 50, { note: 'July 4th', user: 'Todd' });
  ok(b.lines.find((l) => l.product_id === coors).units === 144 && b.lines.find((l) => l.product_id === keg).units === 3 && b.boost_pct === 50 && b.boost_note === 'July 4th', '+50%: cases scale (96 -> 144 = 6 cases), kegs round (2 -> 3)');
  ok(b.lines.every((l) => l.base_units != null) && b.flagList.length === 0, 'normal quantity is remembered and a boost is not itself flagged as unusual');
  b = orders.applyBoost(id, 25, {}); ok(b.lines.find((l) => l.product_id === coors).units === 120 && b.lines.find((l) => l.product_id === keg).units === 3, '+25% is applied to the normal quantity, not stacked on +50%');
  b = orders.applyBoost(id, 0, {}); ok(b.lines.find((l) => l.product_id === coors).units === 96 && b.boost_pct == null, 'boost 0 restores the normal order');
  let threw = 0; for (const bad of [-5, 250, 'abc']) { try { orders.applyBoost(id, bad); } catch (e) { threw++; } } ok(threw === 3, 'silly boosts (-5, 250, "abc") are refused');
  orders.markPlaced(id, 'x'); try { orders.applyBoost(id, 25); ok(false, 'placed order cannot be boosted'); } catch (e) { ok(/draft or waiting/.test(e.message), 'a placed order cannot be boosted'); }

  // ---- unusual order: 10x quantities ----
  id = orders.createOrder({ vendorId: vid, user: 'Partner', lines: [{ productId: coors, units: 960 }, { productId: keg, units: 20 }] });
  o = orders.getOrder(id);
  ok(o.flagList.some((f) => f.kind === 'total') && o.flagList.some((f) => f.kind === 'line' && /Coors/.test(f.text)) && o.approvals_needed === 2 && !o.blocked, 'a 10x order is flagged (total + lines) and needs two owners, not blocked');
  ok(/WARNING/.test(orders.approvalText(o)) && /TWO owners/.test(orders.approvalText(o)) && /BOOST O\d+ 25/.test(orders.approvalText(o)), 'the approval text warns, says two owners, and offers BOOST');
  orders.requestApproval(id, 'Partner');
  let r1 = await orders.approve(id, 'Todd'); o = orders.getOrder(id);
  ok(r1.ok && r1.waiting && o.status === 'pending' && o.first_approver === 'Todd', 'first owner YES is recorded and the order keeps waiting');
  ok(/one more owner/.test(orders.outcomeText(r1, 'YES', 'Todd')), 'text tells everyone one more owner is needed');
  let again = await orders.approve(id, 'Todd'); ok(!again.ok && /different owner/.test(again.error) && orders.getOrder(id).status === 'pending', 'the same owner saying YES twice does not count twice');
  // boost voids approval
  orders.applyBoost(id, 25, { note: 'x' }); ok(orders.getOrder(id).first_approver == null, 'changing the boost voids the first approval');
  await orders.approve(id, 'Todd'); const r2 = await orders.approve(id, 'Glenn'); o = orders.getOrder(id);
  ok(r2.ok && r2.sent && o.status === 'placed' && o.approved_by === 'Todd & Glenn', 'second, different owner sends it (approved by both)');

  // ---- single owner on file: no deadlock ----
  const s1 = fresh(1); addHistory(s1.ledger, s1.vid, s1.coors, s1.keg);
  const big = s1.orders.createOrder({ vendorId: s1.vid, user: 'x', lines: [{ productId: s1.coors, units: 960 }] });
  ok(s1.orders.getOrder(big).approvals_needed === 1 && s1.orders.getOrder(big).flagList.length > 0, 'with only one owner registered an unusual order is flagged but needs just that owner');

  // ---- hard cap ----
  process.env.ORDER_HARD_CAP_DOLLARS = '500';
  const hc = fresh(); addHistory(hc.ledger, hc.vid, hc.coors, hc.keg);
  const hid = hc.orders.createOrder({ vendorId: hc.vid, user: 'x', lines: [{ productId: hc.keg, units: 6 }] });
  ok(hc.orders.getOrder(hid).blocked === 1, 'over the hard dollar cap -> blocked');
  try { hc.orders.requestApproval(hid, 'x'); ok(false, 'blocked order cannot go for approval'); } catch (e) { ok(/blocked/.test(e.message), 'a blocked order cannot even be sent for approval'); }
  delete process.env.ORDER_HARD_CAP_DOLLARS;

  // ---- away mode ----
  const aw = fresh(); addHistory(aw.ledger, aw.vid, aw.coors, aw.keg); const A = aw.orders;
  ok(!A.getAway().on, 'away mode starts off');
  try { A.setAway(true, { user: 'Todd', until: '2020-01-01' }); ok(false, 'past return date refused'); } catch (e) { ok(/passed/.test(e.message), 'a return date in the past is refused'); }
  A.setAway(true, { user: 'Todd', until: null }); ok(A.getAway().on && A.getAway().by === 'Todd', 'away mode turns on');
  const aid = A.createOrder({ vendorId: aw.vid, user: 'Partner', lines: [{ productId: aw.coors, units: 960 }, { productId: aw.keg, units: 20 }] });
  const ao = A.getOrder(aid);
  ok(ao.lines.find((l) => l.product_id === aw.coors).units === 96 && ao.lines.find((l) => l.product_id === aw.keg).units === 2 && ao.away_made === 1, 'while away, typed quantities are ignored: the order is exactly the suggestion');
  ok(ao.flagList.length === 0 && !ao.blocked, 'the suggestion itself goes through normally');
  try { A.applyBoost(aid, 100); ok(false, 'boost over the away cap refused'); } catch (e) { ok(/caps the boost at 50/.test(e.message), 'away mode caps the boost at 50%'); }
  A.applyBoost(aid, 50, { note: 'holiday' }); ok(A.getOrder(aid).boost_pct === 50, 'a small boost is still allowed while away');
  // flagged while away -> blocked: make history much smaller than the suggestion
  const aw2 = fresh(); const A2 = aw2.orders;
  for (let i = 0; i < 3; i++) { const hid2 = aw2.ledger.db.prepare("INSERT INTO orders (vendor_id, status, created_at) VALUES (?, 'received', ?)").run(aw2.vid, Date.now() - (i + 1) * 86400000).lastInsertRowid; aw2.ledger.db.prepare('INSERT INTO order_lines (order_id, product_id, units, unit_cost_cents) VALUES (?,?,?,?)').run(hid2, aw2.coors, 24, 100); }
  A2.setAway(true, { user: 'Todd' }); const bid = A2.createOrder({ vendorId: aw2.vid, user: 'x', lines: [{ productId: aw2.coors, units: 1 }] });
  ok(A2.getOrder(bid).blocked === 1, 'while away, an order that looks unusual is blocked (no second-owner shortcut)');
  const ba = await A2.approve(bid, 'Glenn'); ok(!ba.ok && /blocked/.test(ba.error), 'blocked order cannot be approved even by an owner');
  A2.setAway(false); ok(!A2.getAway().on, 'away mode turns off');
  // auto-expire
  aw2.ledger.setSetting('away', JSON.stringify({ on: true, by: 'Todd', since: 1, until: '2020-01-01' })); ok(!A2.getAway().on, 'away mode ends by itself after the return date');

  console.log(fails ? `\n${fails} FAILED` : '\nall order-safety checks passed'); process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
