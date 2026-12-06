// Screens for the local inventory ledger (see src/ledger.js). Mounted only
// when INVENTORY_MODE=ledger. Stock/products/invoices need the "inventory"
// permission; counts and audits need "audit". Owners have both.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const multer = require('multer');

const DATA_DIR = path.join(__dirname, '..', 'data');
const INVOICE_DIR = path.join(DATA_DIR, 'invoices');

const CATEGORY_LABELS = { liquor: 'Liquor', beer: 'Beer (cans & bottles)', draft: 'Draft (kegs)', wine: 'Wine', cider: 'Cider', mixer: 'Mixers', other: 'Other' };
// Imperial pints (19.2 oz): half barrel 1984 oz -> 103, sixtel 661 oz -> 34, quarter 992 oz -> 51
const KEG_PINTS = { 'half barrel': 103, 'quarter barrel': 51, sixtel: 34, other: 103 };

const BEER_RX = /\b(pbr|pabst|michelob|ultra|miller|lite|high life|mgd|bud|budweiser|busch|coors|banquet|corona|modelo|pacifico|dos equis|heineken|stella|guinness|yuengling|natural|natty|blue moon|sam adams|yuengling|white claw|truly|seltzer|cider|ipa|lager|ale|stout|pilsner|beer|hard)\b/i;

// ---------- small helpers ----------

