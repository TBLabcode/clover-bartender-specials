// Safeguard for the stock-app invoice upload: compare what the invoice photo
// said (saved server-side when it was read) with what was confirmed, so the
// owners hear about any quantity or price that was changed, or a line that
// was left off.

const qty = (n) => String(Math.round(n * 100) / 100);
const money = (cents) => `$${(cents / 100).toFixed(2)}`;

// baseline.lines: [{ name, units, unitCostCents }]  — from the invoice, by position.
// rows:           [{ skipped, name, units, unitCostCents }] — from the review form, same positions.
function findStockInvoiceChanges(baseline, rows) {
  const changes = [];
  baseline.lines.forEach((line, i) => {
    const row = rows[i];
    if (!row || row.skipped) {
      changes.push({ name: line.name, left: true, invoiceUnits: line.units });
      return;
    }
    const unitsChanged = !Number.isFinite(row.units) || Math.abs(row.units - line.units) > 0.001;
    // Only compare prices when the invoice actually showed one.
    const costChanged = line.unitCostCents != null && row.unitCostCents !== line.unitCostCents;
    if (unitsChanged || costChanged) {
      changes.push({
        name: row.name || line.name,
        invoiceUnits: line.units,
        units: row.units,
        invoiceCost: line.unitCostCents,
        cost: row.unitCostCents,
        unitsChanged,
        costChanged,
      });
    }
  });
  return changes;
}

const MAX_LINES_IN_TEXT = 8;

// What each kind of document is called in the text.
const KINDS = {
  invoice: { doc: 'invoice', verb: 'uploaded', label: 'invoice' },
  confirmation: { doc: 'order confirmation', verb: 'uploaded', label: 'confirmation' },
  email: { doc: 'order confirmation email', verb: 'reviewed', label: 'confirmation' },
};

// `changes` null = the saved reading wasn't found, so nothing could be checked.
function formatStockInvoiceAlert(who, vendor, changes, kind = 'invoice') {
  const k = KINDS[kind] || KINDS.invoice;
  const name = who || 'An employee';
  const article = vendor ? 'a' : (/^[aeiou]/.test(k.doc) ? 'an' : 'a');
  const on = `${article} ${vendor ? `${vendor} ` : ''}${k.doc}`;
  if (changes === null) {
    return `Inventory alert: ${name} entered ${on}, but the original ${k.label} reading wasn't found, so the amounts couldn't be checked against it.`;
  }
  const lines = changes.map((c) => {
    if (c.left) return `${c.name}: ${k.label} qty ${qty(c.invoiceUnits)}, left off (0)`;
    const parts = [];
    if (c.unitsChanged) {
      parts.push(`${k.label} qty ${qty(c.invoiceUnits)}, changed to ${Number.isFinite(c.units) ? qty(c.units) : 'blank'}`);
    }
    if (c.costChanged) {
      parts.push(`${k.label} price ${money(c.invoiceCost)} each, changed to ${c.cost == null ? 'blank' : `${money(c.cost)} each`}`);
    }
    return `${c.name}: ${parts.join('; ')}`;
  });
  const shown = lines.slice(0, MAX_LINES_IN_TEXT);
  if (lines.length > shown.length) shown.push(`+${lines.length - shown.length} more`);
  return `Inventory alert: ${name} ${k.verb} ${on} and changed amounts:\n${shown.join('\n')}`;
}

module.exports = { findStockInvoiceChanges, formatStockInvoiceAlert };
