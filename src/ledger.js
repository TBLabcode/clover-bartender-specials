// Local inventory ledger for venues whose POS has no inventory of its own
// (Toast). Clover tracks stock itself, so Last Resort never uses this.
//
// The one rule: stock is NEVER stored as a number. It is the sum of the
// `movements` rows for a product, so every change has a type, a reason and a
// person, and a mistake can be traced and reversed instead of silently
// overwritten.
//
// Quantities are stored in SERVINGS (a shot/pour, a can, a bottle of beer, a
// pint of draft), the same unit the POS sells. Receipts and counts are entered
// in packaging units (bottles, cases, kegs) and converted with
// products.servings_per_unit, so a 750ml bottle poured at 1.5oz is ~17.

const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');

const DEFAULT_PATH = process.env.INVENTORY_DB_PATH || path.join(__dirname, '..', 'data', 'inventory.sqlite');

const MOVEMENT_TYPES = ['opening', 'receipt', 'sale', 'audit_adj', 'waste', 'transfer', 'correction'];
const CATEGORIES = ['liquor', 'beer', 'draft', 'wine', 'cider', 'mixer', 'other'];

const SCHEMA = `
CREATE TABLE IF NOT EXISTS vendors (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  order_method TEXT NOT NULL DEFAULT 'email',   -- email | portal | phone
  order_day TEXT,                                -- the weekly order day, e.g. 'monday'
  minimum_cents INTEGER NOT NULL DEFAULT 0,
  notes TEXT,
  lead_days INTEGER NOT NULL DEFAULT 2,          -- days from ordering to delivery
  rep_email TEXT,                                -- where an approved order is emailed
  account_number TEXT,                           -- our account with this vendor, shown on the order
  confirmation_trust TEXT NOT NULL DEFAULT 'verify'  -- 'trusted': the confirmation is what will arrive; 'verify': check every line on the truck
);

CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'other',
  unit_label TEXT NOT NULL DEFAULT 'bottle',     -- what a purchased/counted unit is: bottle, can, keg...
  servings_per_unit REAL NOT NULL DEFAULT 1,     -- servings in one unit (bottle=17, half-barrel keg=103 imperial pints, can=1)
  units_per_case INTEGER,                        -- units in a case, if bought by the case
  size_ml INTEGER,
  cost_cents_per_unit INTEGER,                   -- latest known cost of one unit
  par_servings REAL,                             -- weekly target stock, in servings
  vendor_id INTEGER REFERENCES vendors(id),
  archived_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS products_name_idx ON products(lower(name)) WHERE archived_at IS NULL;

-- Each POS menu item and the product it depletes. Several POS items can drain
-- one product (a single and a double of the same vodka), each with its own size.
CREATE TABLE IF NOT EXISTS pos_items (
  id INTEGER PRIMARY KEY,
  toast_item_name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  product_id INTEGER NOT NULL REFERENCES products(id),
  servings_per_sale REAL NOT NULL DEFAULT 1,
  last_sold_at INTEGER
);

-- A menu item made of several products (a bomb = a shot of one thing + a splash of another). When a
-- POS item has components, a sale depletes each component instead of the item's own product.
CREATE TABLE IF NOT EXISTS pos_item_components (
  id INTEGER PRIMARY KEY,
  pos_item_id INTEGER NOT NULL REFERENCES pos_items(id) ON DELETE CASCADE,
  product_id INTEGER NOT NULL REFERENCES products(id),
  servings REAL NOT NULL,                       -- servings of the product used per sale
  UNIQUE(pos_item_id, product_id)
);

-- Drink recipes a bartender proposed, waiting for an owner's yes.
CREATE TABLE IF NOT EXISTS recipe_requests (
  id INTEGER PRIMARY KEY,
  item_name TEXT NOT NULL,                      -- the menu item, as it rings in Toast
  parts TEXT NOT NULL,                          -- JSON [{ productId, servings }]
  requested_by TEXT NOT NULL,
  requested_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',       -- pending | approved | denied
  resolved_by TEXT,
  resolved_at INTEGER
);

-- invoice code / printed name -> product, so a vendor's abbreviations are learned once
CREATE TABLE IF NOT EXISTS product_aliases (
  id INTEGER PRIMARY KEY,
  product_id INTEGER NOT NULL REFERENCES products(id),
  vendor_id INTEGER REFERENCES vendors(id),
  alias TEXT NOT NULL,                           -- lower-cased code or printed name
  UNIQUE(vendor_id, alias)
);

-- A vendor's own item number for a product (LBD's 5-digit code, a DSDLink product ID). One product can have
-- several (Tito's 750 ml, 1 L and 1.75 L); the preferred one is what weekly orders use.
CREATE TABLE IF NOT EXISTS product_skus (
  id INTEGER PRIMARY KEY,
  product_id INTEGER NOT NULL REFERENCES products(id),
  vendor_id INTEGER NOT NULL REFERENCES vendors(id),
  sku TEXT NOT NULL,
  description TEXT,                              -- the vendor's printed name
  size TEXT,
  units_per_case INTEGER,
  unit_cost_cents INTEGER,                       -- the vendor's last known price for one bottle/unit
  preferred INTEGER NOT NULL DEFAULT 0,
  times_ordered INTEGER NOT NULL DEFAULT 0,
  last_ordered TEXT,
  updated_at INTEGER NOT NULL,
  UNIQUE(vendor_id, sku)
);

CREATE TABLE IF NOT EXISTS invoices (
  id INTEGER PRIMARY KEY,
  vendor_id INTEGER REFERENCES vendors(id),
  vendor_name TEXT,
  invoice_number TEXT,
  invoice_date TEXT,                             -- yyyy-mm-dd
  total_cents INTEGER,
  image_path TEXT,
  created_by TEXT,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS invoices_dupe_idx ON invoices(vendor_name, invoice_number)
  WHERE invoice_number IS NOT NULL AND invoice_number <> '';

CREATE TABLE IF NOT EXISTS movements (
  id INTEGER PRIMARY KEY,
  product_id INTEGER NOT NULL REFERENCES products(id),
  qty REAL NOT NULL,                             -- servings; negative removes stock
  type TEXT NOT NULL,
  ref_type TEXT,                                 -- invoice | count | sales_import
  ref_id INTEGER,
  note TEXT,
  user TEXT,
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS movements_product_idx ON movements(product_id, ts);
CREATE INDEX IF NOT EXISTS movements_ref_idx ON movements(ref_type, ref_id);

CREATE TABLE IF NOT EXISTS counts (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,                            -- opening | audit
  status TEXT NOT NULL DEFAULT 'open',           -- open | finalized | cancelled
  blind INTEGER NOT NULL DEFAULT 1,
  started_by TEXT,
  finalized_by TEXT,
  started_at INTEGER NOT NULL,
  finalized_at INTEGER
);

CREATE TABLE IF NOT EXISTS count_lines (
  id INTEGER PRIMARY KEY,
  count_id INTEGER NOT NULL REFERENCES counts(id),
  product_id INTEGER NOT NULL REFERENCES products(id),
  expected_servings REAL,                        -- snapshot when the count was finalized
  counted_servings REAL NOT NULL,
  UNIQUE(count_id, product_id)
);

-- Weekly purchase orders. draft -> pending (waiting for an owner's OK) -> approved -> placed (sent to the
-- vendor) -> received (an invoice from that vendor arrived). Cancelled can happen before it is received.
CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY,
  vendor_id INTEGER NOT NULL REFERENCES vendors(id),
  status TEXT NOT NULL DEFAULT 'draft',          -- draft | placed | received | cancelled
  note TEXT,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  placed_by TEXT,
  placed_at INTEGER,
  received_at INTEGER,
  received_invoice_id INTEGER,
  requested_by TEXT,
  requested_at INTEGER,
  approved_by TEXT,
  approved_at INTEGER,
  sent_at INTEGER,
  send_error TEXT,
  received_by TEXT,
  confirm_alerted_at INTEGER,                   -- when we last warned that no confirmation has arrived
  boost_pct REAL,                               -- "heavy weekend" increase an owner applied
  boost_note TEXT,
  flags TEXT,                                   -- JSON: things that look unusual about this order
  blocked INTEGER NOT NULL DEFAULT 0,           -- cannot be approved (over the hard cap, or flagged while away)
  approvals_needed INTEGER NOT NULL DEFAULT 1,  -- 2 when the order looks unusual
  first_approver TEXT,
  first_approved_at INTEGER,
  away_made INTEGER NOT NULL DEFAULT 0          -- built while away mode was on
);
-- What the vendor said it will deliver (a photo/screenshot or pasted text of their confirmation).
CREATE TABLE IF NOT EXISTS order_confirmations (
  id INTEGER PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES orders(id),
  confirmation_number TEXT,
  image_path TEXT,
  created_by TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS order_confirmation_lines (
  id INTEGER PRIMARY KEY,
  confirmation_id INTEGER NOT NULL REFERENCES order_confirmations(id),
  product_id INTEGER NOT NULL REFERENCES products(id),
  raw_name TEXT,
  units REAL NOT NULL
);
-- Small switches kept in the database (e.g. "away mode").
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
-- Mail that reached the dedicated orders mailbox (vendor confirmations, replies from reps).
CREATE TABLE IF NOT EXISTS inbound_emails (
  id INTEGER PRIMARY KEY,
  message_id TEXT UNIQUE,
  from_addr TEXT,
  subject TEXT,
  received_at INTEGER NOT NULL,
  vendor_id INTEGER REFERENCES vendors(id),
  order_id INTEGER REFERENCES orders(id),
  status TEXT NOT NULL,               -- confirmed | needs_review | unmatched_vendor | no_order | no_lines | ignored | error
  detail TEXT,                        -- human-readable note, or the error
  extracted TEXT,                     -- JSON of the lines read from the email (for review / retry)
  raw_path TEXT                       -- saved .eml, so a failed email can be retried
);
-- Which sender address (or whole domain) belongs to which vendor, learned as mail arrives.
CREATE TABLE IF NOT EXISTS vendor_senders (
  sender TEXT PRIMARY KEY,            -- lower-case address or @domain
  vendor_id INTEGER NOT NULL REFERENCES vendors(id)
);
-- Questions to put to a vendor rep: "your confirmation is missing items" or "no confirmation yet".
CREATE TABLE IF NOT EXISTS order_followups (
  id INTEGER PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES orders(id),
  kind TEXT NOT NULL,                 -- mismatch | no_confirmation
  detail TEXT,                        -- JSON list for mismatches
  status TEXT NOT NULL DEFAULT 'pending',  -- pending | sending | sent | dismissed | failed
  created_at INTEGER NOT NULL,
  resolved_by TEXT,
  resolved_at INTEGER,
  error TEXT
);
-- Things that did not arrive as expected, kept so credits can be claimed from the vendor.
CREATE TABLE IF NOT EXISTS order_issues (
  id INTEGER PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES orders(id),
  vendor_id INTEGER REFERENCES vendors(id),
  product_id INTEGER NOT NULL REFERENCES products(id),
  kind TEXT NOT NULL,                            -- short | damaged | extra
  units REAL NOT NULL,
  unit_cost_cents INTEGER,
  status TEXT NOT NULL DEFAULT 'open',           -- open | credited | dismissed
  created_by TEXT,
  created_at INTEGER NOT NULL,
  resolved_by TEXT,
  resolved_at INTEGER
);
CREATE TABLE IF NOT EXISTS order_lines (
  id INTEGER PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES orders(id),
  product_id INTEGER NOT NULL REFERENCES products(id),
  units REAL NOT NULL,
  unit_cost_cents INTEGER,
  base_units REAL,                              -- quantity before any boost
  suggested_units REAL                          -- what the app suggested when the order was built
);

-- "Nothing has sold in 90 days: archive it?" questions sent to the owners.
CREATE TABLE IF NOT EXISTS idle_requests (
  id INTEGER PRIMARY KEY,
  product_id INTEGER NOT NULL REFERENCES products(id),
  status TEXT NOT NULL DEFAULT 'pending',        -- pending | archived | kept | expired
  idle_days INTEGER,
  asked_at INTEGER NOT NULL,
  resolved_at INTEGER,
  resolved_by TEXT
);
CREATE INDEX IF NOT EXISTS idle_requests_product_idx ON idle_requests(product_id, status);

CREATE TABLE IF NOT EXISTS sales_imports (
  id INTEGER PRIMARY KEY,
  source TEXT NOT NULL,                          -- csv | api
  range_start TEXT NOT NULL,
  range_end TEXT NOT NULL,
  file_hash TEXT,
  imported_by TEXT,
  imported_at INTEGER NOT NULL,
  voided_at INTEGER,
  voided_by TEXT
);

-- What each import said was sold. applied: 0 = waiting for a product link,
-- 1 = depleted stock, 2 = ignored (not an inventory item).
CREATE TABLE IF NOT EXISTS sales_import_lines (
  id INTEGER PRIMARY KEY,
  import_id INTEGER NOT NULL REFERENCES sales_imports(id),
  toast_item_name TEXT NOT NULL,
  qty REAL NOT NULL,
  applied INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS sales_import_lines_idx ON sales_import_lines(import_id);

-- Menu items that never use stock (food, retail, soda...), so sales imports stop asking.
CREATE TABLE IF NOT EXISTS pos_ignored (
  toast_item_name TEXT PRIMARY KEY COLLATE NOCASE
);
`;