function esc(str) {
  return String(str == null ? '' : str).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
const money = (cents) => (cents == null ? '—' : `${cents < 0 ? '-' : ''}$${(Math.abs(cents) / 100).toFixed(2)}`);
const r1 = (n) => Math.round(n * 10) / 10;

function unitsText(servings, product) {
  const units = servings / product.servings_per_unit;
  const label = product.unit_label + (Math.abs(units - 1) < 0.05 ? '' : 's');
  return `${r1(units)} ${label}`;
}

// Minimal RFC-4180 CSV reader (quoted fields, doubled quotes, CRLF).
function parseCsv(text) {
  const rows = []; let row = []; let field = ''; let inQuotes = false;
  const src = String(text).replace(/^﻿/, '');
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (inQuotes) {
      if (c === '"' && src[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') inQuotes = false;
      else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some((f) => f !== '')) rows.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.some((f) => f !== '')) rows.push(row);
  return rows;
}

// Best first guess at how a menu item or invoice line is stocked and sold. The
// owner reviews and edits these, so a wrong guess is cheap; it just saves typing.
function guessProduct(name, hint = '', sizeMl = null, kegSize = null) {
  const n = String(name || '');
  const h = String(hint || '').toLowerCase();
  const oz = (n.match(/(\d+(?:\.\d+)?)\s*oz/i) || [])[1];
  if (kegSize || h.includes('draft') || /\bkeg\b/i.test(n)) {
    const pints = KEG_PINTS[kegSize || 'half barrel'] || 103;
    return { category: 'draft', unitLabel: 'keg', servingsPerUnit: pints, servingsPerSale: oz ? Number(oz) / 16 : 1 };
  }
  if (h.includes('wine')) return { category: 'wine', unitLabel: 'bottle', servingsPerUnit: 5, servingsPerSale: 1 };
  if (h.includes('bottled beer') || BEER_RX.test(n)) {
    return { category: /cider/i.test(n) ? 'cider' : 'beer', unitLabel: 'bottle', servingsPerUnit: 1, servingsPerSale: 1 };
  }
  if (h.includes('liquor') || sizeMl) {
    return { category: 'liquor', unitLabel: 'bottle', servingsPerUnit: sizeMl === 1000 ? 22 : sizeMl === 1750 ? 39 : 17, servingsPerSale: 1 };
  }
  return { category: 'other', unitLabel: 'unit', servingsPerUnit: 1, servingsPerSale: 1 };
}

function tokens(s) {
  return new Set(String(s || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter((t) => t.length > 1));
}
function bestProductMatch(name, products) {
  const want = tokens(name);
  if (!want.size) return null;
  let best = null; let bestScore = 0;
  for (const p of products) {
    const have = tokens(p.name);
    let overlap = 0;
    for (const t of want) if (have.has(t)) overlap++;
    const score = overlap / Math.max(want.size, have.size);
    if (score > bestScore) { best = p; bestScore = score; }
  }
  return bestScore >= 0.6 ? best : null;
}

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });

// ---------- mount ----------

function mount(app, deps) {
  const { ledger, requireManagerPermission, actorNavHtml, actorSubtitleHtml, receipt, prepareReceiptImage } = deps;
  const inv = requireManagerPermission('inventory');
  const aud = requireManagerPermission('audit');
  const can = (req, key) => req.actor.isOwner || !!(req.actor.permissions && req.actor.permissions[key]);

  function page(req, res, title, body, { status = 200, current = '' } = {}) {
    const link = (href, label, key, show = true) => (show
      ? `<a href="${href}" style="margin-right:12px;${current === key ? 'font-weight:700' : ''}">${label}</a>` : '');
    res.status(status).send(`<!DOCTYPE html>
<html><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${esc(title)}</title><link rel="stylesheet" href="/style.css" />
<style>
  .stock-nav{margin:6px 0 14px;line-height:2}
  table.stock{width:100%;border-collapse:collapse;font-size:15px}
  table.stock th,table.stock td{padding:6px 4px;border-bottom:1px solid rgba(128,128,128,.25);text-align:left;vertical-align:middle}
  table.stock td.num,table.stock th.num{text-align:right;white-space:nowrap}
  .neg{color:#ff6b6b} .pos{color:#4cd37b} .muted{opacity:.7}
  .row-form{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:6px 0}
  .row-form input,.row-form select{max-width:100%}
  input.qty{width:90px}
  details{margin:10px 0}
  @media (max-width:480px){.hide-sm{display:none}}
</style></head><body><div class="card" style="max-width:860px">
<h1>${esc(title)}</h1>
<p class="subtitle">${actorSubtitleHtml(req.actor, 'stock')}</p>
<div class="stock-nav">
  ${link('/stock', 'Stock', 'stock')}${link('/stock/products', 'Products', 'products')}${link('/stock/receive', 'Receive invoice', 'receive')}${link('/stock/sales', 'Sales import', 'sales')}${link('/stock/invoices', 'Invoices', 'invoices')}${link('/stock/count', 'Count / Audit', 'count', can(req, 'audit'))}
</div>
${body}
${actorNavHtml(req.actor)}
</div></body></html>`);
  }
  const banner = (req) => (req.query.error ? `<div class="error-banner">${esc(req.query.error)}</div>` : '')
    + (req.query.ok ? `<p class="pos">${esc(req.query.ok)}</p>` : '');
  const bounce = (res, to, key, msg) => res.redirect(`${to}${to.includes('?') ? '&' : '?'}${key}=${encodeURIComponent(msg)}`);

  // ----- Stock on hand -----
  app.get('/stock', inv, (req, res) => {
    const products = ledger.listProducts();
    const noOpening = !ledger.hasOpeningBalance();
    const byCat = {};
    for (const p of products) (byCat[p.category] = byCat[p.category] || []).push(p);
    let totalCents = 0;
    const sections = Object.keys(CATEGORY_LABELS).filter((c) => byCat[c]).map((c) => {
      const rows = byCat[c].map((p) => {
        const unitCost = p.cost_cents_per_unit != null ? p.cost_cents_per_unit / p.servings_per_unit : null;
        const value = unitCost != null ? Math.round(p.stock_servings * unitCost) : null;
        if (value != null && value > 0) totalCents += value;
        const low = p.par_servings != null && p.stock_servings < p.par_servings * 0.5;
        return `<tr><td>${esc(p.name)}</td>
          <td class="num ${p.stock_servings < 0 ? 'neg' : ''}">${esc(unitsText(p.stock_servings, p))}</td>
          <td class="num muted hide-sm">${r1(p.stock_servings)}</td>
          <td class="num muted">${p.par_servings != null ? r1(p.par_servings / p.servings_per_unit) : '—'}${low ? ' <span class="neg">low</span>' : ''}</td>
          <td class="num">${money(value)}</td></tr>`;
      }).join('');
      return `<h3>${CATEGORY_LABELS[c]}</h3><table class="stock"><tr><th>Product</th><th class="num">On hand</th><th class="num hide-sm">Servings</th><th class="num">Par</th><th class="num">Value</th></tr>${rows}</table>`;
    }).join('');
    page(req, res, 'Stock on hand', `
      ${banner(req)}
      ${noOpening ? `<div class="error-banner">No starting count yet. ${can(req, 'audit') ? '<a href="/stock/count">Start the opening count</a>' : 'An owner needs to run the opening count.'} so stock levels mean something.</div>` : ''}
      ${products.length ? `<p class="subtitle">${products.length} products · stock value at cost ${money(totalCents)}</p>` : '<p class="subtitle">No products yet. <a href="/stock/products">Add or import products</a> first.</p>'}
      ${sections}`, { current: 'stock' });
  });

  // ----- Products -----
  const productForm = (p = {}, action = '/stock/products/add', button = 'Add product') => `
    <form method="POST" action="${action}">
      <div class="row-form"><input name="name" placeholder="Name (e.g. Tito's 1L)" value="${esc(p.name || '')}" required style="flex:1;min-width:200px" />
      <select name="category">${Object.entries(CATEGORY_LABELS).map(([k, v]) => `<option value="${k}" ${p.category === k ? 'selected' : ''}>${v}</option>`).join('')}</select></div>
      <div class="row-form">
        <label>Unit <input name="unitLabel" value="${esc(p.unit_label || 'bottle')}" size="8" /></label>
        <label>Servings per unit <input name="servingsPerUnit" type="number" step="0.01" min="0.01" value="${p.servings_per_unit ?? 17}" class="qty" /></label>
        <label>Units per case <input name="unitsPerCase" type="number" min="1" value="${p.units_per_case ?? ''}" class="qty" /></label>
      </div>
      <div class="row-form">
        <label>Cost per unit $ <input name="cost" type="number" step="0.01" min="0" value="${p.cost_cents_per_unit != null ? (p.cost_cents_per_unit / 100).toFixed(2) : ''}" class="qty" /></label>
        <label>Weekly par (units) <input name="par" type="number" step="0.1" min="0" value="${p.par_servings != null ? r1(p.par_servings / p.servings_per_unit) : ''}" class="qty" /></label>
      </div>
      <button type="submit">${button}</button>
    </form>`;

  function readProductFields(b) {
    const spu = Number(b.servingsPerUnit);
    return {
      name: String(b.name || '').trim(), category: b.category, unitLabel: String(b.unitLabel || '').trim() || undefined,
      servingsPerUnit: spu, unitsPerCase: b.unitsPerCase ? parseInt(b.unitsPerCase, 10) : null,
      costCentsPerUnit: b.cost !== '' && b.cost != null ? Math.round(parseFloat(b.cost) * 100) : null,
      parServings: b.par !== '' && b.par != null ? Number(b.par) * spu : null,
    };
  }

  app.get('/stock/products', inv, (req, res) => {
    const all = ledger.listProducts({ includeArchived: true });
    const active = all.filter((p) => !p.archived_at);
    const archived = all.filter((p) => p.archived_at);
    const rows = active.map((p) => `<tr><td><a href="/stock/products/${p.id}">${esc(p.name)}</a></td><td class="muted">${esc(CATEGORY_LABELS[p.category])}</td>
      <td class="num">${p.servings_per_unit} / ${esc(p.unit_label)}</td><td class="num">${money(p.cost_cents_per_unit)}</td></tr>`).join('');
    page(req, res, 'Products', `
      ${banner(req)}
      <details><summary><strong>Import from a Toast Items.csv</strong></summary>
        <p class="subtitle">Upload the <em>Items.csv</em> from a Toast Product Mix export. Each menu item becomes a product with a best-guess size, linked to its Toast item. Names already here are skipped, so it is safe to re-run.</p>
        <form method="POST" action="/stock/products/import" enctype="multipart/form-data">
          <input type="file" name="csv" accept=".csv,text/csv" required />
          <div class="row-form"><label>Skip items that sold fewer than <input name="minQty" type="number" min="0" value="1" class="qty" /> in the report</label></div>
          <button type="submit">Import</button>
        </form></details>
      <details><summary><strong>Add a product</strong></summary>${productForm()}</details>
      <table class="stock"><tr><th>Product (${active.length})</th><th>Type</th><th class="num">Servings / unit</th><th class="num">Cost</th></tr>${rows}</table>
      ${archived.length ? `<details><summary>Archived (${archived.length})</summary>${archived.map((p) => `
        <form method="POST" action="/stock/products/${p.id}/unarchive" class="row-form"><span>${esc(p.name)}</span><button type="submit" class="secondary-btn">Restore</button></form>`).join('')}</details>` : ''}`,
    { current: 'products' });
  });

  app.post('/stock/products/add', inv, (req, res) => {
    try { ledger.addProduct(readProductFields(req.body)); bounce(res, '/stock/products', 'ok', `Added ${req.body.name}.`); }
    catch (err) { bounce(res, '/stock/products', 'error', err.message); }
  });

  app.post('/stock/products/import', inv, upload.single('csv'), (req, res) => {
    if (!req.file) return bounce(res, '/stock/products', 'error', 'Choose the Items.csv file first.');
    const rows = parseCsv(req.file.buffer.toString('utf8'));
    const head = rows.shift() || [];
    const col = (name) => head.findIndex((h) => h.trim().toLowerCase() === name);
    const iName = col('item'); const iCat = col('sales category'); const iQty = col('qty sold');
    if (iName < 0) return bounce(res, '/stock/products', 'error', 'That does not look like a Toast Items.csv (no "Item" column).');
    const minQty = Number(req.body.minQty) || 0;
    const existing = new Set(ledger.listProducts({ includeArchived: true }).map((p) => p.name.toLowerCase()));
    const mapped = new Set(ledger.listPosItems().map((m) => m.toast_item_name.toLowerCase()));
    const toAdd = []; let skippedLow = 0; let skippedKnown = 0; let doubles = 0;
    const allNames = new Set(rows.map((r) => (r[iName] || '').trim().toLowerCase()).filter(Boolean));
    const doubleOf = (name) => { // "DBL Jameson" is two servings of "Jameson", not its own bottle
      const m = name.match(/^dbl\.?\s+(.+)$/i);
      return m && (allNames.has(m[1].toLowerCase()) || existing.has(m[1].toLowerCase()) || mapped.has(m[1].toLowerCase())) ? m[1] : null;
    };
    const doubleLinks = [];
    for (const r of rows) {
      const name = (r[iName] || '').trim();
      if (!name) continue;
      if (Number(r[iQty] || 0) < minQty) { skippedLow++; continue; }
      if (existing.has(name.toLowerCase()) || mapped.has(name.toLowerCase())) { skippedKnown++; continue; }
      const base = doubleOf(name);
      if (base) { doubleLinks.push({ name, base }); continue; }
      const g = guessProduct(name, iCat >= 0 ? r[iCat] : '');
      toAdd.push({ name, category: g.category, unitLabel: g.unitLabel, servingsPerUnit: g.servingsPerUnit, toastItemName: name, servingsPerSale: g.servingsPerSale });
    }
    const result = ledger.importProducts(toAdd);
    const productByName = new Map(ledger.listProducts({ includeArchived: true }).map((p) => [p.name.toLowerCase(), p]));
    const posByName = new Map(ledger.listPosItems().map((m) => [m.toast_item_name.toLowerCase(), m]));
    for (const d of doubleLinks) {
      const target = productByName.get(d.base.toLowerCase()) || (posByName.get(d.base.toLowerCase()) && { id: posByName.get(d.base.toLowerCase()).product_id });
      if (target) { ledger.mapPosItem(d.name, target.id, 2); doubles++; }
    }
    bounce(res, '/stock/products', 'ok',
      `Imported ${result.added.length} products${doubles ? ` and linked ${doubles} doubles (DBL) to their single` : ''}. Skipped ${skippedLow} that sold under ${minQty} and ${skippedKnown} already here` +
      `${result.skipped.length ? `, ${result.skipped.length} failed` : ''}. Check the sizes: liquor assumes 17 servings per 750ml bottle, kegs assume 19.2 oz imperial pints (half barrel 103, sixtel 34).`);
  });

  app.get('/stock/products/:id', inv, (req, res) => {
    const p = ledger.getProduct(Number(req.params.id));
    if (!p) return bounce(res, '/stock/products', 'error', 'Product not found.');
    const pos = ledger.listPosItems().filter((m) => m.product_id === p.id);
    page(req, res, p.name, `
      ${banner(req)}
      <p class="subtitle">On hand: ${esc(unitsText(ledger.stockOf(p.id), p))}</p>
      ${productForm(p, `/stock/products/${p.id}`, 'Save changes')}
      <h3>Toast items that use this product</h3>
      ${pos.length ? pos.map((m) => `<form method="POST" action="/stock/pos/${m.id}/delete" class="row-form"><span>${esc(m.toast_item_name)} <span class="muted">· ${m.servings_per_sale} serving${m.servings_per_sale === 1 ? '' : 's'} per sale</span></span><button type="submit" class="secondary-btn">Unlink</button></form>`).join('') : '<p class="subtitle">None linked yet, so sales will not reduce this product.</p>'}
      <form method="POST" action="/stock/products/${p.id}/pos" class="row-form">
        <input name="toastItemName" placeholder="Toast item name, exactly as sold" required />
        <label>Servings per sale <input name="servingsPerSale" type="number" step="0.01" min="0.01" value="1" class="qty" /></label>
        <button type="submit">Link item</button>
      </form>
      <form method="POST" action="/stock/products/${p.id}/archive" onsubmit="return confirm('Archive ${esc(p.name).replace(/'/g, '')}? It drops out of counts and orders.')"><button type="submit" class="danger">Archive product</button></form>`,
    { current: 'products' });
  });

  app.post('/stock/products/:id', inv, (req, res) => {
    const id = Number(req.params.id);
    try {
      const f = readProductFields(req.body);
      if (!(f.servingsPerUnit > 0)) throw new Error('Servings per unit must be greater than zero.');
      ledger.updateProduct(id, { name: f.name, category: f.category, unitLabel: f.unitLabel, servingsPerUnit: f.servingsPerUnit, unitsPerCase: f.unitsPerCase, costCentsPerUnit: f.costCentsPerUnit, parServings: f.parServings });
      bounce(res, `/stock/products/${id}`, 'ok', 'Saved.');
    } catch (err) { bounce(res, `/stock/products/${id}`, 'error', /UNIQUE/.test(err.message) ? 'Another product already has that name.' : err.message); }
  });
  app.post('/stock/products/:id/archive', inv, (req, res) => { ledger.archiveProduct(Number(req.params.id)); bounce(res, '/stock/products', 'ok', 'Archived.'); });
  app.post('/stock/products/:id/unarchive', inv, (req, res) => { ledger.unarchiveProduct(Number(req.params.id)); bounce(res, '/stock/products', 'ok', 'Restored.'); });
  app.post('/stock/products/:id/pos', inv, (req, res) => {
    const id = Number(req.params.id);
    try { ledger.mapPosItem(req.body.toastItemName, id, Number(req.body.servingsPerSale)); bounce(res, `/stock/products/${id}`, 'ok', 'Linked.'); }
    catch (err) { bounce(res, `/stock/products/${id}`, 'error', err.message); }
  });
  app.post('/stock/pos/:id/delete', inv, (req, res) => {
    const row = ledger.listPosItems().find((m) => m.id === Number(req.params.id));
    ledger.unmapPosItem(Number(req.params.id));
    bounce(res, row ? `/stock/products/${row.product_id}` : '/stock/products', 'ok', 'Unlinked.');
  });

  // ----- Receive an invoice -----
  app.get('/stock/receive', inv, (req, res) => {
    const vendors = ledger.listVendors();
    page(req, res, 'Receive an invoice', `
      ${banner(req)}
      <p class="subtitle">Take a clear photo of the whole invoice. You will review every line before anything is added.</p>
      <form method="POST" action="/stock/receive" enctype="multipart/form-data">
        <input type="file" name="receipt" accept="image/*" required />
        ${vendors.length ? `<div class="row-form"><label>Vendor (optional) <select name="vendor"><option value="">Read it from the invoice</option>${vendors.map((v) => `<option>${esc(v.name)}</option>`).join('')}</select></label></div>` : ''}
        <button type="submit">Read invoice</button>
      </form>`, { current: 'receive' });
  });

  app.post('/stock/receive', inv, upload.single('receipt'), async (req, res) => {
    if (!req.file) return bounce(res, '/stock/receive', 'error', 'Please attach a photo of the invoice.');
    try {
      const { buffer, mimeType } = await prepareReceiptImage(req.file.buffer);
      const lines = await receipt.extractReceiptLines(buffer, mimeType, { ledger: true });
      fs.mkdirSync(INVOICE_DIR, { recursive: true });
      const token = crypto.randomBytes(8).toString('hex');
      fs.writeFileSync(path.join(INVOICE_DIR, `${token}.jpg`), buffer);

      const first = lines[0] || {};
      const vendor = req.body.vendor || first.vendor || '';
      const products = ledger.listProducts();
      const options = (selectedId) => `<option value="">— skip this line —</option><option value="new" ${selectedId === 'new' ? 'selected' : ''}>+ New product</option>`
        + products.map((p) => `<option value="${p.id}" ${String(selectedId) === String(p.id) ? 'selected' : ''}>${esc(p.name)}</option>`).join('');

      const rowsHtml = lines.map((line, i) => {
        const lookup = line.displayName || line.name;
        const known = ledger.findByAlias(vendor, line.code) || ledger.findByAlias(vendor, line.name) || bestProductMatch(lookup, products);
        const g = guessProduct(lookup, '', line.sizeMl, line.kegSize);
        const unitCost = line.lineTotal != null && line.count > 0 ? (line.lineTotal / line.count).toFixed(2) : '';
        return `<div class="item-row" style="border-top:1px solid rgba(128,128,128,.3);padding:10px 0">
          <div class="muted">${esc(line.name)}${line.code ? ` · code ${esc(line.code)}` : ''}${line.caseCount ? ` · ${line.caseCount} case × ${line.unitsPerCase}` : ''}</div>
          <input type="hidden" name="rawName" value="${esc(line.name)}" /><input type="hidden" name="code" value="${esc(line.code || '')}" />
          <div class="row-form"><select name="productId" class="pick">${options(known ? known.id : 'new')}</select>
            <label>Received <input name="units" type="number" step="0.01" min="0" value="${line.count}" class="qty" /> ${esc(known ? known.unit_label : g.unitLabel)}s</label>
            <label>Cost each $ <input name="unitCost" type="number" step="0.01" min="0" value="${unitCost}" class="qty" /></label></div>
          <div class="row-form newprod" style="display:${known ? 'none' : 'flex'}">
            <input name="newName" value="${esc(lookup)}" placeholder="New product name" style="flex:1;min-width:180px" />
            <select name="newCategory">${Object.entries(CATEGORY_LABELS).map(([k, v]) => `<option value="${k}" ${g.category === k ? 'selected' : ''}>${v}</option>`).join('')}</select>
            <label>Servings per unit <input name="newServings" type="number" step="0.01" min="0.01" value="${g.servingsPerUnit}" class="qty" /></label>
            <input type="hidden" name="newUnit" value="${esc(g.unitLabel)}" />
          </div></div>`;
      }).join('');

      page(req, res, 'Review invoice', `
        <p class="subtitle">Check every line. Matches come from this vendor's earlier invoices where possible.</p>
        <form method="POST" action="/stock/receive/confirm" id="rf">
          <input type="hidden" name="token" value="${token}" />
          <div class="row-form"><label>Vendor <input name="vendor" value="${esc(vendor)}" required /></label>
            <label>Invoice # <input name="invoiceNumber" value="${esc(first.invoiceNumber || '')}" /></label>
            <label>Date <input name="invoiceDate" type="date" value="${esc(first.invoiceDate || '')}" /></label></div>
          ${rowsHtml || '<p class="error-banner">No product lines were found on that photo.</p>'}
          <button type="submit">Add to stock</button>
        </form>
        <script>
          document.querySelectorAll('.item-row').forEach(function (row) {
            var sel = row.querySelector('.pick'), np = row.querySelector('.newprod');
            sel.addEventListener('change', function () { np.style.display = sel.value === 'new' ? 'flex' : 'none'; });
          });
        </script>`, { current: 'receive' });
    } catch (err) {
      console.error('Invoice read failed:', err.message);
      bounce(res, '/stock/receive', 'error', `Could not read that invoice: ${err.message}`);
    }
  });

  app.post('/stock/receive/confirm', inv, (req, res) => {
    const b = req.body;
    const arr = (k) => [].concat(b[k] || []);
    const token = String(b.token || '');
    if (!/^[a-f0-9]{16}$/.test(token)) return bounce(res, '/stock/receive', 'error', 'That review expired. Upload the invoice again.');
    const ids = arr('productId'); const units = arr('units'); const costs = arr('unitCost');
    const newName = arr('newName'); const newCat = arr('newCategory'); const newServ = arr('newServings'); const newUnit = arr('newUnit');
    const rawName = arr('rawName'); const codes = arr('code');
    const vendor = String(b.vendor || '').trim();
    if (!vendor) return bounce(res, '/stock/receive', 'error', 'Enter the vendor name.');
    try {
      const lines = []; const aliasJobs = [];
      for (let i = 0; i < ids.length; i++) {
        if (!ids[i]) continue; // skipped line
        const count = Number(units[i]);
        const line = { units: count, unitCostCents: costs[i] !== '' ? Math.round(parseFloat(costs[i]) * 100) : undefined };
        if (ids[i] === 'new') {
          const g = guessProduct(newName[i], '', null, null);
          line.newProduct = { name: newName[i], category: newCat[i], unitLabel: newUnit[i] || g.unitLabel, servingsPerUnit: Number(newServ[i]) };
        } else line.productId = Number(ids[i]);
        lines.push(line);
        aliasJobs.push({ line, alias: codes[i] }); aliasJobs.push({ line, alias: rawName[i] });
      }
      if (!lines.length) throw new Error('Every line was skipped, nothing to add.');
      ledger.ensureVendor(vendor);
      const out = ledger.receiveInvoice({
        vendorName: vendor, invoiceNumber: b.invoiceNumber || null, invoiceDate: b.invoiceDate || null,
        imagePath: `invoices/${token}.jpg`, lines, user: req.actor.name,
      });
      for (const a of aliasJobs) ledger.rememberAlias({ productId: a.line.productId, vendorName: vendor, alias: a.alias });
      const created = out.summary.filter((x) => x.created).length;
      const summary = out.summary.map((s) => `${esc(s.name)}: +${s.units} (now ${r1(s.stock)} servings)`).join('<br>');
      page(req, res, 'Added to stock', `<p class="pos">Invoice recorded${created ? `, ${created} new product${created === 1 ? '' : 's'} created` : ''}.</p><p>${summary}</p>
        <p><a href="/stock">See stock</a> · <a href="/stock/receive">Receive another</a></p>`, { current: 'receive' });
    } catch (err) {
      bounce(res, '/stock/receive', 'error', err.message);
    }
  });

  app.get('/stock/invoices', inv, (req, res) => {
    const rows = ledger.listInvoices().map((i) => `<tr><td>${esc(i.invoice_date || new Date(i.created_at).toISOString().slice(0, 10))}</td>
      <td>${esc(i.vendor_name || '')}</td><td>${esc(i.invoice_number || '')}</td><td class="muted">${esc(i.created_by || '')}</td>
      <td>${i.image_path ? `<a href="/stock/invoices/${i.id}/image" target="_blank">photo</a>` : ''}</td></tr>`).join('');
    page(req, res, 'Invoices', rows ? `<table class="stock"><tr><th>Date</th><th>Vendor</th><th>#</th><th>Entered by</th><th></th></tr>${rows}</table>` : '<p class="subtitle">No invoices yet.</p>', { current: 'invoices' });
  });
  app.get('/stock/invoices/:id/image', inv, (req, res) => {
    const i = ledger.getInvoice(Number(req.params.id));
    if (!i || !i.image_path || !/^invoices\/[a-f0-9]{16}\.jpg$/.test(i.image_path)) return res.status(404).send('No photo.');
    res.sendFile(path.join(DATA_DIR, i.image_path));
  });

  // ----- Sales import (Toast Product Mix) -----
  function salesPage(req, res) {
    const imports = ledger.listSalesImports();
    const pending = ledger.pendingSales();
    const last = ledger.lastFinalizedCount();
    const products = ledger.listProducts();
    const productOptions = products.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('');
    const today = new Date().toISOString().slice(0, 10);
    const pendingHtml = pending.length ? `
      <h3>Not linked to a product yet (${pending.length})</h3>
      <p class="subtitle">These sold, but no stock was taken off for them. Link each to the product it pours from, add it as a new product, or ignore it if it never uses stock (food, retail, soda).</p>
      ${pending.map((p) => {
        const g = guessProduct(p.name);
        return `<div style="border-top:1px solid rgba(128,128,128,.25);padding:8px 0">
        <strong>${esc(p.name)}</strong> <span class="muted">· ${p.qty} sold</span>
        <form method="POST" action="/stock/sales/link" class="row-form">
          <input type="hidden" name="name" value="${esc(p.name)}" />
          <select name="productId" required><option value="">Pours from…</option>${productOptions}</select>
          <label>Servings per sale <input name="servingsPerSale" type="number" step="0.01" min="0.01" value="1" class="qty" /></label>
          <button type="submit">Link</button>
        </form>
        <form method="POST" action="/stock/sales/create" class="row-form" style="display:inline">
          <input type="hidden" name="name" value="${esc(p.name)}" />
          <button type="submit" class="secondary-btn">Add as new ${esc(g.category)} product</button>
        </form>
        <form method="POST" action="/stock/sales/ignore" class="row-form" style="display:inline">
          <input type="hidden" name="name" value="${esc(p.name)}" />
          <button type="submit" class="secondary-btn">Ignore</button>
        </form></div>`;
      }).join('')}` : '';
    const rows = imports.map((i) => `<tr${i.voided_at ? ' style="opacity:.5;text-decoration:line-through"' : ''}>
      <td>${esc(i.range_start)} to ${esc(i.range_end)}</td><td class="num">${Math.round(i.units)}</td><td class="num hide-sm">${i.matched}${i.pending ? ` + ${i.pending} waiting` : ''}</td>
      <td class="muted hide-sm">${esc(i.imported_by || '')}</td>
      <td>${i.voided_at ? 'undone' : `<form method="POST" action="/stock/sales/${i.id}/undo" onsubmit="return confirm('Undo this import? Stock goes back up by what it took off.')" style="margin:0"><button type="submit" class="secondary-btn">Undo</button></form>`}</td></tr>`).join('');
    page(req, res, 'Sales import', `
      ${banner(req)}
      <p class="subtitle">Upload the <em>Items.csv</em> from a Toast Product Mix report. Each item sold takes stock off its linked product. Run it once a week for the days since the last import.</p>
      ${last ? `<p class="subtitle">Last count finalized ${esc(new Date(last.finalized_at).toISOString().slice(0, 10))}. Sales dates must start after that day.</p>`
        : '<p class="subtitle">No count yet. Do the starting count first so sales have something to come off of.</p>'}
      <form method="POST" action="/stock/sales/import" enctype="multipart/form-data">
        <div class="row-form"><input type="file" name="csv" accept=".csv,text/csv" required /></div>
        <div class="row-form"><label>First day <input type="date" name="rangeStart" required max="${today}" /></label>
          <label>Last day <input type="date" name="rangeEnd" required max="${today}" /></label></div>
        <div class="row-form"><label><input type="checkbox" name="allowBeforeCount" value="1" /> Include days the last count already covers</label></div>
        <button type="submit">Import sales</button>
      </form>
      ${pendingHtml}
      <h3>Imports</h3>
      ${rows ? `<table class="stock"><tr><th>Days covered</th><th class="num">Units</th><th class="num hide-sm">Linked</th><th class="hide-sm">By</th><th></th></tr>${rows}</table>` : '<p class="subtitle">None yet.</p>'}`,
    { current: 'sales' });
  }
  app.get('/stock/sales', inv, salesPage);

  app.post('/stock/sales/import', inv, upload.single('csv'), (req, res) => {
    if (!req.file) return bounce(res, '/stock/sales', 'error', 'Choose the Items.csv file first.');
    const rows = parseCsv(req.file.buffer.toString('utf8'));
    const head = rows.shift() || [];
    const col = (name) => head.findIndex((h) => h.trim().toLowerCase() === name);
    const iName = col('item'); const iQty = col('qty sold');
    if (iName < 0 || iQty < 0) return bounce(res, '/stock/sales', 'error', 'That does not look like a Toast Items.csv (it needs "Item" and "Qty sold" columns).');
    try {
      const result = ledger.importSales({
        rows: rows.map((r) => ({ name: r[iName], qty: Number(r[iQty]) })),
        rangeStart: req.body.rangeStart, rangeEnd: req.body.rangeEnd,
        fileHash: crypto.createHash('sha256').update(req.file.buffer).digest('hex'),
        user: req.actor.name, allowBeforeCount: req.body.allowBeforeCount === '1',
      });
      const waiting = result.unmatched.length;
      bounce(res, '/stock/sales', 'ok', `Imported ${result.matched} items${result.ignored ? `, ${result.ignored} ignored` : ''}.${waiting ? ` ${waiting} item${waiting === 1 ? '' : 's'} still need a product link (below).` : ' Everything was linked.'}`);
    } catch (err) { bounce(res, '/stock/sales', 'error', err.message); }
  });

  app.post('/stock/sales/link', inv, (req, res) => {
    try {
      const productId = Number(req.body.productId);
      if (!ledger.getProduct(productId)) throw new Error('Pick the product it pours from.');
      ledger.mapPosItem(req.body.name, productId, Number(req.body.servingsPerSale) || 1);
      const n = ledger.applyPendingSales({ user: req.actor.name });
      bounce(res, '/stock/sales', 'ok', `Linked ${req.body.name}. Took stock off for ${n} waiting item${n === 1 ? '' : 's'}.`);
    } catch (err) { bounce(res, '/stock/sales', 'error', err.message); }
  });
  app.post('/stock/sales/create', inv, (req, res) => {
    try {
      const name = String(req.body.name || '').trim();
      const g = guessProduct(name);
      const id = ledger.addProduct({ name, category: g.category, unitLabel: g.unitLabel, servingsPerUnit: g.servingsPerUnit });
      ledger.mapPosItem(name, id, g.servingsPerSale);
      ledger.applyPendingSales({ user: req.actor.name });
      bounce(res, '/stock/sales', 'ok', `Added ${name} as a new product (stock starts at zero, so count it at the next audit and check its size).`);
    } catch (err) { bounce(res, '/stock/sales', 'error', err.message); }
  });
  app.post('/stock/sales/ignore', inv, (req, res) => {
    try { ledger.ignorePosItem(req.body.name); ledger.applyPendingSales({ user: req.actor.name }); bounce(res, '/stock/sales', 'ok', `Ignoring ${req.body.name} from now on.`); }
    catch (err) { bounce(res, '/stock/sales', 'error', err.message); }
  });
  app.post('/stock/sales/:id/undo', inv, (req, res) => {
    try { const n = ledger.undoSalesImport(Number(req.params.id), { user: req.actor.name }); bounce(res, '/stock/sales', 'ok', `Undone. Put back ${n} stock adjustments.`); }
    catch (err) { bounce(res, '/stock/sales', 'error', err.message); }
  });

  // ----- Counts and audits -----
  app.get('/stock/count', aud, (req, res) => {
    const open = ledger.openCount();
    const hasOpening = ledger.hasOpeningBalance();
    const history = ledger.listCounts().filter((c) => c.status !== 'open').map((c) => `<tr><td>#${c.id}</td><td>${c.kind === 'opening' ? 'Starting count' : 'Audit'}</td><td class="muted">${esc(c.status)}</td>
      <td class="muted">${new Date(c.started_at).toLocaleDateString('en-US')}</td><td class="muted">${esc(c.finalized_by || c.started_by || '')}</td></tr>`).join('');
    page(req, res, 'Count / Audit', `
      ${banner(req)}
      ${open ? `<p>A ${open.kind === 'opening' ? 'starting count' : 'audit'} is in progress. <a href="/stock/count/${open.id}">Continue counting</a></p>
        <form method="POST" action="/stock/count/${open.id}/cancel" onsubmit="return confirm('Cancel this count? Entered numbers are lost.')"><button type="submit" class="danger">Cancel it</button></form>`
        : `<p class="subtitle">${hasOpening ? 'An audit counts what is on the shelf and shows how it differs from the app. Counts are blind: the expected number stays hidden until you review.' : 'Start with the opening count. It sets the stock level the app counts down from.'}</p>
        <form method="POST" action="/stock/count/start">
          ${hasOpening ? '<input type="hidden" name="kind" value="audit" /><button type="submit">Start an audit</button>' : '<input type="hidden" name="kind" value="opening" /><button type="submit">Start the opening count</button>'}
        </form>
        ${hasOpening ? '<p class="subtitle muted">Need to redo the starting numbers? Run an audit and apply the differences.</p>' : ''}`}
      ${history ? `<h3>History</h3><table class="stock">${history}</table>` : ''}`, { current: 'count' });
  });

  app.post('/stock/count/start', aud, (req, res) => {
    try {
      const kind = req.body.kind === 'opening' && !ledger.hasOpeningBalance() ? 'opening' : 'audit';
      if (!ledger.listProducts().length) throw new Error('Add products first.');
      const id = ledger.startCount({ kind, user: req.actor.name });
      res.redirect(`/stock/count/${id}`);
    } catch (err) { bounce(res, '/stock/count', 'error', err.message); }
  });

  app.get('/stock/count/:id', aud, (req, res) => {
    const count = ledger.getCount(Number(req.params.id));
    if (!count) return bounce(res, '/stock/count', 'error', 'Count not found.');
    if (count.status !== 'open') return res.redirect(`/stock/count/${count.id}/review`);
    const entered = new Map(count.lines.map((l) => [l.product_id, l.counted_servings / l.servings_per_unit]));
    const byCat = {};
    for (const p of ledger.listProducts()) (byCat[p.category] = byCat[p.category] || []).push(p);
    const sections = Object.keys(CATEGORY_LABELS).filter((c) => byCat[c]).map((c) => `<h3>${CATEGORY_LABELS[c]}</h3><table class="stock">${byCat[c].map((p) => `
      <tr><td>${esc(p.name)}</td><td class="num"><input type="hidden" name="pid" value="${p.id}" />
      <input class="qty" name="qty" type="number" inputmode="decimal" step="0.1" min="0" placeholder="—" value="${entered.has(p.id) ? r1(entered.get(p.id)) : ''}" /> <span class="muted">${esc(p.unit_label)}s</span></td></tr>`).join('')}</table>`).join('');
    page(req, res, count.kind === 'opening' ? 'Starting count' : 'Audit count', `
      ${banner(req)}
      <p class="subtitle">Enter what is physically on the shelf. Partial bottles in tenths (3.5 = three and a half). ${count.kind === 'audit' ? 'Leave a product blank to skip it, only counted products are adjusted.' : 'Leave blank for zero only if you count it as zero, blank products are not set.'}</p>
      <form method="POST" action="/stock/count/${count.id}/save">${sections}
        <button type="submit">Save and review</button></form>`, { current: 'count' });
  });

  app.post('/stock/count/:id/save', aud, (req, res) => {
    const id = Number(req.params.id);
    try {
      const pids = [].concat(req.body.pid || []); const qtys = [].concat(req.body.qty || []);
      pids.forEach((pid, i) => {
        if (qtys[i] === '' || qtys[i] == null) ledger.clearCountLine(id, Number(pid));
        else ledger.saveCountLine(id, Number(pid), Number(qtys[i]));
      });
      res.redirect(`/stock/count/${id}/review`);
    } catch (err) { bounce(res, `/stock/count/${id}`, 'error', err.message); }
  });

  app.get('/stock/count/:id/review', aud, (req, res) => {
    const id = Number(req.params.id);
    try {
      const pv = ledger.previewCount(id);
      const isOpen = pv.count.status === 'open';
      const rows = pv.rows.map((r) => {
        const p = { servings_per_unit: r.servingsPerUnit, unit_label: r.unitLabel };
        const cls = r.varianceServings < 0 ? 'neg' : r.varianceServings > 0 ? 'pos' : 'muted';
        return `<tr><td>${esc(r.name)}</td><td class="num">${esc(unitsText(r.expectedServings, p))}</td><td class="num">${esc(unitsText(r.countedServings, p))}</td>
          <td class="num ${cls}">${r.varianceServings > 0 ? '+' : ''}${esc(unitsText(r.varianceServings, p))}</td><td class="num ${cls}">${money(r.varianceCents)}</td></tr>`;
      }).join('');
      page(req, res, pv.count.kind === 'opening' ? 'Review starting count' : 'Audit review', `
        ${banner(req)}
        ${pv.count.kind === 'audit' ? `<p class="subtitle">Total difference at cost: <strong class="${pv.totalVarianceCents < 0 ? 'neg' : ''}">${money(pv.totalVarianceCents)}</strong></p>` : ''}
        <table class="stock"><tr><th>Product</th><th class="num">${pv.count.kind === 'opening' ? 'Before' : 'Expected'}</th><th class="num">Counted</th><th class="num">Difference</th><th class="num">At cost</th></tr>${rows || '<tr><td colspan="5">Nothing counted yet.</td></tr>'}</table>
        ${pv.uncounted.length ? `<p class="subtitle muted">Not counted (left alone): ${pv.uncounted.slice(0, 12).map(esc).join(', ')}${pv.uncounted.length > 12 ? `, and ${pv.uncounted.length - 12} more` : ''}</p>` : ''}
        ${isOpen ? `<form method="POST" action="/stock/count/${id}/finalize" onsubmit="return confirm('${pv.count.kind === 'opening' ? 'Set these as the starting stock?' : 'Apply these differences to stock? This is recorded under your name.'}')">
            <button type="submit">${pv.count.kind === 'opening' ? 'Set as starting stock' : 'Apply adjustments'}</button></form>
          <p><a href="/stock/count/${id}">Back to the count sheet</a></p>` : `<p class="subtitle">This count is ${esc(pv.count.status)}${pv.count.finalized_by ? ` by ${esc(pv.count.finalized_by)}` : ''}.</p>`}`, { current: 'count' });
    } catch (err) { bounce(res, '/stock/count', 'error', err.message); }
  });

  app.post('/stock/count/:id/finalize', aud, (req, res) => {
    const id = Number(req.params.id);
    try { ledger.finalizeCount(id, { user: req.actor.name }); bounce(res, '/stock', 'ok', 'Count applied.'); }
    catch (err) { bounce(res, `/stock/count/${id}/review`, 'error', err.message); }
  });
  app.post('/stock/count/:id/cancel', aud, (req, res) => { ledger.cancelCount(Number(req.params.id)); bounce(res, '/stock/count', 'ok', 'Count cancelled.'); });
}

module.exports = { mount, parseCsv, guessProduct };
