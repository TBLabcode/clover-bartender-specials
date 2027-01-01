// Very simple file-based storage. No database to install or manage —
// everything just lives in data/db.json. Good enough for the volume
// of requests one bar generates in a day.

const fs = require('fs');
const path = require('path');

const DB_PATH = path.join(__dirname, '..', 'data', 'db.json');

const DAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
// Which shift slots this venue's schedule has. Defaults to Day / Night / All
// day (Last Resort); a venue can set SHIFT_TYPES (comma-separated) to use e.g.
// "day,night,lateNight" instead.
const KNOWN_SHIFT_TYPES = ['day', 'night', 'allDay', 'lateNight'];
const SHIFT_TYPES = (process.env.SHIFT_TYPES || 'day,night,allDay')
  .split(',')
  .map((t) => t.trim())
  .filter((t) => KNOWN_SHIFT_TYPES.includes(t));

function emptySchedule() {
  const schedule = {};
  for (const day of DAYS) {
    schedule[day] = {};
    for (const shiftType of SHIFT_TYPES) schedule[day][shiftType] = null;
  }
  return schedule;
}

// Strips formatting and a leading "1" country code so "+19105551234",
// "9105551234", and "(910) 555-1234" all match the same person.
function normalizePhone(phone) {
  const digits = (phone || '').replace(/\D/g, '');
  return digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
}

function readDb() {
  if (!fs.existsSync(DB_PATH)) {
    return {
      pendingRequests: [],
      activeSpecials: [],
      bartenders: [],
      sessions: [],
      owners: [],
      ownerSessions: [],
      schedule: emptySchedule(),
      coverageRequests: [],
      scheduleOverrides: {},
      scheduleAlt: {},
      nextCoverageRequestNumber: 0,
      drinksPerUnitOverrides: {},
      shiftHistory: {},
      receiptBaselines: {},
    };
  }
  const raw = fs.readFileSync(DB_PATH, 'utf8');
  const data = JSON.parse(raw);
  if (!data.bartenders) data.bartenders = [];
  if (!data.sessions) data.sessions = [];
  if (!data.owners) data.owners = [];
  if (!data.ownerSessions) data.ownerSessions = [];
  if (!data.schedule) data.schedule = emptySchedule();
  if (!data.coverageRequests) data.coverageRequests = [];
  if (!data.scheduleOverrides) data.scheduleOverrides = {};
  if (!data.scheduleAlt) data.scheduleAlt = {};
  if (!data.nextCoverageRequestNumber) data.nextCoverageRequestNumber = 0;
  if (!data.drinksPerUnitOverrides) data.drinksPerUnitOverrides = {};
  if (!data.shiftHistory) data.shiftHistory = {};
  if (!data.receiptBaselines) data.receiptBaselines = {};
  return data;
}

function writeDb(data) {
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  fs.writeFileSync(DB_PATH, JSON.stringify(data, null, 2));
}

function addPendingRequest(request) {
  const data = readDb();
  data.pendingRequests.push(request);
  writeDb(data);
  return request;
}

function getPendingRequests() {
  return readDb().pendingRequests;
}

// Removes a pending request by id and returns it (or null if not found)
function removePendingRequest(id) {
  const data = readDb();
  const idx = data.pendingRequests.findIndex((r) => r.id === id);
  if (idx === -1) return null;
  const [removed] = data.pendingRequests.splice(idx, 1);
  writeDb(data);
  return removed;
}

function addActiveSpecial(special) {
  const data = readDb();
  data.activeSpecials.push(special);
  writeDb(data);
  return special;
}

function getActiveSpecials() {
  return readDb().activeSpecials;
}

function clearActiveSpecials() {
  const data = readDb();
  data.activeSpecials = [];
  writeDb(data);
}

function addBartender(bartender) {
  const data = readDb();
  data.bartenders.push(bartender);
  writeDb(data);
  return bartender;
}

function getBartenders() {
  return readDb().bartenders;
}

function findBartenderByPhone(phone) {
  const target = normalizePhone(phone);
  return readDb().bartenders.find((b) => normalizePhone(b.phone) === target) || null;
}

function setBartenderConsentVersion(id, version) {
  const data = readDb();
  const bartender = data.bartenders.find((b) => b.id === id);
  if (!bartender) return null;
  bartender.smsConsentVersion = version;
  bartender.consentAcceptedAt = Date.now();
  // Only called from the in-app consent screen, so this also records that
  // the bartender confirmed the script themselves (see REQUIRE_IN_APP_CONSENT).
  bartender.inAppConsentAt = Date.now();
  writeDb(data);
  return bartender;
}

