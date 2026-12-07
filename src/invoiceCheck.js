// Safeguard for invoice uploads: compare what the invoice photo said (saved
// server-side when it was read) with what was actually confirmed, so the
// owners hear about any amount that was changed, dropped or added.

// baseline.lines: [{ index, name, units, drinks }]  — from the invoice.
// submitted:      [{ originalIndex, drinks, name }] — from the review form.
//                 originalIndex is empty for rows added by hand.
function findInvoiceChanges(baseline, submitted) {
  const changes = [];
  const fromInvoice = new Set(baseline.lines.map((l) => String(l.index)));

  for (const line of baseline.lines) {
    const rows = submitted.filter((r) => String(r.originalIndex) === String(line.index));
    const expected = Math.trunc(line.drinks);
    if (rows.length === 0) {
      changes.push({ type: 'removed', name: line.name, expected });
      continue;
    }
    const entered = rows.reduce((sum, r) => sum + (Number.isFinite(r.drinks) ? r.drinks : 0), 0);
    if (entered !== expected) changes.push({ type: 'changed', name: line.name, expected, entered });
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

// Text for the owners. `changes` is null when the invoice record couldn't be
// found (so nothing could be checked) — say so rather than stay silent.
function formatInvoiceAlert(who, changes) {
  const name = who || 'An employee';
  if (changes === null) {
    return `Inventory alert: ${name} added inventory from an invoice, but the original invoice reading wasn't found, so the amounts couldn't be checked against it.`;
  }
  const lines = changes.map((c) => {
    if (c.type === 'changed') return `${c.name}: invoice ${c.expected}, entered ${c.entered}`;
    if (c.type === 'removed') return `${c.name}: invoice ${c.expected}, left off`;
    return `${c.name}: not on invoice, added ${c.entered}`;
  });
  const shown = lines.slice(0, MAX_LINES_IN_TEXT);
  if (lines.length > shown.length) shown.push(`+${lines.length - shown.length} more`);
  return `Inventory alert: ${name} changed invoice amounts (drinks):\n${shown.join('\n')}`;
}

module.exports = { findInvoiceChanges, formatInvoiceAlert };
