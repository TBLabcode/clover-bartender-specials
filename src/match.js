// Fuzzy matching of printed names to products (used by invoices, confirmations and recipe imports).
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
module.exports = { tokens, bestProductMatch };