// Fill-in staff aren't on the weekly schedule and don't get the first round
// of shift-coverage texts; they're texted only when a request goes unclaimed
// (see runCoverageEscalation in server.js).
function setBartenderFillIn(id, fillIn) {
  const data = readDb();
  const bartender = data.bartenders.find((b) => b.id === id);
  if (!bartender) return null;
  bartender.fillIn = !!fillIn;
  writeDb(data);
  return bartender;
}

// Fixes a bartender's name (e.g. a typo) without touching their phone,
// passcode, consent record or schedule slots, which are all keyed by id.
function setBartenderName(id, name) {
  const data = readDb();
  const bartender = data.bartenders.find((b) => b.id === id);
  if (!bartender) return null;
  bartender.name = name;
  writeDb(data);
  return bartender;
}

// Sets a new passcode (already hashed) and signs the bartender out
// everywhere, so the old passcode stops working right away.
function setBartenderPasscode(id, passcodeHash) {
  const data = readDb();
  const bartender = data.bartenders.find((b) => b.id === id);
  if (!bartender) return null;
  bartender.passcodeHash = passcodeHash;
  data.sessions = data.sessions.filter((s) => s.bartenderId !== id);
  writeDb(data);
  return bartender;
}

// Re-saves every bartender's phone through normalizePhone (fixes a stray
// leading "+1" some records were entered with, which breaks outbound texts —
// `+1${phone}` becomes "+1+1XXXXXXXXXX") without touching their passcode or
// anything else. Already-clean numbers pass through unchanged. Returns how
// many records actually changed.
function normalizeAllBartenderPhones() {
  const data = readDb();
  let fixed = 0;
  for (const b of data.bartenders) {
    const clean = normalizePhone(b.phone);
    if (clean !== b.phone) {
      b.phone = clean;
      fixed += 1;
    }
  }
  if (fixed > 0) writeDb(data);
  return fixed;
}

// Managers are bartenders with an extra set of permission flags — they keep
// every normal bartender ability (specials, shift coverage) and additionally
// get whichever owner-only admin screens their permissions grant. No
// separate account type/table, so granting or revoking access doesn't touch
// a bartender's passcode or history.
const MANAGER_PERMISSION_KEYS = ['inventory', 'bartenders', 'schedule', 'audit'];

function setBartenderManagerPermissions(id, permissions) {
  const data = readDb();
  const bartender = data.bartenders.find((b) => b.id === id);
  if (!bartender) return null;
  bartender.managerPermissions = {
    inventory: !!permissions.inventory,
    bartenders: !!permissions.bartenders,
    schedule: !!permissions.schedule,
    audit: !!permissions.audit,
  };
  writeDb(data);
  return bartender;
}

// Normalizes a bartender's manager permissions, including the one-time
// backward-compat case: bartenders flagged manager under the older
// isManager-boolean version of this feature (before per-permission control
// existed) only ever got inventory access, so treat that record the same way.
function bartenderManagerPermissions(bartender) {
  // Fill-ins only make social posts, whatever was granted before.
  if (bartender.fillIn) return Object.fromEntries(MANAGER_PERMISSION_KEYS.map((key) => [key, false]));
  if (bartender.managerPermissions) return bartender.managerPermissions;
  if (bartender.isManager) return { inventory: true, bartenders: false, schedule: false, audit: false };
  return { inventory: false, bartenders: false, schedule: false, audit: false };
}

// True if this bartender has been granted at least one manager permission —
// used to decide whether to show manager-only UI (the "(Manager)" badge,
// their own "Upload Inventory"/etc. menu links) without caring which
// specific permission(s) they have.
function bartenderHasAnyManagerPermission(bartender) {
  return Object.values(bartenderManagerPermissions(bartender)).some(Boolean);
}

function removeBartender(id) {
  const data = readDb();
  const idx = data.bartenders.findIndex((b) => b.id === id);
  if (idx === -1) return null;
  const [removed] = data.bartenders.splice(idx, 1);
  // Any sessions belonging to this bartender are no longer valid.
  data.sessions = data.sessions.filter((s) => s.bartenderId !== id);
  writeDb(data);
  return removed;
}

function addSession(session) {
  const data = readDb();
  data.sessions.push(session);
  writeDb(data);
  return session;
}

function findSessionByToken(token) {
  return readDb().sessions.find((s) => s.token === token) || null;
}

function removeSession(token) {
  const data = readDb();
  data.sessions = data.sessions.filter((s) => s.token !== token);
  writeDb(data);
}

