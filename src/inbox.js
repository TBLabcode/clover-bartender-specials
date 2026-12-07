// The orders mailbox. Vendors (and DSDLink) send their order confirmations to one
// dedicated address; this reads them, works out which vendor and which order each
// belongs to, saves the confirmation, and checks it against what was ordered.
//
// Anything in an email is untrusted. It is only ever used to read quantities and a
// vendor name; it never triggers an action by itself. The only outgoing email is the
// follow-up to a rep, and that happens only after an owner replies YES.
//
// Settings (Render env): IMAP_HOST, IMAP_PORT (993), IMAP_USER, IMAP_PASS, IMAP_FOLDER (INBOX).
// processMessage() takes an already-parsed message so it can be tested without a mail server.

const fs = require('fs');
const path = require('path');
const { bestProductMatch } = require('./stock-routes');

const KEYWORDS = /(order|confirm|invoice|delivery|deliver|dsdlink|shipment|shipping|backorder|out of stock|pick ?up)/i;
const FREE_MAIL = /^@(gmail|yahoo|outlook|hotmail|icloud|aol|live|msn|proton)\./;

function htmlToText(html) {
  return String(html || '')
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/(p|div|tr|li|h\d|table)>|<br\s*\/?>/gi, '\n')
    .replace(/<\/t[dh]>/gi, '\t')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
}

