// Run: node scripts/inbox-test.js   (in-memory ledger, fake receipt reader, fake mailer)
const ledgerMod = require('../src/ledger'); const { makeOrders } = require('../src/orders'); const { makeInbox, htmlToText } = require('../src/inbox');
let fails = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
(async () => {
  const ledger = ledgerMod.open(':memory:');
  const sent = []; const mailer = { sendMail: async (m) => { sent.push(m); return { ok: true }; } };
  const orders = makeOrders(ledger, { mailer, venueName: 'Duck & Dive' });
  const texts = []; let nextLines = []; let calls = [];
  const receipt = { extractReceiptLines: async (buf, mime, opts) => { calls.push(opts); return typeof nextLines === 'function' ? nextLines(opts) : nextLines; } };
  const inbox = makeInbox(ledger, { orders, receipt, notifyOwners: async (t) => { texts.push(t); }, venueName: 'Duck & Dive', baseUrl: 'https://x.test' });

  const vid = ledger.upsertVendor({ name: 'Atlantic Distributing', repEmail: 'rep@atlantic.test', accountNumber: 'A-100' });
  const vid2 = ledger.upsertVendor({ name: 'Other Beverage', repEmail: null });
  const coors = ledger.addProduct({ name: 'Coors Light 24pk', category: 'beer', unitLabel: 'can', unitsPerCase: 24, servingsPerUnit: 1, costCentsPerUnit: 100, vendorId: vid });
  const bud = ledger.addProduct({ name: 'Bud Light 24pk', category: 'beer', unitLabel: 'can', unitsPerCase: 24, servingsPerUnit: 1, costCentsPerUnit: 100, vendorId: vid });
  const pbr = ledger.addProduct({ name: 'PBR 24pk', category: 'beer', unitLabel: 'can', unitsPerCase: 24, servingsPerUnit: 1, costCentsPerUnit: 80, vendorId: vid });
  const mk = (extra = {}) => {
    const id = orders.createOrder({ vendorId: vid, user: 'Todd', lines: [{ productId: coors, units: 48 }, { productId: bud, units: 24 }, { productId: pbr, units: 24 }] });
    orders.requestApproval(id, 'Todd'); db_force(id); return id;
  };
  const db_force = (id) => ledger.db.prepare("UPDATE orders SET status='placed', placed_at=? WHERE id=?").run(Date.now() - 6 * 3600000, id);
  const L = (name, count, extra = {}) => ({ name, displayName: name, code: '', count, vendor: 'Atlantic Distributing', invoiceNumber: 'CONF-1', ...extra });
  const msg = (o = {}) => ({ messageId: `<m${Math.random()}@t>`, from: 'noreply@dsdlink.test', subject: 'Order confirmation', date: Date.now(), text: 'Your order is confirmed. Coors Light 24pk 48 ... '.repeat(3), html: '', attachments: [], ...o });

  // 1. full confirmation matches
  let oid = mk();
  nextLines = [L('Coors Light 24pk', 48), L('Bud Light 24pk', 24), L('PBR 24pk', 24)];
  let r = await inbox.processMessage(msg());
  ok(r.status === 'confirmed' && r.order.id === oid, 'complete confirmation is matched to the order');
  ok(orders.latestConfirmation(oid).lines.length === 3 && orders.confirmationState(oid).state === 'ok', 'confirmation saved and shows as OK');
  ok(texts.length === 0 && orders.listFollowups({ orderId: oid }).length === 0, 'a clean confirmation is silent (no text, no follow-up)');
  ok(ledger.db.prepare('SELECT vendor_id FROM vendor_senders WHERE sender = ?').get('noreply@dsdlink.test').vendor_id === vid, 'sender address learned from the vendor named in the email');
  ok(calls[0].confirmation === true && calls[0].text, 'body text is read first with the confirmation prompt');

  // 2. duplicate message id ignored
  const m2 = msg({ messageId: '<dup@t>' }); await inbox.processMessage(m2); const again = await inbox.processMessage(m2);
  ok(again.duplicate === true, 'the same email is never processed twice');

  // 3. a missing item -> follow-up + text, rep email only after YES
  oid = mk(); texts.length = 0; sent.length = 0;
  nextLines = [L('Coors Light 24pk', 48), L('Bud Light 24pk', 12)]; // Bud short, PBR missing
  r = await inbox.processMessage(msg());
  const fu = orders.listFollowups({ orderId: oid })[0];
  ok(r.status === 'confirmed' && fu && fu.kind === 'mismatch' && fu.detail.length === 2, 'items left off or cut back create one mismatch follow-up');
  ok(texts.length === 1 && /PBR 24pk/.test(texts[0]) && /Bud Light 24pk: ordered 24, confirmed 12/.test(texts[0]) && texts[0].includes(`YES F${fu.id}`), 'owners are texted what is missing with a YES F# code');
  ok(sent.length === 0, 'nothing is emailed to the rep before an owner says yes');
  ok(orders.confirmationState(oid).state === 'missing' && orders.confirmationState(oid).count === 2, 'order shows 2 missing');
  const yes = await orders.resolveFollowup(fu.id, 'YES', 'Todd');
  ok(yes.ok && yes.sent && sent.length === 1 && sent[0].to === 'rep@atlantic.test' && /PBR 24pk/.test(sent[0].text) && /A-100/.test(sent[0].text), 'YES emails the rep with the missing items and account number');
  const yes2 = await orders.resolveFollowup(fu.id, 'YES', 'Glenn'); ok(!yes2.ok && yes2.already === 'sent' && sent.length === 1, 'a second YES does not email again');
  ok(orders.followupOutcomeText(yes, 'YES', 'Todd').includes('rep@atlantic.test'), 'outcome text names the rep');

  // 4. NO dismisses
  oid = mk(); texts.length = 0; nextLines = [L('Coors Light 24pk', 48)];
  await inbox.processMessage(msg()); const fu2 = orders.listFollowups({ orderId: oid })[0];
  const no = await orders.resolveFollowup(fu2.id, 'NO', 'Todd'); ok(no.ok && orders.getFollowup(fu2.id).status === 'dismissed', 'NO dismisses the follow-up');

  // 5. no rep email: text says contact them yourself, YES refused
  const o3 = orders.createOrder({ vendorId: vid2, user: 'Todd', lines: [{ productId: coors, units: 24 }] }); orders.requestApproval(o3, 'Todd'); ledger.db.prepare("UPDATE orders SET status='placed', placed_at=? WHERE id=?").run(Date.now() - 6 * 3600000, o3);
  texts.length = 0; nextLines = [L('Something else 12', 3, { vendor: 'Other Beverage' })];
  r = await inbox.processMessage(msg({ from: 'x@other.test' }));
  ok(r.status === 'needs_review' && /couldn't match/.test(texts[0]), 'an unrecognised line sends the email to review instead of guessing');
  nextLines = [L('Coors Light 24pk', 12, { vendor: 'Other Beverage' })];
  r = await inbox.processMessage(msg({ from: 'x@other.test' })); 
  ok(r.status === 'confirmed' && !!orders.listFollowups({ orderId: o3 })[0], 'confirming 12 of 24 creates a follow-up');
  const f3 = orders.listFollowups({ orderId: o3 })[0];
  ok(f3 && /No rep email is saved/.test(orders.followupOwnerText(f3)) && !/Reply YES/.test(orders.followupOwnerText(f3)), 'no rep email: text tells owners to call, no YES offered');
  const bad = await orders.resolveFollowup(f3.id, 'YES', 'Todd'); ok(!bad.ok && /No rep email/.test(bad.error), 'YES is refused without a rep email');

  // 6. needs_review -> review page confirm
  oid = mk(); texts.length = 0;
  nextLines = [L('Coors Light 24pk', 48), L('Bud Light 24pk', 24), L('P.B.R. Tallboy Case', 24)];
  r = await inbox.processMessage(msg({ from: 'rep2@atlantic.test' }));
  ok(r.status === 'needs_review' && inbox.getEmail(r.id).order_id === oid && /look/.test(texts[0]), 'unmatched line -> needs_review, owners told');
  const rev = await inbox.confirmReview(r.id, { orderId: oid, rows: [{ productId: coors, units: 48, rawName: 'Coors Light 24pk' }, { productId: bud, units: 24, rawName: 'Bud Light 24pk' }, { productId: pbr, units: 24, rawName: 'P.B.R. Tallboy Case', code: 'PBR1' }], number: 'C-9', user: 'Mgr' });
  ok(rev.check.ok && inbox.getEmail(r.id).status === 'confirmed' && ledger.findByAlias('Atlantic Distributing', 'p.b.r. tallboy case'), 'review saves it, learns the alias, marks confirmed');
  oid = mk(); nextLines = [L('P.B.R. Tallboy Case', 24), L('Coors Light 24pk', 48), L('Bud Light 24pk', 24)];
  r = await inbox.processMessage(msg({ from: 'rep2@atlantic.test' })); ok(r.status === 'confirmed' && orders.confirmationState(oid).state === 'ok', 'next time the learned name matches by itself');

  // 7. no order / no vendor / not an order email / no lines
  nextLines = [L('Coors Light 24pk', 48, { vendor: 'Totally Unknown Co' })];
  r = await inbox.processMessage(msg({ from: 'who@unknown.test' }));
  ok(r.status === 'unmatched_vendor', 'unknown vendor and sender -> unmatched_vendor');
  inbox.assignVendor(r.id, vid); ok(ledger.db.prepare('SELECT * FROM vendor_senders WHERE sender = ?').get('who@unknown.test'), 'assigning a vendor remembers the sender');
  ledger.db.prepare("UPDATE orders SET status='received'").run();
  nextLines = [L('Coors Light 24pk', 48)];
  r = await inbox.processMessage(msg()); ok(r.status === 'no_order', 'confirmation with no live order -> no_order');
  r = await inbox.processMessage(msg({ from: 'spam@junk.test', subject: 'Great deal', text: 'win a prize' })); ok(r.status === 'ignored' && calls.length && true, 'unrelated mail is ignored without calling Claude');
  const callsBefore = calls.length; await inbox.processMessage(msg({ from: 'spam2@junk.test', subject: 'Hi', text: 'lunch?' })); ok(calls.length === callsBefore, 'no extraction call for unrelated mail');
  nextLines = []; r = await inbox.processMessage(msg()); ok(r.status === 'no_lines', 'nothing readable -> no_lines');
  nextLines = () => { throw new Error('boom'); }; r = await inbox.processMessage(msg()); ok(r.status === 'error', 'a reading failure is recorded, not thrown');

  // 8. attachments: pdf fallback
  oid = mk(); nextLines = (o) => (o.pdf ? [L('Coors Light 24pk', 48), L('Bud Light 24pk', 24), L('PBR 24pk', 24)] : []);
  r = await inbox.processMessage(msg({ text: '', html: '<p>see attached</p>', attachments: [{ contentType: 'application/pdf', content: Buffer.from('%PDF-1.4') }] }));
  ok(r.status === 'confirmed', 'a PDF attachment is read when the body has no lines');
  ok(htmlToText('<table><tr><td>Coors</td><td>48</td></tr></table><script>x()</script>').includes('Coors') && !htmlToText('<script>x()</script>hi').includes('x()'), 'html to text works and drops scripts');

  // 9. watchdog
  oid = mk(); ledger.db.prepare("UPDATE orders SET placed_at = ? WHERE id = ?").run(Date.now() - 2 * 3600000, oid);
  texts.length = 0; let raised = await inbox.checkMissingConfirmations({ hours: 4 }); ok(raised.length === 0, 'watchdog waits until the order is old enough');
  ledger.db.prepare("UPDATE orders SET placed_at = ? WHERE id = ?").run(Date.now() - 5 * 3600000, oid);
  raised = await inbox.checkMissingConfirmations({ hours: 4 }); ok(raised.length === 1 && /no confirmation yet/.test(texts[0]) && /may not have gone through/.test(texts[0]), 'unconfirmed order -> one warning text');
  raised = await inbox.checkMissingConfirmations({ hours: 4 }); ok(raised.length === 0 && texts.length === 1, 'the same order is not warned about twice');
  nextLines = [L('Coors Light 24pk', 48), L('Bud Light 24pk', 24), L('PBR 24pk', 24)];
  r = await inbox.processMessage(msg()); ok(r.status === 'confirmed' && orders.listFollowups({ orderId: oid }).every((f) => f.status === 'dismissed'), 'a late confirmation clears the "no confirmation" follow-up');
  ok(inbox.countNeedingAttention() >= 1 && inbox.listEmails().length > 5, 'inbox lists emails and counts the ones needing attention');
  try { inbox.setSender('@gmail.com', vid); ok(false, 'shared mail domains refused'); } catch (e) { ok(true, 'a shared mail domain cannot be mapped to a vendor'); }
  console.log(fails ? `\n${fails} FAILED` : '\nall inbox checks passed'); process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
