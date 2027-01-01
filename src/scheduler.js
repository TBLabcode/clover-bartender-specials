const cron = require('node-cron');
const clover = require('./clover');
const sms = require('./sms');
const db = require('./db');

function formatMoney(cents) {
  return `$${(cents / 100).toFixed(2)}`;
}

// A pending request older than this by the time the 8am job runs is
// treated as missed and auto-denied — otherwise a single unanswered text
// (e.g. two requests came in close together and one got overlooked) can
// block that item from ever being specialed again, with no way to notice
// until someone happens to try and hits the "already pending" error.
const PENDING_REQUEST_TIMEOUT_MS = 12 * 60 * 60 * 1000; // 12 hours

// The bar closes after midnight, so a "day" for the sales report runs 9:00 AM
// to 8:59 AM the next morning (end is exclusive: the report covers
// [9:00:00 AM yesterday, 9:00:00 AM today)). Returns the most recent such
// window that has fully finished, in the server's local timezone (set via
// process.env.TZ in server.js).
const BUSINESS_DAY_START_HOUR = 9;

function getReportRange(now = new Date()) {
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate(), BUSINESS_DAY_START_HOUR);
  if (now < end) end.setDate(end.getDate() - 1);
  const start = new Date(end);
  start.setDate(start.getDate() - 1);
  return [start.getTime(), end.getTime()];
}

// "12/1 9am - 12/2 8:59am"
function reportRangeLabel(startMs, endMs) {
  const md = (ms) => new Date(ms).toLocaleDateString('en-US', { month: 'numeric', day: 'numeric' });
  return `${md(startMs)} ${BUSINESS_DAY_START_HOUR}am - ${md(endMs)} ${BUSINESS_DAY_START_HOUR - 1}:59am`;
}

// --- 8am job: revert every active special back to its original price ---
async function revertExpiredSpecials() {
  const active = db.getActiveSpecials();
  if (active.length === 0) return;

  const results = [];
  const failures = [];
  for (const special of active) {
    try {
      await clover.updateItemPrice(special.itemId, special.originalPrice);
      results.push(`${special.itemName} back to ${formatMoney(special.originalPrice)}`);
    } catch (err) {
      results.push(`FAILED to revert ${special.itemName}: ${err.message}`);
      failures.push(`${special.itemName}: ${err.message}`);
    }
  }

  db.clearActiveSpecials();

  await sms.notifyReports(
    `Specials reverted for the day:\n${results.join('\n')}`
  );

  if (failures.length > 0) {
    await sms.notifyOwners(
      `⚠️ ${failures.length} special${failures.length > 1 ? 's' : ''} failed to revert automatically — check Clover manually:\n${failures.join('\n')}`
    );
  }
}

// --- 8am job: auto-deny any pending request still unanswered from a
// previous day, so a missed reply can never permanently block an item. ---
async function expireStalePendingRequests() {
  const pending = db.getPendingRequests();
  const now = Date.now();
  const stale = pending.filter((r) => now - r.createdAt > PENDING_REQUEST_TIMEOUT_MS);
  if (stale.length === 0) return;

  for (const request of stale) {
    db.removePendingRequest(request.id);
    const itemNames = request.items.map((i) => i.itemName).join(', ');

    await sms.notifyApprovers(
      `${request.bartenderName}'s special (${itemNames}) expired unanswered and was automatically denied.`
    );

    if (request.bartenderPhone) {
      await sms.sendText(
        request.bartenderPhone,
        `Your special (${itemNames}) expired unanswered and was automatically denied. Feel free to resubmit.`
      );
    }
  }
}

// Cents of discount on one order. Clover stores flat discounts as a negative
// `amount`, but percentage discounts (e.g. "Jamie 50%", "Waste/Promo" 100%)
// carry only `percentage` — applied to the order's line-item subtotal, so
// price it from the line items. Stacked percentages compound on what's left.
// Line items that count as sales. Clover flags things like gift-card sales as
// isRevenue:false and leaves them out of gross/net sales (the cash or card
// is still collected, it just isn't a sale yet) — so must we, or the report
// runs high by the face value of every gift card sold.
function revenueLineItems(order) {
  return ((order.lineItems && order.lineItems.elements) || []).filter((li) => li.isRevenue !== false);
}

function orderDiscountCents(order) {
  const discounts = (order.discounts && order.discounts.elements) || [];
  let remaining = revenueLineItems(order).reduce((sum, li) => sum + (li.price || 0), 0);
  let total = 0;
  for (const d of discounts) {
    let cents = 0;
    if (typeof d.amount === 'number') {
      cents = Math.abs(d.amount);
    } else if (typeof d.percentage === 'number') {
      cents = Math.round((remaining * d.percentage) / 100);
    }
    cents = Math.min(cents, remaining);
    remaining -= cents;
    total += cents;
  }
  return total;
}

