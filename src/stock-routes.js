// Screens for the local inventory ledger (see src/ledger.js). Mounted only
// when INVENTORY_MODE=ledger. Stock/products/invoices need the "inventory"
// permission; counts and audits need "audit". Owners have both.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const { makeOrders } = require('./orders');
const { findStockInvoiceChanges, formatStockInvoiceAlert } = require('./stockInvoiceCheck');

const DATA_DIR = path.join(__dirname, '..', 'data');
const INVOICE_DIR = path.join(DATA_DIR, 'invoices');

const CATEGORY_LABELS = { liquor: 'Liquor', beer: 'Beer (cans & bottles)', draft: 'Draft (kegs)', wine: 'Wine', cider: 'Cider', mixer: 'Mixers', other: 'Other' };
// Imperial pints (19.2 oz): half barrel 1984 oz -> 103, sixtel 661 oz -> 34, quarter 992 oz -> 51
// A regular liquor pour is 1.5 oz; a double is 2.75 oz (so 2.75/1.5 servings, not two).
const DOUBLE_SERVINGS = 2.75 / 1.5;
const IMPERIAL_PINT_OZ = 19.2;
// Kegs are sixtels (34 pints) except these, which are half barrels (103).
const HALF_BARREL_RX = /guinness|tropical ligh?tn?ing/i;
const kegPintsFor = (name) => (HALF_BARREL_RX.test(String(name || '')) ? KEG_PINTS['half barrel'] : KEG_PINTS.sixtel);
// "20oz Guinness" / "10oz Guinness" / "PBR 12 oz": the beer's name and the glass. The 20oz glass is one imperial pint.
function parseDraftName(name) {
  let m = String(name).match(/^(\d+(?:\.\d+)?)\s*oz\.?\s+(.+)$/i);
  if (m) return { base: m[2].trim(), oz: Number(m[1]), prefix: true };
  m = String(name).match(/^(.+?)\s+(\d+(?:\.\d+)?)\s*oz\.?$/i);
  if (m) return { base: m[1].trim(), oz: Number(m[2]), prefix: false };
  return null;
}
const pintsPerPour = (oz) => (!oz ? 1 : oz === 20 ? 1 : oz / IMPERIAL_PINT_OZ);
const KEG_PINTS = { 'half barrel': 103, 'quarter barrel': 51, sixtel: 34, other: 34 };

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
    const pints = kegSize ? (KEG_PINTS[kegSize] || KEG_PINTS.sixtel) : kegPintsFor(n);
    const d = parseDraftName(n);
    return { category: 'draft', unitLabel: 'keg', servingsPerUnit: pints, servingsPerSale: d ? pintsPerPour(d.oz) : (oz ? pintsPerPour(Number(oz)) : 1) };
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

const { tokens, bestProductMatch } = require('./match');

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });

// ---------- mount ----------

