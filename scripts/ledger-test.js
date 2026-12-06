const assert = require('assert');
const ledger = require(require('path').join(__dirname, '..', 'src', 'ledger')).open(':memory:');
const v = ledger.upsertVendor({ name: 'Atlantic Distributing', orderMethod: 'portal', orderDay: 'monday' });
const vodka = ledger.addProduct({ name: 'Well Vodka 1L', category: 'liquor', servingsPerUnit: 22, costCentsPerUnit: 1100, vendorId: v });
ledger.mapPosItem('Well Vodka', vodka, 1); ledger.mapPosItem('well vodka', vodka, 1);
assert.strictEqual(ledger.listPosItems().length, 1, 'POS item names are case-insensitive unique');
const keg = ledger.addProduct({ name: 'IPA Half Barrel', category: 'draft', servingsPerUnit: 124, costCentsPerUnit: 18000 });
const can = ledger.addProduct({ name: 'Bud Light can', category: 'beer', servingsPerUnit: 1, unitsPerCase: 24, costCentsPerUnit: 100 });
assert.throws(() => ledger.addProduct({ name: 'well vodka 1l' }), /already a product/);
assert.throws(() => ledger.addProduct({ name: 'x', servingsPerUnit: 0 }), /greater than zero/);

// opening count: 3.5 bottles vodka, 1 keg, 48 cans
const c1 = ledger.startCount({ kind: 'opening', user: 'Todd' });
assert.throws(() => ledger.startCount({ kind: 'audit' }), /already in progress/);
ledger.saveCountLine(c1, vodka, 3.5); ledger.saveCountLine(c1, keg, 1); ledger.saveCountLine(c1, can, 48);
ledger.finalizeCount(c1, { user: 'Todd' });
assert.strictEqual(ledger.stockOf(vodka), 77); assert.strictEqual(ledger.stockOf(keg), 124); assert.strictEqual(ledger.stockOf(can), 48);
assert.ok(ledger.hasOpeningBalance());
assert.throws(() => ledger.finalizeCount(c1), /already closed/);

// invoice: 2 bottles vodka, 1 keg; duplicate rejected and rolled back
const r = ledger.receiveInvoice({ vendorName: 'Atlantic Distributing', invoiceNumber: 'A-100', invoiceDate: '2026-12-07', lines: [{ productId: vodka, units: 2, unitCostCents: 1150 }, { productId: keg, units: 1 }], user: 'Todd' });
assert.strictEqual(ledger.stockOf(vodka), 121); assert.strictEqual(ledger.stockOf(keg), 248);
assert.strictEqual(ledger.getProduct(vodka).cost_cents_per_unit, 1150);
assert.throws(() => ledger.receiveInvoice({ vendorName: 'Atlantic Distributing', invoiceNumber: 'A-100', lines: [{ productId: can, units: 24 }] }), /already entered/);
assert.strictEqual(ledger.stockOf(can), 48, 'duplicate invoice must not change stock');
assert.throws(() => ledger.receiveInvoice({ vendorName: 'X', invoiceNumber: 'B-1', lines: [{ productId: vodka, units: 1 }, { productId: can, units: 0 }] }), /greater than zero/);
assert.strictEqual(ledger.stockOf(vodka), 121, 'failed invoice must roll back');

// some sales, then a blind audit finds vodka short
ledger.recordMovement({ productId: vodka, qty: -30, type: 'sale', user: 'import' });
assert.strictEqual(ledger.stockOf(vodka), 91);
const c2 = ledger.startCount({ kind: 'audit', user: 'Manager' });
ledger.saveCountLine(c2, vodka, 3.5); // 77 servings counted vs 91 expected -> -14
const pv = ledger.previewCount(c2);
assert.strictEqual(pv.rows.length, 1); assert.strictEqual(pv.rows[0].varianceServings, -14);
assert.strictEqual(pv.rows[0].varianceCents, Math.round(-14 * 1150 / 22));
assert.deepStrictEqual(pv.uncounted.sort(), ['Bud Light can', 'IPA Half Barrel']);
assert.strictEqual(ledger.stockOf(vodka), 91, 'preview writes nothing');
ledger.finalizeCount(c2, { user: 'Todd' });
assert.strictEqual(ledger.stockOf(vodka), 77); assert.strictEqual(ledger.stockOf(keg), 248, 'uncounted products untouched');

// aliases
ledger.rememberAlias({ productId: can, vendorName: 'Atlantic Distributing', alias: ' BL 24PK ' });
assert.strictEqual(ledger.findByAlias('Atlantic Distributing', 'bl 24pk').id, can);
assert.strictEqual(ledger.findByAlias('Other Vendor', 'bl 24pk'), null);

// archive + import
ledger.archiveProduct(can);
assert.ok(!ledger.listProducts().some((p) => p.id === can)); assert.ok(ledger.listProducts({ includeArchived: true }).some((p) => p.id === can));
const imp = ledger.importProducts([{ name: 'Jameson 750', category: 'liquor', servingsPerUnit: 17 }, { name: 'Jameson 750' }]);
assert.strictEqual(imp.added.length, 1); assert.strictEqual(imp.skipped.length, 1);
console.log('ledger: all assertions passed');
