// Drink recipes proposed by bartenders. A bartender enters the drink and what goes in it; the owners
// get a text ("YES R5" / "NO R5") and, once approved, the recipe is saved so every sale of that drink
// depletes each ingredient. Nothing changes stock until an owner says yes.

const { bestProductMatch } = require('./match');

const OZ_PER_SERVING = { liquor: 1.5, draft: 19.2 };
const MAX_PENDING_PER_PERSON = 5;
const MAX_INGREDIENTS = 8;

// Amount in ounces or servings -> servings of that product. Liquor and draft can be given in ounces
// (a standard pour is 1.5 oz; a draft pint is 19.2 oz); everything else is counted in servings.
function toServings(product, amount, unit) {
  const n = Number(amount);
  if (!(n > 0)) throw new Error('Every ingredient needs an amount greater than zero.');
  if (n > 50) throw new Error('That amount looks too large. Check the number.');
  if (unit !== 'oz') return n;
  const per = OZ_PER_SERVING[product.category];
  if (per) return n / per;
  // A mixer or anything else with a known container size (e.g. a Red Bull can) can be used in ounces too.
  if (product.size_ml > 0) return (n * 29.5735 / product.size_ml) * (product.servings_per_unit || 1);
  throw new Error(`${product.name} has no container size on file, so ounces can't be worked out. Enter its size in oz on its product page, or use "servings".`);
}
const round4 = (n) => Math.round(n * 10000) / 10000;
const r1 = (n) => Math.round(n * 10) / 10;

// Reads pasted recipe lines, one drink per line:
//   Orange Bomb = 1.5 oz Orange Vodka + 2.5 oz Red Bull
// Ingredients are separated by + (or ; or ,). Amounts: oz, servings/each/shot (= 1 serving), or can/bottle/unit.
// Returns [{ line, item, parts: [{ productId, name, servings, shown }], errors: [] }]; nothing is saved here.
const FRACTION = /^(\d+)\s*\/\s*(\d+)$/;
function parseAmount(tok) {
  const t = String(tok).trim();
  const f = t.match(FRACTION);
  if (f) return Number(f[1]) / Number(f[2]);
  const n = Number(t);
  return Number.isFinite(n) ? n : NaN;
}
function parseRecipeText(text, products) {
  const active = products.filter((p) => !p.archived_at);
  const out = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const split = line.match(/^(.+?)\s*(?:=|:)\s*(.+)$/);
    if (!split) { out.push({ line, item: line, parts: [], errors: ['Write it as: Drink name = 1 oz Something + 2 oz Something else'] }); continue; }
    const item = split[1].trim().replace(/\s+/g, ' ');
    const entry = { line, item, parts: [], errors: [] };
    const seen = new Map();
    for (const piece of split[2].split(/\s*(?:\+|;|,)\s*/).filter(Boolean)) {
      const m = piece.match(/^((?:\d+\s*\/\s*\d+)|(?:\d*\.?\d+))\s*(oz|ounces?|servings?|each|cans?|bottles?|units?|shots?)?\s+(.+)$/i)
        || (() => { const t = piece.match(/^(.+?)\s+((?:\d+\s*\/\s*\d+)|(?:\d*\.?\d+))\s*(oz|ounces?|servings?|each|cans?|bottles?|units?|shots?)?$/i); return t ? [t[0], t[2], t[3], t[1]] : null; })();
      if (!m) { entry.errors.push(`"${piece}": could not read an amount (use e.g. "1 oz Orange Vodka").`); continue; }
      const amount = parseAmount(m[1]); const unitWord = (m[2] || '').toLowerCase().replace(/s$/, ''); const name = m[3].trim();
      const product = active.find((p) => p.name.toLowerCase() === name.toLowerCase()) || bestProductMatch(name, active);
      if (!product) { entry.errors.push(`"${name}": no product by that name. Check the spelling, or add it as a product first.`); continue; }
      if (!(amount > 0)) { entry.errors.push(`"${piece}": the amount must be greater than zero.`); continue; }
      let servings;
      try {
        if (unitWord === 'oz' || unitWord === 'ounce') servings = toServings(product, amount, 'oz');
        else if (unitWord === 'can' || unitWord === 'bottle' || unitWord === 'unit') servings = amount * (product.servings_per_unit || 1);
        else if (unitWord === '') servings = OZ_PER_SERVING[product.category] || product.size_ml > 0 ? toServings(product, amount, 'oz') : amount;
        else servings = amount; // servings, each, shot
      } catch (err) { entry.errors.push(`${err.message}`); continue; }
      seen.set(product.id, { productId: product.id, name: product.name, servings: (seen.get(product.id) ? seen.get(product.id).servings : 0) + servings });
    }
    entry.parts = [...seen.values()].map((p) => ({ ...p, servings: Math.round(p.servings * 10000) / 10000 }));
    if (!entry.errors.length && !entry.parts.length) entry.errors.push('No ingredients found.');
    out.push(entry);
  }
  return out;
}