function addOwner(owner) {
  const data = readDb();
  data.owners.push(owner);
  writeDb(data);
  return owner;
}

// Starting drawer cash typed in by bartenders, kept by business day:
// { 'YYYY-MM-DD': { day: { cents, by, at }, night: { cents, by, at } } }
function getDrawerStarts(date) {
  return (readDb().drawerStarts || {})[date] || {};
}
function setDrawerStart(date, slot, cents, by) {
  const data = readDb();
  const all = data.drawerStarts || {};
  const cutoff = new Date(Date.now() - 120 * 864e5).toISOString().slice(0, 10);
  for (const d of Object.keys(all)) if (d < cutoff) delete all[d];
  all[date] = { ...all[date], [slot]: { cents, by, at: Date.now() } };
  data.drawerStarts = all;
  writeDb(data);
}

function getOwners() {
  return readDb().owners;
}

function findOwnerByPhone(phone) {
  const target = normalizePhone(phone);
  return readDb().owners.find((o) => normalizePhone(o.phone) === target) || null;
}

function removeOwner(id) {
  const data = readDb();
  const idx = data.owners.findIndex((o) => o.id === id);
  if (idx === -1) return null;
  const [removed] = data.owners.splice(idx, 1);
  data.ownerSessions = data.ownerSessions.filter((s) => s.ownerId !== id);
  writeDb(data);
  return removed;
}

function addOwnerSession(session) {
  const data = readDb();
  data.ownerSessions.push(session);
  writeDb(data);
  return session;
}

function findOwnerSessionByToken(token) {
  return readDb().ownerSessions.find((s) => s.token === token) || null;
}

function removeOwnerSession(token) {
  const data = readDb();
  data.ownerSessions = data.ownerSessions.filter((s) => s.token !== token);
  writeDb(data);
}

// --- Weekly recurring schedule: one bartender (or none) per day/shift-type slot ---

function getSchedule() {
  return readDb().schedule;
}

function setScheduleSlot(day, shiftType, bartenderId) {
  const data = readDb();
  data.schedule[day][shiftType] = bartenderId || null;
  writeDb(data);
  return data.schedule;
}

// "Week B" people for shifts that alternate every other week (see
// ROTATION_ANCHOR in server.js). Absent = same person as the regular
// schedule; the string "none" = nobody works that shift in Week B.
function getScheduleAlt() {
  return readDb().scheduleAlt;
}

function setScheduleAltSlot(day, shiftType, value) {
  const data = readDb();
  if (!data.scheduleAlt[day]) data.scheduleAlt[day] = {};
  if (value) data.scheduleAlt[day][shiftType] = value;
  else delete data.scheduleAlt[day][shiftType];
  writeDb(data);
  return data.scheduleAlt;
}

// --- Shift-coverage requests: a bartender giving away one of their own
// scheduled shifts, another bartender claiming it, then an owner approving ---

// A short, easy-to-text code for a coverage request ("1", "2", "3"...)
// instead of a random hex string — texting "YES 1" on a phone keyboard is a
// lot less error-prone than "YES a1b2c3". Numbers are never reused, so an
// old text with a stale code can't accidentally match a newer request.
function nextCoverageRequestNumber() {
  const data = readDb();
  data.nextCoverageRequestNumber += 1;
  writeDb(data);
  return data.nextCoverageRequestNumber;
}

function addCoverageRequest(request) {
  const data = readDb();
  data.coverageRequests.push(request);
  writeDb(data);
  return request;
}

function getCoverageRequests() {
  return readDb().coverageRequests;
}

function findCoverageRequest(id) {
  return readDb().coverageRequests.find((r) => r.id === id) || null;
}

function updateCoverageRequest(id, updates) {
  const data = readDb();
  const request = data.coverageRequests.find((r) => r.id === id);
  if (!request) return null;
  Object.assign(request, updates);
  writeDb(data);
  return request;
}

function removeCoverageRequest(id) {
  const data = readDb();
  const idx = data.coverageRequests.findIndex((r) => r.id === id);
  if (idx === -1) return null;
  const [removed] = data.coverageRequests.splice(idx, 1);
  writeDb(data);
  return removed;
}

// --- Schedule overrides: a one-off swap for a specific calendar date, once
// an owner approves a coverage request, WITHOUT touching the recurring
// weekly schedule (that swap is only for this one occurrence — the regular
// person is still on the recurring roster for every other future week). ---

