// Wrapper around the Clover REST API.
// All Clover prices are in CENTS (e.g. $3.50 = 350).

const axios = require('axios');

const DRY_RUN = process.env.CLOVER_DRY_RUN === 'true';

// Fake inventory used when CLOVER_DRY_RUN=true, so the form/approval/revert
// flow can be tested end-to-end without valid Clover credentials.
const MOCK_ITEMS = [
  { id: 'MOCKITEM001', name: 'House Margarita', price: 1200, code: 'HM001' },
  { id: 'MOCKITEM002', name: 'Draft IPA', price: 700, code: 'DIPA02' },
  { id: 'MOCKITEM003', name: 'Old Fashioned', price: 1400, code: 'OF003' },
];

const client = axios.create({
  baseURL: process.env.CLOVER_BASE_URL,
  headers: {
    Authorization: `Bearer ${process.env.CLOVER_API_TOKEN}`,
    'Content-Type': 'application/json',
    // Clover requires a User-Agent header on every request as of 2026.
    'User-Agent': 'clover-bartender-specials/1.0',
  },
});

// Retry on 429 (rate limited) instead of failing outright — the inventory
// import in particular fires several sequential requests per line item and
// can trip Clover's rate limit on receipts with more than a couple items.
// Honors Retry-After when Clover sends one, otherwise backs off 0.5s/1s/2s.
const MAX_429_RETRIES = 3;
client.interceptors.response.use(
  (res) => res,
  async (err) => {
    const config = err.config;
    if (!config || !err.response || err.response.status !== 429) throw err;

    config.__retryCount = config.__retryCount || 0;
    if (config.__retryCount >= MAX_429_RETRIES) throw err;
    config.__retryCount += 1;

    const retryAfter = err.response.headers['retry-after'];
    const delayMs = retryAfter ? parseFloat(retryAfter) * 1000 : 500 * 2 ** (config.__retryCount - 1);
    await new Promise((resolve) => setTimeout(resolve, delayMs));

    return client(config);
  }
);

const merchantId = process.env.CLOVER_MERCHANT_ID;

// Get all inventory items (id, name, current price in cents, merchant SKU/code)
async function getItems() {
  if (DRY_RUN) return MOCK_ITEMS;

  const res = await client.get(`/v3/merchants/${merchantId}/items`, {
    params: { limit: 300 },
  });
  return (res.data.elements || []).map((item) => ({
    id: item.id,
    name: item.name,
    price: item.price,
    code: item.code || '',
    cost: item.cost || 0,
  }));
}

// Get a single item (used to grab the current/original price before changing it)
async function getItem(itemId) {
  if (DRY_RUN) {
    const item = MOCK_ITEMS.find((i) => i.id === itemId);
    if (!item) throw new Error(`[DRY RUN] No mock item with id ${itemId}`);
    return item;
  }

  const res = await client.get(`/v3/merchants/${merchantId}/items/${itemId}`);
  return res.data;
}

// Creates a brand-new Clover item. priceCents must be a whole number of cents.
async function createItem(name, priceCents, code, costCents) {
  if (DRY_RUN) {
    const id = `MOCKNEW${Date.now()}`;
    console.log(`[DRY RUN] Would create new Clover item "${name}" at ${priceCents} cents (code: ${code || 'none'}, cost: ${costCents == null ? 'none' : costCents + ' cents'})`);
    return { id, name, price: priceCents, code: code || '', cost: costCents || 0 };
  }

  const body = { name, price: priceCents };
  if (code) body.code = code;
  if (Number.isInteger(costCents) && costCents > 0) body.cost = costCents;
  const res = await client.post(`/v3/merchants/${merchantId}/items`, body);
  return res.data;
}

// Update an item's price. priceCents must be a whole number of cents.
async function updateItemPrice(itemId, priceCents) {
  if (DRY_RUN) {
    console.log(`[DRY RUN] Would set item ${itemId} to ${priceCents} cents on Clover`);
    return { id: itemId, price: priceCents };
  }

  const res = await client.post(`/v3/merchants/${merchantId}/items/${itemId}`, {
    price: priceCents,
  });
  return res.data;
}