function makeRecipes(ledger, { venueName = '' } = {}) {
  const db = ledger.db;
  const now = () => Date.now();
  const codeOf = (id) => `R${id}`;

  // "0.5 oz Jameson + 1 Coors Light", for texts and pages.
  function partsText(parts) {
    return parts.map((p) => {
      const per = OZ_PER_SERVING[p.category];
      if (per) return `${r1(p.servings * per)} oz ${p.name}`;
      const prod = p.productId ? ledger.getProduct(p.productId) : null;
      if (prod && prod.size_ml > 0 && prod.servings_per_unit) return `${r1(p.servings / prod.servings_per_unit * prod.size_ml / 29.5735)} oz ${p.name}`;
      return `${r1(p.servings)} ${p.name}`;
    }).join(' + ');
  }
  function hydrate(row) {
    if (!row) return null;
    let raw = []; try { raw = JSON.parse(row.parts); } catch (e) { raw = []; }
    const parts = raw.map((p) => {
      const prod = ledger.getProduct(p.productId);
      return { productId: p.productId, servings: p.servings, name: prod ? prod.name : '(removed product)', category: prod ? prod.category : 'other', missing: !prod };
    });
    return { ...row, parts, text: partsText(parts), code: codeOf(row.id) };
  }
  const get = (id) => hydrate(db.prepare('SELECT * FROM recipe_requests WHERE id = ?').get(id));
  const pending = () => db.prepare("SELECT id FROM recipe_requests WHERE status = 'pending' ORDER BY id").all().map((r) => get(r.id));
  const pendingCount = () => db.prepare("SELECT COUNT(*) AS n FROM recipe_requests WHERE status = 'pending'").get().n;
  const recentFor = (user, limit = 8) => db.prepare('SELECT id FROM recipe_requests WHERE requested_by = ? ORDER BY id DESC LIMIT ?').all(user, limit).map((r) => get(r.id));

  // What the item does today, so owners can see what a request would replace.
  function currentText(itemName) {
    const item = ledger.listPosItems().find((m) => m.toast_item_name.toLowerCase() === String(itemName).toLowerCase());
    if (!item) return null;
    const parts = ledger.recipeParts(item.id);
    if (parts.length) return partsText(parts.map((c) => ({ productId: c.product_id, name: c.product_name, category: c.category, servings: c.servings })));
    const prod = ledger.getProduct(item.product_id);
    return prod ? `${r1(item.servings_per_sale)} serving${item.servings_per_sale === 1 ? '' : 's'} of ${prod.name}` : null;
  }

  // parts: [{ productId, amount, unit }]
  function submit({ itemName, parts, user }) {
    const name = String(itemName || '').trim().replace(/\s+/g, ' ');
    if (!name) throw new Error('Enter the name of the drink, exactly as it rings in Toast.');
    if (name.length > 60) throw new Error('That drink name is too long.');
    const merged = new Map();
    for (const p of parts || []) {
      if (!p.productId) continue;
      const prod = ledger.getProduct(Number(p.productId));
      if (!prod || prod.archived_at) throw new Error('One of the ingredients is not in the stock list.');
      merged.set(prod.id, (merged.get(prod.id) || 0) + toServings(prod, p.amount, p.unit));
    }
    if (!merged.size) throw new Error('Add at least one ingredient.');
    if (merged.size > MAX_INGREDIENTS) throw new Error(`A recipe can have at most ${MAX_INGREDIENTS} ingredients.`);
    const mine = db.prepare("SELECT COUNT(*) AS n FROM recipe_requests WHERE status = 'pending' AND requested_by = ?").get(user).n;
    if (mine >= MAX_PENDING_PER_PERSON) throw new Error('You already have several drinks waiting for approval. Ask an owner to look at them first.');
    const dup = db.prepare("SELECT id FROM recipe_requests WHERE status = 'pending' AND lower(item_name) = lower(?)").get(name);
    if (dup) throw new Error(`A recipe for ${name} is already waiting for approval.`);
    const json = JSON.stringify([...merged].map(([productId, servings]) => ({ productId, servings: round4(servings) })));
    const id = db.prepare('INSERT INTO recipe_requests (item_name, parts, requested_by, requested_at, status) VALUES (?,?,?,?,?)').run(name, json, user, now(), 'pending').lastInsertRowid;
    return get(id);
  }

  // Text for the owners.
  function requestText(r, link = '') {
    const cur = currentText(r.item_name);
    return `${venueName ? `${venueName}: ` : ''}${r.requested_by} wants to ${cur ? 'change' : 'add'} a drink recipe: ${r.item_name} = ${r.text}.` +
      `${cur ? `\nNow: ${cur}.` : ''}\n${link ? `Review: ${link}\n` : ''}Reply YES ${r.code} to save it or NO ${r.code} to decline.`;
  }

  // Owner said yes: save the recipe. Exactly one caller wins the pending -> approved step.
  function approve(id, user) {
    const r = get(id);
    if (!r) return { ok: false, error: 'Recipe request not found.' };
    if (r.parts.some((p) => p.missing)) return { ok: false, error: `${r.item_name}: one of the ingredients was removed from the stock list. Decline it and ask for a new request.`, request: r };
    const claim = db.prepare("UPDATE recipe_requests SET status = 'approved', resolved_by = ?, resolved_at = ? WHERE id = ? AND status = 'pending'").run(user, now(), id);
    if (!claim.changes) return { ok: false, already: r.status, by: r.resolved_by, request: r };
    try {
      const out = ledger.setRecipe(r.item_name, r.parts.map((p) => ({ productId: p.productId, servings: p.servings })), { retirePlaceholder: true });
      return { ok: true, request: get(id), retired: out.retiredProduct };
    } catch (err) {
      db.prepare("UPDATE recipe_requests SET status = 'pending', resolved_by = NULL, resolved_at = NULL WHERE id = ?").run(id);
      return { ok: false, error: err.message, request: r };
    }
  }
  function deny(id, user) {
    const r = get(id);
    if (!r) return { ok: false, error: 'Recipe request not found.' };
    const claim = db.prepare("UPDATE recipe_requests SET status = 'denied', resolved_by = ?, resolved_at = ? WHERE id = ? AND status = 'pending'").run(user, now(), id);
    if (!claim.changes) return { ok: false, already: r.status, by: r.resolved_by, request: r };
    return { ok: true, request: get(id) };
  }
  function outcomeText(result, decision, who) {
    if (result.already) return `Recipe request ${codeOf(result.request.id)} was already ${result.already}${result.by ? ` by ${result.by}` : ''}.`;
    if (!result.ok) return result.error;
    const r = result.request;
    return decision === 'NO' ? `${r.requested_by}'s recipe for ${r.item_name} was declined by ${who}.`
      : `${r.item_name} recipe saved (${r.text}), approved by ${who}.${result.retired ? ` The placeholder product "${result.retired}" was retired.` : ''}`;
  }

  return { submit, get, pending, pendingCount, recentFor, requestText, approve, deny, outcomeText, codeOf, currentText, partsText, toServings, MAX_INGREDIENTS };
}