function mount(app, deps) {
  const { ledger, requireManagerPermission, actorNavHtml, actorSubtitleHtml, receipt, prepareReceiptImage, idle, idleDays = 90, notifyOwners, venueName = '', inbox = null, listOwners = () => [], recipes = null, toastSales = null } = deps;
  const orders = deps.orders || makeOrders(ledger, { venueName });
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
  ${link('/stock', 'Stock', 'stock')}${link('/stock/sold', 'What sold', 'sold', !!toastSales)}${link('/stock/products', 'Products', 'products')}${link('/stock/receive', 'Receive invoice', 'receive')}${link('/stock/recipes', `Recipes${recipes && recipes.pendingCount() ? ` (${recipes.pendingCount()})` : ''}`, 'recipes')}${link('/stock/sales', 'Sales import', 'sales')}${link('/stock/orders', 'Orders', 'orders')}${link('/stock/vendors', 'Vendors', 'vendors')}${inbox ? link('/stock/inbox', `Inbox${inbox.countNeedingAttention() ? ` (${inbox.countNeedingAttention()})` : ''}`, 'inbox') : ''}${link('/stock/claims', 'Claims', 'claims')}${link('/stock/idle', 'Idle items', 'idle')}${link('/stock/golive', 'Go live', 'golive')}${link('/stock/invoices', 'Invoices', 'invoices')}${link('/stock/count', 'Count / Audit', 'count', can(req, 'audit'))}
</div>
${body}
${actorNavHtml(req.actor)}
</div></body></html>`);
  }
  const banner = (req) => (req.query.error ? `<div class="error-banner">${esc(req.query.error)}</div>` : '')
    + (req.query.ok ? `<p class="pos">${esc(req.query.ok)}</p>` : '');
  // Small status tag for placed orders: has the vendor confirmed, and does it match?
  const confBadge = (orderId) => {
    const c = orders.confirmationState(orderId);
    if (!c || c.state === 'ok') return c ? ' <span class="pos" title="Vendor confirmation matches the order">✓ confirmed</span>' : '';
    if (c.state === 'missing') return ` <span class="neg">⚠ ${c.count} missing</span>`;
    return c.hours != null && c.hours >= 4 ? ` <span class="neg">no confirmation (${c.hours}h)</span>` : ' <span class="muted">awaiting confirmation</span>';
  };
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
        <label>Vendor <select name="vendorId"><option value="">(none)</option>${ledger.listVendors().map((v) => `<option value="${v.id}" ${p.vendor_id === v.id ? 'selected' : ''}>${esc(v.name)}</option>`).join('')}</select></label>
      </div>
      <div class="row-form">
        <label>Cost per unit $ <input name="cost" type="number" step="0.01" min="0" value="${p.cost_cents_per_unit != null ? (p.cost_cents_per_unit / 100).toFixed(2) : ''}" class="qty" /></label>
        <label>Weekly par (units) <input name="par" type="number" step="0.1" min="0" value="${p.par_servings != null ? r1(p.par_servings / p.servings_per_unit) : ''}" class="qty" /></label>
        <label title="So recipes can use ounces of a mixer, e.g. a Red Bull can is 8.4 oz">Size in oz (optional) <input name="sizeOz" type="number" step="0.01" min="0" value="${p.size_ml ? r1(p.size_ml / 29.5735) : ''}" class="qty" /></label>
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
      vendorId: b.vendorId ? Number(b.vendorId) : null,
      sizeMl: b.sizeOz !== '' && b.sizeOz != null && Number(b.sizeOz) > 0 ? Math.round(Number(b.sizeOz) * 29.5735) : null,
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

  // Reads a Toast Items.csv into [{ name, category, qty }] (null when it isn't one).
  function parseToastItems(buffer) {
    const rows = parseCsv(buffer.toString('utf8'));
    const head = rows.shift() || [];
    const col = (name) => head.findIndex((h) => h.trim().toLowerCase() === name);
    const iName = col('item'); const iCat = col('sales category'); const iQty = col('qty sold');
    if (iName < 0) return null;
    return rows.map((r) => ({ name: (r[iName] || '').trim(), category: iCat >= 0 ? r[iCat] : '', qty: Number(r[iQty] || 0) })).filter((r) => r.name);
  }

  // Adds a product (with a best-guess size) for every Toast item we don't know yet. A
  // "DBL x" item links to x's bottle at two servings instead of becoming its own product.
  function importToastItems(items, minQty = 0) {
    const existing = new Set(ledger.listProducts({ includeArchived: true }).map((p) => p.name.toLowerCase()));
    const mapped = new Set(ledger.listPosItems().map((m) => m.toast_item_name.toLowerCase()));
    const ignored = new Set(ledger.listIgnored().map((n) => n.toLowerCase()));
    const toAdd = []; let skippedLow = 0; let skippedKnown = 0; let doubles = 0;
    const allNames = new Set(items.map((r) => r.name.toLowerCase()));
    const doubleOf = (name) => { // "DBL Jameson" is two servings of "Jameson", not its own bottle
      const m = name.match(/^dbl\.?\s+(.+)$/i);
      return m && (allNames.has(m[1].toLowerCase()) || existing.has(m[1].toLowerCase()) || mapped.has(m[1].toLowerCase())) ? m[1] : null;
    };
    const doubleLinks = [];
    // Draft: "20oz X" (an imperial pint) names the keg; "10oz X" and other pours of the same beer
    // come off that same keg. A beer's product is named for the beer, not the glass.
    const isDraft = (r) => /draft/i.test(r.category || '');
    const draftProductName = (r) => {
      const d = parseDraftName(r.name);
      const base = d ? d.base : r.name;
      const clash = base.toLowerCase() !== r.name.toLowerCase() && (allNames.has(base.toLowerCase()) || existing.has(base.toLowerCase()));
      return clash ? `${base} (draft)` : base;
    };
    const kegs = items.filter((r) => isDraft(r) && (!parseDraftName(r.name) || !parseDraftName(r.name).prefix || parseDraftName(r.name).oz === 20));
    const kegTokens = kegs.map((r) => ({ productName: draftProductName(r), tokens: tokens(parseDraftName(r.name) ? parseDraftName(r.name).base : r.name) }));
    const sameBeer = (base) => {
      const t = tokens(base);
      return kegTokens.find((k) => k.tokens.size && t.size && ([...t].every((x) => k.tokens.has(x)) || [...k.tokens].every((x) => t.has(x))));
    };
    const draftLinks = [];
    for (const r of items) {
      const name = r.name;
      if (r.qty < minQty) { skippedLow++; continue; }
      if (existing.has(name.toLowerCase()) || mapped.has(name.toLowerCase()) || ignored.has(name.toLowerCase())) { skippedKnown++; continue; }
      if (isDraft(r)) {
        const d = parseDraftName(name);
        const servings = d ? pintsPerPour(d.oz) : 1;
        if (d && d.prefix && d.oz !== 20) {
          const keg = sameBeer(d.base);
          if (keg) { draftLinks.push({ name, product: keg.productName, servings }); continue; }
        }
        const productName = draftProductName(r);
        toAdd.push({ name: productName, category: 'draft', unitLabel: 'keg', servingsPerUnit: kegPintsFor(d ? d.base : name), toastItemName: name, servingsPerSale: servings });
        continue;
      }
      const base = doubleOf(name);
      if (base) { doubleLinks.push({ name, base }); continue; }
      const g = guessProduct(name, r.category);
      toAdd.push({ name, category: g.category, unitLabel: g.unitLabel, servingsPerUnit: g.servingsPerUnit, toastItemName: name, servingsPerSale: g.servingsPerSale });
    }
    const result = ledger.importProducts(toAdd);
    const productByName = new Map(ledger.listProducts({ includeArchived: true }).map((p) => [p.name.toLowerCase(), p]));
    const posByName = new Map(ledger.listPosItems().map((m) => [m.toast_item_name.toLowerCase(), m]));
    for (const d of doubleLinks) {
      const target = productByName.get(d.base.toLowerCase()) || (posByName.get(d.base.toLowerCase()) && { id: posByName.get(d.base.toLowerCase()).product_id });
      if (target) { ledger.mapPosItem(d.name, target.id, DOUBLE_SERVINGS); doubles++; }
    }
    let pours = 0;
    for (const d of draftLinks) {
      const target = productByName.get(d.product.toLowerCase());
      if (target) { ledger.mapPosItem(d.name, target.id, d.servings); pours++; }
    }
    return { added: result.added.length, failed: result.skipped.length, doubles, pours, skippedLow, skippedKnown };
  }

  app.post('/stock/products/import', inv, upload.single('csv'), (req, res) => {
    if (!req.file) return bounce(res, '/stock/products', 'error', 'Choose the Items.csv file first.');
    const items = parseToastItems(req.file.buffer);
    if (!items) return bounce(res, '/stock/products', 'error', 'That does not look like a Toast Items.csv (no "Item" column).');
    const minQty = Number(req.body.minQty) || 0;
    const r = importToastItems(items, minQty);
    bounce(res, '/stock/products', 'ok',
      `Imported ${r.added} products${r.doubles ? ` and linked ${r.doubles} doubles (DBL, 2.75 oz) to their single` : ''}${r.pours ? `, ${r.pours} smaller draft pours to their keg` : ''}. Skipped ${r.skippedLow} that sold under ${minQty} and ${r.skippedKnown} already here` +
      `${r.failed ? `, ${r.failed} failed` : ''}. Check the sizes: liquor assumes 17 servings per 750ml bottle, draft pours come off kegs counted in 19.2 oz imperial pints (sixtel 34; Guinness and Tropical Lightning are half barrels, 103).`);
  });

  app.get('/stock/products/:id', inv, (req, res) => {
    const p = ledger.getProduct(Number(req.params.id));
    if (!p) return bounce(res, '/stock/products', 'error', 'Product not found.');
    const recipeNames = new Set(ledger.listRecipes().map((r) => r.id));
    const pos = ledger.listPosItems().filter((m) => m.product_id === p.id && !recipeNames.has(m.id));
    const inRecipes = ledger.recipesUsing(p.id);
    page(req, res, p.name, `
      ${banner(req)}
      <p class="subtitle">On hand: ${esc(unitsText(ledger.stockOf(p.id), p))}</p>
      ${productForm(p, `/stock/products/${p.id}`, 'Save changes')}
      ${(() => { const sk = ledger.skusFor(p.id); return sk.length ? `<h3>Vendor SKUs</h3><table class="stock">${sk.map((k) => `<tr><td>${esc(k.vendor_name)}</td><td><strong>${esc(k.sku)}</strong>${k.preferred ? ' <span class="muted">(used on orders)</span>' : ''}</td><td>${esc(k.description || '')} ${esc(k.size || '')}</td><td class="num">${k.unit_cost_cents != null ? '$' + (k.unit_cost_cents / 100).toFixed(2) : ''}${k.units_per_case ? ` <span class="muted">· ${k.units_per_case}/case</span>` : ''}</td></tr>`).join('')}</table>` : ''; })()}
      <h3>Toast items that use this product</h3>
      ${pos.length ? pos.map((m) => `<form method="POST" action="/stock/pos/${m.id}/delete" class="row-form"><span>${esc(m.toast_item_name)} <span class="muted">· ${m.servings_per_sale} serving${m.servings_per_sale === 1 ? '' : 's'} per sale</span></span><button type="submit" class="secondary-btn">Unlink</button></form>`).join('') : '<p class="subtitle">None linked yet, so sales will not reduce this product.</p>'}
      ${inRecipes.length ? `<h3>Used in recipes</h3><p class="subtitle">${inRecipes.map((r) => `<a href="/stock/recipes/edit?item=${encodeURIComponent(r.toast_item_name)}">${esc(r.toast_item_name)}</a>`).join(', ')}</p>` : ''}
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
      // The form shows the size rounded to 0.1 oz; leave the stored size alone unless it was really changed.
      const prev = ledger.getProduct(id);
      if (prev && prev.size_ml && f.sizeMl && Math.abs(prev.size_ml / 29.5735 - Number(req.body.sizeOz)) < 0.06) f.sizeMl = prev.size_ml;
      if (!(f.servingsPerUnit > 0)) throw new Error('Servings per unit must be greater than zero.');
      ledger.updateProduct(id, { name: f.name, category: f.category, unitLabel: f.unitLabel, servingsPerUnit: f.servingsPerUnit, unitsPerCase: f.unitsPerCase, costCentsPerUnit: f.costCentsPerUnit, parServings: f.parServings, vendorId: f.vendorId, sizeMl: f.sizeMl });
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
    const recent = vendors.map((v) => ({ v, d: orders.recentDelivery(v.name) })).filter((x) => x.d);
    page(req, res, 'Receive an invoice', `
      ${banner(req)}
      ${recent.length ? `<div class="error-banner">Already checked in from an order: ${recent.map((x) => `${esc(x.v.name)} (order #${x.d.id})`).join(', ')}. For those, tick "already checked in" below so the stock isn't added twice.</div>` : ''}
      <p class="subtitle">Take a clear photo of the whole invoice. You will review every line before anything is added.</p>
      <form method="POST" action="/stock/receive" enctype="multipart/form-data">
        <input type="file" name="receipt" accept="image/*" required />
        ${vendors.length ? `<div class="row-form"><label>Vendor (optional) <select name="vendor"><option value="">Read it from the invoice</option>${vendors.map((v) => `<option>${esc(v.name)}</option>`).join('')}</select></label></div>` : ''}
        <label style="display:block;margin:8px 0"><input type="checkbox" name="priceOnly" value="1" /> This delivery was already checked in from an order. Only record the prices and the invoice, don't add the stock again.</label>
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
      // What the invoice itself says, line by line, kept on the server so
      // /stock/receive/confirm can tell the owners about any change made on
      // the review screen (the form can't be used to rewrite it).
      fs.writeFileSync(path.join(INVOICE_DIR, `${token}.json`), JSON.stringify({
        uploadedBy: req.actor.name,
        lines: lines.map((l) => ({
          name: l.displayName || l.name,
          units: Number(l.count),
          unitCostCents: l.lineTotal != null && l.count > 0 ? Math.round((l.lineTotal / l.count) * 100) : null,
        })),
      }));

      const first = lines[0] || {};
      const vendor = req.body.vendor || first.vendor || '';
      const products = ledger.listProducts();
      const options = (selectedId) => `<option value="">— skip this line —</option><option value="new" ${selectedId === 'new' ? 'selected' : ''}>+ New product</option>`
        + products.map((p) => `<option value="${p.id}" ${String(selectedId) === String(p.id) ? 'selected' : ''}>${esc(p.name)}</option>`).join('');

      const rowsHtml = lines.map((line, i) => {
        const lookup = line.displayName || line.name;
        const bySku = line.code ? ledger.skuByCode(vendor, line.code) : null;
        const nameMatch = ledger.findByAlias(vendor, line.name) || bestProductMatch(lookup, products);
        const known = (bySku && products.find((p) => p.id === bySku.product_id)) || ledger.findByAlias(vendor, line.code) || nameMatch;
        const g = guessProduct(lookup, '', line.sizeMl, line.kegSize);
        const unitCost = line.lineTotal != null && line.count > 0 ? (line.lineTotal / line.count).toFixed(2) : '';
        const checks = [];
        if (bySku) {
          checks.push(`<span class="pos">SKU ${esc(line.code)} is ${esc(bySku.product_name)}${bySku.description ? ` (${esc(bySku.description)})` : ''}.</span>`);
          if (nameMatch && nameMatch.id !== bySku.product_id) checks.push(`<span class="error-banner" style="display:block">The printed name looks like ${esc(nameMatch.name)}, but the SKU is ${esc(bySku.product_name)}. Check this line.</span>`);
          if (bySku.unit_cost_cents && unitCost && Math.abs(parseFloat(unitCost) * 100 - bySku.unit_cost_cents) / bySku.unit_cost_cents > 0.1) checks.push(`<span class="error-banner" style="display:block">Price check: $${unitCost} each, but the last known price was $${(bySku.unit_cost_cents / 100).toFixed(2)}.</span>`);
        } else if (line.code && ledger.skuCount(vendor) > 0) checks.push(`<span class="error-banner" style="display:block">SKU ${esc(line.code)} is not one of ${esc(vendor)}'s known items. Make sure it is the right product.</span>`);
        return `<div class="item-row" style="border-top:1px solid rgba(128,128,128,.3);padding:10px 0">
          <div class="muted">${esc(line.name)}${line.code ? ` · code ${esc(line.code)}` : ''}${line.caseCount ? ` · ${line.caseCount} case × ${line.unitsPerCase}` : ''}</div>
          ${checks.join('')}<input type="hidden" name="rawName" value="${esc(line.name)}" /><input type="hidden" name="code" value="${esc(line.code || '')}" />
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
        <p class="subtitle">Check every line. Matches come from this vendor's earlier invoices where possible.${req.actor.isOwner ? '' : ' Any change you make to the invoice amounts is reported to the owners.'}</p>
        <form method="POST" action="/stock/receive/confirm" id="rf">
          <input type="hidden" name="token" value="${token}" />
          ${req.body.priceOnly === '1' ? '<input type="hidden" name="priceOnly" value="1" /><p class="pos">Prices only: stock will not change.</p>' : ''}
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

  app.post('/stock/receive/confirm', inv, async (req, res) => {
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
        imagePath: `invoices/${token}.jpg`, lines, user: req.actor.name, priceOnly: b.priceOnly === '1',
      });
      for (const a of aliasJobs) ledger.rememberAlias({ productId: a.line.productId, vendorName: vendor, alias: a.alias });

      // Safeguard: tell the owners if an employee's confirmed quantities or
      // prices differ from what the invoice said. Never blocks the update.
      try {
        if (!req.actor.isOwner && notifyOwners) {
          let baseline = null;
          try { baseline = JSON.parse(fs.readFileSync(path.join(INVOICE_DIR, `${token}.json`), 'utf8')); } catch (e) { baseline = null; }
          const products = ledger.listProducts();
          const rows = ids.map((id, i) => ({
            skipped: !id,
            name: id === 'new' ? newName[i] : ((products.find((p) => p.id === Number(id)) || {}).name || ''),
            units: Number(units[i]),
            unitCostCents: costs[i] !== '' && costs[i] != null ? Math.round(parseFloat(costs[i]) * 100) : null,
          }));
          const changes = baseline ? findStockInvoiceChanges(baseline, rows) : null;
          if (changes === null || changes.length) {
            const alertText = formatStockInvoiceAlert(req.actor.name, vendor, changes);
            console.warn(`[inventory] ${alertText.replace(/\n/g, ' | ')}`);
            await Promise.resolve(notifyOwners(alertText)).catch(() => {});
          }
        }
      } catch (err) {
        console.error('Invoice check failed:', err.message);
      }
      const created = out.summary.filter((x) => x.created).length;
      const summary = out.summary.map((s) => `${esc(s.name)}: +${s.units} (now ${r1(s.stock)} servings)`).join('<br>');
      page(req, res, b.priceOnly === '1' ? 'Invoice recorded' : 'Added to stock', `<p class="pos">Invoice recorded${b.priceOnly === '1' ? ' (prices only, stock unchanged)' : ''}${created ? `, ${created} new product${created === 1 ? '' : 's'} created` : ''}.</p><p>${summary}</p>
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
      bounce(res, '/stock/sales', 'ok', `Imported ${result.matched} items${result.ignored ? `, ${result.ignored} ignored` : ''}${result.revived.length ? `, brought back ${result.revived.join(', ')} (sold again)` : ''}.${waiting ? ` ${waiting} item${waiting === 1 ? '' : 's'} still need a product link (below).` : ' Everything was linked.'}`);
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

  // ----- What sold (pulled from Toast) -----
  if (toastSales) {
    app.get('/stock/sold', inv, (req, res) => {
      const days = [1, 7, 30].includes(Number(req.query.days)) ? Number(req.query.days) : 7;
      const s = toastSales.summary(days);
      const linked = new Map(ledger.listPosItems().map((m) => [m.toast_item_name.toLowerCase(), m]));
      const ignored = new Set(ledger.listIgnored().map((n) => n.toLowerCase()));
      const recipeIds = new Set(ledger.listRecipes().map((r) => r.id));
      const source = (name) => {
        const m = linked.get(name.toLowerCase());
        if (ignored.has(name.toLowerCase())) return '<span class="muted">ignored</span>';
        if (!m) return '<span class="neg">not linked</span>';
        if (recipeIds.has(m.id)) return 'recipe';
        const p = ledger.getProduct(m.product_id);
        return esc(p ? p.name : '');
      };
      const num = (q) => Math.round(q * 100) / 100;
      const tabs = [[1, 'Last day'], [7, '7 days'], [30, '30 days']]
        .map(([n, label]) => `<a href="/stock/sold?days=${n}" style="margin-right:12px;${n === days ? 'font-weight:700' : ''}">${label}</a>`).join('');
      const items = s.items.map((i) => `<tr><td>${esc(i.name)}</td><td class="num">${num(i.qty)}</td><td class="hide-sm">${source(i.name)}</td></tr>`).join('');
      const addons = s.addons.map((i) => `<tr><td>${esc(i.name)}</td><td class="num">${num(i.qty)}</td></tr>`).join('');
      page(req, res, 'What sold', `
        ${banner(req)}
        <p>${tabs}</p>
        <p class="subtitle">${esc(s.from)} to ${esc(s.through)} · ${num(s.items.reduce((t, i) => t + i.qty, 0))} items on ${s.orders} orders${s.daysPulled < days ? ` · only ${s.daysPulled} of ${days} days pulled so far` : ''}.
        ${s.pulledAt ? `Last pulled ${esc(new Date(s.pulledAt).toLocaleString('en-US', { timeZone: 'America/New_York' }))}.` : ''}
        ${toastSales.toStock ? 'Sales come off stock each morning.' : 'Viewing only: these sales are not taken off stock.'}</p>
        <form method="POST" action="/stock/sold/pull" class="row-form"><button type="submit" class="secondary-btn">Pull from Toast now</button></form>
        ${items ? `<table class="stock"><tr><th>Item</th><th class="num">Sold</th><th class="hide-sm">Comes from</th></tr>${items}</table>` : '<p class="subtitle">Nothing pulled for these days yet.</p>'}
        ${addons ? `<h3>Add-ons</h3><p class="subtitle">Mixers and backs rung on a drink. They are not taken off stock.</p><table class="stock"><tr><th>Add-on</th><th class="num">Sold</th></tr>${addons}</table>` : ''}`,
      { current: 'sold' });
    });
    app.post('/stock/sold/pull', inv, async (req, res) => {
      try {
        const r = await toastSales.run();
        bounce(res, '/stock/sold', 'ok', `Pulled sales through ${r.through}.${r.applied.length ? ` Took ${r.applied.length} day(s) off stock.` : ''}${r.skipped ? ` ${r.skipped}` : ''}`);
      } catch (err) { bounce(res, '/stock/sold', 'error', err.message); }
    });
  }

  // ----- Vendors -----
  const DAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
  const METHODS = { email: 'Email the rep', portal: 'Online portal (DSDLink etc.)', phone: 'Phone / text' };
  const vendorForm = (v = {}, action = '/stock/vendors/save') => `
    <form method="POST" action="${action}">
      ${v.id ? `<input type="hidden" name="id" value="${v.id}" />` : ''}
      <div class="row-form"><input name="name" placeholder="Vendor name" value="${esc(v.name || '')}" required style="flex:1;min-width:200px" />
        <select name="orderMethod">${Object.entries(METHODS).map(([k, l]) => `<option value="${k}" ${v.order_method === k ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
      <div class="row-form">
        <label>Order day <select name="orderDay"><option value="">(any)</option>${DAYS.map((d) => `<option value="${d}" ${v.order_day === d ? 'selected' : ''}>${d[0].toUpperCase() + d.slice(1)}</option>`).join('')}</select></label>
        <label>Delivery takes <input name="leadDays" type="number" min="0" max="14" value="${v.lead_days ?? 2}" class="qty" style="width:60px" /> days</label>
        <label>Order minimum $ <input name="minimum" type="number" step="1" min="0" value="${v.minimum_cents ? v.minimum_cents / 100 : ''}" class="qty" /></label>
      </div>
      <div class="row-form"><label>Their order confirmations <select name="confirmationTrust">
        <option value="verify" ${v.confirmation_trust !== 'trusted' ? 'selected' : ''}>can be wrong: check every line at delivery</option>
        <option value="trusted" ${v.confirmation_trust === 'trusted' ? 'selected' : ''}>are reliable: expect what they confirm</option></select></label></div>
      <div class="row-form"><input name="repEmail" type="email" placeholder="Rep email (approved orders are emailed here)" value="${esc(v.rep_email || '')}" style="flex:1;min-width:200px" />
        <input name="accountNumber" placeholder="Account #" value="${esc(v.account_number || '')}" size="12" /></div>
      <div class="row-form"><input name="notes" placeholder="Notes (rep name, cut-off time)" value="${esc(v.notes || '')}" style="flex:1;min-width:200px" /></div>
      <button type="submit">${v.id ? 'Save' : 'Add vendor'}</button>
    </form>`;
  const readVendor = (b) => ({
    name: String(b.name || '').trim(), orderMethod: METHODS[b.orderMethod] ? b.orderMethod : 'email',
    orderDay: DAYS.includes(b.orderDay) ? b.orderDay : null, leadDays: Math.max(0, Math.min(14, parseInt(b.leadDays, 10) || 0)),
    minimumCents: b.minimum ? Math.round(parseFloat(b.minimum) * 100) : 0, notes: String(b.notes || '').trim() || null,
    repEmail: String(b.repEmail || '').trim() || null, accountNumber: String(b.accountNumber || '').trim() || null, confirmationTrust: b.confirmationTrust === 'trusted' ? 'trusted' : 'verify',
  });

  app.get('/stock/vendors', inv, (req, res) => {
    const products = ledger.listProducts();
    const rows = ledger.listVendors().map((v) => {
      const n = products.filter((p) => p.vendor_id === v.id).length;
      return `<details><summary><strong>${esc(v.name)}</strong> <span class="muted">· ${n} product${n === 1 ? '' : 's'} · ${esc(METHODS[v.order_method] || v.order_method)}${v.order_day ? ` · orders ${esc(v.order_day)}` : ''}</span></summary>
        ${vendorForm(v)}
        <p><a href="/stock/vendors/${v.id}/products">Choose which products come from ${esc(v.name)}</a></p></details>`;
    }).join('');
    const noVendor = products.filter((p) => !p.vendor_id).length;
    page(req, res, 'Vendors', `
      ${banner(req)}
      <p class="subtitle">Orders go out once a week, one per vendor. Say which products each vendor supplies so the weekly suggestions know where to send them. ${noVendor ? `<strong>${noVendor} products have no vendor yet.</strong>` : ''}</p>
      ${rows}
      <details ${rows ? '' : 'open'}><summary><strong>Add a vendor</strong></summary>${vendorForm()}</details>`, { current: 'vendors' });
  });

  app.post('/stock/vendors/save', inv, (req, res) => {
    try {
      const v = readVendor(req.body);
      if (!v.name) throw new Error('A vendor needs a name.');
      if (req.body.id) ledger.updateVendor(Number(req.body.id), v);
      else { if (v.repEmail && !/^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(v.repEmail)) throw new Error('That rep email does not look right.'); ledger.upsertVendor(v); }
      bounce(res, '/stock/vendors', 'ok', `Saved ${v.name}.`);
    } catch (err) { bounce(res, '/stock/vendors', 'error', err.message); }
  });

  app.get('/stock/vendors/:id/products', inv, (req, res) => {
    const v = ledger.getVendor(Number(req.params.id));
    if (!v) return bounce(res, '/stock/vendors', 'error', 'Vendor not found.');
    const byCat = {};
    const vendorNames = new Map(ledger.listVendors().map((x) => [x.id, x.name]));
    for (const p of ledger.listProducts()) (byCat[p.category] = byCat[p.category] || []).push(p);
    const sections = Object.keys(CATEGORY_LABELS).filter((c) => byCat[c]).map((c) => `
      <details ${byCat[c].some((p) => p.vendor_id === v.id) ? 'open' : ''}><summary><strong>${CATEGORY_LABELS[c]}</strong> <span class="muted">(${byCat[c].length})</span></summary>
      <p style="margin:4px 0"><button type="button" class="secondary-btn" onclick="this.closest('details').querySelectorAll('input[type=checkbox]').forEach(function(b){b.checked=true})">Tick all</button>
        <button type="button" class="secondary-btn" onclick="this.closest('details').querySelectorAll('input[type=checkbox]').forEach(function(b){b.checked=false})">Clear</button></p>
      ${byCat[c].map((p) => `<label style="display:block;padding:3px 0"><input type="checkbox" name="pid" value="${p.id}" ${p.vendor_id === v.id ? 'checked' : ''} />
        ${esc(p.name)}${p.vendor_id && p.vendor_id !== v.id ? ` <span class="muted">· now ${esc(vendorNames.get(p.vendor_id) || '')}</span>` : ''}</label>`).join('')}</details>`).join('');
    page(req, res, `Products from ${v.name}`, `
      ${banner(req)}
      <p class="subtitle">Tick everything ${esc(v.name)} supplies. Ticking a product that another vendor has moves it here.</p>
      <form method="POST" action="/stock/vendors/${v.id}/products">${sections}<p><button type="submit">Save</button></p></form>
      <details><summary><strong>SKUs</strong> <span class="muted">(${ledger.skuCount(v.name)} saved)</span></summary>
        <p class="subtitle">Upload a CSV with the columns <code>sku, product, description, size, per case, price, preferred, orders, last ordered</code>. Each SKU is linked to the product with that exact name. Invoices and order confirmations are checked against these, and orders print the SKU.</p>
        <form method="POST" action="/stock/vendors/${v.id}/skus" enctype="multipart/form-data"><input type="file" name="csv" accept=".csv,text/csv" required /> <button type="submit">Import SKUs</button></form></details>`, { current: 'vendors' });
  });

  app.post('/stock/vendors/:id/skus', inv, upload.single('csv'), (req, res) => {
    const id = Number(req.params.id); const back = `/stock/vendors/${id}/products`;
    if (!req.actor.isOwner) return bounce(res, back, 'error', 'Only an owner can import SKUs.');
    const v = ledger.getVendor(id);
    if (!v) return bounce(res, '/stock/vendors', 'error', 'Vendor not found.');
    if (!req.file) return bounce(res, back, 'error', 'Choose the SKU CSV first.');
    const rows = parseCsv(req.file.buffer.toString('utf8'));
    const head = (rows.shift() || []).map((h) => h.trim().toLowerCase());
    const col = (n) => head.indexOf(n);
    if (col('sku') < 0 || col('product') < 0) return bounce(res, back, 'error', 'The CSV needs "sku" and "product" columns.');
    const byName = new Map(ledger.listProducts({ includeArchived: true }).map((p) => [p.name.trim().toLowerCase(), p]));
    let saved = 0; const missing = new Set();
    for (const r of rows) {
      const val = (n) => (col(n) >= 0 ? String(r[col(n)] || '').trim() : '');
      if (!val('sku')) continue;
      const prod = byName.get(val('product').toLowerCase());
      if (!prod) { missing.add(val('product')); continue; }
      const price = parseFloat(val('price').replace(/[$,]/g, ''));
      ledger.upsertSku({ productId: prod.id, vendorName: v.name, sku: val('sku'), description: val('description') || null, size: val('size') || null,
        unitsPerCase: parseInt(val('per case'), 10) || null, unitCostCents: Number.isFinite(price) ? Math.round(price * 100) : null,
        preferred: /^(1|yes|true|y)$/i.test(val('preferred')), timesOrdered: parseInt(val('orders'), 10) || 0, lastOrdered: val('last ordered') || null });
      saved++;
    }
    bounce(res, back, 'ok', `Saved ${saved} SKUs for ${v.name}.${missing.size ? ` No product with these names yet (skipped): ${[...missing].slice(0, 12).join(', ')}${missing.size > 12 ? '…' : ''}.` : ''}`);
  });

  app.post('/stock/vendors/:id/products', inv, (req, res) => {
    const id = Number(req.params.id);
    // Only touch products this form listed: ticked ones move here, unticked ones that were here go to no vendor.
    const ticked = [].concat(req.body.pid || []).map(Number);
    ledger.setVendorProducts(id, ticked);
    bounce(res, '/stock/vendors', 'ok', `${ticked.length} product${ticked.length === 1 ? '' : 's'} now come from ${ledger.getVendor(id).name}.`);
  });

  // ----- Weekly orders -----
  const qtyText = (l) => (l.cases ? `${l.cases} case${l.cases === 1 ? '' : 's'} <span class="muted">(${l.units})</span>` : `${l.units} ${esc(l.unitLabel)}${l.units === 1 ? '' : 's'}`);

  app.get('/stock/orders', inv, (req, res) => {
    const sug = orders.suggest();
    const away = orders.getAway();
    const vendorBlocks = sug.vendors.map((v) => {
      const rows = v.lines.map((l) => `<tr>
        <td>${esc(l.name)}<div class="muted" style="font-size:12px">${r1(l.stockUnits)} on hand${l.onOrderUnits ? ` + ${r1(l.onOrderUnits)} ordered` : ''} · target ${r1(l.targetUnits)}${l.basis === 'par' ? ' (par)' : ''}${l.weeklyUsageUnits ? ` · sells ${r1(l.weeklyUsageUnits)}/wk` : ''}</div></td>
        <td class="num"><input class="qty" style="width:84px" type="number" min="0" step="1" name="units" value="${l.units}" ${away.on && away.lock ? 'readonly' : ''} />
          <input type="hidden" name="pid" value="${l.productId}" /><div class="muted" style="font-size:12px">${l.cases ? `${l.cases} cs` : esc(l.unitLabel)}</div></td>
        <td class="num hide-sm">${money(l.lineCents)}</td></tr>`).join('');
      return `<form method="POST" action="/stock/orders/create" style="margin:18px 0">
        <input type="hidden" name="vendorId" value="${v.vendor.id}" />
        <h3 style="margin-bottom:2px">${esc(v.vendor.name)}</h3>
        <p class="subtitle" style="margin-top:0">${v.lines.length} item${v.lines.length === 1 ? '' : 's'} · about ${money(v.totalCents)}${v.unknownCost ? ` (+${v.unknownCost} with no cost)` : ''}${v.vendor.order_day ? ` · order ${esc(v.vendor.order_day)}` : ''}</p>
        ${v.shortOfMinimumCents ? `<div class="error-banner">${money(v.shortOfMinimumCents)} under this vendor's ${money(v.vendor.minimum_cents)} minimum.</div>` : ''}
        <table class="stock"><tr><th>Product</th><th class="num">Order</th><th class="num hide-sm">Est.</th></tr>${rows}</table>
        <p><button type="submit" name="then" value="approve">Save and text owners for approval</button> <button type="submit" class="secondary-btn">Save as draft</button></p></form>`;
    }).join('');
    const noVendorHtml = sug.noVendor.length ? `<details open><summary><strong>${sug.noVendor.length} items need ordering but have no vendor</strong></summary>
      <p class="subtitle"><a href="/stock/vendors">Assign them to a vendor</a> and they will join that vendor's order.</p>
      <table class="stock">${sug.noVendor.map((l) => `<tr><td><a href="/stock/products/${l.productId}">${esc(l.name)}</a></td><td class="num">${qtyText(l)}</td></tr>`).join('')}</table></details>` : '';
    const recent = orders.listOrders().map((o) => `<tr><td><a href="/stock/orders/${o.id}">#${o.id}</a></td><td>${esc(o.vendor_name)}</td><td class="num hide-sm">${o.line_count} items</td>
      <td>${esc(o.status)}${o.blocked ? ' <span class="neg">blocked</span>' : (o.approvals_needed > 1 && ['draft', 'pending'].includes(o.status) ? ' <span class="neg">unusual</span>' : '')}${o.boost_pct ? ` <span class="muted">+${o.boost_pct}%</span>` : ''}${confBadge(o.id)}</td><td class="muted hide-sm">${esc(new Date(o.created_at).toISOString().slice(0, 10))}</td></tr>`).join('');
    const basis = sug.usingSales ? `Based on ${sug.historyDays} days of sales.`
      : `Only ${sug.historyDays} day${sug.historyDays === 1 ? '' : 's'} of sales imported, so only products with a weekly par are suggested. <a href="/stock/sales">Import sales</a> to unlock the rest.`;
    page(req, res, 'Weekly orders', `
      ${banner(req)}
      ${away.on ? `<div class="error-banner"><strong>Away mode is ON</strong>: ${esc(away.by || 'an owner')} is away${away.until ? ` until ${esc(away.until)}` : ''}. Texts about orders, deliveries and confirmations go to <strong>${esc(away.delegateName || 'the covering owner')}</strong>${away.copyMe ? ` (copied to the other owner${listOwners().length > 2 ? 's' : ''})` : ' only'}.
        ${away.lock ? `Orders are locked to the app's suggestion${orders.cfg().awayMaxBoost ? ` (boost up to +${orders.cfg().awayMaxBoost}%)` : ''}.` : ''}
        ${req.actor.isOwner ? `<form method="POST" action="/stock/orders/away" style="display:inline"><input type="hidden" name="on" value="0" /><button type="submit" class="secondary-btn">Turn away mode off</button></form>` : ''}</div>`
        : (req.actor.isOwner ? `<details><summary>Going away? Hand things to another owner</summary>
          <form method="POST" action="/stock/orders/away">
            <div class="row-form"><label>Who covers for you? <select name="delegateId">${listOwners().filter((o) => o.name !== req.actor.name).map((o) => `<option value="${esc(o.id)}">${esc(o.name)}</option>`).join('')}</select></label>
              <label>Back on <input name="until" type="date" /></label></div>
            <label style="display:block;margin:6px 0"><input type="checkbox" name="copyMe" value="1" checked /> Keep texting me too (I am reachable)</label>
            <label style="display:block;margin:6px 0"><input type="checkbox" name="lock" value="1" checked /> Lock orders to the app's suggestion (nobody can type their own quantities)</label>
            <input type="hidden" name="on" value="1" /><button type="submit">Turn on away mode</button>
            <p class="muted">Order approvals, delivery problems, confirmation warnings and vendor follow-ups are texted to the person covering. Unusual orders still need two owners, so you are asked before anything big goes out. Leave the date empty to stay on until you turn it off.</p>
          </form></details>` : '')}
      <p class="subtitle">${basis} Suggestions aim to cover a week plus delivery time, counting what is already on order. ${away.on && away.lock ? 'Quantities are locked while away mode is on.' : 'Change any number, then save a draft.'}</p>
      ${vendorBlocks || (sug.noVendor.length ? '' : '<p class="subtitle">Nothing needs ordering right now.</p>')}
      ${noVendorHtml}
      ${sug.needsPar && !sug.usingSales ? `<p class="muted">${sug.needsPar} products have no par and no sales history yet.</p>` : ''}
      <h3>Saved orders</h3>
      ${recent ? `<table class="stock"><tr><th></th><th>Vendor</th><th class="num hide-sm">Lines</th><th>Status</th><th class="hide-sm">Saved</th></tr>${recent}</table>` : '<p class="subtitle">None yet.</p>'}`,
    { current: 'orders' });
  });

  app.post('/stock/orders/create', inv, (req, res) => {
    try {
      const pids = [].concat(req.body.pid || []); const units = [].concat(req.body.units || []);
      const id = orders.createOrder({
        vendorId: Number(req.body.vendorId), user: req.actor.name,
        lines: pids.map((pid, i) => ({ productId: Number(pid), units: Number(units[i]) })),
      });
      if (req.body.then === 'approve') return requestApprovalFor(req, res, id);
      res.redirect(`/stock/orders/${id}`);
    } catch (err) { bounce(res, '/stock/orders', 'error', err.message); }
  });

  // Marks the order pending and texts every owner for a yes or no.
  async function requestApprovalFor(req, res, id) {
    try {
      const o = orders.requestApproval(id, req.actor.name);
      const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0];
      const link = `${proto}://${req.get('host')}/stock/orders/${id}`;
      if (notifyOwners) await notifyOwners(orders.approvalText(o, link));
      bounce(res, `/stock/orders/${id}`, 'ok', 'Sent to the owners for approval.');
    } catch (err) { bounce(res, `/stock/orders/${id}`, 'error', err.message); }
  }
  app.post('/stock/orders/:id/request', inv, (req, res) => requestApprovalFor(req, res, Number(req.params.id)));

  // Owners can also answer on the page (managers cannot approve spending).
  const ownerOnly = (req, res, id) => {
    if (req.actor.isOwner) return true;
    bounce(res, `/stock/orders/${id}`, 'error', 'Only an owner can approve or cancel an order that is waiting for approval.');
    return false;
  };
  async function settleFromPage(req, res, decision) {
    const id = Number(req.params.id);
    if (!ownerOnly(req, res, id)) return;
    try {
      const result = decision === 'YES' ? await orders.approve(id, req.actor.name) : orders.deny(id, req.actor.name);
      const text = orders.outcomeText(result, decision, req.actor.name);
      if (result.ok && notifyOwners) await notifyOwners(text).catch(() => {});
      bounce(res, `/stock/orders/${id}`, result.ok && !(result.sent === false && result.error) ? 'ok' : 'error', text.split('\n')[0]);
    } catch (err) { bounce(res, `/stock/orders/${id}`, 'error', err.message); }
  }
  app.post('/stock/orders/:id/approve', inv, (req, res) => settleFromPage(req, res, 'YES'));
  app.post('/stock/orders/:id/deny', inv, (req, res) => settleFromPage(req, res, 'NO'));
  app.post('/stock/orders/:id/resend', inv, async (req, res) => {
    const id = Number(req.params.id);
    if (!ownerOnly(req, res, id)) return;
    const result = await orders.dispatch(id, req.actor.name);
    bounce(res, `/stock/orders/${id}`, result.sent ? 'ok' : 'error', result.sent ? `Emailed to ${result.order.rep_email}.` : (result.error || 'Not sent.'));
  });

  // Owner-only: hand things to another owner while away.
  app.post('/stock/orders/away', inv, async (req, res) => {
    if (!req.actor.isOwner) return bounce(res, '/stock/orders', 'error', 'Only an owner can change away mode.');
    try {
      const on = req.body.on === '1';
      const delegate = listOwners().find((o) => String(o.id) === String(req.body.delegateId));
      const a = orders.setAway(on, { user: req.actor.name, until: String(req.body.until || '').trim() || null,
        delegateId: delegate ? delegate.id : null, delegateName: delegate ? delegate.name : null, copyMe: req.body.copyMe === '1', lock: req.body.lock === '1' });
      const text = on ? `${venueName ? `${venueName}: ` : ''}${req.actor.name} is away${a.until ? ` until ${a.until}` : ''}. ${a.delegateName} is covering: order approvals, delivery problems and vendor follow-ups go to ${a.delegateName}${a.copyMe ? ` (copied to the other owners)` : ''}.${a.lock ? ' Orders are locked to the app suggestion.' : ''} Unusual orders still need two owners.`
        : `${venueName ? `${venueName}: ` : ''}Away mode is off (${req.actor.name}). Texts go to all owners again.`;
      // Everyone hears about the switch, whatever the routing was.
      if (deps.notifyAllOwners) await Promise.resolve(deps.notifyAllOwners(text)).catch(() => {});
      else if (notifyOwners) await Promise.resolve(notifyOwners(text)).catch(() => {});
      bounce(res, '/stock/orders', 'ok', on ? `Away mode is on. ${a.delegateName} is covering.` : 'Away mode is off.');
    } catch (err) { bounce(res, '/stock/orders', 'error', err.message); }
  });
  // Owner-only: a heavy weekend adds a percentage to every line. A waiting order is re-sent for approval.
  app.post('/stock/orders/:id/boost', inv, async (req, res) => {
    const id = Number(req.params.id);
    if (!req.actor.isOwner) return bounce(res, `/stock/orders/${id}`, 'error', 'Only an owner can boost an order.');
    try {
      const before = orders.getOrder(id);
      const o = orders.applyBoost(id, Number(req.body.pct), { note: String(req.body.note || '').trim().slice(0, 80), user: req.actor.name });
      if (before && before.status === 'pending' && notifyOwners) {
        const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0];
        await Promise.resolve(notifyOwners(`${req.actor.name} changed the boost on this order. Earlier approvals no longer count.\n${orders.approvalText(o, `${proto}://${req.get('host')}/stock/orders/${id}`)}`)).catch(() => {});
      }
      bounce(res, `/stock/orders/${id}`, 'ok', o.boost_pct ? `Boosted +${o.boost_pct}%.` : 'Back to normal quantities.');
    } catch (err) { bounce(res, `/stock/orders/${id}`, 'error', err.message); }
  });

  app.get('/stock/orders/:id', inv, (req, res) => {
    const o = orders.getOrder(Number(req.params.id));
    if (!o) return bounce(res, '/stock/orders', 'error', 'Order not found.');
    const lineQty = (l) => (l.units_per_case && ['beer', 'cider'].includes(l.category) && l.units % l.units_per_case === 0 ? `${l.units / l.units_per_case} cs` : `${l.units} ${esc(l.unit_label)}`);
    const rows = o.lines.map((l) => `<tr><td>${esc(l.name)}${l.sku ? ` <span class="muted">· item ${esc(l.sku)}</span>` : ''}${l.base_units != null && l.base_units !== l.units ? `<div class="muted" style="font-size:12px">normally ${l.base_units}</div>` : ''}</td><td class="num">${lineQty(l)}</td>
      <td class="num hide-sm">${l.unit_cost_cents != null ? money(Math.round(l.units * l.unit_cost_cents)) : '—'}</td></tr>`).join('');
    const btn = (action, label, cls = '', confirmMsg = '') => `<form method="POST" action="/stock/orders/${o.id}/${action}" style="display:inline"${confirmMsg ? ` onsubmit="return confirm('${confirmMsg}')"` : ''}><button type="submit" class="${cls}">${label}</button></form>`;
    const live = ['approved', 'placed'].includes(o.status);
    const conf = orders.latestConfirmation(o.id);
    const CH = { less: 'confirmed fewer', more: 'confirmed more', removed: 'NOT confirmed', added: 'added by vendor' };
    const diff = conf ? orders.expectedLines(o.id) : [];
    const fus = orders.listFollowups({ orderId: o.id }).filter((f) => ['pending', 'failed', 'sending', 'sent'].includes(f.status));
    const fuHtml = fus.map((f) => `<div class="error-banner" style="margin:8px 0">${f.kind === 'no_confirmation'
      ? `No confirmation has come back for this order${f.placed_at ? ` (placed ${esc(new Date(f.placed_at).toISOString().slice(0, 16).replace('T', ' '))} UTC)` : ''}. It may not have gone through.`
      : `The confirmation is missing: ${f.detail.map((d) => `${esc(d.name)} (ordered ${d.ordered}, ${d.confirmed ? `confirmed ${d.confirmed}` : 'not confirmed'})`).join('; ')}.`}
      ${f.status === 'sent' ? `<br><strong>Emailed to ${esc(f.rep_email || '')}</strong>${f.resolved_by ? ` (approved by ${esc(f.resolved_by)})` : ''}.`
        : (f.status === 'failed' ? `<br>Last try failed: ${esc(f.error || '')}` : '')}
      ${f.status !== 'sent' && f.status !== 'sending' && req.actor.isOwner ? `<form method="POST" action="/stock/followups/${f.id}/yes" style="display:inline"><button type="submit">${f.rep_email ? `Email ${esc(f.rep_email)}` : 'No rep email saved'}</button></form> <form method="POST" action="/stock/followups/${f.id}/no" style="display:inline"><button type="submit" class="secondary-btn">Ignore</button></form>` : ''}</div>`).join('');
    const confirmHtml = live ? `
      <h3>Vendor confirmation${confBadge(o.id)}</h3>
      ${fuHtml}
      ${conf ? `<p class="subtitle">Confirmation${conf.confirmation_number ? ` ${esc(conf.confirmation_number)}` : ''} recorded by ${esc(conf.created_by || '')}. ${diff.some((d) => d.change) ? 'It differs from what you ordered:' : 'It matches your order.'}</p>
        ${diff.some((d) => d.change) ? `<table class="stock"><tr><th>Product</th><th class="num">Ordered</th><th class="num">Confirmed</th><th></th></tr>${diff.filter((d) => d.change).map((d) => `<tr><td>${esc(d.name)}</td><td class="num">${d.ordered}</td><td class="num">${d.confirmed}</td><td class="neg">${CH[d.change]}</td></tr>`).join('')}</table>` : ''}` :
        `<p class="subtitle">${o.confirmation_trust === 'trusted' ? `${esc(o.vendor_name)}'s confirmations are normally right, so the delivery check expects what they confirm.` : `${esc(o.vendor_name)}'s confirmations can be wrong. Add it anyway to see what changed, and check every line at delivery.`}</p>`}
      <details ${conf ? '' : 'open'}><summary>${conf ? 'Replace the confirmation' : 'Add the vendor confirmation'}</summary>
        <form method="POST" action="/stock/orders/${o.id}/confirmation" enctype="multipart/form-data">
          <div class="row-form"><input type="file" name="doc" accept="image/*" /> <span class="muted">a photo or screenshot, or paste the text:</span></div>
          <textarea name="pasted" rows="4" style="width:100%" placeholder="Paste the confirmation email text here"></textarea>
          <p><button type="submit">Read confirmation</button></p>
        </form></details>
      <form method="GET" action="/stock/orders/${o.id}/receive"><p><button type="submit">Delivery arrived: check it in</button></p></form>` : '';
    page(req, res, `Order #${o.id} · ${o.vendor_name}`, `
      ${banner(req)}
      <p class="subtitle">Status: <strong>${esc(o.status)}</strong> · ${o.lines.length} items · about ${money(o.totalCents)}${o.unknownCost ? ` (+${o.unknownCost} with no cost)` : ''} · saved by ${esc(o.created_by || '')}</p>
      ${o.boost_pct ? `<p class="subtitle"><strong>Heavy weekend +${o.boost_pct}%</strong>${o.boost_note ? ` (${esc(o.boost_note)})` : ''}. Normal quantities are shown under each line.</p>` : ''}
      ${o.away_made ? '<p class="muted">Built while away mode was locking quantities to the app suggestion.</p>' : ''}
      ${o.blocked ? `<div class="error-banner"><strong>Blocked.</strong> ${o.flagList.map((f) => esc(f.text)).join(' ')} This order cannot be approved.</div>`
        : (o.flagList.length ? `<div class="error-banner"><strong>This looks unusual:</strong> ${o.flagList.map((f) => esc(f.text)).join(' ')}${o.approvals_needed > 1 ? ` It needs two different owners to approve${o.first_approver ? ` (${esc(o.first_approver)} has approved, one more needed)` : ''}.` : ''}</div>` : '')}
      <table class="stock"><tr><th>Product</th><th class="num">Qty</th><th class="num hide-sm">Est.</th></tr>${rows}</table>
      ${['draft', 'pending'].includes(o.status) && req.actor.isOwner ? `<form method="POST" action="/stock/orders/${o.id}/boost" class="row-form">
        <label>Busy weekend? <select name="pct">${[0, 25, 50, 100].map((n) => `<option value="${n}" ${Number(o.boost_pct || 0) === n ? 'selected' : ''}>${n ? `+${n}%` : 'normal'}</option>`).join('')}</select></label>
        <input name="note" placeholder="why (e.g. July 4th weekend)" value="${esc(o.boost_note || '')}" /><button type="submit" class="secondary-btn">Apply</button></form>` : ''}
      ${confirmHtml}
      <h3>To send</h3>
      <p class="subtitle">${esc(METHODS[o.order_method] || '')}${o.order_day ? ` · ${esc(o.order_day)}` : ''}. Copy this into the email or portal, then mark it placed so next week's suggestions count it as on its way.</p>
      <textarea readonly rows="${Math.min(20, o.lines.length + 3)}" style="width:100%" onclick="this.select()">${esc(orders.orderText(o))}</textarea>
      ${o.status === 'draft' ? `<p class="subtitle">${o.order_method === 'email' && o.rep_email ? `Once an owner approves, it is emailed to ${esc(o.rep_email)}.` : `${esc(o.vendor_name)} has no rep email set (or takes ${esc(o.order_method)} orders), so after approval you place it yourself.`}</p>` : ''}
      ${o.status === 'pending' ? `<div class="error-banner">Waiting for an owner. Texted ${esc(new Date(o.requested_at).toISOString().slice(0, 16).replace('T', ' '))} UTC by ${esc(o.requested_by || '')}.</div>` : ''}
      ${o.status === 'approved' && o.send_error && o.send_error !== '__sending__' ? `<div class="error-banner">Approved by ${esc(o.approved_by || '')}, but not emailed: ${esc(o.send_error)}</div>` : ''}
      <p>${o.status === 'draft' ? btn('request', 'Send to owners for approval') : ''}
        ${o.status === 'pending' && req.actor.isOwner ? btn('approve', o.order_method === 'email' && o.rep_email ? 'Approve and email rep' : 'Approve') + btn('deny', 'Cancel', 'secondary-btn') : ''}
        ${o.status === 'approved' && o.order_method === 'email' && o.rep_email && req.actor.isOwner && !o.sent_at ? btn('resend', 'Email the rep again') : ''}
        ${['draft', 'approved'].includes(o.status) ? btn('placed', o.status === 'draft' ? 'I placed it myself' : 'Mark as placed', 'secondary-btn') : ''}${o.status === 'placed' ? btn('received', 'Mark as received', 'secondary-btn') : ''}
        ${['draft', 'pending', 'approved', 'placed'].includes(o.status) ? btn('cancel', 'Cancel order', 'danger', 'Cancel this order?') : ''}</p>
      <p><a href="/stock/orders">Back to weekly orders</a></p>`, { current: 'orders' });
  });
  const orderAction = (name, fn, msg) => app.post(`/stock/orders/:id/${name}`, inv, (req, res) => {
    const id = Number(req.params.id);
    try { fn(id, req.actor.name); bounce(res, `/stock/orders/${id}`, 'ok', msg); }
    catch (err) { bounce(res, `/stock/orders/${id}`, 'error', err.message); }
  });
  orderAction('placed', (id, who) => orders.markPlaced(id, who), 'Marked as placed.');
  orderAction('received', (id) => orders.markReceived(id), 'Marked as received.');
  orderAction('cancel', (id) => orders.cancelOrder(id), 'Order cancelled.');

  // ----- Follow-ups to a rep (after an owner says yes) -----
  const followupAction = (decision) => async (req, res) => {
    const id = Number(req.params.id); const f = orders.getFollowup(id);
    const back = f ? `/stock/orders/${f.order_id}` : '/stock/orders';
    if (!req.actor.isOwner) return bounce(res, back, 'error', 'Only an owner can email a vendor rep from here.');
    const r = await orders.resolveFollowup(id, decision, req.actor.name);
    const text = orders.followupOutcomeText(r, decision, req.actor.name);
    if (r.ok && notifyOwners) await Promise.resolve(notifyOwners(text)).catch(() => {});
    bounce(res, back, r.ok ? 'ok' : 'error', text);
  };
  app.post('/stock/followups/:id/yes', inv, followupAction('YES'));
  app.post('/stock/followups/:id/no', inv, followupAction('NO'));

  // ----- Orders mailbox -----
  if (inbox) {
    const STATUS = { confirmed: ['✓ confirmed', 'pos'], needs_review: ['needs a look', 'neg'], unmatched_vendor: ['vendor unknown', 'neg'], no_order: ['no order to match', 'neg'], no_lines: ['nothing to read', 'muted'], ignored: ['ignored', 'muted'], error: ['error', 'neg'] };
    app.get('/stock/inbox', inv, (req, res) => {
      const st = inbox.status();
      const rows = inbox.listEmails().map((e) => { const [label, cls] = STATUS[e.status] || [e.status, 'muted'];
        return `<tr><td><a href="/stock/inbox/${e.id}">${esc(e.subject || '(no subject)')}</a><div class="muted" style="font-size:12px">${esc(e.from_addr || '')} · ${esc(new Date(e.received_at).toISOString().slice(0, 16).replace('T', ' '))} UTC${e.vendor_name ? ` · ${esc(e.vendor_name)}` : ''}${e.order_id ? ` · <a href="/stock/orders/${e.order_id}">order #${e.order_id}</a>` : ''}</div></td>
        <td class="${cls}">${label}<div class="muted" style="font-size:12px">${esc(e.detail || '')}</div></td></tr>`; }).join('');
      const senders = inbox.listSenders();
      const vendors = ledger.listVendors();
      page(req, res, 'Orders mailbox', `
        ${banner(req)}
        <p class="subtitle">Vendors (and DSDLink) send their order confirmations to one mailbox. Each one is read, matched to your order, and checked: anything left off the confirmation is texted to the owners, who can reply YES to email the rep.</p>
        ${st.configured ? `<p class="subtitle">${st.lastPoll ? (st.lastPoll.error ? `<span class="neg">Last check failed: ${esc(st.lastPoll.error)}</span>` : `Last checked ${esc(new Date(st.lastPoll.at).toISOString().slice(11, 16))} UTC, ${st.lastPoll.count} new.`) : 'Checks every few minutes.'}</p>
          <form method="POST" action="/stock/inbox/poll"><button type="submit">Check the mailbox now</button></form>`
          : '<div class="error-banner">The mailbox is not connected yet. Set IMAP_HOST, IMAP_USER and IMAP_PASS on the server (see setup steps).</div>'}
        <h3>Emails</h3>
        ${rows ? `<table class="stock">${rows}</table>` : '<p class="subtitle">Nothing has arrived yet.</p>'}
        <h3>Who is who</h3>
        <p class="subtitle">Learned automatically from the first confirmation. Add one by hand if you like (an address like rep@vendor.com).</p>
        ${senders.length ? `<table class="stock">${senders.map((x) => `<tr><td>${esc(x.sender)}</td><td>${esc(x.vendor_name)}</td><td class="num"><form method="POST" action="/stock/inbox/senders/remove" style="display:inline"><input type="hidden" name="sender" value="${esc(x.sender)}" /><button type="submit" class="secondary-btn">Remove</button></form></td></tr>`).join('')}</table>` : ''}
        <form method="POST" action="/stock/inbox/senders" class="row-form"><input name="sender" placeholder="rep@vendor.com" required />
          <select name="vendorId">${vendors.map((v) => `<option value="${v.id}">${esc(v.name)}</option>`).join('')}</select><button type="submit">Add</button></form>`, { current: 'inbox' });
    });
    app.post('/stock/inbox/poll', inv, async (req, res) => {
      const r = await inbox.pollOnce();
      bounce(res, '/stock/inbox', r.ok ? 'ok' : 'error', r.ok ? `Checked: ${(r.results || []).length} new email${(r.results || []).length === 1 ? '' : 's'}.` : r.error);
    });
    app.post('/stock/inbox/senders', inv, (req, res) => {
      try { inbox.setSender(req.body.sender, Number(req.body.vendorId)); bounce(res, '/stock/inbox', 'ok', 'Saved.'); }
      catch (err) { bounce(res, '/stock/inbox', 'error', err.message); }
    });
    app.post('/stock/inbox/senders/remove', inv, (req, res) => { inbox.removeSender(req.body.sender); bounce(res, '/stock/inbox', 'ok', 'Removed.'); });

    app.get('/stock/inbox/:id', inv, (req, res) => {
      const e = inbox.getEmail(Number(req.params.id));
      if (!e) return bounce(res, '/stock/inbox', 'error', 'Email not found.');
      let lines = []; try { lines = e.extracted ? JSON.parse(e.extracted) : []; } catch (err) { lines = []; }
      const vendors = ledger.listVendors();
      const live = db_liveOrders(e.vendor_id);
      const products = ledger.listProducts();
      const [label, cls] = STATUS[e.status] || [e.status, 'muted'];
      const vendor = e.vendor_id ? ledger.getVendor(e.vendor_id) : null;
      const order = e.order_id ? orders.getOrder(e.order_id) : null;
      const matches = lines.length ? inbox.matchLines(lines, vendor, order) : { matched: [], unmatched: [] };
      const options = (sel) => '<option value="">— skip this line —</option>' + products.map((p) => `<option value="${p.id}" ${String(sel) === String(p.id) ? 'selected' : ''}>${esc(p.name)}</option>`).join('');
      const rows = lines.map((line) => {
        const lookup = line.displayName || line.name;
        const known = (vendor && (ledger.findByAlias(vendor.name, line.code) || ledger.findByAlias(vendor.name, line.name))) || bestProductMatch(lookup, order ? order.lines.map((l) => ({ id: l.product_id, name: l.name })) : products) || bestProductMatch(lookup, products);
        return `<div style="border-top:1px solid rgba(128,128,128,.3);padding:10px 0"><div class="muted">${esc(line.name)}${line.code ? ` · code ${esc(line.code)}` : ''}</div>
          <input type="hidden" name="rawName" value="${esc(line.name)}" /><input type="hidden" name="code" value="${esc(line.code || '')}" />
          <div class="row-form"><select name="productId">${options(known ? known.id : '')}</select>
            <label>Confirmed <input name="units" type="number" step="0.01" min="0" value="${esc(String(line.count))}" class="qty" /></label></div></div>`;
      }).join('');
      page(req, res, 'Orders mailbox email', `
        ${banner(req)}
        <p><strong>${esc(e.subject || '(no subject)')}</strong><br><span class="muted">${esc(e.from_addr || '')} · ${esc(new Date(e.received_at).toISOString().slice(0, 16).replace('T', ' '))} UTC</span></p>
        <p class="${cls}">${label}${e.detail ? `: ${esc(e.detail)}` : ''}</p>
        ${e.status === 'confirmed' ? `<p><a href="/stock/orders/${e.order_id}">Open order #${e.order_id}</a></p>` : `
        ${!e.vendor_id ? `<form method="POST" action="/stock/inbox/${e.id}/vendor" class="row-form"><label>Which vendor sent this? <select name="vendorId">${vendors.map((v) => `<option value="${v.id}">${esc(v.name)}</option>`).join('')}</select></label><button type="submit">Save vendor</button></form>` : ''}
        ${lines.length ? `<form method="POST" action="/stock/inbox/${e.id}/confirm">
          <div class="row-form"><label>Which order does this confirm? <select name="orderId">${live.map((o) => `<option value="${o.id}" ${o.id === e.order_id ? 'selected' : ''}>#${o.id} · ${esc(o.vendor_name)} · ${o.line_count} items</option>`).join('')}</select></label>
            <label>Confirmation # <input name="number" value="${esc((lines[0] || {}).invoiceNumber || '')}" /></label></div>
          <p class="subtitle">Match each line to a product. Lines the vendor left off simply do not appear, and the order page will show them as missing.</p>
          ${rows}<p><button type="submit">Save confirmation</button></p></form>` : ''}
        <form method="POST" action="/stock/inbox/${e.id}/retry" style="display:inline"><button type="submit" class="secondary-btn">Read it again</button></form>
        <form method="POST" action="/stock/inbox/${e.id}/ignore" style="display:inline"><button type="submit" class="secondary-btn">Ignore this email</button></form>`}
        <p><a href="/stock/inbox">Back to the mailbox</a></p>`, { current: 'inbox' });
    });
    function db_liveOrders(vendorId) {
      return orders.listOrders(60).filter((o) => ['approved', 'placed'].includes(o.status) && (!vendorId || o.vendor_id === vendorId));
    }
    app.post('/stock/inbox/:id/confirm', inv, async (req, res) => {
      const id = Number(req.params.id); const b = req.body; const arr = (k) => [].concat(b[k] || []);
      try {
        const ids = arr('productId'); const units = arr('units'); const raw = arr('rawName'); const codes = arr('code');
        const rows = ids.map((pid, i) => ({ productId: pid, units: units[i], rawName: raw[i], code: codes[i] }));
        const out = await inbox.confirmReview(id, { orderId: Number(b.orderId), rows, number: String(b.number || '').trim() || null, user: req.actor.name });
        // Safeguard: the email's own extracted lines are the baseline.
        let baseline = null; let vendorName = '';
        try {
          const em = inbox.getEmail(id);
          const extracted = JSON.parse((em && em.extracted) || '[]');
          baseline = { lines: extracted.map((l) => ({ name: l.displayName || l.name, units: Number(l.count), unitCostCents: null })) };
          vendorName = em && em.vendor_id && ledger.getVendor(em.vendor_id) ? ledger.getVendor(em.vendor_id).name : '';
        } catch (e) { baseline = null; }
        await reportConfirmationChanges(req, { baseline, ids, units, vendor: vendorName, kind: 'email' });
        bounce(res, `/stock/orders/${out.order.id}`, out.check.ok ? 'ok' : 'error', out.check.ok ? 'Confirmation saved. It matches the order.' : `Confirmation saved, but ${out.check.missing.length} item${out.check.missing.length === 1 ? ' is' : 's are'} missing or short.`);
      } catch (err) { bounce(res, `/stock/inbox/${id}`, 'error', err.message); }
    });
    app.post('/stock/inbox/:id/ignore', inv, (req, res) => { inbox.ignoreEmail(Number(req.params.id), `Ignored by ${req.actor.name}.`); bounce(res, '/stock/inbox', 'ok', 'Ignored.'); });
    app.post('/stock/inbox/:id/vendor', inv, (req, res) => {
      try { inbox.assignVendor(Number(req.params.id), Number(req.body.vendorId)); bounce(res, `/stock/inbox/${req.params.id}`, 'ok', 'Saved. Future emails from that address go to this vendor.'); }
      catch (err) { bounce(res, `/stock/inbox/${req.params.id}`, 'error', err.message); }
    });
    app.post('/stock/inbox/:id/retry', inv, async (req, res) => {
      try { const r = await inbox.retry(Number(req.params.id)); bounce(res, `/stock/inbox/${req.params.id}`, r.status === 'confirmed' ? 'ok' : 'error', `Result: ${r.status}`); }
      catch (err) { bounce(res, `/stock/inbox/${req.params.id}`, 'error', err.message); }
    });
  }

  // ----- Recipes: menu items made of several products (bombs, cocktails) -----
  const { toServings, OZ_PER_SERVING, LIKELY_RECIPE } = require('./recipes');
  // Ounces a recipe part uses, when it can be worked out (liquor/draft, or anything with a container size).
  const partOz = (c) => (OZ_PER_SERVING[c.category] ? c.servings * OZ_PER_SERVING[c.category]
    : (c.size_ml > 0 && c.servings_per_unit ? (c.servings / c.servings_per_unit) * c.size_ml / 29.5735 : null));
  const ozText = (part) => { const oz = partOz(part); return oz != null ? `${r1(oz)} oz ${esc(part.product_name)}` : `${r1(part.servings)} ${esc(part.product_name)}`; };

  // Flavored bombs ("Orange Bomb") share one recipe shape: 1.5 oz of that flavor of vodka (the standard pour) + 2.5 oz Red Bull.
  // The vodka is a generic "<Flavor> Vodka" product so the brand (Smirnoff, Pinnacle...) can change.
  const NOT_FLAVORED = /^(j[aä]ger|jagermeister|car)$/i;
  function bombFlavor(itemName) {
    const m = String(itemName || '').trim().match(/^(.*?)\s+bombs?$/i);
    return m && m[1] && !NOT_FLAVORED.test(m[1].trim()) ? m[1].trim() : null;
  }
  function flavorProduct(flavor, products) {
    const lc = flavor.toLowerCase();
    return products.find((p) => p.name.toLowerCase() === `${lc} vodka`) || products.find((p) => p.name.toLowerCase() === lc)
      || bestProductMatch(`${flavor} vodka`, products.filter((p) => p.category === 'liquor')) || null;
  }
  const redBullProduct = (products) => products.find((p) => /^red bull$/i.test(p.name)) || null;

  app.get('/stock/recipes', inv, (req, res) => {
    const recipeList = ledger.listRecipes();
    const waiting = recipes ? recipes.pending() : [];
    const has = new Set(recipeList.map((r) => r.toast_item_name.toLowerCase()));
    const recipeGroups = ledger.getRecipeGroups();
    const anyTagged = ledger.listPosItems().some((m) => m.menu_groups);
    const likely = ledger.listPosItems().filter((m) => !has.has(m.toast_item_name.toLowerCase())
      && (anyTagged ? ledger.itemGroups(m).some((g) => recipeGroups.includes(g)) : LIKELY_RECIPE.test(m.toast_item_name)));
    const groupList = ledger.menuGroups();
    const all = ledger.listPosItems().filter((m) => !has.has(m.toast_item_name.toLowerCase()));
    const stockProducts = ledger.listProducts();
    const missingBombVodkas = [...new Set(likely.map((m) => bombFlavor(m.toast_item_name)).filter((f) => f && !flavorProduct(f, stockProducts)).map((f) => `${f} Vodka`))];
    const rows = recipeList.map((r) => `<tr><td><a href="/stock/recipes/edit?item=${encodeURIComponent(r.toast_item_name)}">${esc(r.toast_item_name)}</a></td>
      <td class="muted">${r.parts.map(ozText).join(' + ')}</td></tr>`).join('');
    page(req, res, 'Recipes', `
      ${banner(req)}
      <p class="subtitle">Some menu items use more than one product: a bomb is a shot of one thing plus a splash of another. Give each one a recipe and every sale depletes each ingredient. Anything without a recipe depletes only the single product it is linked to. Mixers you do not track (Red Bull, soda, juice) can simply be left out.</p>
      ${waiting.length ? `<h3>Waiting for approval (${waiting.length})</h3>
        <table class="stock">${waiting.map((w) => { const cur = recipes.currentText(w.item_name); return `<tr><td><strong>${esc(w.item_name)}</strong> = ${esc(w.text)}
          <div class="muted" style="font-size:12px">asked by ${esc(w.requested_by)} · ${esc(w.code)}${cur ? ` · now: ${esc(cur)}` : ''}</div></td>
          <td class="num" style="white-space:nowrap">${req.actor.isOwner ? `<form method="POST" action="/stock/recipes/requests/${w.id}/approve" style="display:inline"><button type="submit">Approve</button></form>
            <form method="POST" action="/stock/recipes/requests/${w.id}/deny" style="display:inline"><button type="submit" class="secondary-btn">Decline</button></form>` : '<span class="muted">an owner decides</span>'}</td></tr>`; }).join('')}</table>` : ''}
      ${missingBombVodkas.length ? `<div class="error-banner" style="background:none;border:1px solid rgba(128,128,128,.5)"><strong>Bomb vodkas not in your stock list yet:</strong> ${missingBombVodkas.map((n) => esc(n)).join(', ')}.
        <form method="POST" action="/stock/recipes/bomb-products" style="display:inline"><button type="submit">Create them</button></form>
        <div class="muted" style="font-size:12px">Each is one generic product (liquor, 17 servings a bottle), so it works whether you pour Smirnoff or Pinnacle. When an invoice arrives, link either brand to it.</div></div>` : ''}
      <p class="subtitle"><strong>${recipeList.length} of ${recipeList.length + likely.length}</strong> drinks that need a recipe have one.${anyTagged ? ` (Drinks = Toast menu groups ${recipeGroups.map((g) => esc(g)).join(', ') || 'none chosen'}.)` : ' (Picked by name until you tag menu groups below.)'}</p>
      ${likely.length ? `<h3>Still need a recipe (${likely.length})</h3>
        <p class="subtitle">Until each has a recipe, it depletes whatever single product it was linked to, which is probably wrong.</p>
        <table class="stock">${likely.map((m) => `<tr><td>${esc(m.toast_item_name)}</td><td class="num"><a href="/stock/recipes/edit?item=${encodeURIComponent(m.toast_item_name)}">Add recipe</a></td></tr>`).join('')}</table>` : ''}
      <h3>Recipes (${recipeList.length})</h3>
      ${rows ? `<table class="stock">${rows}</table>` : '<p class="subtitle">None yet.</p>'}
      ${req.actor.isOwner ? `<details ${recipeList.length ? '' : 'open'}><summary><strong>Paste a list of recipes</strong></summary>
        <p class="subtitle">One drink per line: <code>Orange Bomb = 1.5 oz Orange Vodka + 2.5 oz Red Bull</code>. Ounces work for liquor, draft, and anything with a can or bottle size on file; otherwise use servings (<code>1 serving</code>) or <code>1 can</code>. You see exactly what will be saved before anything changes.</p>
        <form method="POST" action="/stock/recipes/paste"><textarea name="text" rows="8" style="width:100%" placeholder="Orange Bomb = 1.5 oz Orange Vodka + 2.5 oz Red Bull&#10;Baby Guinness = 1 oz Kahlua + 0.5 oz Baileys"></textarea><p><button type="submit">Check these recipes</button></p></form></details>
        <details><summary><strong>Which Toast menu groups are drinks?</strong></summary>
          <p class="subtitle">Upload Toast's <em>All levels.csv</em> from a Product Mix export so each item knows its menu group. Then tick the groups whose items need recipes.</p>
          <form method="POST" action="/stock/recipes/groups/import" enctype="multipart/form-data" class="row-form"><input type="file" name="csv" accept=".csv,text/csv" required /><button type="submit">Read menu groups</button></form>
          ${groupList.length ? `<form method="POST" action="/stock/recipes/groups/save">${groupList.map((g) => `<label style="display:block"><input type="checkbox" name="group" value="${esc(g.name)}" ${recipeGroups.includes(g.name) ? 'checked' : ''} /> ${esc(g.name)} <span class="muted">(${g.items} items)</span></label>`).join('')}<p><button type="submit">Save</button></p></form>` : ''}</details>` : ''}
      <h3>Add a recipe for another item</h3>
      <form method="GET" action="/stock/recipes/edit" class="row-form"><input name="item" list="posnames" placeholder="Menu item name" required style="min-width:220px" />
        <datalist id="posnames">${all.map((m) => `<option value="${esc(m.toast_item_name)}"></option>`).join('')}</datalist><button type="submit">Start</button></form>`, { current: 'recipes' });
  });

  const settleRecipe = (decision) => async (req, res) => {
    if (!req.actor.isOwner) return bounce(res, '/stock/recipes', 'error', 'Only an owner can approve a drink recipe.');
    const id = Number(req.params.id);
    const result = decision === 'YES' ? recipes.approve(id, req.actor.name) : recipes.deny(id, req.actor.name);
    const text = recipes.outcomeText(result, decision, req.actor.name);
    if (result.ok && notifyOwners) await Promise.resolve(notifyOwners(text)).catch(() => {});
    bounce(res, '/stock/recipes', result.ok ? 'ok' : 'error', text);
  };
  if (recipes) {
    app.post('/stock/recipes/requests/:id/approve', inv, settleRecipe('YES'));
    app.post('/stock/recipes/requests/:id/deny', inv, settleRecipe('NO'));
  }

  app.post('/stock/recipes/bomb-products', inv, (req, res) => {
    try {
      const have = new Set(ledger.listRecipes().map((r) => r.toast_item_name.toLowerCase()));
      const products = ledger.listProducts(); const made = [];
      for (const m of ledger.listPosItems()) {
        const f = LIKELY_RECIPE.test(m.toast_item_name) && !have.has(m.toast_item_name.toLowerCase()) ? bombFlavor(m.toast_item_name) : null;
        if (!f || flavorProduct(f, products.concat(made.map((n) => ({ name: n, category: 'liquor' }))))) continue;
        const name = `${f} Vodka`; ledger.addProduct({ name, category: 'liquor', unitLabel: 'bottle', servingsPerUnit: 17 }); made.push(name);
      }
      bounce(res, '/stock/recipes', 'ok', made.length ? `Created: ${made.join(', ')}.` : 'Nothing to create.');
    } catch (err) { bounce(res, '/stock/recipes', 'error', err.message); }
  });

  const ownerRecipes = (req, res) => { if (req.actor.isOwner) return true; bounce(res, '/stock/recipes', 'error', 'Only an owner can do that.'); return false; };

  app.post('/stock/recipes/groups/import', inv, upload.single('csv'), (req, res) => {
    if (!ownerRecipes(req, res)) return;
    if (!req.file) return bounce(res, '/stock/recipes', 'error', 'Choose the All levels.csv file.');
    try {
      const rows = parseCsv(req.file.buffer.toString('utf8')); const head = rows.shift() || [];
      const col = (n) => head.findIndex((h) => h.trim().toLowerCase() === n);
      const iItem = head.findIndex((h) => /^item\b/i.test(h.trim())); const iGroup = col('menu group');
      if (iItem < 0 || iGroup < 0) throw new Error('That does not look like the All levels export (it needs "Menu group" and "Item" columns).');
      const byItem = new Map();
      for (const r of rows) {
        const name = String(r[iItem] || '').trim(); const g = String(r[iGroup] || '').trim();
        if (!name || !g) continue;
        (byItem.get(name) || byItem.set(name, []).get(name)).push(g);
      }
      const tagged = ledger.tagMenuGroups([...byItem].map(([name, groups]) => ({ name, groups })));
      bounce(res, '/stock/recipes', 'ok', `Tagged ${tagged} items with their menu groups. Now tick the groups that are drinks.`);
    } catch (err) { bounce(res, '/stock/recipes', 'error', err.message); }
  });
  app.post('/stock/recipes/groups/save', inv, (req, res) => {
    if (!ownerRecipes(req, res)) return;
    ledger.setRecipeGroups([].concat(req.body.group || []));
    bounce(res, '/stock/recipes', 'ok', 'Saved.');
  });

  // Paste -> preview -> confirm. Nothing is saved until the owner confirms the preview.
  app.post('/stock/recipes/paste', inv, (req, res) => {
    if (!ownerRecipes(req, res)) return;
    const text = String(req.body.text || '');
    const parsed = require('./recipes').parseRecipeText(text, ledger.listProducts());
    if (!parsed.length) return bounce(res, '/stock/recipes', 'error', 'Paste at least one recipe line.');
    const bad = parsed.filter((x) => x.errors.length);
    const has = new Set(ledger.listRecipes().map((r) => r.toast_item_name.toLowerCase()));
    const pretty = (parts) => parts.map((p) => { const prod = ledger.getProduct(p.productId); return prod ? ozText({ servings: p.servings, category: prod.category, size_ml: prod.size_ml, servings_per_unit: prod.servings_per_unit, product_name: prod.name }) : esc(p.name); }).join(' + ');
    if (bad.length) {
      return page(req, res, 'Fix these recipes', `
        <div class="error-banner">Nothing was saved. Fix the lines below and check again.</div>
        ${parsed.map((x) => `<p><strong>${esc(x.item)}</strong>${x.errors.length ? x.errors.map((e) => `<br><span class="neg">${esc(e)}</span>`).join('') : ` <span class="pos">ok</span>: ${pretty(x.parts)}`}</p>`).join('')}
        <form method="POST" action="/stock/recipes/paste"><textarea name="text" rows="10" style="width:100%">${esc(text)}</textarea><p><button type="submit">Check again</button></p></form>`, { current: 'recipes' });
    }
    const payload = JSON.stringify(parsed.map((x) => ({ item: x.item, parts: x.parts.map((p) => ({ productId: p.productId, servings: p.servings })) })));
    const unknownItems = parsed.filter((x) => !ledger.listPosItems().some((m) => m.toast_item_name.toLowerCase() === x.item.toLowerCase()));
    page(req, res, 'Check these recipes', `
      <p class="subtitle">${parsed.length} recipe${parsed.length === 1 ? '' : 's'} ready. Look them over, then save.</p>
      <table class="stock">${parsed.map((x) => `<tr><td><strong>${esc(x.item)}</strong>${has.has(x.item.toLowerCase()) ? ' <span class="neg">replaces its current recipe</span>' : ''}</td><td class="muted">${pretty(x.parts)}</td></tr>`).join('')}</table>
      ${unknownItems.length ? `<p class="muted">${unknownItems.map((x) => esc(x.item)).join(', ')} ${unknownItems.length === 1 ? 'is' : 'are'} not in your Toast item list yet. The recipe is kept and starts counting when a sale with exactly that name is imported.</p>` : ''}
      <form method="POST" action="/stock/recipes/paste/confirm"><input type="hidden" name="data" value="${esc(payload)}" /><button type="submit">Save ${parsed.length} recipe${parsed.length === 1 ? '' : 's'}</button> <a href="/stock/recipes">Cancel</a></form>`, { current: 'recipes' });
  });
  app.post('/stock/recipes/paste/confirm', inv, (req, res) => {
    if (!ownerRecipes(req, res)) return;
    try {
      const list = JSON.parse(String(req.body.data || '[]'));
      if (!Array.isArray(list) || !list.length || list.length > 200) throw new Error('Nothing to save.');
      let retired = 0;
      ledger.db.transaction(() => {
        for (const x of list) {
          const parts = (x.parts || []).map((p) => ({ productId: Number(p.productId), servings: Number(p.servings) }));
          if (!x.item || !parts.length || parts.some((p) => !ledger.getProduct(p.productId) || !(p.servings > 0))) throw new Error(`The recipe for ${x.item || 'one drink'} is not valid. Paste it again.`);
          if (ledger.setRecipe(String(x.item), parts, { retirePlaceholder: true }).retiredProduct) retired++;
        }
      })();
      bounce(res, '/stock/recipes', 'ok', `Saved ${list.length} recipe${list.length === 1 ? '' : 's'}.${retired ? ` ${retired} placeholder product${retired === 1 ? '' : 's'} retired.` : ''}`);
    } catch (err) { bounce(res, '/stock/recipes', 'error', err.message); }
  });

  app.get('/stock/recipes/edit', inv, (req, res) => {
    const name = String(req.query.item || '').trim();
    if (!name) return bounce(res, '/stock/recipes', 'error', 'Pick a menu item.');
    const item = ledger.listPosItems().find((m) => m.toast_item_name.toLowerCase() === name.toLowerCase());
    const parts = item ? ledger.recipeParts(item.id) : [];
    const products = ledger.listProducts().filter((p) => !(item && p.id === item.product_id && !parts.length && p.name.toLowerCase() === name.toLowerCase()));
    // A flavored bomb with no recipe yet starts from the standard one; every number can be changed.
    const flavor = !parts.length ? bombFlavor(name) : null;
    const fp = flavor ? flavorProduct(flavor, products) : null; const rb = flavor ? redBullProduct(products) : null;
    const prefill = flavor ? [{ pid: fp ? fp.id : '', amt: 1.5, unit: 'oz' }, { pid: rb ? rb.id : '', amt: 2.5, unit: 'oz' }] : [];
    const notes = [];
    if (flavor && !fp) notes.push(`There is no "${flavor} Vodka" product yet. <a href="/stock/recipes">Create the bomb vodkas</a> first.`);
    if (flavor && !rb) notes.push('There is no product named "Red Bull". Add it (a can) first.');
    if (flavor && rb && !(rb.size_ml > 0)) notes.push(`Set the Red Bull can size (oz) on <a href="/stock/products/${rb.id}">its product page</a>, so 2.5 oz can be worked out.`);
    const blank = Math.max(2, 5 - parts.length - prefill.length);
    const rowsData = [...prefill, ...parts.map((c) => ({ pid: c.product_id, amt: partOz(c) != null ? Math.round(partOz(c) * 100) / 100 : r1(c.servings), unit: partOz(c) != null ? 'oz' : 'servings' })),
      ...Array.from({ length: blank }, () => ({ pid: '', amt: '', unit: 'oz' }))];
    const opts = (sel) => '<option value="">—</option>' + Object.keys(CATEGORY_LABELS).map((c) => {
      const list = products.filter((p) => p.category === c); if (!list.length) return '';
      return `<optgroup label="${esc(CATEGORY_LABELS[c])}">${list.map((p) => `<option value="${p.id}" ${String(sel) === String(p.id) ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</optgroup>`;
    }).join('');
    const placeholder = item ? ledger.getProduct(item.product_id) : null;
    page(req, res, `Recipe: ${name}`, `
      ${banner(req)}
      ${flavor ? `<p class="subtitle"><strong>Standard bomb:</strong> 1.5 oz ${esc(flavor)} vodka + 2.5 oz Red Bull. Change anything that is different.</p>` : ''}${notes.map((n) => `<div class="error-banner">${n}</div>`).join('')}
      <p class="subtitle">What goes into one <strong>${esc(name)}</strong>. Liquor and draft can be entered in ounces (a standard pour is 1.5 oz); anything else in servings (a bottle of beer is 1 serving). Leave out ingredients you do not track.</p>
      <form method="POST" action="/stock/recipes/save">
        <input type="hidden" name="item" value="${esc(name)}" />
        ${rowsData.map((r) => `<div class="row-form"><select name="productId">${opts(r.pid)}</select>
          <input name="amount" type="number" step="0.01" min="0" class="qty" value="${r.amt}" placeholder="amount" />
          <select name="unit"><option value="oz" ${r.unit === 'oz' ? 'selected' : ''}>oz</option><option value="servings" ${r.unit === 'servings' ? 'selected' : ''}>servings</option></select></div>`).join('')}
        ${placeholder && !parts.length ? `<label style="display:block;margin:8px 0"><input type="checkbox" name="retire" value="1" checked /> Retire the placeholder product "${esc(placeholder.name)}" if nothing else uses it</label>` : ''}
        <p><button type="submit">Save recipe</button>${parts.length ? ' <button type="submit" name="remove" value="1" class="danger" onclick="return confirm(\'Remove this recipe?\')">Remove recipe</button>' : ''}</p>
      </form>
      <p><a href="/stock/recipes">Back to recipes</a></p>`, { current: 'recipes' });
  });

  app.post('/stock/recipes/save', inv, (req, res) => {
    const name = String(req.body.item || '').trim(); const b = req.body; const arr = (k) => [].concat(b[k] || []);
    try {
      if (b.remove) { ledger.setRecipe(name, []); return bounce(res, '/stock/recipes', 'ok', `Recipe for ${name} removed. It depletes its single linked product again.`); }
      const ids = arr('productId'); const amts = arr('amount'); const units = arr('unit'); const parts = [];
      ids.forEach((pid, i) => {
        if (!pid) return;
        const product = ledger.getProduct(Number(pid));
        if (!product) throw new Error('Unknown ingredient.');
        parts.push({ productId: product.id, servings: toServings(product, amts[i], units[i]) });
      });
      if (!parts.length) throw new Error('Add at least one ingredient (or use Remove recipe).');
      const out = ledger.setRecipe(name, parts, { retirePlaceholder: b.retire === '1' });
      bounce(res, '/stock/recipes', 'ok', `Recipe saved for ${name}.${out.retiredProduct ? ` The placeholder product "${out.retiredProduct}" was archived.` : ''}`);
    } catch (err) { bounce(res, `/stock/recipes/edit?item=${encodeURIComponent(name)}`, 'error', err.message); }
  });

  // ----- Idle items (nothing sold in 90 days) -----
  app.get('/stock/idle', inv, (req, res) => {
    const { stale, items } = idle.candidates({ days: idleDays });
    const pend = idle.pending();
    const pendRows = pend.map((r) => `<tr><td>${esc(r.name)}<div class="muted" style="font-size:12px">${r.idle_days} days idle · asked ${esc(new Date(r.asked_at).toISOString().slice(0, 10))} · ${esc(idle.codeOf(r.id))}</div></td>
      <td class="num" style="white-space:nowrap"><form method="POST" action="/stock/idle/${r.id}/archive" style="display:inline"><button type="submit">Archive</button></form>
        <form method="POST" action="/stock/idle/${r.id}/keep" style="display:inline"><button type="submit" class="secondary-btn">Keep</button></form></td></tr>`).join('');
    const rows = items.map((c) => `<tr><td><a href="/stock/products/${c.product.id}">${esc(c.product.name)}</a></td>
      <td class="num">${c.idleDays}d</td><td class="num hide-sm">${c.stockUnits > 0 ? esc(unitsText(c.product.stock_servings, c.product)) : '—'}</td><td class="num hide-sm">${money(c.valueCents)}</td></tr>`).join('');
    page(req, res, 'Idle items', `
      ${banner(req)}
      <p class="subtitle">Items with no sale in ${idleDays} days. Every Monday the owners get a text listing new ones; reply YES I# to archive or NO I# to keep. Archived items drop out of counts and orders, and come back by themselves if they sell again.</p>
      ${stale ? `<div class="error-banner">${esc(stale.reason)}</div>` : ''}
      ${pend.length ? `<h3>Waiting for an answer (${pend.length})</h3><table class="stock">${pendRows}</table>` : ''}
      <h3>Idle now, not asked yet (${items.length})</h3>
      ${rows ? `<table class="stock"><tr><th>Product</th><th class="num">Idle</th><th class="num hide-sm">On hand</th><th class="num hide-sm">Value</th></tr>${rows}</table>
        <form method="POST" action="/stock/idle/ask"><p><button type="submit">Text the owners about these now</button></p></form>`
        : '<p class="subtitle">Nothing idle right now.</p>'}`, { current: 'idle' });
  });

  app.post('/stock/idle/ask', inv, async (req, res) => {
    try {
      const out = await runIdleCheck();
      bounce(res, '/stock/idle', out.ok ? 'ok' : 'error', out.message);
    } catch (err) { bounce(res, '/stock/idle', 'error', err.message); }
  });
  const idleAction = (name, decision, msg) => app.post(`/stock/idle/:id/${name}`, inv, (req, res) => {
    const out = idle.resolve(Number(req.params.id), decision, req.actor.name);
    if (!out.ok) return bounce(res, '/stock/idle', 'error', out.already ? `Already ${out.already}${out.by ? ` by ${out.by}` : ''}.` : out.error);
    bounce(res, '/stock/idle', 'ok', `${out.request.name}: ${msg}`);
  });
  idleAction('archive', 'archive', 'archived.');
  idleAction('keep', 'keep', 'kept.');

  // Used by the Monday job and the "text the owners now" button.
  async function runIdleCheck() {
    const out = idle.ask({ days: idleDays });
    if (out.stale && !out.created.length) return { ok: false, message: out.stale.reason, ...out };
    if (!out.created.length) return { ok: true, message: 'Nothing new is idle.', ...out };
    if (notifyOwners) await notifyOwners(idle.digestText(out.created, { days: idleDays, remaining: out.remaining, venue: venueName }));
    return { ok: true, message: `Texted the owners about ${out.created.length} item${out.created.length === 1 ? '' : 's'}.`, ...out };
  }
  if (deps.registerIdleJob) deps.registerIdleJob(runIdleCheck);

  // Safeguard shared by the order-confirmation screens: compare the confirmed
  // quantities with what the document said and text the owners about any
  // change. Owners' own edits aren't flagged, and a failure here never blocks
  // saving the confirmation.
  async function reportConfirmationChanges(req, { baseline, ids, units, vendor, kind }) {
    try {
      if (req.actor.isOwner || !notifyOwners) return;
      const products = ledger.listProducts();
      const rows = ids.map((id, i) => ({
        skipped: !id,
        name: (products.find((p) => p.id === Number(id)) || {}).name || '',
        units: Number(units[i]),
        unitCostCents: null,
      }));
      const changes = baseline ? findStockInvoiceChanges(baseline, rows) : null;
      if (changes === null || changes.length) {
        const alertText = formatStockInvoiceAlert(req.actor.name, vendor, changes, kind);
        console.warn(`[inventory] ${alertText.replace(/\n/g, ' | ')}`);
        await Promise.resolve(notifyOwners(alertText)).catch(() => {});
      }
    } catch (err) {
      console.error('Confirmation check failed:', err.message);
    }
  }

  // ----- Order confirmations and delivery checks -----
  const orderLive = (o) => o && ['approved', 'placed'].includes(o.status);

  app.post('/stock/orders/:id/confirmation', inv, upload.single('doc'), async (req, res) => {
    const id = Number(req.params.id); const o = orders.getOrder(id);
    if (!orderLive(o)) return bounce(res, '/stock/orders', 'error', 'Add confirmations to an approved or placed order.');
    const pasted = String(req.body.pasted || '').trim();
    if (!req.file && !pasted) return bounce(res, `/stock/orders/${id}`, 'error', 'Attach a photo or paste the confirmation text.');
    try {
      let lines; let token = '';
      if (req.file) {
        const { buffer, mimeType } = await prepareReceiptImage(req.file.buffer);
        lines = await receipt.extractReceiptLines(buffer, mimeType, { ledger: true, confirmation: true });
        fs.mkdirSync(INVOICE_DIR, { recursive: true });
        token = crypto.randomBytes(8).toString('hex');
        fs.writeFileSync(path.join(INVOICE_DIR, `${token}.jpg`), buffer);
      } else lines = await receipt.extractReceiptLines(null, null, { ledger: true, confirmation: true, text: pasted });
      // What the confirmation says, kept server-side so any change made on the
      // review screen can be reported to the owners.
      const checkToken = crypto.randomBytes(8).toString('hex');
      fs.mkdirSync(INVOICE_DIR, { recursive: true });
      fs.writeFileSync(path.join(INVOICE_DIR, `${checkToken}.json`), JSON.stringify({
        uploadedBy: req.actor.name,
        lines: lines.map((l) => ({ name: l.displayName || l.name, units: Number(l.count), unitCostCents: null })),
      }));
      const products = ledger.listProducts();
      const onOrder = new Set(o.lines.map((l) => l.product_id));
      const options = (sel) => `<option value="">— skip this line —</option>` + products.map((p) => `<option value="${p.id}" ${String(sel) === String(p.id) ? 'selected' : ''}>${esc(p.name)}${onOrder.has(p.id) ? ' (on this order)' : ''}</option>`).join('');
      const orderProducts = o.lines.map((l) => ({ id: l.product_id, name: l.name }));
      const rows = lines.map((line) => {
        const lookup = line.displayName || line.name;
        const known = ledger.findByAlias(o.vendor_name, line.code) || ledger.findByAlias(o.vendor_name, line.name) || bestProductMatch(lookup, orderProducts) || bestProductMatch(lookup, products);
        return `<div style="border-top:1px solid rgba(128,128,128,.3);padding:10px 0"><div class="muted">${esc(line.name)}${line.code ? ` · code ${esc(line.code)}` : ''}</div>
          <input type="hidden" name="rawName" value="${esc(line.name)}" /><input type="hidden" name="code" value="${esc(line.code || '')}" />
          <div class="row-form"><select name="productId">${options(known ? known.id : '')}</select>
            <label>Confirmed <input name="units" type="number" step="0.01" min="0" value="${line.count}" class="qty" /></label></div></div>`;
      }).join('');
      page(req, res, 'Review confirmation', `
        <p class="subtitle">Match each line to a product and check the quantity. Lines the vendor left off simply do not appear, and the delivery check will show them as not confirmed.${req.actor.isOwner ? '' : ' Any change you make to the confirmed amounts is reported to the owners.'}</p>
        <form method="POST" action="/stock/orders/${id}/confirmation/confirm">
          <input type="hidden" name="token" value="${token}" />
          <input type="hidden" name="checkToken" value="${checkToken}" />
          <div class="row-form"><label>Confirmation # <input name="number" value="${esc((lines[0] || {}).invoiceNumber || '')}" /></label></div>
          ${rows || '<p class="error-banner">No product lines were found.</p>'}
          <button type="submit">Save confirmation</button>
        </form>`, { current: 'orders' });
    } catch (err) {
      console.error('Confirmation read failed:', err.message);
      bounce(res, `/stock/orders/${id}`, 'error', `Could not read that confirmation: ${err.message}`);
    }
  });

  app.post('/stock/orders/:id/confirmation/confirm', inv, async (req, res) => {
    const id = Number(req.params.id); const b = req.body; const arr = (k) => [].concat(b[k] || []);
    const o = orders.getOrder(id);
    try {
      const ids = arr('productId'); const units = arr('units'); const raw = arr('rawName'); const codes = arr('code');
      const lines = []; 
      ids.forEach((pid, i) => { if (pid) lines.push({ productId: Number(pid), units: Number(units[i]), rawName: raw[i] }); });
      const token = /^[a-f0-9]{16}$/.test(String(b.token || '')) ? String(b.token) : '';
      orders.saveConfirmation(id, { number: String(b.number || '').trim() || null, imagePath: token ? `invoices/${token}.jpg` : null, lines, user: req.actor.name });
      ids.forEach((pid, i) => { if (pid) { ledger.rememberAlias({ productId: Number(pid), vendorName: o.vendor_name, alias: codes[i] }); ledger.rememberAlias({ productId: Number(pid), vendorName: o.vendor_name, alias: raw[i] }); } });
      let baseline = null;
      const checkToken = /^[a-f0-9]{16}$/.test(String(b.checkToken || '')) ? String(b.checkToken) : '';
      if (checkToken) { try { baseline = JSON.parse(fs.readFileSync(path.join(INVOICE_DIR, `${checkToken}.json`), 'utf8')); } catch (e) { baseline = null; } }
      await reportConfirmationChanges(req, { baseline, ids, units, vendor: o.vendor_name, kind: 'confirmation' });
      bounce(res, `/stock/orders/${id}`, 'ok', 'Confirmation saved.');
    } catch (err) { bounce(res, `/stock/orders/${id}`, 'error', err.message); }
  });

  app.get('/stock/orders/:id/receive', inv, (req, res) => {
    const id = Number(req.params.id); const o = orders.getOrder(id);
    if (!o) return bounce(res, '/stock/orders', 'error', 'Order not found.');
    if (!orderLive(o)) return bounce(res, `/stock/orders/${id}`, 'error', `This order is ${o.status}, so it cannot be checked in.`);
    const verify = o.confirmation_trust !== 'trusted';
    const exp = orders.expectedLines(id); const conf = orders.latestConfirmation(id);
    const CH = { less: 'confirmed fewer', more: 'confirmed more', removed: 'not confirmed', added: 'added by vendor' };
    const rows = exp.map((e) => `<div style="border-top:1px solid rgba(128,128,128,.3);padding:10px 0">
        <strong>${esc(e.name)}</strong>${e.change ? ` <span class="neg">· ${CH[e.change]}</span>` : ''}
        <div class="muted" style="font-size:13px">Ordered ${e.ordered}${e.confirmed != null ? ` · vendor confirmed ${e.confirmed}` : ''} · expect <strong>${e.expected}</strong> ${esc(e.unitLabel)}${e.expected === 1 ? '' : 's'}${e.unitsPerCase && ['beer', 'cider'].includes(e.category) ? ` (${r1(e.expected / e.unitsPerCase)} cs)` : ''}</div>
        <input type="hidden" name="pid" value="${e.productId}" />
        <div class="row-form"><label>Arrived <input name="arrived_${e.productId}" type="number" step="0.01" min="0" value="${e.expected}" class="qty" /></label>
          <label>Damaged <input name="damaged_${e.productId}" type="number" step="0.01" min="0" value="0" class="qty" /></label>
          ${verify ? `<label><input type="checkbox" name="checked_${e.productId}" /> checked</label>` : ''}</div></div>`).join('');
    page(req, res, `Check in order #${id} · ${o.vendor_name}`, `
      ${banner(req)}
      <p class="subtitle">${verify
        ? `<strong>${esc(o.vendor_name)}'s confirmations can be wrong.</strong> Count what is physically on the truck, line by line, and tick each line once it is checked. Don't sign the driver's paperwork until it is right.`
        : `${esc(o.vendor_name)}'s confirmation is normally right, so the numbers start as confirmed. Still glance for missing cases and damage before the driver leaves.`}
        ${conf ? '' : ' (No confirmation on file, so these are the quantities you ordered.)'}</p>
      <form method="POST" action="/stock/orders/${id}/receive">${rows}
        <p><button type="submit">Add to stock</button></p></form>
      <p class="muted">Stock goes up by what arrived undamaged. Anything short, damaged or extra is saved under Claims so you can ask for credit.</p>`, { current: 'orders' });
  });

  app.post('/stock/orders/:id/receive', inv, async (req, res) => {
    const id = Number(req.params.id); const o = orders.getOrder(id);
    if (!o) return bounce(res, '/stock/orders', 'error', 'Order not found.');
    const b = req.body;
    try {
      const lines = [].concat(b.pid || []).map((pid) => ({ productId: Number(pid), arrived: b[`arrived_${pid}`], damaged: b[`damaged_${pid}`], checked: b[`checked_${pid}`] === 'on' }));
      const out = orders.receiveDelivery(id, lines, { user: req.actor.name, requireChecked: o.confirmation_trust !== 'trusted' });
      let alert = '';
      if (out.issues.length) {
        const kind = { short: 'short', damaged: 'damaged', extra: 'extra' };
        alert = `${o.vendor_name} delivery (order ${orders.codeOf(id)}) checked in by ${req.actor.name}: ` +
          out.issues.map((i) => `${i.units} ${i.name} ${kind[i.kind]}`).join(', ') + '. See Claims in the stock app.';
        if (notifyOwners) await Promise.resolve(notifyOwners(alert)).catch(() => {});
      }
      const claimable = out.issues.filter((i) => i.kind !== 'extra').length;
      page(req, res, 'Delivery checked in', `<p class="pos">Added to stock.${out.issues.length ? ` ${out.issues.length} problem${out.issues.length === 1 ? '' : 's'} recorded${notifyOwners ? ' and the owners were texted' : ''}.` : ' Everything arrived as expected.'}</p>
        ${out.issues.length ? `<table class="stock">${out.issues.map((i) => `<tr><td>${esc(i.name)}</td><td class="neg">${i.units} ${esc(i.kind)}</td></tr>`).join('')}</table>` : ''}
        <p>${claimable ? '<a href="/stock/claims">Ask for credit</a> · ' : ''}Got the invoice? <a href="/stock/receive">Enter it</a> to record prices (it will not add the stock again). · <a href="/stock/orders">Orders</a></p>`, { current: 'orders' });
    } catch (err) { bounce(res, `/stock/orders/${id}/receive`, 'error', err.message); }
  });

  app.get('/stock/claims', inv, (req, res) => {
    const open = ledger.listVendors().map((v) => ({ v, issues: orders.listIssues({ status: 'open', vendorId: v.id }) })).filter((x) => x.issues.length);
    const KIND = { short: 'short-shipped', damaged: 'damaged', extra: 'extra (arrived, not expected)' };
    const blocks = open.map(({ v, issues }) => {
      const claim = orders.claimText(v.id);
      const worth = issues.filter((i) => i.kind !== 'extra' && i.unit_cost_cents != null).reduce((s, i) => s + Math.round(i.units * i.unit_cost_cents), 0);
      return `<h3 style="margin-bottom:2px">${esc(v.name)}</h3><p class="subtitle" style="margin-top:0">${issues.length} open · about ${money(worth)} to claim${v.rep_email ? ` · ${esc(v.rep_email)}` : ''}</p>
        <table class="stock">${issues.map((i) => `<tr><td>${esc(i.name)}<div class="muted" style="font-size:12px">order #${i.order_id} · ${esc(new Date(i.received_at).toISOString().slice(0, 10))}</div></td>
          <td class="num">${i.units} ${esc(KIND[i.kind])}</td>
          <td class="num" style="white-space:nowrap"><form method="POST" action="/stock/claims/${i.id}/credited" style="display:inline"><button type="submit" class="secondary-btn">${i.kind === 'extra' ? 'Noted' : 'Credited'}</button></form>
            <form method="POST" action="/stock/claims/${i.id}/dismissed" style="display:inline"><button type="submit" class="secondary-btn">Dismiss</button></form></td></tr>`).join('')}</table>
        ${claim ? `<p class="subtitle">Copy this to your rep:</p><textarea readonly rows="${Math.min(14, claim.split('\n').length + 1)}" style="width:100%" onclick="this.select()">${esc(claim)}</textarea>` : ''}`;
    }).join('');
    page(req, res, 'Delivery claims', `${banner(req)}
      <p class="subtitle">Shortages and damage found when deliveries were checked in. Ask the rep for credit, then mark each one credited.</p>
      ${blocks || '<p class="subtitle">Nothing open.</p>'}`, { current: 'claims' });
  });
  const claimAction = (status) => app.post(`/stock/claims/:id/${status}`, inv, (req, res) => {
    try { orders.resolveIssue(Number(req.params.id), status, req.actor.name); bounce(res, '/stock/claims', 'ok', 'Saved.'); }
    catch (err) { bounce(res, '/stock/claims', 'error', err.message); }
  });
  claimAction('credited'); claimAction('dismissed');

  // ----- Go live: checklist, Toast sync check, then the starting count -----
  const SYNC_DIR = path.join(DATA_DIR, 'sync');
  const KEG_SIZES = [103, 34, 51];

  app.get('/stock/golive', inv, (req, res) => {
    const products = ledger.listProducts();
    const vendors = ledger.listVendors();
    const pos = ledger.listPosItems();
    const linkedIds = new Set(pos.map((m) => m.product_id));
    const noPos = products.filter((p) => !linkedIds.has(p.id));
    const noVendor = products.filter((p) => !p.vendor_id);
    const noCost = products.filter((p) => p.cost_cents_per_unit == null);
    const noPar = products.filter((p) => p.par_servings == null);
    const oddKegs = products.filter((p) => p.category === 'draft' && !KEG_SIZES.includes(p.servings_per_unit));
    const emailNoRep = vendors.filter((v) => v.order_method === 'email' && !v.rep_email);
    const emptyVendors = vendors.filter((v) => !products.some((p) => p.vendor_id === v.id));
    const sizes = {};
    for (const p of products) { const k = `${p.category}|${p.unit_label}|${p.servings_per_unit}`; sizes[k] = (sizes[k] || 0) + 1; }
    const sizeRows = Object.entries(sizes).sort().map(([k, n]) => { const [c, u, sv] = k.split('|'); return `<tr><td>${esc(CATEGORY_LABELS[c] || c)}</td><td>${esc(u)}</td><td class="num">${sv}</td><td class="num">${n}</td></tr>`; }).join('');
    const counted = ledger.hasOpeningBalance();
    const emailReady = !!(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS) || process.env.EMAIL_DRY_RUN === 'true';
    const check = (state, title, detail, link = '') => `<div style="display:flex;gap:10px;padding:8px 0;border-top:1px solid rgba(128,128,128,.25)">
      <div style="width:22px;font-weight:700" class="${state === 'ok' ? 'pos' : state === 'warn' ? '' : 'neg'}">${state === 'ok' ? '✓' : state === 'warn' ? '!' : '✗'}</div>
      <div><strong>${title}</strong><div class="muted" style="font-size:14px">${detail}${link ? ` · <a href="${link}">fix</a>` : ''}</div></div></div>`;
    const names = (list) => list.slice(0, 6).map((p) => esc(p.name)).join(', ') + (list.length > 6 ? ` and ${list.length - 6} more` : '');
    const checks = [
      check(products.length ? 'ok' : 'bad', 'Products', products.length ? `${products.length} products, ${pos.length} Toast items linked.` : 'None yet. Import your Toast Items.csv below.', products.length ? '' : '/stock/products'),
      check(noPos.length ? 'warn' : 'ok', 'Every product linked to a Toast item', noPos.length ? `${noPos.length} products have no Toast item, so sales will never take stock off them (${names(noPos)}).` : 'All linked.', noPos.length ? '/stock/products' : ''),
      check(oddKegs.length ? 'warn' : 'ok', 'Keg sizes', oddKegs.length ? `${oddKegs.length} draft products don't use 103 (half barrel), 34 (sixtel) or 51 (quarter) pints: ${names(oddKegs)}.` : 'Draft products use standard keg sizes (19.2 oz pints).', oddKegs.length ? '/stock/products' : ''),
      check(noCost.length ? 'warn' : 'ok', 'Costs', noCost.length ? `${noCost.length} products have no cost, so stock value and order totals are incomplete. Entering invoices fills these in.` : 'Every product has a cost.'),
      check(vendors.length && !noVendor.length ? 'ok' : 'warn', 'Vendors', `${vendors.length} vendors. ${noVendor.length ? `${noVendor.length} products have no vendor and will not appear on a weekly order (${names(noVendor)}).` : 'Every product has a vendor.'}${emptyVendors.length ? ` ${emptyVendors.map((v) => esc(v.name)).join(', ')} supply nothing yet.` : ''}`, '/stock/vendors'),
      check(emailNoRep.length ? 'warn' : 'ok', 'Rep emails', emailNoRep.length ? `${emailNoRep.map((v) => esc(v.name)).join(', ')} are set to email but have no rep email, so approved orders can't be sent.` : 'Email vendors all have a rep address.', emailNoRep.length ? '/stock/vendors' : ''),
      check(emailReady ? 'ok' : 'warn', 'Order email', emailReady ? 'The server can send email.' : 'Email is not set up on the server yet (SMTP settings). Approved orders will be approved but not emailed.'),
      check(noPar.length === products.length ? 'warn' : 'ok', 'Par levels', `${products.length - noPar.length} of ${products.length} have a weekly par. Others are suggested from sales once a week of sales is imported.`),
      check(counted ? 'ok' : 'bad', 'Starting count', counted ? 'Done. Sales and orders now measure from it.' : 'Not done. Do it last, after the checks above, and before importing any sales.', counted ? '' : '/stock/count'),
    ].join('');
    page(req, res, 'Go live', `${banner(req)}
      <p class="subtitle">Work down this list before you rely on the numbers. The order matters: sync with Toast, fix the items below, do the starting count, then import sales from the day after the count.</p>
      <h3>1 · Sync with Toast</h3>
      <p class="subtitle">Upload the newest <em>Items.csv</em> from Toast (Product Mix report). It shows menu items the app doesn't know about, and items it knows that Toast no longer sold, which usually means a rename or a removed item.</p>
      <form method="POST" action="/stock/golive/sync" enctype="multipart/form-data"><div class="row-form"><input type="file" name="csv" accept=".csv,text/csv" required /> <button type="submit">Compare</button></div></form>
      <h3>2 · Check the setup</h3>${checks}
      <details><summary>Unit sizes in use</summary><table class="stock"><tr><th>Type</th><th>Unit</th><th class="num">Servings</th><th class="num">Products</th></tr>${sizeRows}</table>
        <p class="muted">Liquor: 17 per 750 ml, 22 per liter, 39 per 1.75 L (1.5 oz pours; a DBL takes 2.75 oz). Draft: 19.2 oz imperial pints. Wine: 5 per bottle. Cans and bottles: 1.</p></details>
      <h3>3 · Starting count</h3>
      <p class="subtitle">${counted ? 'The starting count is done.' : 'Count everything on the shelves, in the cooler and in the back. Counts are blind, so nobody sees the expected number. Finishing it sets the starting stock.'}</p>
      ${counted ? '' : '<form method="GET" action="/stock/count"><button type="submit">Open the count screen</button></form>'}
      ${counted || !req.actor.isOwner ? '' : `<details><summary>Start over (wipe products and re-import)</summary>
        <p class="subtitle">Deletes every product, Toast link, invoice, order and sales import so you can import again from a clean slate. Vendors stay. This is only possible before the starting count is finalized.</p>
        <form method="POST" action="/stock/golive/reset" onsubmit="return confirm('Wipe all products and start over?')"><div class="row-form"><input name="confirm" placeholder="Type RESET" autocomplete="off" /> <button type="submit" class="danger">Wipe it</button></div></form></details>`}
      <h3>4 · Then</h3>
      <p class="subtitle">Import each week's Product Mix on the <a href="/stock/sales">Sales import</a> page, starting the day after the count. Check deliveries in against the order. Count again from time to time under Count / Audit.</p>`, { current: 'golive' });
  });

  app.post('/stock/golive/reset', inv, (req, res) => {
    if (!req.actor.isOwner) return bounce(res, '/stock/golive', 'error', 'Only an owner can wipe the inventory data.');
    if (String(req.body.confirm || '').trim() !== 'RESET') return bounce(res, '/stock/golive', 'error', 'Type RESET to confirm.');
    try { ledger.resetBeforeCount(); bounce(res, '/stock/products', 'ok', 'Wiped. Import your Toast Items.csv again.'); }
    catch (err) { bounce(res, '/stock/golive', 'error', err.message); }
  });

  app.post('/stock/golive/sync', inv, upload.single('csv'), (req, res) => {
    if (!req.file) return bounce(res, '/stock/golive', 'error', 'Choose the Items.csv file first.');
    const items = parseToastItems(req.file.buffer);
    if (!items) return bounce(res, '/stock/golive', 'error', 'That does not look like a Toast Items.csv.');
    const rep = syncReport(items);
    fs.mkdirSync(SYNC_DIR, { recursive: true });
    const token = crypto.randomBytes(8).toString('hex');
    fs.writeFileSync(path.join(SYNC_DIR, `${token}.csv`), req.file.buffer);
    const products = ledger.listProducts();
    const posByName = new Map(ledger.listPosItems().map((m) => [m.toast_item_name.toLowerCase(), m]));
    const productOptions = products.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('');
    const renames = rep.renames.map((r) => `<form method="POST" action="/stock/golive/sync/link" class="row-form" style="border-top:1px solid rgba(128,128,128,.25);padding-top:6px">
        <input type="hidden" name="token" value="${token}" /><input type="hidden" name="toastName" value="${esc(r.toast)}" /><input type="hidden" name="productId" value="${r.productId}" /><input type="hidden" name="servings" value="${r.servings}" />
        <span><strong>${esc(r.toast)}</strong> <span class="muted">looks like the old</span> <strong>${esc(r.old)}</strong></span><button type="submit">Same item, link it</button></form>`).join('');
    page(req, res, 'Toast sync check', `
      <p class="subtitle">${items.length} menu items in this file. ${rep.matched} are already linked.</p>
      ${renames ? `<h3>Probably renamed (${rep.renames.length})</h3>${renames}` : ''}
      <h3>In Toast, not in the app (${rep.missing.length})</h3>
      ${rep.missing.length ? `<p class="subtitle">${rep.missing.slice(0, 40).map((m) => esc(m.name)).join(', ')}${rep.missing.length > 40 ? ` and ${rep.missing.length - 40} more` : ''}</p>
        <form method="POST" action="/stock/golive/sync/add"><input type="hidden" name="token" value="${token}" /><button type="submit">Add them as products</button></form>` : '<p class="subtitle">Nothing missing.</p>'}
      <h3>In the app, not sold in this file (${rep.unsold.length})</h3>
      <p class="subtitle">${rep.unsold.length ? `${rep.unsold.slice(0, 40).map((n) => esc(n)).join(', ')}${rep.unsold.length > 40 ? ` and ${rep.unsold.length - 40} more` : ''}. These simply did not sell in this report, were renamed, or were removed from Toast. The idle-items check handles the ones that stay quiet.` : 'Everything the app knows sold.'}</p>
      <p><a href="/stock/golive">Back to the go-live list</a></p>`, { current: 'golive' });
  });

  function syncReport(items) {
    const linked = new Map(ledger.listPosItems().map((m) => [m.toast_item_name.toLowerCase(), m]));
    const ignored = new Set(ledger.listIgnored().map((n) => n.toLowerCase()));
    const inFile = new Set(items.map((i) => i.name.toLowerCase()));
    const missing = items.filter((i) => !linked.has(i.name.toLowerCase()) && !ignored.has(i.name.toLowerCase()) && !/^dbl\.?\s+/i.test(i.name));
    const unsoldItems = [...linked.values()].filter((m) => !inFile.has(m.toast_item_name.toLowerCase()));
    const renames = [];
    for (const m of missing) {
      const cand = bestProductMatch(m.name, unsoldItems.map((u) => ({ id: u.product_id, name: u.toast_item_name, servings: u.servings_per_sale })));
      if (cand) renames.push({ toast: m.name, old: cand.name, productId: cand.id, servings: cand.servings });
    }
    return { matched: items.filter((i) => linked.has(i.name.toLowerCase())).length, missing, unsold: unsoldItems.map((u) => u.toast_item_name), renames };
  }
  const syncItemsFor = (token) => {
    if (!/^[a-f0-9]{16}$/.test(String(token || ''))) return null;
    try { return parseToastItems(fs.readFileSync(path.join(SYNC_DIR, `${token}.csv`))); } catch (e) { return null; }
  };
  app.post('/stock/golive/sync/add', inv, (req, res) => {
    const items = syncItemsFor(req.body.token);
    if (!items) return bounce(res, '/stock/golive', 'error', 'That comparison expired. Upload the file again.');
    const r = importToastItems(items, 0);
    bounce(res, '/stock/golive', 'ok', `Added ${r.added} products${r.doubles ? ` and linked ${r.doubles} doubles` : ''}. Check their sizes on the Products page.`);
  });
  app.post('/stock/golive/sync/link', inv, (req, res) => {
    try {
      ledger.mapPosItem(String(req.body.toastName || ''), Number(req.body.productId), Number(req.body.servings) || 1);
      bounce(res, '/stock/golive', 'ok', `Linked ${req.body.toastName}. Upload the file again to see what is left.`);
    } catch (err) { bounce(res, '/stock/golive', 'error', err.message); }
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

module.exports = { mount, parseCsv, guessProduct, bestProductMatch, tokens };
