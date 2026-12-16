// Safeguard for invoice uploads: compare what the invoice photo said (saved
// server-side when it was read) with what was actually confirmed, so the
// owners hear about any amount that was changed, dropped or added.

// baseline.lines: [{ index, name, units, drinks, lineTotalCents }]  — from the invoice.
// submitted:      [{ originalIndex, drinks, name, costCents }] — from the review form.
//                 originalIndex is empty for rows added by hand.
function findInvoiceChanges(baseline, submitted) {
  const changes = [];
  const fromInvoice = new Set(baseline.lines.map((l) => String(l.index)));

  for (const line of baseline.lines) {
    const rows = submitted.filter((r) => String(r.originalIndex) === String(line.index));
    const expected = Math.trunc(line.drinks);
    if (rows.length === 0) {
      changes.push({ type: 'removed', name: line.name, expected, units: line.units });
      continue;
    }
    const entered = rows.reduce((sum, r) => sum + (Number.isFinite(r.drinks) ? r.drinks : 0), 0);
    const qtyChanged = entered !== expected;

    // Cost per drink: it follows the invoice's line total divided by the
    // drinks entered, so only a cost that was typed over (not one that moved
    // because the quantity did) counts as a change.
    let costChanged = false, costExpected = null, costEntered = null;
    if (line.lineTotalCents > 0 && entered > 0) {
      costExpected = Math.round(line.lineTotalCents / entered);
      costEntered = rows[0].costCents;
      costChanged = !Number.isFinite(costEntered) || Math.abs(costEntered - costExpected) > 1;
    }
    if (qtyChanged || costChanged) {
      changes.push({ type: 'changed', name: line.name, expected, entered, units: line.units, qtyChanged, costChanged, costExpected, costEntered });
    }
  }

  for (const r of submitted) {
    const idx = r.originalIndex;
    if (idx === undefined || idx === null || idx === '' || !fromInvoice.has(String(idx))) {
      changes.push({ type: 'added', name: r.name, entered: r.drinks });
    }
  }
  return changes;
}

const MAX_LINES_IN_TEXT = 8;
const money = (cents) => `$${(cents / 100).toFixed(2)}`;

// Text for the owners. `changes` is null when the invoice record couldn't be
// found (so nothing could be checked) — say so rather than stay silent.
function formatInvoiceAlert(who, changes) {
  const name = who || 'An employee';
  if (changes === null) {
    return `Inventory alert: ${name} added inventory from an invoice, but the original invoice reading wasn't found, so the amounts couldn't be checked against it.`;
  }
  const invoiceQty = (c) => (c.units ? `${c.units} (${c.expected} drinks)` : `${c.expected} drinks`);
  const lines = changes.map((c) => {
    if (c.type === 'changed') {
      const parts = [];
      if (c.qtyChanged) parts.push(`invoice ${invoiceQty(c)}, changed to ${c.entered} drinks`);
      if (c.costChanged) parts.push(`invoice cost ${money(c.costExpected)}/drink, changed to ${Number.isFinite(c.costEntered) ? `${money(c.costEntered)}/drink` : 'blank'}`);
      return `${c.name}: ${parts.join('; ')}`;
    }
    if (c.type === 'removed') return `${c.name}: invoice ${invoiceQty(c)}, left off (0)`;
    return `${c.name}: not on invoice, added ${c.entered} drinks`;
  });
  const shown = lines.slice(0, MAX_LINES_IN_TEXT);
  if (lines.length > shown.length) shown.push(`+${lines.length - shown.length} more`);
  return `Inventory alert: ${name} uploaded an invoice and changed amounts:\n${shown.join('\n')}`;
}

module.exports = { findInvoiceChanges, formatInvoiceAlert };