// date is a local yyyy-mm-dd key (see dateKeyOf() in server.js).
function setScheduleOverride(date, shiftType, bartenderId) {
  const data = readDb();
  if (!data.scheduleOverrides[date]) data.scheduleOverrides[date] = {};
  data.scheduleOverrides[date][shiftType] = bartenderId || null;
  writeDb(data);
  return data.scheduleOverrides;
}

function getScheduleOverrides() {
  return readDb().scheduleOverrides;
}

// --- Shift history: who actually worked each past date. The recurring roster changes over
// time, so the past can't be rebuilt from it later; each day is written down as it happens.
// Shape: { 'yyyy-mm-dd': { slots: { night: {id, name, regular, covered}|null }, reconstructed } } ---
function getShiftHistory() {
  return readDb().shiftHistory;
}

// onlyIfMissing: used for backfilling days that were never recorded; never overwrites.
function saveShiftDay(dateKey, slots, { reconstructed = false, onlyIfMissing = false } = {}) {
  const data = readDb();
  if (onlyIfMissing && data.shiftHistory[dateKey]) return false;
  data.shiftHistory[dateKey] = { slots, reconstructed, recordedAt: new Date().toISOString() };
  writeDb(data);
  return true;
}

// --- Per-item pour overrides: some bottles (a cheap sparkling wine used for
// bottomless mimosas, say) get poured in far bigger portions than the
// standard 1.5oz liquor pour the receipt-import screen assumes by default.
// Keyed by Clover item ID so a rename doesn't break it. ---

function getDrinksPerUnitOverrides() {
  return readDb().drinksPerUnitOverrides;
}

function setDrinksPerUnitOverride(itemId, drinksPerUnit) {
  const data = readDb();
  data.drinksPerUnitOverrides[itemId] = drinksPerUnit;
  writeDb(data);
  return data.drinksPerUnitOverrides;
}

// --- Invoice baselines: what the invoice photo actually said, saved at upload
// time (server-side, so the review form can't be used to rewrite it) and
// compared against what was confirmed. Anything older than a day is dropped. ---

const RECEIPT_BASELINE_TTL_MS = 24 * 60 * 60 * 1000;

function saveReceiptBaseline(token, baseline) {
  const data = readDb();
  const cutoff = Date.now() - RECEIPT_BASELINE_TTL_MS;
  for (const [t, b] of Object.entries(data.receiptBaselines)) {
    if (!b.createdAt || b.createdAt < cutoff) delete data.receiptBaselines[t];
  }
  data.receiptBaselines[token] = { ...baseline, createdAt: Date.now() };
  writeDb(data);
}

function getReceiptBaseline(token) {
  return readDb().receiptBaselines[token] || null;
}

function removeReceiptBaseline(token) {
  const data = readDb();
  if (data.receiptBaselines[token]) {
    delete data.receiptBaselines[token];
    writeDb(data);
  }
}

// When the last social post went out through the app (for the 1:30 PM alert).
function recordSocialPost(at) {
  const data = readDb();
  data.lastSocialPostAt = at;
  writeDb(data);
}
function getLastSocialPostAt() {
  return readDb().lastSocialPostAt || 0;
}

module.exports = {
  getDrawerStarts,
  setDrawerStart,
  recordSocialPost,
  getLastSocialPostAt,
  saveReceiptBaseline,
  getReceiptBaseline,
  removeReceiptBaseline,
  DAYS,
  SHIFT_TYPES,
  normalizePhone,
  addPendingRequest,
  getPendingRequests,
  removePendingRequest,
  addActiveSpecial,
  getActiveSpecials,
  clearActiveSpecials,
  addBartender,
  getBartenders,
  findBartenderByPhone,
  setBartenderConsentVersion,
  setBartenderFillIn,
  setBartenderName,
  setBartenderPasscode,
  normalizeAllBartenderPhones,
  MANAGER_PERMISSION_KEYS,
  setBartenderManagerPermissions,
  bartenderManagerPermissions,
  bartenderHasAnyManagerPermission,
  removeBartender,
  addSession,
  findSessionByToken,
  removeSession,
  addOwner,
  getOwners,
  findOwnerByPhone,
  removeOwner,
  addOwnerSession,
  findOwnerSessionByToken,
  removeOwnerSession,
  getSchedule,
  setScheduleSlot,
  getScheduleAlt,
  setScheduleAltSlot,
  nextCoverageRequestNumber,
  addCoverageRequest,
  getCoverageRequests,
  findCoverageRequest,
  updateCoverageRequest,
  removeCoverageRequest,
  setScheduleOverride,
  getScheduleOverrides,
  getShiftHistory,
  saveShiftDay,
  getDrinksPerUnitOverrides,
  setDrinksPerUnitOverride,
};