// Card tips and cash sales from a day's payments. Only successful payments
// count. "Credit card tips" covers credit AND debit (both are card tips).
function summarizePayments(payments) {
  let cardTips = 0;
  let cashSales = 0;
  for (const p of payments) {
    if (p.result !== 'SUCCESS') continue;
    const tender = (p.tender && p.tender.labelKey) || '';
    if (tender === 'com.clover.tender.cash') cashSales += p.amount || 0;
    else if (tender === 'com.clover.tender.credit_card' || tender === 'com.clover.tender.debit_card') cardTips += p.tipAmount || 0;
  }
  return { cardTips, cashSales };
}

// Cash taken out of the register: the negative ADJUSTMENT cash events
// (positive ones are drawer opening counts / cash put in).
function sumPayouts(cashEvents) {
  return cashEvents
    .filter((e) => e.type === 'ADJUSTMENT' && (e.amountChange || 0) < 0)
    .reduce((sum, e) => sum + Math.abs(e.amountChange), 0);
}

// Clover's "Expected deposit" (Cash deposits screen): everything that moved
// through the cash drawer (opening count, cash sales and refunds, cash taken
// out) less the card tips paid out of it.
function expectedDeposit(payments, cashEvents) {
  const drawer = cashEvents.reduce((sum, e) => sum + (e.amountChange || 0), 0);
  const tipsPaidOut = payments
    .filter((p) => p.result === 'SUCCESS' && ((p.tender && p.tender.labelKey) || '') !== 'com.clover.tender.cash')
    .reduce((sum, p) => sum + (p.tipAmount || 0), 0);
  return drawer - tipsPaidOut;
}

// The opening drawer count: cash put into the drawer. Says so when nobody
// entered one, because the expected deposit then reads low.
function startingCountLine(cashEvents) {
  const counts = cashEvents.filter((e) => e.type === 'ADJUSTMENT' && (e.amountChange || 0) > 0);
  if (!counts.length) return 'Starting count: not entered';
  return `Starting count: ${formatMoney(counts.reduce((sum, e) => sum + e.amountChange, 0))}`;
}

// --- Daily report job: the last finished 9am-9am business day, texted out ---
// Gross sales (revenue item prices before discounts and tax — Clover's own
// definition) and total discounts for a set of orders.
function summarizeOrders(orders) {
  let grossSales = 0;
  let totalDiscounts = 0;
  for (const order of orders) {
    grossSales += revenueLineItems(order).reduce((sum, li) => sum + (li.price || 0), 0);
    totalDiscounts += orderDiscountCents(order);
  }
  return { grossSales, totalDiscounts };
}

// Face value (cents) of every gift card sold in a set of orders — the
// isRevenue:false line items named "Gift card". One line item = one card.
function giftCardSales(orders) {
  const cards = [];
  for (const order of orders) {
    const lines = (order.lineItems && order.lineItems.elements) || [];
    for (const li of lines) {
      if (li.isRevenue === false && /gift\s*card/i.test(li.name || '')) cards.push(li.price || 0);
    }
  }
  return cards;
}

// "Gift Cards Sold: 3 (2 x $50.00, $25.00)", or "Gift Cards Sold: None".
function giftCardLine(cards) {
  if (!cards.length) return 'Gift Cards Sold: None';
  const counts = new Map();
  for (const cents of cards) counts.set(cents, (counts.get(cents) || 0) + 1);
  const parts = [...counts.entries()]
    .sort((a, b) => b[0] - a[0])
    .map(([cents, n]) => (n === 1 ? formatMoney(cents) : `${n} x ${formatMoney(cents)}`));
  return `Gift Cards Sold: ${cards.length} (${parts.join(', ')})`;
}

// --- Day / Night split + who was bartending ---
// Sales rung before 7:00 PM count as Day, from 7:00 PM on as Night (the bar's
// business day starts at 9am, so Night runs through to 8:59am).
const DAY_SHIFT_END_HOUR = 19;
const WEEKDAY_KEYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