// Menu items that probably need a recipe (more than one product goes into them). Used until menu groups are tagged.
const LIKELY_RECIPE = /\bbombs?\b|shot\b|spritz|mimosa|bloody|russian|long island|green tea|baby guinness|nip\b|upside|gatorade|margarita|mule|punch|cocktail|sour\b|old fashioned|mojito|martini|daiquiri|cosmo/i;

// Toast items still waiting on a recipe: tagged drink groups when those are set up, otherwise picked by name.
function itemsNeedingRecipe(ledger) {
  const has = new Set(ledger.listRecipes().map((r) => r.toast_item_name.toLowerCase()));
  const groups = ledger.getRecipeGroups();
  const items = ledger.listPosItems();
  const anyTagged = items.some((m) => m.menu_groups);
  return items.filter((m) => !has.has(m.toast_item_name.toLowerCase())
    && (anyTagged ? ledger.itemGroups(m).some((g) => groups.includes(g)) : LIKELY_RECIPE.test(m.toast_item_name)));
}

// ---- the bartender's "add a drink" page ----
const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function mountBartender(app, { ledger, recipes, requireBartenderAuth, requireCurrentConsent, notifyOwners, venueName = '' }) {
  const LABELS = { liquor: 'Liquor', draft: 'Draft beer', beer: 'Beer', cider: 'Cider', wine: 'Wine', other: 'Other' };
  const STATUS = { pending: 'waiting for an owner', approved: 'approved', denied: 'declined', cancelled: 'cancelled' };

  function pageHtml(req, { error = '', ok = '', form = {} } = {}) {
    const products = ledger.listProducts();
    const waitingNames = new Set(recipes.pending().map((r) => r.item_name.toLowerCase()));
    const needs = itemsNeedingRecipe(ledger).map((m) => m.toast_item_name).filter((n) => !waitingNames.has(n.toLowerCase())).sort((a, b) => a.localeCompare(b));
    const chosen = String(form.itemName || '');
    const typed = chosen && !needs.some((n) => n.toLowerCase() === chosen.toLowerCase());
    const opts = (sel) => '<option value="">—</option>' + Object.keys(LABELS).map((c) => {
      const list = products.filter((p) => p.category === c); if (!list.length) return '';
      return `<optgroup label="${LABELS[c]}">${list.map((p) => `<option value="${p.id}" ${String(sel) === String(p.id) ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</optgroup>`;
    }).join('');
    const rows = Array.from({ length: 6 }, (_, i) => {
      const f = (form.rows || [])[i] || {};
      return `<div style="display:flex;gap:6px;flex-wrap:wrap;margin:6px 0"><select name="productId" style="flex:2;min-width:150px">${opts(f.productId)}</select>
        <input name="amount" type="number" step="0.01" min="0" placeholder="amount" value="${esc(f.amount || '')}" style="flex:1;min-width:70px" />
        <select name="unit" style="flex:1;min-width:80px"><option value="oz" ${f.unit !== 'servings' ? 'selected' : ''}>oz</option><option value="servings" ${f.unit === 'servings' ? 'selected' : ''}>servings</option></select></div>`;
    }).join('');
    const mine = recipes.recentFor(req.bartender.name);
    return `<!DOCTYPE html><html><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>Add a drink</title><link rel="stylesheet" href="/style.css" /></head><body><div class="card">
      <h1>Add a drink recipe</h1>
      <p class="subtitle">Signed in as ${esc(req.bartender.name)} · <a href="/menu">Menu</a></p>
      ${error ? `<div class="error-banner">${esc(error)}</div>` : ''}${ok ? `<p style="color:#4cd37b">${esc(ok)}</p>` : ''}
      <p class="subtitle">Tell us what goes in a drink so stock counts stay right. An owner has to approve it before it counts. Liquor and draft can be entered in ounces (a standard pour is 1.5 oz); anything else in servings (one beer = 1). Leave out mixers we do not track.</p>
      <form method="POST" action="/drinks/new">
        <label for="itemPick">Which drink? <span class="subtitle">(${needs.length} still need a recipe)</span></label>
        <select id="itemPick" name="itemPick" required onchange="document.getElementById('itemOther').style.display = this.value === '__other' ? 'block' : 'none'">
          <option value="">Choose a drink…</option>
          ${needs.map((n) => `<option value="${esc(n)}" ${chosen.toLowerCase() === n.toLowerCase() ? 'selected' : ''}>${esc(n)}</option>`).join('')}
          <option value="__other" ${typed ? 'selected' : ''}>Another drink (type its name)…</option>
        </select>
        <input id="itemOther" name="itemOther" maxlength="60" placeholder="Drink name, exactly as it rings in Toast" value="${typed ? esc(chosen) : ''}" style="display:${typed ? 'block' : 'none'};margin-top:6px" />
        <label>What goes in it</label>
        ${rows}
        <button type="submit">Send to the owners</button>
      </form>
      ${mine.length ? `<h3>Your recent requests</h3>${mine.map((r) => `<p class="subtitle"><strong>${esc(r.item_name)}</strong>: ${esc(r.text)} <em>(${STATUS[r.status] || r.status})</em></p>`).join('')}` : ''}
      </div></body></html>`;
  }

  app.get('/drinks/new', requireBartenderAuth, requireCurrentConsent, (req, res) => {
    res.send(pageHtml(req, { ok: req.query.ok || '', error: req.query.error || '' }));
  });

  app.post('/drinks/new', requireBartenderAuth, requireCurrentConsent, async (req, res) => {
    const arr = (k) => [].concat(req.body[k] || []);
    const ids = arr('productId'); const amts = arr('amount'); const units = arr('unit');
    const rows = ids.map((productId, i) => ({ productId, amount: amts[i], unit: units[i] }));
    try {
      const pick = String(req.body.itemPick || ''); const itemName = pick === '__other' ? req.body.itemOther : (pick || req.body.itemName);
      const r = recipes.submit({ itemName, parts: rows.filter((x) => x.productId), user: req.bartender.name });
      const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0];
      if (notifyOwners) await Promise.resolve(notifyOwners(recipes.requestText(r, `${proto}://${req.get('host')}/stock/recipes`))).catch((e) => console.error('[recipes] notify failed:', e.message));
      res.redirect(`/drinks/new?ok=${encodeURIComponent(`Sent. ${r.item_name} will count once an owner approves it.`)}`);
    } catch (err) {
      res.status(400).send(pageHtml(req, { error: err.message, form: { itemName: (String(req.body.itemPick || '') === '__other' ? req.body.itemOther : (req.body.itemPick || req.body.itemName)), rows } }));
    }
  });
}

module.exports = { makeRecipes, mountBartender, LIKELY_RECIPE, itemsNeedingRecipe, toServings, parseRecipeText, OZ_PER_SERVING };
