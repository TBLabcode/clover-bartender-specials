// "Hasn't sold in 90 days" detection. A product is idle when every Toast item
// linked to it last sold more than `days` ago (or, if it never appeared in an
// import, when it was added more than `days` ago). Owners get a text asking
// whether to archive each one; YES archives, NO keeps it for another 90 days.

const DAY = 86400000;
const MAX_FRESHNESS_DAYS = 14;   // sales data older than this can't prove anything is idle
const PENDING_EXPIRES_DAYS = 21; // an unanswered question lapses and may be asked again

function makeIdle(ledger) {
  const db = ledger.db;
  const now = () => Date.now();
  const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);

  // { stale, items: [{ product, lastSoldAt, idleDays, stockUnits, valueCents }] }
  // stale is set (and items empty) when the newest sales import is too old to trust.
  function candidates({ days = 90, nowMs = now() } = {}) {
    const last = ledger.lastSalesImport();
    if (!last) return { stale: { reason: 'No sales have been imported yet.' }, items: [] };
    const age = (nowMs - Date.parse(`${last.range_end}T23:59:00`)) / DAY;
    if (age > MAX_FRESHNESS_DAYS) {
      return { stale: { reason: `The newest sales import ends ${last.range_end}. Import recent sales first, so nothing is called idle just because the data is old.` }, items: [] };
    }
    const keptSince = nowMs - days * DAY;
    const items = [];
    // Items that are recipes sell their ingredients, not their own placeholder product.
    const sold = new Map(db.prepare(`SELECT product_id, MAX(last) AS last, SUM(linked) AS linked FROM (
        SELECT product_id, MAX(last_sold_at) AS last, COUNT(*) AS linked FROM pos_items
          WHERE id NOT IN (SELECT pos_item_id FROM pos_item_components) GROUP BY product_id
        UNION ALL
        SELECT c.product_id, MAX(pi.last_sold_at), COUNT(*) FROM pos_item_components c JOIN pos_items pi ON pi.id = c.pos_item_id GROUP BY c.product_id
      ) GROUP BY product_id`).all()
      .map((r) => [r.product_id, r]));
    const blocked = new Set(db.prepare(`SELECT product_id FROM idle_requests
      WHERE status = 'pending' OR (status = 'kept' AND resolved_at > ?)`).all(keptSince).map((r) => r.product_id));
    for (const p of ledger.listProducts()) {
      const link = sold.get(p.id);
      if (!link || blocked.has(p.id)) continue; // no Toast item linked: sales can't tell us anything
      const ref = link.last || p.created_at;
      const idleDays = Math.floor((nowMs - ref) / DAY);
      if (idleDays < days) continue;
      const stockUnits = p.stock_servings / p.servings_per_unit;
      items.push({
        product: p, lastSoldAt: link.last || null, idleDays, stockUnits,
        valueCents: p.cost_cents_per_unit != null && stockUnits > 0 ? Math.round(stockUnits * p.cost_cents_per_unit) : null,
      });
    }
    items.sort((a, b) => b.idleDays - a.idleDays);
    return { stale: null, items };
  }

  const codeOf = (id) => `I${id}`;

  // Lapses old unanswered questions, then opens a new one for each fresh candidate.
  function ask({ days = 90, max = 10, nowMs = now() } = {}) {
    return db.transaction(() => {
      const expired = db.prepare("UPDATE idle_requests SET status = 'expired', resolved_at = ? WHERE status = 'pending' AND asked_at < ?")
        .run(nowMs, nowMs - PENDING_EXPIRES_DAYS * DAY).changes;
      const { stale, items } = candidates({ days, nowMs });
      const created = [];
      for (const c of items.slice(0, max)) {
        const id = db.prepare('INSERT INTO idle_requests (product_id, idle_days, asked_at) VALUES (?,?,?)')
          .run(c.product.id, c.idleDays, nowMs).lastInsertRowid;
        created.push({ id, code: codeOf(id), ...c });
      }
      return { stale, expired, created, remaining: Math.max(0, items.length - created.length) };
    })();
  }

  const pending = () => db.prepare(`SELECT r.*, p.name, p.unit_label, p.servings_per_unit, p.cost_cents_per_unit,
      COALESCE((SELECT SUM(qty) FROM movements m WHERE m.product_id = p.id), 0) AS stock_servings
    FROM idle_requests r JOIN products p ON p.id = r.product_id WHERE r.status = 'pending' ORDER BY r.id`).all();

  const find = (id) => db.prepare('SELECT r.*, p.name FROM idle_requests r JOIN products p ON p.id = r.product_id WHERE r.id = ?').get(id) || null;

  // decision: 'archive' | 'keep'. Returns { ok, request, already? }.
  function resolve(requestId, decision, user = null) {
    return db.transaction(() => {
      const r = db.prepare(`SELECT r.*, p.name FROM idle_requests r JOIN products p ON p.id = r.product_id WHERE r.id = ?`).get(requestId);
      if (!r) return { ok: false, error: 'No such request.' };
      if (r.status !== 'pending') return { ok: false, already: r.status, by: r.resolved_by, request: r };
      const status = decision === 'archive' ? 'archived' : 'kept';
      db.prepare('UPDATE idle_requests SET status = ?, resolved_at = ?, resolved_by = ? WHERE id = ?').run(status, now(), user, requestId);
      if (status === 'archived') ledger.archiveProduct(r.product_id);
      return { ok: true, status, request: r };
    })();
  }

  const unitsWord = (c) => {
    const n = Math.round(c.stockUnits * 10) / 10;
    return n > 0 ? `${n} ${c.product.unit_label}${n === 1 ? '' : 's'} on hand` : 'none on hand';
  };

  function digestText(created, { days = 90, remaining = 0, venue = '' } = {}) {
    if (!created.length) return '';
    const lines = created.map((c) => `${c.code} ${c.product.name} - ${c.idleDays}d, ${unitsWord(c)}`);
    return `${venue ? `${venue}: ` : ''}${created.length} item${created.length === 1 ? '' : 's'} haven't sold in ${days}+ days. Reply YES I# to archive or NO I# to keep (YES ALL / NO ALL for the list).\n` +
      `${lines.join('\n')}${remaining ? `\n${remaining} more next week.` : ''}`;
  }

  return { candidates, ask, pending, find, resolve, digestText, codeOf, isoDay };
}

module.exports = { makeIdle };
