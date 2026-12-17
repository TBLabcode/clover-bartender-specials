// Checks a delivery invoice against what was actually ordered.
//
// When an order is placed on a distributor's ordering platform (the ABC
// portal for liquor, DSDLink for beer), the quantities and prices on it are
// recorded in the app (see POST /api/placed-orders). When the delivery
// invoice is read, each line is matched to the order and any difference in
// quantity or price is reported, and the order's own price is the trusted
// cost behind the cost-per-drink.

const money = (cents) => `$${(cents / 100).toFixed(2)}`;
const MAX_LINES_IN_TEXT = 8;
const norm = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
// Last resort when neither the code nor the Clover item lines up: the names themselves.
function sameProduct(a, b) {
  const na = norm(a), nb = norm(b);
  if (!na || !nb) return false;
  if (na === nb || na.includes(nb) || nb.includes(na)) return true;
  const wa = new Set(na.split(' ')), wb = new Set(nb.split(' '));
  let both = 0;
  for (const w of wa) if (wb.has(w)) both++;
  return both / (wa.size + wb.size - both) >= 0.6;
}

// invoiceLines: [{ name, code, itemId, count, lineTotal }]  (lineTotal in dollars, or null)
//   itemId = the Clover item the review screen matched this line to, if any.
// orders:      [{ id, platform, vendor, orderNumber, expectedDelivery, lines: [{ name, code, units, lineTotalCents, receivedAt }] }]
// resolveItemId(name, code) -> Clover item id for an order line, or null.
//
// Returns { hasOrders, matches, issues }:
//   matches[i] = { order, lineIndex, line } for invoice line i, or null
//   issues     = [{ type: 'qty'|'price'|'unordered', name, ... }]
function compareInvoiceToOrders(invoiceLines, orders, resolveItemId) {
  const result = { hasOrders: false, matches: invoiceLines.map(() => null), issues: [] };
  const pool = [];
  for (const order of orders || []) {
    order.lines.forEach((line, lineIndex) => {
      if (line.receivedAt) return;
      pool.push({ order, lineIndex, line, itemId: resolveItemId(line.name, line.code), used: false });
    });
  }
  if (pool.length === 0) return result;
  result.hasOrders = true;

  // Earliest expected delivery first, so an older open order is used up before a newer one.
  pool.sort((a, b) => String(a.order.expectedDelivery).localeCompare(String(b.order.expectedDelivery)));

  invoiceLines.forEach((inv, i) => {
    const code = String(inv.code || '').trim().toLowerCase();
    const hit = pool.find((p) => !p.used && (
      (code && String(p.line.code || '').trim().toLowerCase() === code) ||
      (inv.itemId && p.itemId && p.itemId === inv.itemId)
    )) || pool.find((p) => !p.used && sameProduct(inv.name, p.line.name));
    if (!hit) {
      result.issues.push({ type: 'unordered', name: inv.name, count: inv.count });
      return;
    }
    hit.used = true;
    result.matches[i] = { order: hit.order, lineIndex: hit.lineIndex, line: hit.line };

    if (inv.count !== hit.line.units) {
      result.issues.push({ type: 'qty', name: inv.name, ordered: hit.line.units, invoiced: inv.count });
    }
    // Price per unit (bottle/can): only when both sides show a price.
    if (Number.isFinite(inv.lineTotal) && inv.lineTotal > 0 && hit.line.lineTotalCents > 0 && inv.count > 0 && hit.line.units > 0) {
      const orderedUnit = hit.line.lineTotalCents / hit.line.units;
      const invoicedUnit = (inv.lineTotal * 100) / inv.count;
      const off = Math.abs(invoicedUnit - orderedUnit);
      if (off / orderedUnit > 0.01 && off * inv.count >= 50) {
        result.issues.push({ type: 'price', name: inv.name, orderedUnitCents: Math.round(orderedUnit), invoicedUnitCents: Math.round(invoicedUnit) });
      }
    }
  });
  return result;
}

// Cost of ONE unit (bottle/can) per the order, in cents, or null.
function orderUnitCostCents(line) {
  return line && line.units > 0 && line.lineTotalCents > 0 ? line.lineTotalCents / line.units : null;
}

function describeIssue(c) {
  if (c.type === 'qty') return `${c.name}: ordered ${c.ordered}, invoice ${c.invoiced}`;
  if (c.type === 'price') return `${c.name}: ordered at ${money(c.orderedUnitCents)} each, invoice ${money(c.invoicedUnitCents)} each`;
  return `${c.name}: on the invoice (${c.count}) but not on a recorded order`;
}

// Text for the owners.
function formatOrderCheckAlert(who, issues) {
  const lines = issues.map(describeIssue);
  const shown = lines.slice(0, MAX_LINES_IN_TEXT);
  if (lines.length > shown.length) shown.push(`+${lines.length - shown.length} more`);
  return `Delivery check: ${who || 'Someone'} uploaded an invoice that doesn't match the order:\n${shown.join('\n')}`;
}

module.exports = { compareInvoiceToOrders, orderUnitCostCents, describeIssue, formatOrderCheckAlert };