function open(dbPath = DEFAULT_PATH) {
  if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(SCHEMA);
  // Databases created by earlier versions get the newer columns.
  const ensureColumn = (table, col, ddl) => {
    if (!db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`).get(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`);
  };
  ensureColumn('vendors', 'lead_days', 'INTEGER NOT NULL DEFAULT 2');
  ensureColumn('vendors', 'rep_email', 'TEXT');
  ensureColumn('vendors', 'account_number', 'TEXT');
  ensureColumn('vendors', 'confirmation_trust', "TEXT NOT NULL DEFAULT 'verify'");
  ensureColumn('orders', 'received_by', 'TEXT');
  ensureColumn('orders', 'confirm_alerted_at', 'INTEGER');
  for (const [c, d] of [['boost_pct', 'REAL'], ['boost_note', 'TEXT'], ['flags', 'TEXT'], ['blocked', 'INTEGER NOT NULL DEFAULT 0'], ['approvals_needed', 'INTEGER NOT NULL DEFAULT 1'],
    ['first_approver', 'TEXT'], ['first_approved_at', 'INTEGER'], ['away_made', 'INTEGER NOT NULL DEFAULT 0']]) ensureColumn('orders', c, d);
  ensureColumn('order_lines', 'base_units', 'REAL');
  ensureColumn('pos_items', 'menu_groups', 'TEXT');
  ensureColumn('order_lines', 'suggested_units', 'REAL');
  for (const [c, d] of [['requested_by', 'TEXT'], ['requested_at', 'INTEGER'], ['approved_by', 'TEXT'], ['approved_at', 'INTEGER'], ['sent_at', 'INTEGER'], ['send_error', 'TEXT']]) ensureColumn('orders', c, d);
  return makeLedger(db);
}