// Update an item's cost (what one drink costs us, in whole cents). Clover's
// own "cost" field — shown in its item and profit reports.
async function updateItemCost(itemId, costCents) {
  if (DRY_RUN) {
    console.log(`[DRY RUN] Would set item ${itemId} cost to ${costCents} cents on Clover`);
    return { id: itemId, cost: costCents };
  }

  const res = await client.post(`/v3/merchants/${merchantId}/items/${itemId}`, { cost: costCents });
  return res.data;
}

// Get orders within a time range (start/end are millisecond timestamps), each
// with its line items (order.lineItems.elements) and discounts
// (order.discounts.elements) attached.
//
// Two Clover quirks this works around: a range has to be sent as two separate
// `filter` params (a single "a AND b" string is rejected with a 400), and
// expand=discounts needs an API-token permission ours doesn't have (403
// "Invalid permissions for expandable fields") — but the per-order
// /discounts sub-resource is readable, so discounts are fetched that way.
async function getWithRetry(url) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await client.get(url);
    } catch (err) {
      const rateLimited = err.response && err.response.status === 429;
      if (!rateLimited || attempt >= 4) throw err;
      await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
    }
  }
}

async function getOrdersBetween(startMs, endMs) {
  if (DRY_RUN) {
    console.log(`[DRY RUN] Would fetch orders between ${startMs} and ${endMs}`);
    return [];
  }

  const PAGE_SIZE = 300;
  const orders = [];
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const params = new URLSearchParams();
    params.append('filter', `clientCreatedTime>=${startMs}`);
    params.append('filter', `clientCreatedTime<${endMs}`);
    params.append('expand', 'lineItems');
    params.append('limit', PAGE_SIZE);
    params.append('offset', offset);
    const res = await client.get(`/v3/merchants/${merchantId}/orders`, { params });
    const page = res.data.elements || [];
    orders.push(...page);
    if (page.length < PAGE_SIZE) break;
  }

  const CONCURRENCY = 4;
  for (let i = 0; i < orders.length; i += CONCURRENCY) {
    await Promise.all(
      orders.slice(i, i + CONCURRENCY).map(async (order) => {
        const res = await getWithRetry(`/v3/merchants/${merchantId}/orders/${order.id}/discounts`);
        order.discounts = { elements: res.data.elements || [] };
      })
    );
  }
  return orders;
}

// Payments (tips, cash vs card) need Payments-read permission, which the main
// inventory key deliberately doesn't have. The daily report uses a separate
// read-only key (CLOVER_REPORT_API_TOKEN: Orders + Payments read), falling
// back to the main key — which then 401s, and the report leaves those lines
// out rather than printing wrong numbers.
const reportClient = axios.create({
  baseURL: process.env.CLOVER_BASE_URL,
  headers: {
    Authorization: `Bearer ${process.env.CLOVER_REPORT_API_TOKEN || process.env.CLOVER_API_TOKEN}`,
    'User-Agent': 'clover-bartender-specials/1.0',
  },
});

// Get payments created within a time range, each with its tender expanded
// (payment.tender.labelKey is e.g. "com.clover.tender.cash" or
// ".credit_card"). tipAmount is separate from amount.
async function getPaymentsBetween(startMs, endMs) {
  if (DRY_RUN) {
    console.log(`[DRY RUN] Would fetch payments between ${startMs} and ${endMs}`);
    return [];
  }

  const PAGE_SIZE = 1000;
  const payments = [];
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const params = new URLSearchParams();
    params.append('filter', `createdTime>=${startMs}`);
    params.append('filter', `createdTime<${endMs}`);
    params.append('expand', 'tender');
    params.append('limit', PAGE_SIZE);
    params.append('offset', offset);
    let res;
    for (let attempt = 0; ; attempt++) {
      try {
        res = await reportClient.get(`/v3/merchants/${merchantId}/payments`, { params });
        break;
      } catch (err) {
        const rateLimited = err.response && err.response.status === 429;
        if (!rateLimited || attempt >= 4) throw err;
        await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
      }
    }
    const page = res.data.elements || [];
    payments.push(...page);
    if (page.length < PAGE_SIZE) break;
  }
  return payments;
}