function makeInbox(ledger, { orders, receipt, prepareImage = null, notifyOwners = null, venueName = '', baseUrl = '', dataDir = null } = {}) {
  const db = ledger.db;
  const now = () => Date.now();
  const rawDir = dataDir ? path.join(dataDir, 'inbox') : null;

  // ----- sender -> vendor -----
  const normSender = (s) => String(s || '').trim().toLowerCase();
  function vendorBySender(addr) {
    const a = normSender(addr);
    if (!a) return null;
    const dom = a.includes('@') ? a.slice(a.indexOf('@')) : '';
    const row = db.prepare('SELECT vendor_id FROM vendor_senders WHERE sender = ?').get(a) || (dom && db.prepare('SELECT vendor_id FROM vendor_senders WHERE sender = ?').get(dom));
    return row ? ledger.getVendor(row.vendor_id) : null;
  }
  function learnSender(addr, vendorId) {
    const a = normSender(addr);
    if (!a || !a.includes('@')) return;
    db.prepare('INSERT OR IGNORE INTO vendor_senders (sender, vendor_id) VALUES (?,?)').run(a, vendorId);
  }
  function setSender(sender, vendorId) {
    const a = normSender(sender);
    if (!/^[^@\s]*@[^@\s]+$/.test(a)) throw new Error('Enter an email address like rep@vendor.com, or a whole domain like @vendor.com.');
    if (FREE_MAIL.test(a) && a.startsWith('@')) throw new Error('That domain is shared by everyone. Use the full address instead.');
    db.prepare('INSERT OR REPLACE INTO vendor_senders (sender, vendor_id) VALUES (?,?)').run(a, vendorId);
  }
  const listSenders = () => db.prepare('SELECT s.sender, s.vendor_id, v.name AS vendor_name FROM vendor_senders s JOIN vendors v ON v.id = s.vendor_id ORDER BY v.name, s.sender').all();
  const removeSender = (sender) => db.prepare('DELETE FROM vendor_senders WHERE sender = ?').run(normSender(sender));

  function vendorByName(name) {
    if (!name) return null;
    const list = ledger.listVendors().map((v) => ({ id: v.id, name: v.name }));
    const lc = String(name).toLowerCase();
    const exact = list.find((v) => v.name.toLowerCase() === lc);
    if (exact) return ledger.getVendor(exact.id);
    const contains = list.filter((v) => lc.includes(v.name.toLowerCase()) || v.name.toLowerCase().includes(lc));
    if (contains.length === 1) return ledger.getVendor(contains[0].id);
    const m = bestProductMatch(name, list);
    return m ? ledger.getVendor(m.id) : null;
  }

  // ----- record keeping -----
  function record(msg, fields) {
    const existing = msg.messageId ? db.prepare('SELECT id FROM inbound_emails WHERE message_id = ?').get(msg.messageId) : null;
    const row = { from_addr: msg.from, subject: String(msg.subject || '').slice(0, 300), received_at: msg.date || now(), ...fields };
    if (existing) {
      db.prepare(`UPDATE inbound_emails SET vendor_id = ?, order_id = ?, status = ?, detail = ?, extracted = ? WHERE id = ?`)
        .run(row.vendor_id ?? null, row.order_id ?? null, row.status, row.detail ?? null, row.extracted ?? null, existing.id);
      return existing.id;
    }
    return db.prepare(`INSERT INTO inbound_emails (message_id, from_addr, subject, received_at, vendor_id, order_id, status, detail, extracted, raw_path) VALUES (?,?,?,?,?,?,?,?,?,?)`)
      .run(msg.messageId || null, row.from_addr, row.subject, row.received_at, row.vendor_id ?? null, row.order_id ?? null, row.status, row.detail ?? null, row.extracted ?? null, msg.rawPath || null).lastInsertRowid;
  }
  const getEmail = (id) => db.prepare(`SELECT e.*, v.name AS vendor_name FROM inbound_emails e LEFT JOIN vendors v ON v.id = e.vendor_id WHERE e.id = ?`).get(id);
  const listEmails = (limit = 60) => db.prepare(`SELECT e.id, e.from_addr, e.subject, e.received_at, e.status, e.detail, e.order_id, e.vendor_id, v.name AS vendor_name
    FROM inbound_emails e LEFT JOIN vendors v ON v.id = e.vendor_id ORDER BY e.id DESC LIMIT ?`).all(limit);
  const countNeedingAttention = () => db.prepare("SELECT COUNT(*) AS n FROM inbound_emails WHERE status IN ('needs_review','unmatched_vendor','no_order','error')").get().n;

  // ----- reading an email -----
  async function extract(msg) {
    // Body text first: most confirmations are plain emails with a table. Attachments are the fallback.
    const body = (msg.text && msg.text.trim().length > 40 ? msg.text : htmlToText(msg.html)).slice(0, 60000);
    if (body.length > 40) {
      const lines = await receipt.extractReceiptLines(null, null, { ledger: true, confirmation: true, text: body });
      if (lines.length) return lines;
    }
    for (const a of msg.attachments || []) {
      const type = String(a.contentType || '').toLowerCase();
      if (type === 'application/pdf') {
        const lines = await receipt.extractReceiptLines(null, null, { ledger: true, confirmation: true, pdf: a.content });
        if (lines.length) return lines;
      } else if (type.startsWith('image/') && prepareImage) {
        const { buffer, mimeType } = await prepareImage(a.content);
        const lines = await receipt.extractReceiptLines(buffer, mimeType, { ledger: true, confirmation: true });
        if (lines.length) return lines;
      }
    }
    return [];
  }

  function matchLines(lines, vendor, order) {
    const all = ledger.listProducts();
    const onOrder = order ? order.lines.map((l) => ({ id: l.product_id, name: l.name })) : [];
    const matched = []; const unmatched = [];
    for (const line of lines) {
      const units = Number(line.count);
      if (!Number.isFinite(units)) continue;
      const lookup = line.displayName || line.name;
      const byAlias = (vendor && (ledger.findByAlias(vendor.name, line.code) || ledger.findByAlias(vendor.name, line.name)))
        || (vendor && ledger.findByAlias(vendor.name, lookup));
      const known = byAlias || (onOrder.length ? bestProductMatch(lookup, onOrder) : null) || (!order ? bestProductMatch(lookup, all) : null);
      if (known) matched.push({ productId: known.id, units, rawName: line.name, code: line.code || '' });
      else unmatched.push(line);
    }
    return { matched, unmatched };
  }

  // The vendor's live order that this email most likely confirms.
  function pickOrder(vendor, matchedIds, nowMs = now()) {
    const cands = db.prepare(`SELECT o.id, (SELECT COUNT(*) FROM order_confirmations c WHERE c.order_id = o.id) AS confs FROM orders o
      WHERE o.vendor_id = ? AND o.status IN ('approved','placed') AND COALESCE(o.placed_at, o.approved_at, o.created_at) > ?
      ORDER BY o.id DESC`).all(vendor.id, nowMs - 14 * 86400000);
    if (!cands.length) return null;
    const score = (c) => {
      const o = orders.getOrder(c.id);
      const overlap = o.lines.filter((l) => matchedIds.has(l.product_id)).length;
      return { o, overlap, fresh: c.confs === 0 ? 1 : 0 };
    };
    return cands.map(score).sort((a, b) => b.overlap - a.overlap || b.fresh - a.fresh || b.o.id - a.o.id)[0].o;
  }

  const link = (p) => (baseUrl ? `${baseUrl}${p}` : '');
  async function tell(text) { if (notifyOwners) await Promise.resolve(notifyOwners(text)).catch((e) => console.error('[inbox] notify failed:', e.message)); }

  // Saves the confirmation and checks it; used by automatic matching and by the review page.
  async function applyConfirmation({ emailId = null, order, matched, number = null, user = 'orders mailbox', senderToLearn = null }) {
    orders.saveConfirmation(order.id, { number, lines: matched.map((m) => ({ productId: m.productId, units: m.units, rawName: m.rawName })), user });
    for (const m of matched) {
      if (m.code) ledger.rememberAlias({ productId: m.productId, vendorName: order.vendor_name, alias: m.code });
      if (m.rawName) ledger.rememberAlias({ productId: m.productId, vendorName: order.vendor_name, alias: m.rawName });
    }
    if (senderToLearn) learnSender(senderToLearn, order.vendor_id);
    const check = orders.verifyConfirmation(order.id);
    if (emailId) db.prepare("UPDATE inbound_emails SET status = 'confirmed', order_id = ?, vendor_id = ?, detail = ? WHERE id = ?")
      .run(order.id, order.vendor_id, check.ok ? 'Matches the order.' : `${check.missing.length} item${check.missing.length === 1 ? '' : 's'} missing or short.`, emailId);
    if (!check.ok && check.followup && !check.repeat) await tell(orders.followupOwnerText(check.followup, link(`/stock/orders/${order.id}`)));
    else if (!check.ok && check.repeat) await tell(`${order.vendor_name} sent an updated confirmation for order ${orders.codeOf(order.id)}; it is still missing ${check.missing.length} item${check.missing.length === 1 ? '' : 's'}. See ${link(`/stock/orders/${order.id}`) || 'the order page'}.`);
    return check;
  }

  // msg: { messageId, from, subject, date, text, html, attachments:[{contentType, content}], rawPath }
  async function processMessage(msg) {
    msg = { ...msg, from: normSender(msg.from) };
    if (msg.messageId) {
      const seen = db.prepare('SELECT id, status FROM inbound_emails WHERE message_id = ?').get(msg.messageId);
      if (seen && !msg.retry) return { duplicate: true, id: seen.id, status: seen.status };
    }
    const own = normSender(process.env.IMAP_USER);
    if (own && msg.from === own) return { id: record(msg, { status: 'ignored', detail: 'Sent from the mailbox itself.' }), status: 'ignored' };

    const bySender = vendorBySender(msg.from);
    const haystack = `${msg.subject || ''}\n${(msg.text || '').slice(0, 4000)}`;
    if (!bySender && !KEYWORDS.test(haystack)) {
      return { id: record(msg, { status: 'ignored', detail: 'Does not look like an order email.' }), status: 'ignored' };
    }

    let lines;
    try { lines = await extract(msg); }
    catch (err) {
      console.error('[inbox] could not read email:', err.message);
      return { id: record(msg, { vendor_id: bySender ? bySender.id : null, status: 'error', detail: `Could not read it: ${err.message}` }), status: 'error' };
    }
    const extractedJson = JSON.stringify(lines.slice(0, 80));
    if (!lines.length) {
      return { id: record(msg, { vendor_id: bySender ? bySender.id : null, status: 'no_lines', detail: 'No order lines were found in it.', extracted: extractedJson }), status: 'no_lines' };
    }

    // The vendor named in the email wins (DSDLink sends for several vendors from one address); the sender is the fallback.
    const named = vendorByName((lines.find((l) => l.vendor) || {}).vendor);
    const vendor = named || bySender;
    if (!vendor) {
      await tell(`${venueName ? `${venueName}: ` : ''}an email arrived in the orders mailbox (${msg.from}) but I couldn't tell which vendor it is from. Assign it here: ${link('/stock/inbox') || 'Stock app > Inbox'}`);
      return { id: record(msg, { status: 'unmatched_vendor', detail: 'Could not tell which vendor sent it.', extracted: extractedJson }), status: 'unmatched_vendor' };
    }

    const loose = matchLines(lines, vendor, null);
    const order = pickOrder(vendor, new Set(loose.matched.map((m) => m.productId)));
    if (!order) {
      await tell(`${venueName ? `${venueName}: ` : ''}${vendor.name} sent a confirmation, but there is no approved or placed order for them in the last 14 days. See ${link('/stock/inbox') || 'the Inbox'}.`);
      return { id: record(msg, { vendor_id: vendor.id, status: 'no_order', detail: 'No approved or placed order to match it to.', extracted: extractedJson }), status: 'no_order' };
    }

    const { matched, unmatched } = matchLines(lines, vendor, order);
    if (!matched.length || unmatched.length) {
      const id = record(msg, { vendor_id: vendor.id, order_id: order.id, status: 'needs_review', extracted: extractedJson,
        detail: unmatched.length ? `${unmatched.length} line${unmatched.length === 1 ? '' : 's'} could not be matched to a product.` : 'No lines matched the order.' });
      await tell(`${venueName ? `${venueName}: ` : ''}${vendor.name} confirmation for order ${orders.codeOf(order.id)} needs a quick look (${unmatched.length || lines.length} line${(unmatched.length || lines.length) === 1 ? '' : 's'} I couldn't match). ${link(`/stock/inbox/${id}`) || 'Stock app > Inbox'}`);
      return { id, status: 'needs_review', order };
    }

    const id = record(msg, { vendor_id: vendor.id, order_id: order.id, status: 'needs_review', extracted: extractedJson, detail: 'Saving…' });
    const number = (lines.find((l) => l.invoiceNumber) || {}).invoiceNumber || null;
    try {
      const check = await applyConfirmation({ emailId: id, order, matched, number, senderToLearn: bySender ? null : msg.from });
      return { id, status: 'confirmed', order, check };
    } catch (err) {
      db.prepare("UPDATE inbound_emails SET status = 'error', detail = ? WHERE id = ?").run(`Could not save: ${err.message}`, id);
      return { id, status: 'error', order };
    }
  }

  // Review page decisions: attach an email's lines to an order after a person fixes the matches.
  async function confirmReview(emailId, { orderId, rows, number = null, user }) {
    const e = getEmail(emailId);
    if (!e) throw new Error('Email not found.');
    const order = orders.getOrder(orderId);
    if (!order) throw new Error('Pick the order this confirms.');
    if (!['approved', 'placed'].includes(order.status)) throw new Error(`Order ${orders.codeOf(order.id)} is ${order.status}, so it cannot take a confirmation.`);
    const matched = rows.filter((r) => r.productId).map((r) => ({ productId: Number(r.productId), units: Number(r.units), rawName: r.rawName, code: r.code }));
    if (!matched.length) throw new Error('Match at least one line to a product.');
    const check = await applyConfirmation({ emailId, order, matched, number, user, senderToLearn: e.from_addr });
    return { order, check };
  }
  const ignoreEmail = (id, note = 'Ignored by a person.') => db.prepare("UPDATE inbound_emails SET status = 'ignored', detail = ? WHERE id = ?").run(note, id);
  function assignVendor(emailId, vendorId) {
    const e = getEmail(emailId);
    if (!e || !ledger.getVendor(vendorId)) throw new Error('Pick a vendor.');
    db.prepare("UPDATE inbound_emails SET vendor_id = ? WHERE id = ?").run(vendorId, emailId);
    setSender(e.from_addr, vendorId);
  }
  // Re-run an email that was not confirmed (after the vendor, order or products were fixed).
  async function retry(emailId) {
    const e = getEmail(emailId);
    if (!e) throw new Error('Email not found.');
    if (!e.raw_path || !fs.existsSync(e.raw_path)) throw new Error('The original email was not saved, so it cannot be re-read.');
    const { simpleParser } = require('mailparser');
    const parsed = await simpleParser(fs.readFileSync(e.raw_path));
    return processMessage({ ...fromParsed(parsed), rawPath: e.raw_path, retry: true });
  }

  function fromParsed(m) {
    return { messageId: m.messageId || null, from: (m.from && m.from.value && m.from.value[0] && m.from.value[0].address) || '', subject: m.subject || '',
      date: m.date ? m.date.getTime() : now(), text: m.text || '', html: typeof m.html === 'string' ? m.html : '', attachments: (m.attachments || []).map((a) => ({ contentType: a.contentType, content: a.content, filename: a.filename })) };
  }

  // ----- the mailbox (IMAP) -----
  const configured = () => !!(process.env.IMAP_HOST && process.env.IMAP_USER && process.env.IMAP_PASS);
  let polling = false; let lastPoll = null;
  const status = () => ({ configured: configured(), lastPoll, polling });

  // Reads unseen mail, processes each, then marks it read. Safe to call repeatedly.
  async function pollOnce({ max = 25 } = {}) {
    if (!configured()) return { ok: false, error: 'The orders mailbox is not set up (IMAP_HOST, IMAP_USER and IMAP_PASS).' };
    if (polling) return { ok: true, skipped: true };
    polling = true;
    const { ImapFlow } = require('imapflow'); const { simpleParser } = require('mailparser');
    const client = new ImapFlow({ host: process.env.IMAP_HOST, port: Number(process.env.IMAP_PORT) || 993, secure: process.env.IMAP_SECURE !== 'false',
      auth: { user: process.env.IMAP_USER, pass: process.env.IMAP_PASS }, logger: false });
    client.on('error', (e) => console.error('[inbox] imap error:', e.message));
    const results = [];
    try {
      await client.connect();
      const lock = await client.getMailboxLock(process.env.IMAP_FOLDER || 'INBOX');
      try {
        const uids = (await client.search({ seen: false }, { uid: true })) || [];
        for (const uid of uids.slice(0, max)) {
          try {
            const dl = await client.fetchOne(String(uid), { source: true }, { uid: true });
            const source = dl.source;
            const parsed = await simpleParser(source);
            const msg = fromParsed(parsed);
            if (rawDir) {
              fs.mkdirSync(rawDir, { recursive: true });
              msg.rawPath = path.join(rawDir, `${Date.now()}-${uid}.eml`);
              fs.writeFileSync(msg.rawPath, source);
            }
            const r = await processMessage(msg);
            results.push({ uid, status: r.status });
            if (r.duplicate && msg.rawPath) fs.unlink(msg.rawPath, () => {});
            await client.messageFlagsAdd(String(uid), ['\\Seen'], { uid: true });
          } catch (err) {
            console.error(`[inbox] message ${uid} failed:`, err.message);
            results.push({ uid, status: 'error', error: err.message });
          }
        }
      } finally { lock.release(); }
      await client.logout();
    } catch (err) {
      console.error('[inbox] poll failed:', err.message);
      try { await client.close(); } catch (e) { /* ignore */ }
      polling = false; lastPoll = { at: now(), error: err.message };
      return { ok: false, error: err.message };
    }
    polling = false; lastPoll = { at: now(), count: results.length };
    return { ok: true, results };
  }

  // Hourly: warn about placed orders that still have no confirmation.
  async function checkMissingConfirmations({ hours = Number(process.env.CONFIRM_WAIT_HOURS) || 4 } = {}) {
    const late = orders.awaitingConfirmation({ hours });
    const raised = [];
    for (const o of late) {
      const f = orders.raiseNoConfirmation(o.id);
      if (!f) continue;
      raised.push(f);
      await tell(orders.followupOwnerText(orders.getFollowup(f.id), link(`/stock/orders/${o.id}`)));
    }
    return raised;
  }

  return { processMessage, pollOnce, status, configured, checkMissingConfirmations, listEmails, getEmail, countNeedingAttention,
    confirmReview, ignoreEmail, assignVendor, retry, matchLines, setSender, listSenders, removeSender, htmlToText, fromParsed };
}

module.exports = { makeInbox, htmlToText };
