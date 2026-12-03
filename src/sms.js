const twilio = require('twilio');
const db = require('./db');

const DRY_RUN = process.env.TWILIO_DRY_RUN === 'true';

// Bumped whenever the SMS consent script changes what message types a
// bartender is told they'll receive (see templates/sms-consent.html).
// Bartenders below this version must not be sent shift-coverage texts —
// server.js's requireCurrentConsent gate uses the same constant so a
// bartender can't even get past login until they've re-accepted.
const SMS_CONSENT_VERSION = 2;

// REQUIRE_IN_APP_CONSENT=true: on top of the owner's verbal script, each
// bartender must also confirm the consent text on the in-app screen once
// before they can use the app or receive shift texts. Off by default so a
// venue whose campaign registered verbal-only consent keeps working as-is.
const REQUIRE_IN_APP_CONSENT = process.env.REQUIRE_IN_APP_CONSENT === 'true';

function hasCurrentConsent(bartender) {
  if ((bartender.smsConsentVersion || 0) < SMS_CONSENT_VERSION) return false;
  return !REQUIRE_IN_APP_CONSENT || !!bartender.inAppConsentAt;
}

// Skip constructing the real client in dry-run mode — avoids validating
// Twilio credentials that may not be filled in yet.
const client = DRY_RUN ? null : twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);

const approverNumbers = (process.env.APPROVER_PHONE_NUMBERS || '')
  .split(',')
  .map((n) => n.trim())
  .filter(Boolean);

// Twilio needs E.164 ("+19105551234"), but bartender/owner phones are stored
// as plain 10-digit US numbers, and some callers pass those straight through
// (e.g. the giver's/claimer's own confirmation text). Anything already
// starting with "+" is left alone.
function toE164(phone) {
  const raw = String(phone || '').trim();
  if (raw.startsWith('+')) return raw;
  const digits = raw.replace(/\D/g, '');
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return raw;
}

// Send one text to a single number. Defaults to the specials-approval
// Messaging Service/number; pass TWILIO_SHIFT_MESSAGING_SERVICE_SID to
// send from the separate shift-coverage number instead — these are two
// distinct A2P campaigns and each recipient must have opted into the
// one they're being sent from (see /sms-consent.html).
async function sendText(toNumber, body, messagingServiceSid = process.env.TWILIO_MESSAGING_SERVICE_SID) {
  toNumber = toE164(toNumber);
  if (DRY_RUN) {
    console.log(`[DRY RUN] Would text ${toNumber}:\n${body}\n`);
    return { sid: 'DRY_RUN', to: toNumber, body };
  }

  return client.messages.create({
    to: toNumber,
    messagingServiceSid,
    body,
  });
}

// Carriers want every A2P text to name the sender, and the shift-coverage
// campaign's registered sample messages start with "<venue>: ". Set
// SMS_BRAND_NAME per deployment (e.g. "Duck & Dive"); unset = no prefix, so
// a venue whose campaign was approved without one keeps sending exactly
// what it registered.
const SMS_BRAND_NAME = (process.env.SMS_BRAND_NAME || '').trim();

function withBrand(body) {
  return SMS_BRAND_NAME ? `${SMS_BRAND_NAME}: ${body}` : body;
}

function escapeXml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

// TwiML reply to an incoming shift-coverage text, branded the same way as
// outbound shift texts. Escaped because the brand name itself contains "&"
// ("Duck & Dive"), which is invalid raw XML and would make Twilio drop the reply.
function shiftReplyTwiml(body) {
  return `<Response><Message>${escapeXml(withBrand(body))}</Message></Response>`;
}

// Send one text from the shift-coverage number (a separate A2P campaign
// from the specials-approval flow above — see TWILIO_SHIFT_MESSAGING_SERVICE_SID).
async function sendShiftText(toNumber, body) {
  return sendText(toNumber, withBrand(body), process.env.TWILIO_SHIFT_MESSAGING_SERVICE_SID);
}

// Send the same text to every approver (you + your business partner).
// Uses allSettled so one approver's bad number doesn't stop the other
// from getting notified; throws only if every send failed.
async function notifyApprovers(body) {
  const results = await Promise.allSettled(approverNumbers.map((num) => sendText(num, body)));

  const failures = results.filter((r) => r.status === 'rejected');
  if (failures.length > 0) {
    failures.forEach((f) => console.error('Failed to text an approver:', f.reason.message));
  }
  if (failures.length === results.length && results.length > 0) {
    throw new Error(`Failed to notify any approver: ${failures[0].reason.message}`);
  }

  return results;
}

// Send the same text to every registered owner (db.getOwners()), not the
// fixed APPROVER_PHONE_NUMBERS list — used for alerts owners specifically
// need to see, like a failed revert. Owner phone numbers are stored as
// plain 10-digit US numbers, so E.164-format them here before sending.
async function notifyOwners(body) {
  const ownerNumbers = db.getOwners().map((o) => `+1${o.phone}`);
  const results = await Promise.allSettled(ownerNumbers.map((num) => sendText(num, body)));

  const failures = results.filter((r) => r.status === 'rejected');
  if (failures.length > 0) {
    failures.forEach((f) => console.error('Failed to text an owner:', f.reason.message));
  }

  return results;
}

// Send the same text to every registered owner from the shift-coverage
// number — used for "a bartender claimed a shift, please approve" and the
// final confirmation once approved. Distinct from notifyOwners, which sends
// from the specials-approval number for a different message type.
async function notifyOwnersShift(body) {
  const ownerNumbers = db.getOwners().map((o) => `+1${o.phone}`);
  const results = await Promise.allSettled(ownerNumbers.map((num) => sendShiftText(num, body)));

  const failures = results.filter((r) => r.status === 'rejected');
  if (failures.length > 0) {
    failures.forEach((f) => console.error('Failed to text an owner about a shift:', f.reason.message));
  }

  return results;
}

// Send a shift-coverage text (open shift, or a claim confirmation) to every
// registered bartender who has accepted the current consent version, from
// the shift-coverage number — not the specials-approval number
// notifyApprovers/notifyOwners use. Pass excludeBartenderIds to skip
// bartenders who are getting their own personalized text instead (e.g. the
// one giving up the shift, or the one who just claimed it).
async function notifyBartendersShift(body, excludeBartenderIds = []) {
  return notifyStaffShift(body, (b) => !b.fillIn, excludeBartenderIds);
}

// Same as notifyBartendersShift, but to the fill-in list only — used when a
// coverage request has gone unclaimed by the regular bartenders.
async function notifyFillInsShift(body, excludeBartenderIds = []) {
  return notifyStaffShift(body, (b) => !!b.fillIn, excludeBartenderIds);
}

async function notifyStaffShift(body, include, excludeBartenderIds) {
  const numbers = db.getBartenders()
    .filter((b) => include(b) && !excludeBartenderIds.includes(b.id) && hasCurrentConsent(b))
    .map((b) => `+1${b.phone}`);
  const results = await Promise.allSettled(numbers.map((num) => sendShiftText(num, body)));

  const failures = results.filter((r) => r.status === 'rejected');
  if (failures.length > 0) {
    failures.forEach((f) => console.error('Failed to text staff about a shift:', f.reason.message));
  }

  return results;
}

module.exports = {
  sendText,
  sendShiftText,
  shiftReplyTwiml,
  SMS_BRAND_NAME,
  notifyApprovers,
  notifyOwners,
  notifyOwnersShift,
  notifyBartendersShift,
  notifyFillInsShift,
  hasCurrentConsent,
  approverNumbers,
  SMS_CONSENT_VERSION,
};