function dateKey(date) {
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${m}-${d}`;
}

// Net sales (gross minus discounts, before tax) for the Day and Night halves
// of the business day starting at startMs. An order counts toward the half its
// ring-up time falls in.
function splitNetSalesByShift(orders, startMs) {
  const start = new Date(startMs);
  const cutoff = new Date(start.getFullYear(), start.getMonth(), start.getDate(), DAY_SHIFT_END_HOUR).getTime();
  const day = [];
  const night = [];
  for (const order of orders) {
    const at = order.clientCreatedTime || order.createdTime || 0;
    (at < cutoff ? day : night).push(order);
  }
  const net = (list) => {
    const { grossSales, totalDiscounts } = summarizeOrders(list);
    return grossSales - totalDiscounts;
  };
  return { dayNet: net(day), nightNet: net(night) };
}

// Who was scheduled to bartend the Day and Night shifts of the business day
// that started at startMs: the one-off swap for that date if there is one,
// else the weekly schedule (a person scheduled All day covers both halves).
// The schedule belongs to the date the business day started on, so a night
// shift that runs past midnight still counts for that date.
function bartendersForBusinessDay(startMs, { schedule, overrides, bartenders }) {
  const date = new Date(startMs);
  const weekday = WEEKDAY_KEYS[date.getDay()];
  const dateOverrides = overrides[dateKey(date)] || {};
  const names = new Map((bartenders || []).map((b) => [b.id, b.name]));
  const slotName = (shiftType) => {
    const id = dateOverrides[shiftType] || (schedule[weekday] && schedule[weekday][shiftType]);
    return id ? (names.get(id) || 'Unknown') : null;
  };
  const allDay = slotName('allDay');
  return { day: slotName('day') || allDay, night: slotName('night') || allDay };
}

function bartenderLine(label, name) {
  return `${label}: ${name || 'nobody scheduled'}`;
}

async function sendDailyReport() {
  const [startMs, endMs] = getReportRange();
  const orders = await clover.getOrdersBetween(startMs, endMs);

  // The report shows NET sales (gross minus discounts, still before tax).
  const { grossSales, totalDiscounts } = summarizeOrders(orders);

  const netSales = grossSales - totalDiscounts;
  const { dayNet, nightNet } = splitNetSalesByShift(orders, startMs);
  const crew = bartendersForBusinessDay(startMs, {
    schedule: db.getSchedule(),
    overrides: db.getScheduleOverrides(),
    bartenders: db.getBartenders(),
  });
  const giftLine = giftCardLine(giftCardSales(orders));
  const dateLabel = reportRangeLabel(startMs, endMs);

  // Tips/cash come from payment data and payouts from cash-drawer events,
  // both needing the report key. Each is fetched separately so one failing
  // doesn't hide the other; a failed one says so instead of a wrong number.
  let cardTipsLine;
  let cashSalesLine;
  let payments;
  try {
    payments = await clover.getPaymentsBetween(startMs, endMs);
    const { cardTips, cashSales } = summarizePayments(payments);
    cardTipsLine = `Credit card tips: ${formatMoney(cardTips)}`;
    cashSalesLine = `Cash collected: ${formatMoney(cashSales)}`;
  } catch (err) {
    console.error('Daily report: could not read payments:', err.message);
    cardTipsLine = 'Credit card tips: unavailable';
    cashSalesLine = 'Cash collected: unavailable';
  }

  let payoutsLine;
  let cashEvents;
  try {
    cashEvents = await clover.getCashEventsBetween(startMs, endMs);
    payoutsLine = `Payouts: ${formatMoney(sumPayouts(cashEvents))}`;
  } catch (err) {
    console.error('Daily report: could not read cash events:', err.message);
    payoutsLine = 'Payouts: unavailable';
  }

  // Needs both reads: a number built from only one of them would be wrong.
  const depositLine = payments && cashEvents
    ? `Expected deposit: ${formatMoney(expectedDeposit(payments, cashEvents))}`
    : 'Expected deposit: unavailable';

  const startLine = cashEvents ? startingCountLine(cashEvents) : 'Starting count: unavailable';

  await sms.notifyReports(
    `Sales report for ${dateLabel}:\n` +
    `Net sales: ${formatMoney(netSales)}\n` +
    `Day net sales: ${formatMoney(dayNet)}\n` +
    `Night net sales: ${formatMoney(nightNet)}\n` +
    `${bartenderLine('Day bartender', crew.day)}\n` +
    `${bartenderLine('Night bartender', crew.night)}\n` +
    `${cardTipsLine}\n` +
    `Total discounts: ${formatMoney(totalDiscounts)}\n` +
    `${cashSalesLine}\n` +
    payoutsLine +
    `\n${startLine}` +
    `\n${depositLine}` +
    `\n${giftLine}`
  );
}

function start() {
  const tz = process.env.APP_TIMEZONE || 'America/New_York';

  // 8:00 AM every day — revert specials, and auto-deny anything left
  // pending unanswered since a previous day
  cron.schedule('0 8 * * *', () => {
    revertExpiredSpecials().catch((err) =>
      console.error('Error reverting specials:', err.message)
    );
    expireStalePendingRequests().catch((err) =>
      console.error('Error expiring stale pending requests:', err.message)
    );
  }, { timezone: tz });

  // 9:00 AM every day — send the sales report for the business day that just
  // ended (yesterday 9:00 AM through 8:59 AM today)
  cron.schedule('0 9 * * *', () => {
    sendDailyReport().catch((err) =>
      console.error('Error sending daily report:', err.message)
    );
  }, { timezone: tz });

  console.log(`Scheduler started (timezone: ${tz})`);
}

module.exports = { start, revertExpiredSpecials, expireStalePendingRequests, sendDailyReport, getReportRange, reportRangeLabel, summarizeOrders, giftCardSales, giftCardLine, expectedDeposit, startingCountLine, splitNetSalesByShift, bartendersForBusinessDay };