// Cash drawer events within a time range (needs the report key to have
// Employees-read; Clover returns 401 for cash_events without it). Event
// types seen: TRANSACTION (cash sales/refunds) and ADJUSTMENT — a drawer
// "Open" count is a positive ADJUSTMENT, a register pay-out is a NEGATIVE
// one with a free-text note ("Shift", "Tacos, supplies", ...).
async function getCashEventsBetween(startMs, endMs) {
  if (DRY_RUN) {
    console.log(`[DRY RUN] Would fetch cash events between ${startMs} and ${endMs}`);
    return [];
  }

  const PAGE_SIZE = 1000;
  const events = [];
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const params = new URLSearchParams();
    params.append('filter', `timestamp>=${startMs}`);
    params.append('filter', `timestamp<${endMs}`);
    params.append('limit', PAGE_SIZE);
    params.append('offset', offset);
    let res;
    for (let attempt = 0; ; attempt++) {
      try {
        res = await reportClient.get(`/v3/merchants/${merchantId}/cash_events`, { params });
        break;
      } catch (err) {
        const rateLimited = err.response && err.response.status === 429;
        if (!rateLimited || attempt >= 4) throw err;
        await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
      }
    }
    const page = res.data.elements || [];
    events.push(...page);
    if (page.length < PAGE_SIZE) break;
  }
  return events;
}

// Get an item's current stock quantity. Returns 0 if the item has no stock
// record yet (Clover 404s until a quantity has been set at least once).
async function getItemStock(itemId) {
  if (DRY_RUN) return 0;

  try {
    const res = await client.get(`/v3/merchants/${merchantId}/item_stocks/${itemId}`);
    return res.data.quantity || 0;
  } catch (err) {
    if (err.response && err.response.status === 404) return 0;
    throw err;
  }
}

// Adds quantityToAdd (may be negative) to an item's current stock and
// returns the new quantity.
async function addToItemStock(itemId, quantityToAdd) {
  const current = await getItemStock(itemId);
  const newQuantity = current + quantityToAdd;

  if (DRY_RUN) {
    console.log(`[DRY RUN] Would set stock for item ${itemId} to ${newQuantity} on Clover`);
    return newQuantity;
  }

  const res = await client.post(`/v3/merchants/${merchantId}/item_stocks/${itemId}`, {
    quantity: newQuantity,
  });
  return res.data.quantity;
}

// Every item with its categories and current stock, for the order report. Pages
// past Clover's per-request limit (getItems above stops at 300). Read-only.
async function getItemsForOrdering() {
  if (DRY_RUN) return [];
  const items = [];
  for (let offset = 0; ; offset += 500) {
    const res = await client.get(`/v3/merchants/${merchantId}/items`, { params: { limit: 500, offset, expand: 'categories,itemStock', filter: 'deleted=false' } });
    const page = res.data.elements || [];
    for (const i of page) {
      items.push({
        id: i.id,
        name: i.name,
        categories: ((i.categories && i.categories.elements) || []).map((c) => c.name),
        stock: (i.itemStock && (i.itemStock.quantity == null ? i.itemStock.stockCount : i.itemStock.quantity)) || 0,
      });
    }
    if (page.length < 500) return items;
  }
}

// Calls onSale(itemId, soldAtMs) for every line sold in a time range, one page
// at a time so months of sales never sit in memory together. Read-only, and
// skips the per-order discount lookups getOrdersBetween makes.
async function eachSaleBetween(startMs, endMs, onSale) {
  if (DRY_RUN) return;
  for (let offset = 0; ; offset += 500) {
    const params = new URLSearchParams();
    params.append('filter', `clientCreatedTime>=${startMs}`);
    params.append('filter', `clientCreatedTime<${endMs}`);
    params.append('expand', 'lineItems');
    params.append('limit', 500);
    params.append('offset', offset);
    const res = await getWithRetry(`/v3/merchants/${merchantId}/orders?${params}`);
    const page = res.data.elements || [];
    for (const o of page) {
      for (const li of (o.lineItems && o.lineItems.elements) || []) {
        if (li.item && !li.refunded && !li.exchanged) onSale(li.item.id, o.clientCreatedTime);
      }
    }
    if (page.length < 500) return;
  }
}

module.exports = {
  getItemsForOrdering,
  eachSaleBetween,
  getItems,
  getItem,
  createItem,
  updateItemPrice,
  updateItemCost,
  getOrdersBetween,
  getPaymentsBetween,
  getCashEventsBetween,
  getItemStock,
  addToItemStock,
};
