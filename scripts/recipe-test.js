// Run: node scripts/recipe-test.js — recipes deplete several ingredients.
const L = require('../src/ledger').open(':memory:'); const { makeIdle } = require('../src/idle');
let fails = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
const d = new Date(); const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const jam = L.addProduct({ name: 'Jameson', category: 'liquor', servingsPerUnit: 17 });
const vod = L.addProduct({ name: 'House Vodka', category: 'liquor', servingsPerUnit: 17 });
const kegp = L.addProduct({ name: 'Guinness', category: 'draft', servingsPerUnit: 103 });
const ph = L.addProduct({ name: 'Pineapple Bomb', category: 'liquor', servingsPerUnit: 17 });
const ph2 = L.addProduct({ name: 'Baby Guinness', category: 'liquor', servingsPerUnit: 17 });
L.mapPosItem('Pineapple Bomb', ph, 1); L.mapPosItem('Baby Guinness', ph2, 1);
for (const p of [jam, vod, kegp]) L.recordMovement({ productId: p, qty: 100, type: 'opening' });
let r = L.setRecipe('Pineapple Bomb', [{ productId: vod, servings: 1 }, { productId: jam, servings: 0.5 }], { retirePlaceholder: true });
ok(r.retiredProduct === 'Pineapple Bomb' && !L.listProducts().some((p) => p.name === 'Pineapple Bomb'), 'saving a recipe retires the unused placeholder product');
r = L.setRecipe('Baby Guinness', [{ productId: jam, servings: 1 }]); ok(r.retiredProduct === null && L.getProduct(ph2), 'the placeholder stays unless asked to retire');
ok(L.listRecipes().length === 2 && L.recipesUsing(jam).length === 2, 'recipes are listed and can be found from an ingredient');
const before = { vod: L.stockOf(vod), jam: L.stockOf(jam) };
const imp = L.importSales({ rows: [{ name: 'Pineapple Bomb', qty: 10 }, { name: 'Baby Guinness', qty: 4 }], rangeStart: day, rangeEnd: day, allowBeforeCount: true });
ok(imp.matched === 2 && Math.abs(L.stockOf(vod) - (before.vod - 10)) < 1e-9 && Math.abs(L.stockOf(jam) - (before.jam - 5 - 4)) < 1e-9, '10 bombs use 10 vodka servings and 5 Jameson; 4 Baby Guinness use 4 Jameson');
ok(L.stockOf(ph2) === 0, 'the placeholder product itself is no longer depleted');
L.undoSalesImport(imp.importId); ok(Math.abs(L.stockOf(vod) - before.vod) < 1e-9 && Math.abs(L.stockOf(jam) - before.jam) < 1e-9, 'undoing the import puts every ingredient back');
// pending line applied after the recipe is added
const d2 = new Date(Date.now() - 86400000); const day2 = `${d2.getFullYear()}-${String(d2.getMonth() + 1).padStart(2, '0')}-${String(d2.getDate()).padStart(2, '0')}`;
const imp2 = L.importSales({ rows: [{ name: 'Green Tea', qty: 6 }], rangeStart: day2, rangeEnd: day2, allowBeforeCount: true });
ok(imp2.unmatched.length === 1, 'an unlinked item waits');
L.setRecipe('Green Tea', [{ productId: vod, servings: 0.5 }, { productId: jam, servings: 0.5 }]);
ok(L.applyPendingSales() === 1 && Math.abs(L.stockOf(vod) - (before.vod - 3)) < 1e-9, 'a recipe created afterwards applies the waiting sales to every ingredient');
// archived ingredient revives
L.archiveProduct(jam); const d3 = new Date(Date.now() - 2 * 86400000); const day3 = `${d3.getFullYear()}-${String(d3.getMonth() + 1).padStart(2, '0')}-${String(d3.getDate()).padStart(2, '0')}`;
L.importSales({ rows: [{ name: 'Baby Guinness', qty: 1 }], rangeStart: day3, rangeEnd: day3, allowBeforeCount: true }); ok(!L.getProduct(jam).archived_at, 'selling a recipe brings an archived ingredient back');
// idle: an ingredient that only sells through recipes is not "unlinked"
const idle = makeIdle(L); const c = idle.candidates({ days: 1, nowMs: Date.now() + 4 * 86400000 }); ok(!c.stale && c.items.some((i) => i.product.id === vod) , 'ingredients that only sell through recipes count as sold (idle sees them)');
// validation
let t = 0; try { L.setRecipe('X', [{ productId: jam, servings: 0 }]); } catch (e) { t++; } try { L.setRecipe('', [{ productId: jam, servings: 1 }]); } catch (e) { t++; } ok(t === 2, 'zero amounts and missing names are refused');
L.setRecipe('Baby Guinness', []); ok(L.listRecipes().every((x) => x.toast_item_name !== 'Baby Guinness'), 'an empty recipe removes it');
const w = require('../src/ledger').open(':memory:'); const wp = w.addProduct({ name: 'A', category: 'liquor', servingsPerUnit: 1 }); w.mapPosItem('Q', wp, 1); w.setRecipe('Q', [{ productId: wp, servings: 1 }]); w.resetBeforeCount(); ok(w.listRecipes().length === 0 && w.listProducts().length === 0, 'start over clears recipes too');
// mixers in ounces: a Red Bull can is 8.4 oz, 2.5 oz is about 0.3 of a can
const { toServings } = require('../src/recipes');
const rb = L.addProduct({ name: 'Red Bull', category: 'other', unitLabel: 'can', servingsPerUnit: 1 });
let thrown = false; try { toServings(L.getProduct(rb), 2.5, 'oz'); } catch (e) { thrown = /no container size/.test(e.message); } ok(thrown, 'ounces of a mixer with no size on file are refused with a hint');
L.updateProduct(rb, { sizeMl: Math.round(8.4 * 29.5735) });
ok(Math.abs(toServings(L.getProduct(rb), 2.5, 'oz') - 2.5 / 8.4) < 0.002, '2.5 oz of Red Bull (8.4 oz can) is about 0.3 of a can');
L.setRecipe('Orange Bomb Test', [{ productId: vod, servings: 1 / 1.5 }, { productId: rb, servings: toServings(L.getProduct(rb), 2.5, 'oz') }]);
const ob = L.listRecipes().find((r) => r.toast_item_name === 'Orange Bomb Test'); ok(ob && ob.parts.length === 2 && ob.parts[1].size_ml > 0, 'recipe part carries the container size for display');
console.log(fails ? `\n${fails} FAILED` : '\nall recipe checks passed'); process.exit(fails ? 1 : 0);