function makeLedger(db) {
  const now = () => Date.now();
  const round = (n) => Math.round(n * 1000) / 1000;

  // ---------- vendors ----------
  function upsertVendor({ name, orderMethod = 'email', orderDay = null, minimumCents = 0, notes = null, leadDays = 2, repEmail = null, accountNumber = null, confirmationTrust = 'verify' }) {
    const existing = db.prepare('SELECT id FROM vendors WHERE name = ?').get(name);
    if (existing) {
      db.prepare('UPDATE vendors SET order_method=?, order_day=?, minimum_cents=?, notes=?, lead_days=?, rep_email=?, account_number=?, confirmation_trust=? WHERE id=?')
        .run(orderMethod, orderDay, minimumCents, notes, leadDays, repEmail, accountNumber, confirmationTrust === 'trusted' ? 'trusted' : 'verify', existing.id);
      return existing.id;
    }
    return db.prepare('INSERT INTO vendors (name, order_method, order_day, minimum_cents, notes, lead_days, rep_email, account_number, confirmation_trust) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(name, orderMethod, orderDay, minimumCents, notes, leadDays, repEmail, accountNumber, confirmationTrust === 'trusted' ? 'trusted' : 'verify').lastInsertRowid;
  }
  const getVendor = (id) => db.prepare('SELECT * FROM vendors WHERE id = ?').get(id) || null;
  function updateVendor(id, { name, orderMethod, orderDay, minimumCents, notes, leadDays, repEmail, accountNumber, confirmationTrust }) {
    if (!getVendor(id)) throw new Error('Unknown vendor.');
    if (!String(name || '').trim()) throw new Error('A vendor needs a name.');
    if (repEmail && !/^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(repEmail)) throw new Error('That rep email does not look right.');
    try {
      db.prepare('UPDATE vendors SET name=?, order_method=?, order_day=?, minimum_cents=?, notes=?, lead_days=?, rep_email=?, account_number=?, confirmation_trust=? WHERE id=?')
        .run(String(name).trim(), orderMethod || 'email', orderDay || null, minimumCents || 0, notes || null, leadDays ?? 2, repEmail || null, accountNumber || null, confirmationTrust === 'trusted' ? 'trusted' : 'verify', id);
    } catch (err) {
      if (/UNIQUE/.test(err.message)) throw new Error(`There is already a vendor named "${name}".`);
      throw err;
    }
  }
  // Points the given products at a vendor and takes the rest of its products off it.
  function setVendorProducts(vendorId, productIds) {
    const ids = new Set(productIds.map(Number));
    db.transaction(() => {
      db.prepare('UPDATE products SET vendor_id = NULL WHERE vendor_id = ?').run(vendorId);
      for (const id of ids) db.prepare('UPDATE products SET vendor_id = ? WHERE id = ?').run(vendorId, id);
    })();
  }
  function ensureVendor(name) {
    const existing = db.prepare('SELECT id FROM vendors WHERE name = ?').get(name);
    return existing ? existing.id : db.prepare('INSERT INTO vendors (name) VALUES (?)').run(name).lastInsertRowid;
  }
  const listVendors = () => db.prepare('SELECT * FROM vendors ORDER BY name').all();

  // ---------- products ----------
  function addProduct(p) {
    if (!p.name || !String(p.name).trim()) throw new Error('A product needs a name.');
    const category = CATEGORIES.includes(p.category) ? p.category : 'other';
    const spu = Number(p.servingsPerUnit ?? 1);
    if (!(spu > 0)) throw new Error('Servings per unit must be greater than zero.');
    try {
      return db.prepare(`INSERT INTO products
        (name, category, unit_label, servings_per_unit, units_per_case, size_ml, cost_cents_per_unit,
         par_servings, vendor_id, created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
        String(p.name).trim(), category, p.unitLabel || (category === 'draft' ? 'keg' : 'bottle'), spu,
        p.unitsPerCase ?? null, p.sizeMl ?? null, p.costCentsPerUnit ?? null, p.parServings ?? null,
        p.vendorId ?? null, now()
      ).lastInsertRowid;
    } catch (err) {
      if (/UNIQUE/.test(err.message)) throw new Error(`"${p.name}" is already a product.`);
      throw err;
    }
  }

  function updateProduct(id, fields) {
    const map = {
      name: 'name', category: 'category', unitLabel: 'unit_label', servingsPerUnit: 'servings_per_unit',
      unitsPerCase: 'units_per_case', sizeMl: 'size_ml', costCentsPerUnit: 'cost_cents_per_unit',
      parServings: 'par_servings', vendorId: 'vendor_id',
    };
    const sets = []; const vals = [];
    for (const [k, col] of Object.entries(map)) {
      if (k in fields) { sets.push(`${col} = ?`); vals.push(fields[k]); }
    }
    if (!sets.length) return;
    db.prepare(`UPDATE products SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
  }

  const archiveProduct = (id) => db.prepare('UPDATE products SET archived_at = ? WHERE id = ?').run(now(), id);
  const unarchiveProduct = (id) => db.prepare('UPDATE products SET archived_at = NULL WHERE id = ?').run(id);
  const getProduct = (id) => db.prepare('SELECT * FROM products WHERE id = ?').get(id) || null;

  function listProducts({ includeArchived = false } = {}) {
    return db.prepare(`SELECT p.*, v.name AS vendor_name,
        COALESCE((SELECT SUM(qty) FROM movements m WHERE m.product_id = p.id), 0) AS stock_servings
      FROM products p LEFT JOIN vendors v ON v.id = p.vendor_id
      ${includeArchived ? '' : 'WHERE p.archived_at IS NULL'}
      ORDER BY p.category, lower(p.name)`).all();
  }

  // ---------- movements ----------
  function recordMovement({ productId, qty, type, refType = null, refId = null, note = null, user = null, ts = now() }) {
    if (!MOVEMENT_TYPES.includes(type)) throw new Error(`Unknown movement type "${type}".`);
    if (!Number.isFinite(qty)) throw new Error('Quantity must be a number.');
    return db.prepare(`INSERT INTO movements (product_id, qty, type, ref_type, ref_id, note, user, ts)
      VALUES (?,?,?,?,?,?,?,?)`).run(productId, round(qty), type, refType, refId, note, user, ts).lastInsertRowid;
  }

  const stockOf = (productId) =>
    round(db.prepare('SELECT COALESCE(SUM(qty),0) AS s FROM movements WHERE product_id = ?').get(productId).s);

  // ---------- invoices ----------
  // lines: [{ productId, units, unitCostCents? }]  (units = bottles/cans/kegs received)
  function receiveInvoice({ vendorName, invoiceNumber = null, invoiceDate = null, totalCents = null, imagePath = null, lines, user = null, priceOnly = false }) {
    if (!lines || !lines.length) throw new Error('An invoice needs at least one line.');
    const tx = db.transaction(() => {
      let invoiceId;
      try {
        invoiceId = db.prepare(`INSERT INTO invoices
          (vendor_id, vendor_name, invoice_number, invoice_date, total_cents, image_path, created_by, created_at)
          VALUES ((SELECT id FROM vendors WHERE name = ?), ?, ?, ?, ?, ?, ?, ?)`)
          .run(vendorName, vendorName, invoiceNumber, invoiceDate, totalCents, imagePath, user, now()).lastInsertRowid;
      } catch (err) {
        if (/UNIQUE/.test(err.message)) throw new Error(`Invoice ${invoiceNumber} from ${vendorName} was already entered.`);
        throw err;
      }
      const summary = [];
      for (const line of lines) {
        // A brand-new product is created inside this same transaction, so a
        // rejected invoice (duplicate, bad quantity) never leaves stray products.
        if (line.newProduct) line.productId = addProduct(line.newProduct);
        const product = getProduct(line.productId);
        if (!product) throw new Error(`Unknown product ${line.productId}.`);
        const units = Number(line.units);
        if (!(units > 0)) throw new Error(`${product.name}: quantity must be greater than zero.`);
        // priceOnly: a delivery check already added this stock, so the invoice just records prices.
        if (!priceOnly) {
          recordMovement({
            productId: product.id, qty: units * product.servings_per_unit, type: 'receipt',
            refType: 'invoice', refId: invoiceId, user,
            note: `${units} ${product.unit_label}${units === 1 ? '' : 's'}`,
          });
        }
        if (line.unitCostCents != null) {
          db.prepare('UPDATE products SET cost_cents_per_unit = ? WHERE id = ?').run(line.unitCostCents, product.id);
        }
        db.prepare('UPDATE products SET vendor_id = (SELECT id FROM vendors WHERE name = ?) WHERE id = ? AND vendor_id IS NULL').run(vendorName, product.id);
        summary.push({ productId: product.id, name: product.name, units, stock: stockOf(product.id), created: !!line.newProduct });
      }
      // The oldest order we are waiting on from this vendor has now arrived.
      const waiting = priceOnly ? null : db.prepare(`SELECT id FROM orders WHERE status IN ('approved','placed')
        AND vendor_id = (SELECT id FROM vendors WHERE name = ?) ORDER BY COALESCE(placed_at, approved_at) LIMIT 1`).get(vendorName);
      if (waiting) db.prepare("UPDATE orders SET status = 'received', received_at = ?, received_invoice_id = ? WHERE id = ?").run(now(), invoiceId, waiting.id);
      return { invoiceId, summary };
    });
    return tx();
  }

  // ---------- POS item mapping ----------
  function mapPosItem(toastItemName, productId, servingsPerSale = 1) {
    const name = String(toastItemName || '').trim();
    if (!name) throw new Error('A POS item needs a name.');
    if (!(Number(servingsPerSale) > 0)) throw new Error('Servings per sale must be greater than zero.');
    db.prepare(`INSERT INTO pos_items (toast_item_name, product_id, servings_per_sale) VALUES (?,?,?)
      ON CONFLICT(toast_item_name) DO UPDATE SET product_id = excluded.product_id, servings_per_sale = excluded.servings_per_sale`)
      .run(name, productId, Number(servingsPerSale));
  }
  const listPosItems = () => db.prepare(`SELECT pi.*, p.name AS product_name FROM pos_items pi
    JOIN products p ON p.id = pi.product_id ORDER BY lower(pi.toast_item_name)`).all();
  const unmapPosItem = (id) => db.prepare('DELETE FROM pos_items WHERE id = ?').run(id);

  // ---------- Toast menu groups (which items are bombs, cocktails, ...) ----------
  // rows: [{ name, groups: [..] }] from Toast's "All levels" export. Only items already linked are tagged.
  function tagMenuGroups(rows) {
    let tagged = 0;
    db.transaction(() => {
      for (const r of rows) {
        const groups = [...new Set((r.groups || []).map((g) => String(g).trim()).filter(Boolean))];
        if (!groups.length) continue;
        const res = db.prepare('UPDATE pos_items SET menu_groups = ? WHERE toast_item_name = ?').run(groups.join('|'), r.name);
        tagged += res.changes;
      }
    })();
    return tagged;
  }
  const itemGroups = (item) => (item && item.menu_groups ? item.menu_groups.split('|') : []);
  function menuGroups() {
    const counts = new Map();
    for (const r of db.prepare('SELECT menu_groups FROM pos_items WHERE menu_groups IS NOT NULL').all()) {
      for (const g of r.menu_groups.split('|')) counts.set(g, (counts.get(g) || 0) + 1);
    }
    return [...counts].map(([name, items]) => ({ name, items })).sort((a, b) => a.name.localeCompare(b.name));
  }
  function getRecipeGroups() {
    try { const g = JSON.parse(getSetting('recipe_groups') || 'null'); if (Array.isArray(g)) return g; } catch (e) { /* default below */ }
    return ['Bombs', 'Cocktails'];
  }
  const setRecipeGroups = (list) => setSetting('recipe_groups', JSON.stringify([...new Set((list || []).map(String))]));

  // ---------- recipes ----------
  const recipeParts = (posItemId) => db.prepare(`SELECT c.id, c.product_id, c.servings, p.name AS product_name, p.category, p.servings_per_unit, p.size_ml
    FROM pos_item_components c JOIN products p ON p.id = c.product_id WHERE c.pos_item_id = ? ORDER BY c.id`).all(posItemId);
  const listRecipes = () => db.prepare(`SELECT pi.id, pi.toast_item_name, pi.product_id FROM pos_items pi
    WHERE EXISTS (SELECT 1 FROM pos_item_components c WHERE c.pos_item_id = pi.id) ORDER BY lower(pi.toast_item_name)`).all()
    .map((r) => ({ ...r, parts: recipeParts(r.id) }));
  const recipesUsing = (productId) => db.prepare(`SELECT pi.toast_item_name, c.servings FROM pos_item_components c JOIN pos_items pi ON pi.id = c.pos_item_id
    WHERE c.product_id = ? ORDER BY lower(pi.toast_item_name)`).all(productId);

  // Replaces the recipe for a menu item (creating the item link if it is new). parts: [{ productId, servings }].
  // An empty list removes the recipe. Returns { posItemId, retiredProduct } where retiredProduct is the
  // one-item placeholder product that was archived (only when retirePlaceholder is set and it is safe).
  function setRecipe(toastItemName, parts, { retirePlaceholder = false } = {}) {
    const name = String(toastItemName || '').trim();
    if (!name) throw new Error('Pick the menu item this recipe is for.');
    const clean = new Map();
    for (const part of parts || []) {
      const sv = Number(part.servings); const pid = Number(part.productId);
      if (!pid) continue;
      if (!(sv > 0)) throw new Error('Every ingredient needs an amount greater than zero.');
      if (!getProduct(pid)) throw new Error('Unknown ingredient.');
      clean.set(pid, (clean.get(pid) || 0) + sv);
    }
    return db.transaction(() => {
      let item = db.prepare('SELECT * FROM pos_items WHERE toast_item_name = ?').get(name);
      if (!clean.size) {
        if (item) db.prepare('DELETE FROM pos_item_components WHERE pos_item_id = ?').run(item.id);
        return { posItemId: item ? item.id : null, retiredProduct: null };
      }
      const first = [...clean.keys()][0];
      if (!item) {
        const id = db.prepare('INSERT INTO pos_items (toast_item_name, product_id, servings_per_sale) VALUES (?,?,1)').run(name, first).lastInsertRowid;
        item = db.prepare('SELECT * FROM pos_items WHERE id = ?').get(id);
      }
      db.prepare('DELETE FROM pos_item_components WHERE pos_item_id = ?').run(item.id);
      for (const [pid, sv] of clean) db.prepare('INSERT INTO pos_item_components (pos_item_id, product_id, servings) VALUES (?,?,?)').run(item.id, pid, Math.round(sv * 10000) / 10000);
      let retired = null;
      if (retirePlaceholder && !clean.has(item.product_id)) {
        const ph = db.prepare('SELECT * FROM products WHERE id = ? AND archived_at IS NULL').get(item.product_id);
        const others = db.prepare('SELECT COUNT(*) AS n FROM pos_items WHERE product_id = ? AND id <> ?').get(item.product_id, item.id).n
          + db.prepare('SELECT COUNT(*) AS n FROM pos_item_components WHERE product_id = ?').get(item.product_id).n;
        const hasStock = Math.abs(stockOf(item.product_id)) > 1e-9;
        const hasInvoices = db.prepare("SELECT COUNT(*) AS n FROM movements WHERE product_id = ? AND type = 'receipt'").get(item.product_id).n > 0;
        if (ph && !others && !hasStock && !hasInvoices) { archiveProduct(ph.id); retired = ph.name; }
      }
      return { posItemId: item.id, retiredProduct: retired };
    })();
  }

  const listInvoices = (limit = 50) => db.prepare('SELECT * FROM invoices ORDER BY id DESC LIMIT ?').all(limit);
  const getInvoice = (id) => db.prepare('SELECT * FROM invoices WHERE id = ?').get(id) || null;

  // ---------- aliases (learn a vendor's abbreviations) ----------
  function rememberAlias({ productId, vendorName = null, alias }) {
    const a = String(alias || '').trim().toLowerCase();
    if (!a) return;
    const vendor = vendorName ? db.prepare('SELECT id FROM vendors WHERE name = ?').get(vendorName) : null;
    db.prepare('INSERT OR REPLACE INTO product_aliases (product_id, vendor_id, alias) VALUES (?,?,?)')
      .run(productId, vendor ? vendor.id : null, a);
  }

  function findByAlias(vendorName, alias) {
    const a = String(alias || '').trim().toLowerCase();
    if (!a) return null;
    const row = db.prepare(`SELECT p.* FROM product_aliases pa JOIN products p ON p.id = pa.product_id
      WHERE pa.alias = ? AND p.archived_at IS NULL
        AND (pa.vendor_id IS NULL OR pa.vendor_id = (SELECT id FROM vendors WHERE name = ?))
      LIMIT 1`).get(a, vendorName || '');
    return row || null;
  }

  // ---------- vendor SKUs ----------
  function upsertSku({ productId, vendorName, sku, description = null, size = null, unitsPerCase = null, unitCostCents = null, preferred = false, timesOrdered = 0, lastOrdered = null }) {
    const code = String(sku || '').trim();
    if (!code) throw new Error('A SKU needs a code.');
    const vendorId = ensureVendor(vendorName);
    db.prepare(`INSERT INTO product_skus (product_id, vendor_id, sku, description, size, units_per_case, unit_cost_cents, preferred, times_ordered, last_ordered, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(vendor_id, sku) DO UPDATE SET product_id = excluded.product_id, description = excluded.description, size = excluded.size,
        units_per_case = excluded.units_per_case, unit_cost_cents = excluded.unit_cost_cents, preferred = excluded.preferred,
        times_ordered = excluded.times_ordered, last_ordered = excluded.last_ordered, updated_at = excluded.updated_at`)
      .run(productId, vendorId, code, description, size, unitsPerCase, unitCostCents, preferred ? 1 : 0, timesOrdered, lastOrdered, Date.now());
    rememberAlias({ productId, vendorName, alias: code });
  }
  const skusFor = (productId) => db.prepare(`SELECT s.*, v.name AS vendor_name FROM product_skus s JOIN vendors v ON v.id = s.vendor_id
    WHERE s.product_id = ? ORDER BY s.preferred DESC, s.times_ordered DESC, s.sku`).all(productId);
  function skuByCode(vendorName, sku) {
    const code = String(sku || '').trim();
    if (!code || !vendorName) return null;
    return db.prepare(`SELECT s.*, p.name AS product_name FROM product_skus s JOIN vendors v ON v.id = s.vendor_id JOIN products p ON p.id = s.product_id
      WHERE v.name = ? AND s.sku = ?`).get(vendorName, code) || null;
  }
  const skuCount = (vendorName) => db.prepare('SELECT COUNT(*) AS n FROM product_skus s JOIN vendors v ON v.id = s.vendor_id WHERE v.name = ?').get(vendorName).n;
  const preferredSku = (productId, vendorId) => db.prepare(`SELECT * FROM product_skus WHERE product_id = ? AND vendor_id = ?
    ORDER BY preferred DESC, times_ordered DESC, sku LIMIT 1`).get(productId, vendorId) || null;

  // ---------- counts (opening balance and audits) ----------
  function startCount({ kind, user = null, blind = true }) {
    if (!['opening', 'audit'].includes(kind)) throw new Error('Count kind must be opening or audit.');
    const open = db.prepare("SELECT id FROM counts WHERE status = 'open'").get();
    if (open) throw new Error('A count is already in progress. Finish or cancel it first.');
    return db.prepare('INSERT INTO counts (kind, blind, started_by, started_at) VALUES (?,?,?,?)')
      .run(kind, blind ? 1 : 0, user, now()).lastInsertRowid;
  }

  // counted: whole + partial units, e.g. 3.4 bottles. Stored as servings.
  function saveCountLine(countId, productId, countedUnits) {
    const count = db.prepare('SELECT * FROM counts WHERE id = ?').get(countId);
    if (!count || count.status !== 'open') throw new Error('That count is not open.');
    const product = getProduct(productId);
    if (!product) throw new Error('Unknown product.');
    const units = Number(countedUnits);
    if (!(units >= 0)) throw new Error('A count cannot be negative.');
    db.prepare(`INSERT INTO count_lines (count_id, product_id, counted_servings) VALUES (?,?,?)
      ON CONFLICT(count_id, product_id) DO UPDATE SET counted_servings = excluded.counted_servings`)
      .run(countId, productId, round(units * product.servings_per_unit));
  }

  function clearCountLine(countId, productId) {
    const count = db.prepare('SELECT status FROM counts WHERE id = ?').get(countId);
    if (!count || count.status !== 'open') throw new Error('That count is not open.');
    db.prepare('DELETE FROM count_lines WHERE count_id = ? AND product_id = ?').run(countId, productId);
  }

  function getCount(countId) {
    const count = db.prepare('SELECT * FROM counts WHERE id = ?').get(countId);
    if (!count) return null;
    const lines = db.prepare(`SELECT cl.*, p.name, p.unit_label, p.servings_per_unit, p.cost_cents_per_unit
      FROM count_lines cl JOIN products p ON p.id = cl.product_id WHERE cl.count_id = ? ORDER BY lower(p.name)`).all(countId);
    return { ...count, lines };
  }

  // What finalizing WOULD do, without writing anything: the variance report.
  function previewCount(countId) {
    const count = getCount(countId);
    if (!count) throw new Error('Unknown count.');
    const counted = new Map(count.lines.map((l) => [l.product_id, l]));
    const rows = [];
    for (const p of listProducts()) {
      const line = counted.get(p.id);
      if (!line) continue; // an audit only adjusts what was counted
      const expected = count.kind === 'opening' ? 0 : round(p.stock_servings);
      const variance = round(line.counted_servings - expected);
      const unitCost = p.cost_cents_per_unit != null ? p.cost_cents_per_unit / p.servings_per_unit : null;
      rows.push({
        productId: p.id, name: p.name, unitLabel: p.unit_label, servingsPerUnit: p.servings_per_unit,
        expectedServings: expected, countedServings: line.counted_servings, varianceServings: variance,
        varianceCents: unitCost != null ? Math.round(variance * unitCost) : null,
      });
    }
    const uncounted = listProducts().filter((p) => !counted.has(p.id)).map((p) => p.name);
    return { count, rows, uncounted, totalVarianceCents: rows.reduce((s, r) => s + (r.varianceCents || 0), 0) };
  }

  // Writes the adjustments. Opening counts set the starting balance; audits write
  // only the difference, and only for products that were actually counted.
  function finalizeCount(countId, { user = null } = {}) {
    const tx = db.transaction(() => {
      const preview = previewCount(countId);
      if (preview.count.status !== 'open') throw new Error('That count is already closed.');
      if (!preview.rows.length) throw new Error('Nothing was counted.');
      const type = preview.count.kind === 'opening' ? 'opening' : 'audit_adj';
      for (const r of preview.rows) {
        db.prepare('UPDATE count_lines SET expected_servings = ? WHERE count_id = ? AND product_id = ?')
          .run(r.expectedServings, countId, r.productId);
        if (r.varianceServings !== 0) {
          recordMovement({ productId: r.productId, qty: r.varianceServings, type, refType: 'count', refId: countId, user });
        }
      }
      db.prepare("UPDATE counts SET status = 'finalized', finalized_by = ?, finalized_at = ? WHERE id = ?")
        .run(user, now(), countId);
      return preview;
    });
    return tx();
  }

  const cancelCount = (countId) =>
    db.prepare("UPDATE counts SET status = 'cancelled' WHERE id = ? AND status = 'open'").run(countId);
  const openCount = () => db.prepare("SELECT * FROM counts WHERE status = 'open'").get() || null;
  const hasOpeningBalance = () =>
    !!db.prepare("SELECT 1 FROM counts WHERE kind = 'opening' AND status = 'finalized'").get();
  const listCounts = () => db.prepare('SELECT * FROM counts ORDER BY id DESC LIMIT 50').all();

  // ---------- catalog import ----------
  // Rows from a CSV the owner exports/edits: name, category, unit, servings_per_unit,
  // units_per_case, cost, par, toast_item, servings_per_sale. Skips names that already exist.
  function importProducts(rows) {
    const added = []; const skipped = [];
    const tx = db.transaction(() => {
      for (const r of rows) {
        try {
          const id = addProduct({
            name: r.name, category: r.category, unitLabel: r.unitLabel,
            servingsPerUnit: r.servingsPerUnit, unitsPerCase: r.unitsPerCase,
            costCentsPerUnit: r.costCentsPerUnit, parServings: r.parServings,
          });
          if (r.toastItemName) mapPosItem(r.toastItemName, id, r.servingsPerSale ?? 1);
          added.push({ id, name: r.name });
        } catch (err) {
          skipped.push({ name: r.name, reason: err.message });
        }
      }
    });
    tx();
    return { added, skipped };
  }

  // ---------- sales import (Toast Product Mix) ----------
  const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || '')) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`));
  const endOfDay = (d) => new Date(`${d}T23:59:00`).getTime();
  const dayOf = (ms) => { const d = new Date(ms); const z = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}`; };

  function lastFinalizedCount() {
    return db.prepare("SELECT * FROM counts WHERE status = 'finalized' ORDER BY finalized_at DESC LIMIT 1").get() || null;
  }

  // Depletes stock for every line that has a product link. rows: [{ name, qty }]
  // (qty = number sold in the whole range). Unmapped items are kept as pending
  // lines so they can be linked later without re-uploading.
  function importSales({ rows, rangeStart, rangeEnd, fileHash = null, user = null, source = 'csv', allowBeforeCount = false }) {
    if (!isDate(rangeStart) || !isDate(rangeEnd)) throw new Error('Enter the first and last day the report covers.');
    if (rangeStart > rangeEnd) throw new Error('The first day must be on or before the last day.');
    if (rangeEnd > dayOf(now())) throw new Error('The report cannot end in the future.');
    const tx = db.transaction(() => {
      if (fileHash && db.prepare('SELECT 1 FROM sales_imports WHERE file_hash = ? AND voided_at IS NULL').get(fileHash)) {
        throw new Error('This exact file was already imported.');
      }
      const clash = db.prepare(`SELECT * FROM sales_imports WHERE voided_at IS NULL AND range_start <= ? AND range_end >= ?`).get(rangeEnd, rangeStart);
      if (clash) throw new Error(`Those dates overlap an earlier import (${clash.range_start} to ${clash.range_end}). Undo that import first, or pick dates that do not overlap, so nothing is counted twice.`);
      const last = lastFinalizedCount();
      if (last && !allowBeforeCount && rangeStart <= dayOf(last.finalized_at)) {
        throw new Error(`The last count was finalized on ${dayOf(last.finalized_at)}, and it already reflects earlier sales. Start the report the day after, or tick the box to include that day anyway.`);
      }
      // One total per menu item name (the same item can appear under several menus).
      const totals = new Map();
      for (const r of rows) {
        const name = String(r.name || '').trim(); const qty = Number(r.qty);
        if (!name || !Number.isFinite(qty) || qty === 0) continue;
        const key = name.toLowerCase();
        const t = totals.get(key) || { name, qty: 0 };
        t.qty += qty; totals.set(key, t);
      }
      const importId = db.prepare(`INSERT INTO sales_imports (source, range_start, range_end, file_hash, imported_by, imported_at)
        VALUES (?,?,?,?,?,?)`).run(source, rangeStart, rangeEnd, fileHash, user, now()).lastInsertRowid;
      const ts = endOfDay(rangeEnd);
      let matched = 0; let ignored = 0; const unmatched = []; revived.clear();
      for (const t of totals.values()) {
        const lineId = db.prepare('INSERT INTO sales_import_lines (import_id, toast_item_name, qty) VALUES (?,?,?)').run(importId, t.name, t.qty).lastInsertRowid;
        if (db.prepare('SELECT 1 FROM pos_ignored WHERE toast_item_name = ?').get(t.name)) {
          db.prepare('UPDATE sales_import_lines SET applied = 2 WHERE id = ?').run(lineId); ignored++; continue;
        }
        const item = db.prepare('SELECT * FROM pos_items WHERE toast_item_name = ?').get(t.name);
        if (!item) { unmatched.push({ name: t.name, qty: t.qty }); continue; }
        applyLine(lineId, item, t.qty, importId, ts, user);
        matched++;
      }
      return { importId, matched, ignored, unmatched, total: totals.size, revived: [...revived] };
    });
    return tx();
  }

  const revived = new Set(); // names restored by the sales being applied right now
  function applyLine(lineId, item, qty, importId, ts, user) {
    // A recipe item depletes each of its ingredients; any other item depletes its own product.
    const parts = db.prepare('SELECT product_id, servings FROM pos_item_components WHERE pos_item_id = ?').all(item.id);
    const targets = parts.length ? parts.map((c) => ({ productId: c.product_id, servings: c.servings })) : [{ productId: item.product_id, servings: item.servings_per_sale }];
    for (const t of targets) {
      recordMovement({ productId: t.productId, qty: -(qty * t.servings), type: 'sale', refType: 'sales_import', refId: importId,
        note: `${qty} x ${item.toast_item_name}${parts.length ? ' (recipe)' : ''}`, user, ts });
    }
    db.prepare('UPDATE sales_import_lines SET applied = 1 WHERE id = ?').run(lineId);
    if (qty > 0) db.prepare('UPDATE pos_items SET last_sold_at = MAX(COALESCE(last_sold_at, 0), ?) WHERE id = ?').run(ts, item.id);
    // Sold again: an archived product comes back so it counts and orders again.
    for (const t of targets) {
      const prod = db.prepare('SELECT id, name, archived_at FROM products WHERE id = ?').get(t.productId);
      if (qty > 0 && prod && prod.archived_at) {
        db.prepare('UPDATE products SET archived_at = NULL WHERE id = ?').run(prod.id);
        revived.add(prod.name);
      }
    }
  }

  // After the owner links or ignores items, deplete stock for the lines that were waiting.
  function applyPendingSales({ user = null } = {}) {
    const tx = db.transaction(() => {
      const pending = db.prepare(`SELECT l.*, i.range_end FROM sales_import_lines l JOIN sales_imports i ON i.id = l.import_id
        WHERE l.applied = 0 AND i.voided_at IS NULL`).all();
      let applied = 0;
      for (const l of pending) {
        if (db.prepare('SELECT 1 FROM pos_ignored WHERE toast_item_name = ?').get(l.toast_item_name)) {
          db.prepare('UPDATE sales_import_lines SET applied = 2 WHERE id = ?').run(l.id); continue;
        }
        const item = db.prepare('SELECT * FROM pos_items WHERE toast_item_name = ?').get(l.toast_item_name);
        if (!item) continue;
        applyLine(l.id, item, l.qty, l.import_id, endOfDay(l.range_end), user);
        applied++;
      }
      return applied;
    });
    return tx();
  }

  const pendingSales = () => db.prepare(`SELECT l.toast_item_name AS name, SUM(l.qty) AS qty, COUNT(*) AS imports
    FROM sales_import_lines l JOIN sales_imports i ON i.id = l.import_id
    WHERE l.applied = 0 AND i.voided_at IS NULL GROUP BY lower(l.toast_item_name) ORDER BY qty DESC`).all();

  const listIgnored = () => db.prepare('SELECT toast_item_name FROM pos_ignored').all().map((r) => r.toast_item_name);

  // Wipes everything except vendors. Only allowed before the starting count, so it can't destroy real history.
  function resetBeforeCount() {
    if (db.prepare("SELECT 1 FROM counts WHERE status = 'finalized'").get()) throw new Error('A count has already been finalized, so the data can no longer be wiped. Archive items instead.');
    db.transaction(() => {
      for (const t of ['order_issues', 'order_confirmation_lines', 'order_confirmations', 'order_lines', 'orders', 'idle_requests', 'sales_import_lines', 'sales_imports',
        'pos_ignored', 'count_lines', 'counts', 'movements', 'product_skus', 'product_aliases', 'invoices', 'recipe_requests', 'pos_item_components', 'pos_items', 'products']) db.prepare(`DELETE FROM ${t}`).run();
    })();
  }

  function ignorePosItem(name) {
    const n = String(name || '').trim();
    if (!n) throw new Error('Missing item name.');
    db.prepare('INSERT OR IGNORE INTO pos_ignored (toast_item_name) VALUES (?)').run(n);
  }

  // Reverses an import with opposite movements (the history stays visible).
  function undoSalesImport(importId, { user = null } = {}) {
    const tx = db.transaction(() => {
      const imp = db.prepare('SELECT * FROM sales_imports WHERE id = ?').get(importId);
      if (!imp) throw new Error('Unknown import.');
      if (imp.voided_at) throw new Error('That import was already undone.');
      const moves = db.prepare("SELECT * FROM movements WHERE ref_type = 'sales_import' AND ref_id = ?").all(importId);
      for (const m of moves) {
        recordMovement({ productId: m.product_id, qty: -m.qty, type: 'correction', refType: 'sales_import_undo', refId: importId,
          note: `Undo: ${m.note || ''}`, user });
      }
      db.prepare('UPDATE sales_imports SET voided_at = ?, voided_by = ? WHERE id = ?').run(now(), user, importId);
      return moves.length;
    });
    return tx();
  }

  const listSalesImports = (limit = 30) => db.prepare(`SELECT i.*,
      (SELECT COUNT(*) FROM sales_import_lines l WHERE l.import_id = i.id AND l.applied = 1) AS matched,
      (SELECT COUNT(*) FROM sales_import_lines l WHERE l.import_id = i.id AND l.applied = 0) AS pending,
      (SELECT COALESCE(SUM(qty),0) FROM sales_import_lines l WHERE l.import_id = i.id) AS units
    FROM sales_imports i ORDER BY i.id DESC LIMIT ?`).all(limit);

  const lastSalesImport = () => db.prepare('SELECT * FROM sales_imports WHERE voided_at IS NULL ORDER BY range_end DESC LIMIT 1').get() || null;

  const getSetting = (key, fallback = null) => { const r = db.prepare('SELECT value FROM settings WHERE key = ?').get(key); return r ? r.value : fallback; };
  const setSetting = (key, value) => (value == null ? db.prepare('DELETE FROM settings WHERE key = ?').run(key) : db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?,?)').run(key, String(value)));

  return {
    db, close: () => db.close(), getSetting, setSetting,
    upsertVendor, getVendor, updateVendor, setVendorProducts, ensureVendor, listVendors,
    addProduct, updateProduct, archiveProduct, unarchiveProduct, getProduct, listProducts, importProducts,
    recordMovement, stockOf,
    mapPosItem, listPosItems, unmapPosItem, tagMenuGroups, itemGroups, menuGroups, getRecipeGroups, setRecipeGroups, setRecipe, listRecipes, recipeParts, recipesUsing,
    importSales, applyPendingSales, pendingSales, ignorePosItem, listIgnored, resetBeforeCount, undoSalesImport, listSalesImports, lastFinalizedCount, lastSalesImport,
    receiveInvoice, listInvoices, getInvoice, rememberAlias, findByAlias, upsertSku, skusFor, skuByCode, skuCount, preferredSku,
    startCount, saveCountLine, clearCountLine, getCount, previewCount, finalizeCount, cancelCount, openCount, hasOpeningBalance, listCounts,
  };
}

module.exports = { open, MOVEMENT_TYPES, CATEGORIES };
