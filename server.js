require('dotenv').config();

// Set the process timezone BEFORE anything else touches Date().
// This makes the 3am job and "yesterday" calculations line up with
// the bar's actual local time.
process.env.TZ = process.env.APP_TIMEZONE || 'America/New_York';

const express = require('express');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const twilio = require('twilio');
const rateLimit = require('express-rate-limit');

const clover = require('./src/pos'); // POS_PROVIDER-selected (clover default); name kept to avoid touching every call site
const POS_ENABLED = clover.enabled !== false;
// Manual specials: for a venue with no POS connection yet (POS_PROVIDER=none).
// Bartenders request a special, owners approve by text, and the app tells the
// owners exactly what to change by hand in the POS, then reminds them at 8am to
// put it back. Off unless SPECIALS_MODE=manual, so other venues are unaffected.
const SPECIALS_MANUAL = !POS_ENABLED && (process.env.SPECIALS_MODE || '').toLowerCase() === 'manual';
const SPECIALS_ENABLED = POS_ENABLED || SPECIALS_MANUAL;
// Local stock ledger (src/ledger.js) for a venue whose POS has no inventory of
// its own. Off unless INVENTORY_MODE=ledger, so Last Resort (Clover) is unaffected.
const LEDGER_ENABLED = (process.env.INVENTORY_MODE || '').toLowerCase() === 'ledger';
// Which manager permissions make sense at this venue.
const permissionAvailable = (key) => (key === 'inventory' ? (POS_ENABLED || LEDGER_ENABLED) : key === 'audit' ? LEDGER_ENABLED : true);
const sms = require('./src/sms');
const drawerReport = require('./src/drawer-report').makeDrawerReport();
const db = require('./src/db');
const scheduler = require('./src/scheduler');
const auth = require('./src/auth');
const social = require('./src/social');
const { withHashtags } = require('./src/hashtags');
const receipt = require('./src/receipt');
const { findInvoiceChanges, formatInvoiceAlert } = require('./src/invoiceCheck');
const { prepareReceiptImage, prepareInstagramImage } = require('./src/image');

// Standard 1.5oz pour: a 750ml bottle yields ~17 drinks, a 1L bottle ~22,
// a 700ml bottle (e.g. Siete Leguas) ~16.
const DRINKS_PER_750ML = 17;
const DRINKS_PER_1L = 22;
const DRINKS_PER_700ML = 16;

// See src/sms.js for what this version number means and where it's enforced
// on the sending side — this file's requireCurrentConsent uses the same
// constant so a bartender can't get past login without re-accepting.
const { SMS_CONSENT_VERSION } = sms;

function normalizeItemName(s) {
  return (s || '')
    // Fold accented letters ("Jägermeister", "Espolòn") to plain ASCII
    // ("jagermeister", "espolon") before stripping non-alphanumerics below —
    // otherwise the accent itself gets treated as a word-breaking character
    // and splits the word in two, which quietly kills what would otherwise
    // be a good match against the (plain-ASCII) Clover catalog name.
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

// Best-effort match of a receipt line against real Clover items, so the
// review screen can pre-select the right one. A matching product code is
// exact and trusted over any name-based guess.
function findBestItemMatch(extractedName, items, extractedCode) {
  const code = (extractedCode || '').trim().toLowerCase();
  if (code) {
    const byCode = items.find((i) => (i.code || '').trim().toLowerCase() === code);
    if (byCode) return byCode;
  }

  const target = normalizeItemName(extractedName);
  if (!target) return null;

  const exact = items.find((i) => normalizeItemName(i.name) === target);
  if (exact) return exact;

  const contains = items.find((i) => {
    const n = normalizeItemName(i.name);
    return n.includes(target) || target.includes(n);
  });
  if (contains) return contains;

  // Fuzzy fallback: only trust this when the overlap is substantial, not just
  // one coincidentally-shared word (e.g. "F/C Sweet/Sour RTU" sharing "sour"
  // with "Sour Apple" is NOT a real match — leave it unmatched instead of
  // confidently guessing wrong; the review screen will offer "add as new").
  //
  // Ranked by Jaccard similarity (overlap / union of words), not raw overlap
  // count — raw count treats "White Claw Black Cherry" and "White Claw NA
  // Black Cherry" as equally good matches for "White Claw ... Black Cherry"
  // (both share 4 words) and silently picks whichever comes first in
  // Clover's item order. Jaccard penalizes the extra unmatched "na" word,
  // so the tighter, correct match wins instead of an alphabetical coin flip.
  const targetWords = new Set(target.split(' '));
  let best = null;
  let bestJaccard = -1;
  for (const item of items) {
    const itemWords = new Set(normalizeItemName(item.name).split(' ').filter(Boolean));
    if (itemWords.size === 0) continue;
    let overlap = 0;
    for (const w of itemWords) if (targetWords.has(w)) overlap++;

    // Gate on how much of the CATALOG item's own name is accounted for, not
    // how much of the (often noisier) extracted name is — a short, exact
    // item name like "White Claw Black Cherry" shouldn't need to out-overlap
    // packaging/size words ("2/12 12oz Can") the catalog will never contain.
    // The overlap>=2 floor keeps single/short-word items off this fuzzy path
    // entirely (they rely on exact/contains matching above, which is safer).
    const coverage = overlap / itemWords.size;
    if (overlap < 2 || coverage < 0.6) continue;

    const union = new Set([...targetWords, ...itemWords]).size;
    const jaccard = overlap / union;
    if (jaccard > bestJaccard) {
      bestJaccard = jaccard;
      best = item;
    }
  }
  return best;
}

function renderInventoryRow(index, matchedItem, drinksValue, receiptNote, unmatchedName, unmatchedCode, originalCount) {
  const startNew = !matchedItem && unmatchedName;
  return `
    <div class="item-row" data-mode="${startNew ? 'new' : 'existing'}">
      <label>Item</label>
      <div class="item-picker existing-item-fields" style="${startNew ? 'display:none;' : ''}">
        <input type="text" class="item-search" autocomplete="off" placeholder="Search items…"
          value="${matchedItem ? matchedItem.name.replace(/"/g, '&quot;') : ''}" />
        <input type="hidden" class="item-id-input" name="itemId" value="${matchedItem ? matchedItem.id : ''}" />
        <ul class="item-results"></ul>
      </div>
      <div class="new-item-fields" style="${startNew ? '' : 'display:none;'}">
        <label>New item name</label>
        <input type="text" class="new-item-name" name="newItemName" value="${(unmatchedName || '').replace(/"/g, '&quot;')}" />
        <label>Price ($)</label>
        <input type="number" class="new-item-price" name="newItemPrice" step="0.01" min="0" placeholder="e.g. 7.00" />
        <input type="hidden" class="new-item-code" name="newItemCode" value="${(unmatchedCode || '').replace(/"/g, '&quot;')}" />
      </div>
      <p class="subtitle" style="margin: 6px 0 0;">
        <a href="#" class="toggle-mode-btn">${startNew ? 'Search existing items instead' : "Can't find it? Add as a new item"}</a>
      </p>
      <label>Drinks to add</label>
      <input type="number" class="drinks-input" name="drinksToAdd" step="1" min="1" value="${drinksValue}" />
      ${receiptNote ? `<p class="subtitle" style="margin: 6px 0 0;">${receiptNote}</p>` : ''}
      <input type="hidden" name="originalIndex" value="${index}" />
      <input type="hidden" class="original-count-input" name="originalCount" value="${originalCount || ''}" />
      <label style="display: flex; align-items: center; gap: 8px; font-weight: 400; margin-top: 10px;">
        <input type="checkbox" name="rememberRatio" value="${index}" style="width: auto;" />
        Remember this many drinks per unit for next time
      </label>
      <button type="button" class="remove-row-btn danger">Remove item</button>
    </div>`;
}

const app = express();
// Render actually sits behind TWO proxy hops in front of the app — Cloudflare,
// then Render's own edge — confirmed by logging a real request's
// X-Forwarded-For in production: "<real client IP>, <Cloudflare edge IP>".
// Without trusting proxies at all, req.protocol would report 'http' even on
// the real https:// site (breaking the Twilio signature check below, which
// signs against the actual public https URL) and mislabel uploaded photo
// URLs as http://. Trusting exactly 2 hops (not `true`, which trusts an
// unlimited chain and lets a client spoof its own IP to dodge the rate
// limiter below) resolves req.ip to the real, stable client IP rather than
// Cloudflare's own edge node, which changes on every request.
app.set('trust proxy', 2);
app.use(express.urlencoded({ extended: false })); // form submissions + Twilio webhook
app.use(express.static(path.join(__dirname, 'public')));

// VENUE_NAME (e.g. "Duck & Dive Pub") is shown at the top of every app page,
// so staff who work at more than one bar can tell at a glance which bar's
// app they're in. Unset = no banner.
const VENUE_NAME = (process.env.VENUE_NAME || '').trim();
if (VENUE_NAME) {
  app.use((req, res, next) => {
    const send = res.send.bind(res);
    res.send = (body) => {
      if (typeof body === 'string' && body.includes('<div class="card">')) {
        body = body.replace('<div class="card">', `<div class="card">\n<div class="venue-name">${escapeHtml(VENUE_NAME)}</div>`);
      }
      return send(body);
    };
    next();
  });
}

// Confirms an incoming /sms/* request actually came from Twilio (checks its
// cryptographic signature against our auth token, the exact URL, and the
// posted params) rather than trusting whatever "From" number is in the body
// — without this, anyone who knows these endpoints (this repo is public on
// GitHub) could forge a request claiming to be any phone number, e.g. an
// owner "approving" a price change or a bartender "claiming" a shift that
// was never actually texted in. Skipped in TWILIO_DRY_RUN, the same flag
// src/sms.js already uses to mean "no real Twilio in the loop" — otherwise
// local testing (curl'ing these routes directly) would always fail.
function verifyTwilioRequest(req, res, next) {
  if (process.env.TWILIO_DRY_RUN === 'true') return next();
  const signature = req.headers['x-twilio-signature'];
  const url = `${req.protocol}://${req.get('host')}${req.originalUrl}`;
  const valid = signature && twilio.validateRequest(process.env.TWILIO_AUTH_TOKEN, signature, url, req.body);
  if (!valid) {
    console.error(`Rejected ${req.path}: invalid or missing Twilio signature.`);
    return res.status(403).send('Invalid signature.');
  }
  next();
}

// Slows down passcode-guessing on the login forms. Keyed per-IP by default;
// a real bartender/owner mistyping their passcode a few times in 15 minutes
// never comes close to this. On the limit, redirects back to the same page
// with the usual error-banner rather than express-rate-limit's default
// plain-text response, for consistency with the rest of the app.
function rateLimitHandler(req, res) {
  res.redirect(`${req.path}?error=${encodeURIComponent('Too many attempts. Please wait a few minutes and try again.')}`);
}
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  handler: rateLimitHandler,
});
// The master passcode grants full owner access on its own (see
// /admin/master-login below), so it gets a tighter limit than the
// per-bartender/per-owner logins above.
const masterLoginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  standardHeaders: true,
  legacyHeaders: false,
  handler: rateLimitHandler,
});

// --- Photo uploads for social posts ---
const UPLOADS_DIR = path.join(__dirname, 'public', 'uploads');
fs.mkdirSync(UPLOADS_DIR, { recursive: true });

const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOADS_DIR,
    filename: (req, file, cb) => {
      const ext = file.mimetype === 'image/png' ? '.png' : '.jpg';
      cb(null, `${Date.now()}-${crypto.randomBytes(4).toString('hex')}${ext}`);
    },
  }),
  limits: { fileSize: 15 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ok = file.mimetype === 'image/jpeg' || file.mimetype === 'image/png';
    if (!ok) req.rejectedPhotos = (req.rejectedPhotos || 0) + 1;
    cb(null, ok);
  },
});

// Social posts take up to SOCIAL_MAX_PHOTOS photos. Instagram allows 10, but
// we stop at 5 to keep the 512 MB servers comfortable. The form field is "photos"; "photo" is accepted too so a page left
// open from before this change still posts.
const SOCIAL_MAX_PHOTOS = 5;
function socialUploadMiddleware(req, res, next) {
  upload.fields([{ name: 'photos', maxCount: SOCIAL_MAX_PHOTOS }, { name: 'photo', maxCount: 1 }])(req, res, (err) => {
    if (!err) return next();
    console.error('Social upload rejected:', err.code || err.message);
    const msg = err.code === 'LIMIT_FILE_SIZE' ? 'One of those photos is too large (15 MB max each).'
      : (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE') ? `You can post up to ${SOCIAL_MAX_PHOTOS} photos at a time.`
      : "Couldn't upload those photos — try again.";
    res.redirect('/social/new?error=' + encodeURIComponent(msg));
  });
}

// Receipt photos get their own upload handler (separate from the one above,
// which also feeds Facebook/Instagram posts and must stay JPEG/PNG). Phones
// send HEIC (iPhone) or WebP/AVIF (Android) and big 12-48MP files, so this
// accepts any image, holds it in memory (never in the public uploads folder),
// and src/image.js converts it to a normal JPEG before it's read.
const receiptUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const looksLikeImage = file.mimetype.startsWith('image/') || /\.(jpe?g|png|webp|gif|heic|heif|avif|tiff?)$/i.test(file.originalname || '');
    cb(null, looksLikeImage);
  },
});

function receiptUploadMiddleware(req, res, next) {
  receiptUpload.single('receipt')(req, res, (err) => {
    if (!err) return next();
    console.error('Receipt upload rejected:', err.code || err.message);
    const msg = err.code === 'LIMIT_FILE_SIZE' ? 'That photo is too large (25 MB max).' : "Couldn't upload that photo — try again.";
    res.redirect('/inventory/new?error=' + encodeURIComponent(msg));
  });
}

function shortId() {
  return crypto.randomBytes(3).toString('hex'); // e.g. "a1b2c3"
}

// Every ?error= banner below echoes a URL query param straight into the
// page - without this, a crafted link like /login?error=<script>... would
// run arbitrary JS in whoever clicks it, even before they've logged in.
function escapeHtml(str) {
  return String(str == null ? '' : str).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function formatMoney(cents) {
  return `$${(cents / 100).toFixed(2)}`;
}

function dollarsToCents(dollarsStr) {
  return Math.round(parseFloat(dollarsStr) * 100);
}

// Big button-style nav for owner-facing admin pages, matching the size/look
// of a page's own submit button (e.g. "Add bartender") rather than small
// inline text links. The current page's own link stays in the list (rather
// than being omitted). Owners is left out of this list on purpose (see
// ownerSubtitleHtml below) since it's used rarely enough that it doesn't
// need a full-width button.
const OWNER_NAV_LINKS = [
  ...(POS_ENABLED ? [{ key: 'inventory', href: '/inventory/new', label: 'Inventory' }] : []),
  ...(LEDGER_ENABLED ? [{ key: 'stock', href: '/stock', label: 'Stock & Inventory' }] : []),
  { key: 'bartenders', href: '/admin/bartenders', label: 'Add/Delete Bartenders' },
  { key: 'schedule', href: '/admin/schedule', label: 'Change Bartender Schedule' },
  { key: 'calendar', href: '/admin/calendar', label: "Who's Working When" },
];

// Buttons all start yellow; tapping one turns it red and keeps it red across
// the page load it navigates to, via sessionStorage (this is a plain
// server-rendered multi-page app, so there's no in-memory client state to
// carry that across a navigation otherwise). Fresh logins pass ?login=1 to
// clear any stale selection left over from a previous session in the same
// browser tab, so the very first page after signing in is all yellow.
function ownerNavHtml() {
  const buttons = OWNER_NAV_LINKS.map((l) => `<a href="${l.href}" class="menu-link" data-nav-key="${l.key}">${l.label}</a>`).join('');
  return `${buttons}<a href="/admin/logout" class="menu-link">Sign out</a>
    <script>
      (function () {
        var params = new URLSearchParams(location.search);
        if (params.has('login')) {
          sessionStorage.removeItem('ownerNavSelected');
          params.delete('login');
          var qs = params.toString();
          history.replaceState(null, '', location.pathname + (qs ? '?' + qs : ''));
        }
        var selected = sessionStorage.getItem('ownerNavSelected');
        document.querySelectorAll('.menu-link[data-nav-key]').forEach(function (link) {
          if (link.dataset.navKey === selected) link.classList.add('current');
          link.addEventListener('click', function () {
            sessionStorage.setItem('ownerNavSelected', link.dataset.navKey);
          });
        });
      })();
    </script>`;
}

// Owners and Coverage stay small inline links next to "Signed in as",
// like the nav looked before the big-button redesign, rather than full-width
// buttons — both are occasional admin tasks, not everyday ones.
function ownerSubtitleHtml(ownerName, currentPage) {
  const ownersLink = currentPage === 'owners' ? '' : ' · <a href="/admin/owners">Owners</a>';
  const coverageLink = currentPage === 'coverage' ? '' : ' · <a href="/admin/coverage">Coverage</a>';
  return `Signed in as ${ownerName}${ownersLink}${coverageLink}`;
}

// Admin screens a manager can be granted per-permission access to (inventory
// / bartenders / schedule — see requireManagerPermission) are shared by
// owners and manager-flagged bartenders. A manager only sees the specific
// screen(s) their permissions grant, not the rest of the owner admin pages,
// so they get a plain subtitle and a link back to their own /menu instead of
// the full owner nav.
function actorSubtitleHtml(actor, currentPage) {
  return actor.isOwner ? ownerSubtitleHtml(actor.name, currentPage) : `Signed in as ${actor.name}`;
}

function actorNavHtml(actor) {
  return actor.isOwner
    ? ownerNavHtml()
    : `<a href="/menu" class="menu-link">Back to Menu</a><a href="/logout" class="menu-link">Sign out</a>`;
}

// --- Auth middleware ---

function requireBartenderAuth(req, res, next) {
  const cookies = auth.parseCookies(req);
  const token = cookies[auth.SESSION_COOKIE];
  const session = token && db.findSessionByToken(token);

  if (!session || Date.now() - session.createdAt > auth.SESSION_TTL_MS) {
    if (session) db.removeSession(token);
    return res.redirect('/login');
  }

  const bartender = db.getBartenders().find((b) => b.id === session.bartenderId);
  if (!bartender) {
    db.removeSession(token);
    return res.redirect('/login');
  }

  if (bartender.fillIn && !FILL_IN_PATHS.includes(req.path)) return res.redirect('/menu');

  req.bartender = bartender;
  next();
}

// Fill-ins can only make social posts, and only on the day of a shift.
const FILL_IN_PATHS = ['/menu', '/consent', '/social/new'];
const SHIFT_DAY_ENDS_HOUR = 9;

// Is this person on the schedule (rostered, or picked up) for the bar day in
// progress? A shift that runs past midnight still counts until 9 AM.
function worksShiftToday(bartenderId, now = new Date()) {
  const day = new Date(now.getTime() - SHIFT_DAY_ENDS_HOUR * 60 * 60 * 1000);
  const slots = resolveDaySlots(day, loadRoster(), db.getScheduleOverrides(), new Map());
  return Object.values(slots).some((slot) => slot && slot.id === bartenderId);
}

function requireShiftDayIfFillIn(req, res, next) {
  if (!req.bartender.fillIn || worksShiftToday(req.bartender.id)) return next();
  res.redirect('/menu');
}

// Gates access behind /consent for any bartender who hasn't re-accepted
// the current SMS consent script yet (added before it changed, or never
// stamped at all). Must run after requireBartenderAuth.
function requireCurrentConsent(req, res, next) {
  if (sms.hasCurrentConsent(req.bartender)) return next();
  res.redirect('/consent');
}

function requireOwnerAuth(req, res, next) {
  const cookies = auth.parseCookies(req);
  const token = cookies[auth.ADMIN_COOKIE];
  const session = token && db.findOwnerSessionByToken(token);

  if (!session || Date.now() - session.createdAt > auth.SESSION_TTL_MS) {
    if (session) db.removeOwnerSession(token);
    return res.redirect('/admin/login');
  }

  if (session.ownerId === 'master') {
    req.owner = { id: 'master', name: 'Master passcode' };
    return next();
  }

  const owner = db.getOwners().find((o) => o.id === session.ownerId);
  if (!owner) {
    db.removeOwnerSession(token);
    return res.redirect('/admin/login');
  }

  req.owner = owner;
  next();
}

// Gates an admin screen a manager can be individually granted access to
// (inventory / bartenders / schedule — see db.MANAGER_PERMISSION_KEYS).
// Owners always pass; a bartender passes only if granted that specific
// permission. Checks for an owner session first so existing owner behavior
// is unchanged, then falls back to a bartender session. Sets req.actor =
// { name, isOwner } either way so a gated route doesn't need to care which
// kind of session let it through.
function requireManagerPermission(permissionKey) {
  return function (req, res, next) {
    const cookies = auth.parseCookies(req);

    const ownerToken = cookies[auth.ADMIN_COOKIE];
    const ownerSession = ownerToken && db.findOwnerSessionByToken(ownerToken);
    if (ownerSession && Date.now() - ownerSession.createdAt <= auth.SESSION_TTL_MS) {
      if (ownerSession.ownerId === 'master') {
        req.actor = { name: 'Master passcode', isOwner: true, permissions: null };
        return next();
      }
      const owner = db.getOwners().find((o) => o.id === ownerSession.ownerId);
      if (owner) {
        req.actor = { name: owner.name, isOwner: true, permissions: null };
        return next();
      }
    }

    const bartenderToken = cookies[auth.SESSION_COOKIE];
    const bartenderSession = bartenderToken && db.findSessionByToken(bartenderToken);
    if (bartenderSession && Date.now() - bartenderSession.createdAt <= auth.SESSION_TTL_MS) {
      const bartender = db.getBartenders().find((b) => b.id === bartenderSession.bartenderId);
      if (bartender && db.bartenderManagerPermissions(bartender)[permissionKey]) {
        req.actor = { name: bartender.name, isOwner: false, permissions: db.bartenderManagerPermissions(bartender) };
        return next();
      }
    }

    return res.redirect('/admin/login');
  };
}

// --- GET /login — bartender enters phone + passcode ---
app.get('/login', (req, res) => {
  res.send(`
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>Sign in</title>
      <link rel="stylesheet" href="/style.css" />
    </head>
    <body>
      <div class="card">
        <h1>Sign in</h1>
        <p class="subtitle">Enter your phone number and passcode to ${POS_ENABLED ? 'submit specials' : 'see your shifts and swap coverage'}.</p>
        ${req.query.error ? `<div class="error-banner">${escapeHtml(req.query.error)}</div>` : ''}
        <form method="POST" action="/login">
          <label for="phone">Phone number</label>
          <input type="tel" id="phone" name="phone" placeholder="9105551234" required autofocus />

          <label for="passcode">Passcode</label>
          <input type="password" id="passcode" name="passcode" inputmode="numeric" required />

          <button type="submit">Sign in</button>
        </form>
      </div>
    </body>
    </html>
  `);
});

// --- POST /login — verify phone + passcode, start a session ---
app.post('/login', loginLimiter, (req, res) => {
  const { phone, passcode } = req.body;
  const bartender = phone && db.findBartenderByPhone(phone.trim());

  if (!bartender || !passcode || !auth.verifyPasscode(passcode, bartender.passcodeHash)) {
    return res.redirect('/login?error=' + encodeURIComponent('Phone number or passcode not recognized.'));
  }

  const token = auth.newToken();
  db.addSession({ token, bartenderId: bartender.id, createdAt: Date.now() });
  auth.setCookie(res, auth.SESSION_COOKIE, token, auth.SESSION_TTL_MS);
  res.redirect('/menu');
});

// --- GET /consent — re-opt-in prompt for the current SMS consent script ---
app.get('/consent', requireBartenderAuth, (req, res) => {
  res.send(`
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>Confirm text updates</title>
      <link rel="stylesheet" href="/style.css" />
    </head>
    <body>
      <div class="card">
        <h1>Before you continue</h1>
        <p class="subtitle">
          ${POS_ENABLED
            ? "We're adding shift-coverage texts, sent from a second, separate number from your existing specials-approval texts. Please confirm you're okay with that before signing back in."
            : "We text staff about shift coverage. Please confirm you're okay with that before signing in."}
        </p>
        <p>
          ${POS_ENABLED
            ? `"We're adding a second number for shift-coverage texts — separate from the specials-approval number you're already signed up for. You'll get a text if an open shift needs covering, and a confirmation once someone picks it up. Message and data rates may apply. You can reply STOP at any time to stop receiving these texts. Do you agree to receive these texts at this number?"`
            : `"We're adding your phone number to shift-coverage texts. You'll get a text if an open shift needs covering, and a confirmation once someone picks it up. Message and data rates may apply. You can reply STOP at any time to stop receiving these texts. Do you agree to receive these texts at this number?"`}
        </p>
        <p class="subtitle">
          Full details: <a href="/sms-consent.html" target="_blank">SMS Consent Process</a>
        </p>
        <form method="POST" action="/consent">
          <button type="submit" name="decision" value="accept">I agree — continue</button>
        </form>
        <form method="POST" action="/consent" style="margin-top: 10px;">
          <button type="submit" name="decision" value="decline" class="danger">
            I don't agree — sign me out
          </button>
        </form>
      </div>
    </body>
    </html>
  `);
});

// --- POST /consent — record acceptance (or decline) of the current script ---
app.post('/consent', requireBartenderAuth, (req, res) => {
  if (req.body.decision !== 'accept') {
    const cookies = auth.parseCookies(req);
    const token = cookies[auth.SESSION_COOKIE];
    if (token) db.removeSession(token);
    auth.clearCookie(res, auth.SESSION_COOKIE);
    return res.redirect('/login?error=' + encodeURIComponent(
      'You need to agree to the updated text terms to keep using this system — talk to a manager if you have questions.'
    ));
  }

  db.setBartenderConsentVersion(req.bartender.id, SMS_CONSENT_VERSION);
  res.redirect('/menu');
});

// POS-backed screens are off when POS_PROVIDER=none.
app.use(['/specials', '/inventory'], (req, res, next) => {
  if (POS_ENABLED) return next();
  if (SPECIALS_MANUAL && req.baseUrl === '/specials') return next();
  res.status(404).send('Not available — this venue has no POS connected yet.');
});

// --- GET /menu — bartender picks what to do ---
app.get('/menu', requireBartenderAuth, requireCurrentConsent, (req, res) => {
  const perms = db.bartenderManagerPermissions(req.bartender);
  const { fillIn } = req.bartender;
  const canPost = !fillIn || worksShiftToday(req.bartender.id);
  res.send(`
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>Menu</title>
      <link rel="stylesheet" href="/style.css" />
    </head>
    <body>
      <div class="card">
        <h1>What would you like to do?</h1>
        <p class="subtitle">
          Signed in as ${req.bartender.name} · <a href="/logout">not you?</a>
        </p>
        ${SPECIALS_ENABLED && !fillIn ? '<a href="/specials/new" class="menu-link">Pick Daily Specials</a>' : ''}
        ${canPost ? '<a href="/social/new" class="menu-link">Make a Social Post</a>' : '<p class="subtitle">You can post on the day of a shift you’ve picked up. Sign in again that day.</p>'}
        ${!fillIn && drawerReport.configured() ? '<a href="/drawer" class="menu-link">Starting Cash</a>' : ''}
        ${fillIn ? '' : '<a href="/calendar" class="menu-link">Calendar</a>'}
        ${fillIn ? '' : '<a href="/shifts" class="menu-link">Get Shift Covered</a>'}
        ${POS_ENABLED && perms.inventory ? '<a href="/inventory/new" class="menu-link">Upload Inventory</a>' : ''}
        ${LEDGER_ENABLED && !fillIn ? '<a href="/drinks/new" class="menu-link">Add a Drink Recipe</a>' : ''}
        ${LEDGER_ENABLED && perms.inventory ? '<a href="/stock" class="menu-link">Stock &amp; Inventory</a>' : ''}
        ${LEDGER_ENABLED && perms.audit ? '<a href="/stock/count" class="menu-link">Count / Audit</a>' : ''}
        ${perms.bartenders ? '<a href="/admin/bartenders" class="menu-link">Add/Delete Bartenders</a>' : ''}
        ${perms.schedule ? '<a href="/admin/schedule" class="menu-link">Change Schedule</a>' : ''}
      </div>
    </body>
    </html>
  `);
});

// --- Starting drawer cash, entered each shift for the 9am cash report ---
const DRAWERS = { day: { label: 'Day' }, night: { label: 'Night' } };
// The bar day in progress: rolls over at 6 AM, after the night drawer is done
// and before any morning count.
const DRAWER_DAY_STARTS_HOUR = 6;
const drawerDay = (now = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: process.env.APP_TIMEZONE || 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' })
  .format(new Date(now.getTime() - DRAWER_DAY_STARTS_HOUR * 60 * 60 * 1000));

function drawerPage(bartender, { saved = false, error = '' } = {}) {
  const date = drawerDay();
  const starts = db.getDrawerStarts(date);
  const field = ([slot, d]) => {
    const s = starts[slot];
    return `<label for="${slot}">${d.label} drawer starting cash, $</label>
      <input type="number" id="${slot}" name="${slot}" min="0" max="10000" step="0.01" inputmode="decimal" />
      <p class="subtitle">${s ? `Entered: $${(s.cents / 100).toFixed(2)} by ${escapeHtml(s.by)}` : 'Not entered yet'}</p>`;
  };
  const nice = new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'long', month: 'short', day: 'numeric' });
  return `<!DOCTYPE html><html><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Starting cash</title><link rel="stylesheet" href="/style.css" /></head><body><div class="card">
    <h1>Starting cash</h1>
    <p class="subtitle">Count your drawer and enter what you start with. ${nice} · Signed in as ${escapeHtml(bartender.name)} · <a href="/menu">Menu</a></p>
    ${saved ? '<p class="subtitle" role="status"><strong>Saved.</strong></p>' : ''}
    ${error ? `<div class="error-banner" role="alert">${escapeHtml(error)}</div>` : ''}
    <form method="POST" action="/drawer">${Object.entries(DRAWERS).map(field).join('')}<button type="submit">Save</button></form>
    </div></body></html>`;
}

app.get('/drawer', requireBartenderAuth, requireCurrentConsent, (req, res) => {
  if (!drawerReport.configured()) return res.redirect('/menu');
  res.set('Cache-Control', 'no-store').send(drawerPage(req.bartender, { saved: !!req.query.saved }));
});

app.post('/drawer', requireBartenderAuth, requireCurrentConsent, (req, res) => {
  if (!drawerReport.configured()) return res.redirect('/menu');
  const entered = [];
  for (const slot of Object.keys(DRAWERS)) {
    const text = String((req.body && req.body[slot]) || '').trim();
    if (!text) continue;
    const amount = Number(text);
    if (!Number.isFinite(amount) || amount < 0 || amount > 10000) {
      return res.status(400).send(drawerPage(req.bartender, { error: 'Enter the starting cash as a dollar amount.' }));
    }
    entered.push([slot, Math.round(amount * 100)]);
  }
  if (!entered.length) return res.status(400).send(drawerPage(req.bartender, { error: 'Enter your starting cash first.' }));
  for (const [slot, cents] of entered) db.setDrawerStart(drawerDay(), slot, cents, req.bartender.name);
  res.redirect(303, '/drawer?saved=1');
});

// Every morning at 9: yesterday's day and night drawers, texted to the owners.
async function sendDrawerReport() {
  let text;
  try {
    text = await drawerReport.build({ startsFor: db.getDrawerStarts });
  } catch (err) {
    console.error('[drawer-report]', err.message);
    text = "Cash report: couldn't read Toast this morning. Check the drawer history in Toast.";
  }
  await sms.notifyOwnersShift(text);
}

function startDrawerReport() {
  if (!drawerReport.configured()) return;
  const tz = process.env.APP_TIMEZONE || 'America/New_York';
  require('node-cron').schedule('0 9 * * *', () => {
    sendDrawerReport().catch((err) => console.error('[drawer-report]', err.message));
  }, { timezone: tz });
  console.log(`Cash drawer report is texted daily at 9:00 (${tz}).`);
}

// --- GET /logout ---
app.get('/logout', (req, res) => {
  const cookies = auth.parseCookies(req);
  const token = cookies[auth.SESSION_COOKIE];
  if (token) db.removeSession(token);
  auth.clearCookie(res, auth.SESSION_COOKIE);
  res.redirect('/login');
});

// --- Manual specials (SPECIALS_MODE=manual): no POS item list, so the bartender
// types the item and both prices. Owners are texted from the shift-coverage
// number and reply YES/NO [code]; see /sms/shift-incoming. ---
const MAX_SPECIAL_ROWS = 16;

function manualSpecialsFormHtml(bartenderName, error) {
  return `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>Submit a Special</title>
      <link rel="stylesheet" href="/style.css" />
    </head>
    <body>
      <div class="card">
        <h1>Submit a special</h1>
        <p class="subtitle">
          Signed in as ${escapeHtml(bartenderName)} · <a href="/menu">Menu</a> · <a href="/logout">not you?</a>
        </p>
        ${error ? `<div class="error-banner">${escapeHtml(error)}</div>` : ''}
        <form method="POST" action="/specials/new" id="specialForm">
          <div id="itemRows"></div>
          <button type="button" id="addRowBtn" class="secondary-btn">+ Add another item</button>
          <button type="submit">Send for approval</button>
        </form>
      </div>
      <script>
        const MAX_ROWS = ${MAX_SPECIAL_ROWS};
        const rowsContainer = document.getElementById('itemRows');
        const addRowBtn = document.getElementById('addRowBtn');
        let rowCount = 0;

        function addRow() {
          if (rowCount >= MAX_ROWS) return;
          rowCount++;
          const row = document.createElement('div');
          row.className = 'item-row';
          row.innerHTML = \`
            <label>Item</label>
            <input type="text" name="itemName" maxlength="60" placeholder="e.g. Draft IPA" required />
            <label>Regular price ($)</label>
            <input type="number" name="regularPrice" step="0.01" min="0" required />
            <label>Special price ($)</label>
            <input type="number" name="specialPrice" step="0.01" min="0" required />
            <button type="button" class="remove-row-btn danger">Remove item</button>
          \`;
          rowsContainer.appendChild(row);
          row.querySelector('.remove-row-btn').addEventListener('click', () => {
            row.remove();
            rowCount--;
            updateRowControls();
          });
          updateRowControls();
        }

        function updateRowControls() {
          addRowBtn.style.display = rowCount >= MAX_ROWS ? 'none' : 'block';
          document.querySelectorAll('.remove-row-btn').forEach((btn) => {
            btn.style.display = rowCount > 1 ? 'block' : 'none';
          });
        }

        addRowBtn.addEventListener('click', addRow);
        addRow();
      </script>
    </body>
    </html>
  `;
}

// The same item can only have one special pending at a time, matched on the
// typed name with case and spacing ignored.
function manualItemKey(name) {
  return 'manual:' + String(name).trim().toLowerCase().replace(/\s+/g, ' ');
}

async function submitManualSpecial(req, res) {
  const back = (msg) => res.redirect('/specials/new?error=' + encodeURIComponent(msg));
  const names = [].concat(req.body.itemName || []).map((n) => String(n).trim());
  const regular = [].concat(req.body.regularPrice || []);
  const special = [].concat(req.body.specialPrice || []);

  if (names.length === 0 || names.some((n) => !n)) return back('Every item needs a name.');
  if (names.length > MAX_SPECIAL_ROWS) return back(`You can submit at most ${MAX_SPECIAL_ROWS} items at once.`);
  if (regular.length !== names.length || special.length !== names.length) return back('Every item needs both prices.');

  const regularCents = regular.map(dollarsToCents);
  const specialCents = special.map(dollarsToCents);
  if (regularCents.some((c) => !Number.isFinite(c) || c <= 0) || specialCents.some((c) => !Number.isFinite(c) || c <= 0)) {
    return back('Both prices must be positive numbers for every item.');
  }

  const keys = names.map(manualItemKey);
  if (new Set(keys).size !== keys.length) return back('The same item was entered more than once.');
  const pendingKeys = new Set(db.getPendingRequests().flatMap((r) => r.items.map((i) => i.itemId)));
  if (keys.some((k) => pendingKeys.has(k))) {
    return back('One of these items already has a special pending approval. Wait for it to be approved or denied first.');
  }

  const items = names.map((name, i) => ({
    itemId: keys[i],
    itemName: name,
    originalPrice: regularCents[i],
    specialPriceCents: specialCents[i],
  }));
  const request = {
    id: shortId(),
    bartenderName: req.bartender.name,
    bartenderPhone: req.bartender.phone,
    items,
    createdAt: Date.now(),
    manual: true,
  };
  db.addPendingRequest(request);

  const itemLines = items
    .map((i) => `- ${i.itemName} at ${formatMoney(i.specialPriceCents)} (normally ${formatMoney(i.originalPrice)})`)
    .join('\n');
  try {
    await sms.notifyOwnersShift(
      `${request.bartenderName} wants to special:\n${itemLines}\nReply YES ${request.id} to approve, or NO ${request.id} to deny.`
    );
  } catch (err) {
    console.error('Failed to text owners about a special request:', err.message);
  }

  res.send(`
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>Sent</title>
      <link rel="stylesheet" href="/style.css" />
    </head>
    <body>
      <div class="card confirmation">
        <div class="big">✅</div>
        <p>Sent for approval. You'll get a text once an owner answers.</p>
        <p><a href="/menu">Back to menu</a></p>
      </div>
    </body>
    </html>
  `);
}

// Idle-item questions ("hasn't sold in 90 days, archive it?") use codes like
// I12; "ALL" answers every open one. Returns the reply text, or null when
// the code isn't an idle request so other reply types can take over.
// Who should be texted about stock, orders and deliveries. Normally every owner; while away mode
// is on, the covering owner (plus a copy to the others if the owner who left asked for that).
let stockOrders = null;
function stockOwnersToText(excludeId = null) {
  const owners = db.getOwners();
  const route = stockOrders ? stockOrders.routedOwnerIds(owners.map((o) => o.id)) : null;
  return owners.filter((o) => o.id !== excludeId && (!route || route.includes(o.id)));
}
async function notifyStockOwners(text) {
  const targets = stockOwnersToText();
  return Promise.allSettled(targets.map((o) => sms.sendShiftText(`+1${o.phone}`, text)));
}
let stockRecipes = null;
// "YES R5" saves a drink recipe a bartender proposed; "NO R5" declines it.
async function handleRecipeReply(owner, decision, code) {
  if (!stockRecipes || !code) return null;
  const m = code.match(/^r(\d+)$/i);
  if (!m) return null;
  const id = Number(m[1]);
  if (!stockRecipes.get(id)) return 'No matching recipe request. Check the code in the text, e.g. YES R5.';
  const result = decision === 'YES' ? stockRecipes.approve(id, owner.name) : stockRecipes.deny(id, owner.name);
  const text = stockRecipes.outcomeText(result, decision, owner.name);
  if (result.ok) await Promise.allSettled(stockOwnersToText(owner.id).map((o) => sms.sendShiftText(`+1${o.phone}`, text)));
  return text;
}

let stockIdle = null;
function handleIdleReply(owner, decision, code) {
  if (!stockIdle || !code) return null;
  const all = /^all$/i.test(code);
  const m = code.match(/^i(\d+)$/i);
  if (!all && !m) return null;
  const pend = stockIdle.pending();
  const targets = all ? pend : pend.filter((r) => r.id === Number(m[1]));
  if (!targets.length) {
    if (all) return null;
    const known = stockIdle.find(Number(m[1]));
    if (known) return `${known.name} was already ${known.status}${known.resolved_by ? ` by ${known.resolved_by}` : ''}.`;
    return 'No matching idle item. Check the code in the text, e.g. YES I12.';
  }
  const verb = decision === 'YES' ? 'archive' : 'keep';
  const names = targets.map((r) => (stockIdle.resolve(r.id, verb, owner.name), r.name));
  return `${decision === 'YES' ? 'Archived' : 'Keeping'}: ${names.join(', ')}.`;
}

// Order approvals: "YES O12" approves (and emails the rep when the vendor takes
// email orders), "NO O12" cancels. Returns the reply text, or null when the
// code isn't an order code so other reply types can take over.
async function handleOrderReply(owner, decision, code) {
  if (!stockOrders || !code) return null;
  const m = code.match(/^o(\d+)$/i);
  if (!m) return null;
  const id = Number(m[1]);
  if (!stockOrders.getOrder(id)) return 'No matching order. Check the code in the text, e.g. YES O12.';
  const result = decision === 'YES' ? await stockOrders.approve(id, owner.name) : stockOrders.deny(id, owner.name);
  const text = stockOrders.outcomeText(result, decision, owner.name);
  if (result.ok) {
    // Tell the other owners what happened; the replier gets it as the reply.
    await Promise.allSettled(stockOwnersToText(owner.id).map((o) => sms.sendShiftText(`+1${o.phone}`, text)));
  }
  return text;
}

// "YES F3" emails the vendor rep about a confirmation problem; "NO F3" drops it.
let stockInbox = null;
async function handleFollowupReply(owner, decision, code) {
  if (!stockOrders || !code) return null;
  const m = code.match(/^f(\d+)$/i);
  if (!m) return null;
  const id = Number(m[1]);
  if (!stockOrders.getFollowup(id)) return 'No matching follow-up. Check the code in the text, e.g. YES F3.';
  const result = await stockOrders.resolveFollowup(id, decision, owner.name);
  const text = stockOrders.followupOutcomeText(result, decision, owner.name);
  if (result.ok) {
    await Promise.allSettled(stockOwnersToText(owner.id).map((o) => sms.sendShiftText(`+1${o.phone}`, text)));
  }
  return text;
}

// An owner's YES/NO reply to a manual special request. Returns true if the
// code matched a pending special (and was handled), false to let the caller
// carry on with other kinds of replies.
async function handleManualSpecialReply(owner, decision, code) {
  if (!SPECIALS_MANUAL || !code) return false;
  const request = db.getPendingRequests().find((r) => r.manual && r.id.toLowerCase() === code.toLowerCase());
  if (!request) return false;

  db.removePendingRequest(request.id);
  const names = request.items.map((i) => i.itemName).join(', ');
  const attempt = (promise) => Promise.resolve(promise).catch((err) =>
    console.error('Special notification failed:', err.message));

  if (decision === 'NO') {
    await attempt(sms.notifyOwnersShift(`${request.bartenderName}'s special (${names}) was denied by ${owner.name}.`));
    if (request.bartenderPhone) {
      await attempt(sms.sendShiftText(request.bartenderPhone, `Your special (${names}) was denied.`));
    }
    return true;
  }

  const lines = request.items
    .map((i) => `- ${i.itemName}: ${formatMoney(i.specialPriceCents)} (normally ${formatMoney(i.originalPrice)})`)
    .join('\n');
  for (const item of request.items) {
    db.addActiveSpecial({
      itemId: item.itemId,
      itemName: item.itemName,
      originalPrice: item.originalPrice,
      specialPriceCents: item.specialPriceCents,
      bartenderName: request.bartenderName,
      createdAt: Date.now(),
      manual: true,
    });
  }
  await attempt(sms.notifyOwnersShift(
    `${request.bartenderName}'s special approved by ${owner.name}. Change these in Toast now:\n${lines}\nI'll remind you at 8am to put them back.`
  ));
  if (request.bartenderPhone) {
    await attempt(sms.sendShiftText(
      request.bartenderPhone,
      `Your special was approved:\n${lines}\nAn owner will update Toast.`
    ));
  }
  return true;
}

// --- GET /specials/new — the bartender-facing form ---
app.get('/specials/new', requireBartenderAuth, requireCurrentConsent, async (req, res) => {
  if (SPECIALS_MANUAL) return res.send(manualSpecialsFormHtml(req.bartender.name, req.query.error));
  try {
    const items = await clover.getItems();
    const itemsJson = JSON.stringify(
      items.map((i) => ({ id: i.id, name: i.name, price: i.price }))
    ).replace(/</g, '\\u003c');

    res.send(`
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>Submit a Special</title>
        <link rel="stylesheet" href="/style.css" />
      </head>
      <body>
        <div class="card">
          <h1>Submit a special</h1>
          <p class="subtitle">
            Signed in as ${req.bartender.name} · <a href="/menu">Menu</a> · <a href="/logout">not you?</a>
          </p>
          <form method="POST" action="/specials/new" id="specialForm">
            <div id="itemRows"></div>
            <button type="button" id="addRowBtn" class="secondary-btn">+ Add another item</button>

            <button type="submit">Send for approval</button>
          </form>
        </div>

        <script>
          const items = ${itemsJson};
          const MAX_ROWS = 16;
          const rowsContainer = document.getElementById('itemRows');
          const addRowBtn = document.getElementById('addRowBtn');
          let rowCount = 0;

          function formatMoney(cents) {
            return '$' + (cents / 100).toFixed(2);
          }

          function addRow() {
            if (rowCount >= MAX_ROWS) return;
            rowCount++;

            const row = document.createElement('div');
            row.className = 'item-row';
            row.innerHTML = \`
              <label>Item</label>
              <div class="item-picker">
                <input type="text" class="item-search" autocomplete="off" placeholder="Search items…" />
                <input type="hidden" class="item-id-input" name="itemId" />
                <ul class="item-results"></ul>
              </div>
              <label>Special price ($)</label>
              <input type="number" class="special-price-input" name="specialPrice" step="0.01" min="0" />
              <button type="button" class="remove-row-btn danger">Remove item</button>
            \`;
            rowsContainer.appendChild(row);

            const searchInput = row.querySelector('.item-search');
            const hiddenInput = row.querySelector('.item-id-input');
            const resultsList = row.querySelector('.item-results');
            const removeBtn = row.querySelector('.remove-row-btn');

            function renderResults(filter) {
              const q = filter.trim().toLowerCase();
              const matches = (q ? items.filter((i) => i.name.toLowerCase().includes(q)) : items).slice(0, 25);
              resultsList.innerHTML = matches
                .map((i) => \`<li data-id="\${i.id}">\${i.name} (currently \${formatMoney(i.price)})</li>\`)
                .join('');
              resultsList.style.display = matches.length ? 'block' : 'none';
            }

            searchInput.addEventListener('input', () => {
              hiddenInput.value = '';
              renderResults(searchInput.value);
            });
            searchInput.addEventListener('focus', () => renderResults(searchInput.value));

            resultsList.addEventListener('click', (e) => {
              const li = e.target.closest('li[data-id]');
              if (!li) return;
              const item = items.find((i) => i.id === li.dataset.id);
              if (!item) return;
              hiddenInput.value = item.id;
              searchInput.value = item.name;
              resultsList.style.display = 'none';
            });

            removeBtn.addEventListener('click', () => {
              row.remove();
              rowCount--;
              updateRowControls();
            });

            updateRowControls();
          }

          function updateRowControls() {
            addRowBtn.style.display = rowCount >= MAX_ROWS ? 'none' : 'block';
            document.querySelectorAll('.remove-row-btn').forEach((btn) => {
              btn.style.display = rowCount > 1 ? 'block' : 'none';
            });
          }

          document.addEventListener('click', (e) => {
            if (!e.target.closest('.item-picker')) {
              document.querySelectorAll('.item-results').forEach((el) => (el.style.display = 'none'));
            }
          });

          addRowBtn.addEventListener('click', addRow);
          addRow();

          document.getElementById('specialForm').addEventListener('submit', (e) => {
            const rows = Array.from(document.querySelectorAll('.item-row'));
            const filled = rows.filter(
              (r) => r.querySelector('.item-id-input').value && r.querySelector('.special-price-input').value
            );

            if (filled.length !== rows.length) {
              e.preventDefault();
              alert('Finish or remove any item row that\\'s missing an item or a price.');
              return;
            }

            const ids = filled.map((r) => r.querySelector('.item-id-input').value);
            if (new Set(ids).size !== ids.length) {
              e.preventDefault();
              alert('The same item is selected more than once — remove the duplicate.');
            }
          });
        </script>
      </body>
      </html>
    `);
  } catch (err) {
    res.status(500).send(`
      <!DOCTYPE html>
      <html><body><div class="card"><div class="error-banner">
        Couldn't load the item list from Clover: ${err.message}
      </div></div></body></html>
    `);
  }
});

// --- POST /specials/new — bartender submits the form (up to 16 items, one approval code) ---
app.post('/specials/new', requireBartenderAuth, requireCurrentConsent, async (req, res) => {
  if (SPECIALS_MANUAL) return submitManualSpecial(req, res);
  const bartenderName = req.bartender.name;
  const bartenderPhone = req.bartender.phone;
  const itemIds = [].concat(req.body.itemId || []).filter(Boolean);
  const specialPrices = [].concat(req.body.specialPrice || []);

  if (itemIds.length === 0) {
    return res.status(400).send('At least one item is required.');
  }
  if (itemIds.length > 16) {
    return res.status(400).send('You can submit at most 16 items at once.');
  }
  if (new Set(itemIds).size !== itemIds.length) {
    return res.status(400).send('The same item was selected more than once.');
  }

  const priceCentsList = specialPrices.map(dollarsToCents);
  if (priceCentsList.some((c) => !Number.isFinite(c) || c <= 0)) {
    return res.status(400).send('Special price must be a positive number for every item.');
  }

  const pendingItemIds = new Set(
    db.getPendingRequests().flatMap((r) => r.items.map((i) => i.itemId))
  );
  const conflict = itemIds.find((id) => pendingItemIds.has(id));
  if (conflict) {
    return res.status(409).send(
      'One of these items already has a special pending approval. ' +
      'Wait for it to be approved or denied before submitting another.'
    );
  }

  try {
    const cloverItems = await Promise.all(itemIds.map((id) => clover.getItem(id)));
    const items = cloverItems.map((item, i) => ({
      itemId: item.id,
      itemName: item.name,
      originalPrice: item.price,
      specialPriceCents: priceCentsList[i],
    }));

    const request = {
      id: shortId(),
      bartenderName,
      bartenderPhone,
      items,
      createdAt: Date.now(),
    };
    db.addPendingRequest(request);

    const itemLines = items
      .map((i) => `- ${i.itemName} at ${formatMoney(i.specialPriceCents)} (normally ${formatMoney(i.originalPrice)})`)
      .join('\n');

    await sms.notifyApprovers(
      `${bartenderName} wants to special:\n${itemLines}\n` +
      `Reply YES ${request.id} to approve, or NO ${request.id} to deny.`
    );

    res.send(`
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>Sent</title>
        <link rel="stylesheet" href="/style.css" />
      </head>
      <body>
        <div class="card confirmation">
          <div class="big">✅</div>
          <p>Sent for approval. It'll go live once approved.</p>
          <p><a href="/menu">Back to menu</a></p>
        </div>
      </body>
      </html>
    `);
  } catch (err) {
    res.status(500).send(`Something went wrong: ${err.message}`);
  }
});

// --- GET /social/new — bartender posts photo(s) to Facebook + Instagram ---
app.get('/social/new', requireBartenderAuth, requireCurrentConsent, requireShiftDayIfFillIn, (req, res) => {
  res.send(`
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>Post Photos</title>
      <link rel="stylesheet" href="/style.css" />
    </head>
    <body>
      <div class="card">
        <h1>Post photos</h1>
        <p class="subtitle">
          Signed in as ${req.bartender.name} · <a href="/menu">Menu</a>
        </p>
        ${req.query.error ? `<div class="error-banner">${escapeHtml(req.query.error)}</div>` : ''}
        <form method="POST" action="/social/new" enctype="multipart/form-data" id="social-form">
          <p class="subtitle"><strong>Please note:</strong> ${SOCIAL_MAX_PHOTOS} photos at most per post. Have more? Make a second post with a different caption.</p>
          <label for="photos">Photos (up to ${SOCIAL_MAX_PHOTOS})</label>
          <input type="file" id="photos" name="photos" accept="image/jpeg,image/png" multiple required />
          <p class="subtitle" id="photo-count" hidden></p>

          <label for="caption">Caption</label>
          <textarea id="caption" name="caption" rows="4" required></textarea>

          <button type="submit" id="social-submit">Post to Facebook &amp; Instagram</button>
        </form>
      </div>
      <div id="posting-overlay" class="posting-overlay" hidden>
        <div class="posting-box">
          ${SOCIAL_SPINNER_IMAGE ? `<img class="post-spinner-img" src="${escapeHtml(SOCIAL_SPINNER_IMAGE)}" alt="" aria-hidden="true" />` : '<div class="beer-spinner" aria-hidden="true">🍺</div>'}
          <strong>Posting to Facebook &amp; Instagram…</strong>
          <p class="subtitle">This can take up to a minute. Don't tap again or leave this page.</p>
        </div>
      </div>
      <script>
        // One tap = one post: lock the form and show the spinner the moment
        // it's submitted, since the upload + Meta API calls take a while.
        (function () {
          var form = document.getElementById('social-form');
          var button = document.getElementById('social-submit');
          var overlay = document.getElementById('posting-overlay');
          var sending = false;
          var picker = document.getElementById('photos');
          var countNote = document.getElementById('photo-count');
          picker.addEventListener('change', function () {
            var n = picker.files.length;
            if (n > ${SOCIAL_MAX_PHOTOS}) {
              countNote.textContent = 'You picked ' + n + ' photos. The limit is ${SOCIAL_MAX_PHOTOS} per post. Please choose again.';
              countNote.hidden = false;
              picker.value = '';
              return;
            }
            countNote.textContent = n > 1 ? n + ' photos selected. They will post as one multi-photo post.' : '';
            countNote.hidden = n <= 1;
          });
          form.addEventListener('submit', function (e) {
            if (sending) { e.preventDefault(); return; }
            sending = true;
            button.disabled = true;
            button.textContent = 'Posting…';
            overlay.hidden = false;
          });
          // Coming back with the browser's Back button restores the old page;
          // unlock it so a genuinely new post can be made.
          window.addEventListener('pageshow', function (e) {
            if (e.persisted) {
              sending = false;
              button.disabled = false;
              button.textContent = 'Post to Facebook & Instagram';
              overlay.hidden = true;
            }
          });
        })();
      </script>
    </body>
    </html>
  `);
});

// Per-venue "posting…" picture (e.g. /duck-dive-spinner.png); unset = 🍺.
const SOCIAL_SPINNER_IMAGE = (process.env.SOCIAL_SPINNER_IMAGE || '').trim();
const SOCIAL_DUPLICATE_WINDOW_MS = 3 * 60 * 1000;
const recentSocialPosts = new Map(); // "bartenderId|caption" -> time posted
setInterval(() => {
  const cutoff = Date.now() - SOCIAL_DUPLICATE_WINDOW_MS;
  for (const [key, at] of recentSocialPosts) if (at < cutoff) recentSocialPosts.delete(key);
}, 10 * 60 * 1000).unref();

// --- POST /social/new — upload the photo, post it, then clean up the file ---
app.post('/social/new', requireBartenderAuth, requireCurrentConsent, requireShiftDayIfFillIn, socialUploadMiddleware, async (req, res) => {
  const caption = (req.body.caption || '').trim();
  const files = [...((req.files && req.files.photos) || []), ...((req.files && req.files.photo) || [])];
  const igCopies = [];
  const removeFiles = () => { files.forEach((f) => fs.unlink(f.path, () => {})); igCopies.forEach((f) => fs.unlink(f, () => {})); };

  if (!files.length) {
    return res.redirect('/social/new?error=' + encodeURIComponent('Please attach a JPEG or PNG photo.'));
  }
  if (req.rejectedPhotos) {
    removeFiles();
    return res.redirect('/social/new?error=' + encodeURIComponent('Photos must be JPEG or PNG. Nothing was posted.'));
  }
  if (!caption) {
    removeFiles();
    return res.redirect('/social/new?error=' + encodeURIComponent('A caption is required.'));
  }

  // Server-side backstop for double taps: the same bartender posting the
  // same caption again within a few minutes is treated as a duplicate.
  const dupKey = `${req.bartender.id}|${caption}`;
  const lastAt = recentSocialPosts.get(dupKey);
  if (lastAt && Date.now() - lastAt < SOCIAL_DUPLICATE_WINDOW_MS) {
    removeFiles();
    return res.redirect('/social/new?error=' + encodeURIComponent('That post was already sent a moment ago, so it was not posted again. Check Facebook and Instagram.'));
  }
  recentSocialPosts.set(dupKey, Date.now());

  const imageUrls = files.map((f) => `${req.protocol}://${req.get('host')}/uploads/${f.filename}`);

  try {
    // Instagram rejects shapes outside 4:5 to 1.91:1, so those photos get a padded copy for Instagram only.
    const instagramUrls = [];
    for (let i = 0; i < files.length; i++) {
      let url = imageUrls[i];
      try {
        const padded = await prepareInstagramImage(files[i].path);
        if (padded) {
          const name = `ig-${path.basename(files[i].filename, path.extname(files[i].filename))}.jpg`;
          fs.writeFileSync(path.join(UPLOADS_DIR, name), padded);
          igCopies.push(path.join(UPLOADS_DIR, name));
          url = `${req.protocol}://${req.get('host')}/uploads/${name}`;
        }
      } catch (e) { console.error('[social] Instagram resize failed, using the original:', e.message); }
      instagramUrls.push(url);
    }

    // Hashtags are added automatically (see src/hashtags.js). The duplicate
    // check above used the bartender's own caption, since the tags vary.
    const result = await social.postPhotos(imageUrls, withHashtags(caption), { instagramUrls });
    if (result.facebook.success || result.instagram.success) db.recordSocialPost(Date.now());
    removeFiles();

    const lines = [
      `Facebook: ${result.facebook.success ? 'posted' : `failed — ${result.facebook.error}`}`,
      `Instagram: ${result.instagram.success ? 'posted' : result.instagram.skipped ? 'not connected yet' : `failed — ${result.instagram.error}`}`,
    ];

    res.send(`
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>Posted</title>
        <link rel="stylesheet" href="/style.css" />
      </head>
      <body>
        <div class="card confirmation">
          <div class="big">${result.facebook.success || result.instagram.success ? '✅' : '⚠️'}</div>
          <p>${lines.join('<br>')}</p>
          <p><a href="/menu">Back to menu</a></p>
        </div>
      </body>
      </html>
    `);
  } catch (err) {
    removeFiles();
    res.status(500).send(`Something went wrong: ${err.message}`);
  }
});

// --- GET /inventory/new — owner uploads a receipt photo ---
app.get('/inventory/new', requireManagerPermission('inventory'), (req, res) => {
  res.send(`
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>Add Inventory from Receipt</title>
      <link rel="stylesheet" href="/style.css" />
    </head>
    <body>
      <div class="card">
        <div id="uploadView">
          <h1>Add inventory from a receipt</h1>
          <p class="subtitle">${actorSubtitleHtml(req.actor, 'inventory')}</p>
          ${actorNavHtml(req.actor)}
          ${req.query.error ? `<div class="error-banner">${escapeHtml(req.query.error)}</div>` : ''}
          <form method="POST" action="/inventory/new" enctype="multipart/form-data" id="receiptForm">
            <label for="receipt">Receipt photo</label>
            <input type="file" id="receipt" name="receipt" accept="image/*" required />

            <button type="submit">Import Items</button>
          </form>
          <p class="subtitle"><a href="/inventory/new">Cancel</a></p>
        </div>
        <div id="loadingView" class="loading-view">
          <div class="spinner-beer">🍺</div>
          <p class="subtitle">Reading your receipt…</p>
          <p class="subtitle"><a href="/inventory/new">Cancel</a></p>
        </div>
      </div>

      <script>
        document.getElementById('receiptForm').addEventListener('submit', () => {
          if (!document.getElementById('receipt').files.length) return;
          document.getElementById('uploadView').style.display = 'none';
          document.getElementById('loadingView').style.display = 'block';
        });

        // If the browser restores this page from cache (e.g. hitting Back
        // after submitting), reset back to the upload view instead of
        // leaving the spinner frozen with nothing left to hide it.
        window.addEventListener('pageshow', (event) => {
          if (event.persisted) {
            document.getElementById('uploadView').style.display = 'block';
            document.getElementById('loadingView').style.display = 'none';
            document.getElementById('receiptForm').reset();
          }
        });
      </script>
    </body>
    </html>
  `);
});

// --- POST /inventory/new — extract line items, show an editable review screen ---
app.post('/inventory/new', requireManagerPermission('inventory'), receiptUploadMiddleware, async (req, res) => {
  if (!req.file) {
    return res.redirect('/inventory/new?error=' + encodeURIComponent('Please attach a photo of the receipt.'));
  }

  try {
    const { buffer: imageBuffer, mimeType } = await prepareReceiptImage(req.file.buffer);

    const lines = await receipt.extractReceiptLines(imageBuffer, mimeType);
    const items = await clover.getItems();
    const itemsJson = JSON.stringify(items.map((i) => ({ id: i.id, name: i.name }))).replace(/</g, '\\u003c');
    const drinksPerUnitOverrides = db.getDrinksPerUnitOverrides();

    // What the invoice itself says for each line (name, units, drinks the
    // form pre-fills). Saved server-side so /inventory/confirm can tell the
    // owners if anything was changed on the review screen.
    const baselineLines = [];

    const rowsHtml = lines
      .map((line, i) => {
        const lookupName = line.displayName || line.name;
        const match = findBestItemMatch(lookupName, items, line.code);

        // A per-item override (e.g. a cheap sparkling wine poured in much
        // bigger glasses than a standard 1.5oz liquor pour) always wins;
        // otherwise liquor gets converted to pours per bottle, and anything
        // else (beer, seltzer, cider cans/bottles) is sold and counted as
        // one drink per unit, so the count itself is the right default.
        const override = match ? drinksPerUnitOverrides[match.id] : undefined;
        const drinks =
          override != null ? Math.round(line.count * override)
          : line.sizeMl === 750 ? line.count * DRINKS_PER_750ML
          : line.sizeMl === 700 ? line.count * DRINKS_PER_700ML
          : line.sizeMl === 1000 ? line.count * DRINKS_PER_1L
          : line.count;
        baselineLines.push({ index: i, name: lookupName, units: line.count, drinks });
        const sizeLabel = line.sizeMl ? `${line.sizeMl}ml` : (line.rawSize || 'unknown size');
        const codeNote = line.code ? ` (code ${line.code})` : '';
        const nameNote = lookupName !== line.name ? `"${line.name}" → ${lookupName}` : `"${line.name}"`;
        const caseNote = line.caseCount && line.unitsPerCase
          ? ` (${line.caseCount} case${line.caseCount === 1 ? '' : 's'} × ${line.unitsPerCase}/case)`
          : '';
        const receiptNote = `From receipt: ${nameNote}${codeNote} — ${line.count}${caseNote} × ${sizeLabel}`;

        return renderInventoryRow(i, match, drinks, receiptNote, match ? null : lookupName, line.code, line.count);
      })
      .join('');

    const receiptToken = crypto.randomBytes(16).toString('hex');
    db.saveReceiptBaseline(receiptToken, {
      uploadedBy: req.actor && req.actor.name,
      uploadedByIsOwner: !!(req.actor && req.actor.isOwner),
      lines: baselineLines,
    });
    const reviewNotice = req.actor && req.actor.isOwner
      ? ''
      : '<p class="subtitle">Any change you make to the invoice amounts is reported to the owners.</p>';

    res.send(`
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>Review Inventory</title>
        <link rel="stylesheet" href="/style.css" />
      </head>
      <body>
        <div class="card">
          <h1>Review before adding</h1>
          <p class="subtitle">
            Check each item and quantity, fix anything that looks wrong, then confirm.
          </p>
          ${reviewNotice}
          <form method="POST" action="/inventory/confirm" id="inventoryForm">
            <input type="hidden" name="receiptToken" value="${receiptToken}" />
            <div id="itemRows">${rowsHtml}</div>
            <button type="button" id="addRowBtn" class="secondary-btn">+ Add another item</button>

            <button type="submit">Add to inventory</button>
          </form>
          <p class="subtitle"><a href="/inventory/new">Cancel</a></p>
        </div>

        <script>
          const items = ${itemsJson};
          const MAX_ROWS = 15;
          const rowsContainer = document.getElementById('itemRows');
          const addRowBtn = document.getElementById('addRowBtn');
          let rowCount = document.querySelectorAll('.item-row').length;

          function wireRow(row) {
            const searchInput = row.querySelector('.item-search');
            const hiddenInput = row.querySelector('.item-id-input');
            const resultsList = row.querySelector('.item-results');
            const removeBtn = row.querySelector('.remove-row-btn');
            const toggleBtn = row.querySelector('.toggle-mode-btn');
            const existingFields = row.querySelector('.existing-item-fields');
            const newFields = row.querySelector('.new-item-fields');

            function renderResults(filter) {
              const q = filter.trim().toLowerCase();
              const matches = (q ? items.filter((i) => i.name.toLowerCase().includes(q)) : items).slice(0, 25);
              resultsList.innerHTML = matches.map((i) => \`<li data-id="\${i.id}">\${i.name}</li>\`).join('');
              resultsList.style.display = matches.length ? 'block' : 'none';
            }

            searchInput.addEventListener('input', () => {
              hiddenInput.value = '';
              renderResults(searchInput.value);
            });
            searchInput.addEventListener('focus', () => renderResults(searchInput.value));

            resultsList.addEventListener('click', (e) => {
              const li = e.target.closest('li[data-id]');
              if (!li) return;
              const item = items.find((i) => i.id === li.dataset.id);
              if (!item) return;
              hiddenInput.value = item.id;
              searchInput.value = item.name;
              resultsList.style.display = 'none';
            });

            toggleBtn.addEventListener('click', (e) => {
              e.preventDefault();
              const goingNew = row.dataset.mode !== 'new';
              row.dataset.mode = goingNew ? 'new' : 'existing';
              existingFields.style.display = goingNew ? 'none' : 'block';
              newFields.style.display = goingNew ? 'block' : 'none';
              toggleBtn.textContent = goingNew ? 'Search existing items instead' : "Can't find it? Add as a new item";
              if (goingNew) hiddenInput.value = '';
            });

            removeBtn.addEventListener('click', () => {
              row.remove();
              rowCount--;
              updateRowControls();
            });
          }

          function addRow() {
            if (rowCount >= MAX_ROWS) return;
            rowCount++;
            const row = document.createElement('div');
            row.className = 'item-row';
            row.dataset.mode = 'existing';
            row.innerHTML = \`
              <label>Item</label>
              <div class="item-picker existing-item-fields">
                <input type="text" class="item-search" autocomplete="off" placeholder="Search items…" />
                <input type="hidden" class="item-id-input" name="itemId" />
                <ul class="item-results"></ul>
              </div>
              <div class="new-item-fields" style="display:none;">
                <label>New item name</label>
                <input type="text" class="new-item-name" name="newItemName" />
                <label>Price ($)</label>
                <input type="number" class="new-item-price" name="newItemPrice" step="0.01" min="0" placeholder="e.g. 7.00" />
                <input type="hidden" class="new-item-code" name="newItemCode" />
              </div>
              <p class="subtitle" style="margin: 6px 0 0;">
                <a href="#" class="toggle-mode-btn">Can't find it? Add as a new item</a>
              </p>
              <label>Drinks to add</label>
              <input type="number" class="drinks-input" name="drinksToAdd" step="1" min="1" />
              <button type="button" class="remove-row-btn danger">Remove item</button>
            \`;
            rowsContainer.appendChild(row);
            wireRow(row);
            updateRowControls();
          }

          function updateRowControls() {
            addRowBtn.style.display = rowCount >= MAX_ROWS ? 'none' : 'block';
          }

          document.querySelectorAll('.item-row').forEach(wireRow);
          updateRowControls();
          addRowBtn.addEventListener('click', addRow);

          document.addEventListener('click', (e) => {
            if (!e.target.closest('.item-picker')) {
              document.querySelectorAll('.item-results').forEach((el) => (el.style.display = 'none'));
            }
          });

          function rowIsFilled(r) {
            const drinks = r.querySelector('.drinks-input').value;
            if (!drinks) return false;
            if (r.dataset.mode === 'new') {
              return r.querySelector('.new-item-name').value && r.querySelector('.new-item-price').value;
            }
            return !!r.querySelector('.item-id-input').value;
          }

          document.getElementById('inventoryForm').addEventListener('submit', (e) => {
            const rows = Array.from(document.querySelectorAll('.item-row'));
            const filled = rows.filter(rowIsFilled);
            if (filled.length === 0) {
              e.preventDefault();
              alert('Add at least one item with a quantity.');
              return;
            }
            if (filled.length !== rows.length) {
              e.preventDefault();
              alert('Finish or remove any row that\\'s missing an item (or new item name + price) and a quantity.');
            }
          });
        </script>
      </body>
      </html>
    `);
  } catch (err) {
    // Logged so a failed receipt shows up in Render's logs, not just on screen.
    const detail = err.response ? ` (HTTP ${err.response.status}: ${JSON.stringify(err.response.data).slice(0, 300)})` : '';
    console.error(`Receipt import failed for ${req.actor && req.actor.name}: ${err.message}${detail}`);
    res.status(500).send(`
      <!DOCTYPE html>
      <html><head><meta name="viewport" content="width=device-width, initial-scale=1" /><link rel="stylesheet" href="/style.css" /></head>
      <body><div class="card"><div class="error-banner">
        Couldn't read that receipt: ${escapeHtml(err.message)}
      </div>
      <p><a href="/inventory/new">Try again</a></p></div></body></html>
    `);
  }
});

// --- POST /inventory/confirm — write the reviewed quantities to Clover ---
app.post('/inventory/confirm', requireManagerPermission('inventory'), async (req, res) => {
  // Every row submits all five fields (empty string for whichever mode isn't
  // active), so these stay positionally aligned row-for-row.
  const itemIds = [].concat(req.body.itemId || []);
  const newItemNames = [].concat(req.body.newItemName || []);
  const newItemPrices = [].concat(req.body.newItemPrice || []);
  const newItemCodes = [].concat(req.body.newItemCode || []);
  const drinksToAdd = [].concat(req.body.drinksToAdd || []).map((n) => parseInt(n, 10));
  const originalIndexes = [].concat(req.body.originalIndex || []);
  const originalCounts = [].concat(req.body.originalCount || []).map((n) => parseFloat(n));
  // Checkboxes only submit a value when checked, so this is just the set of
  // originalIndex values for rows where "remember this ratio" was ticked —
  // not positionally aligned with the arrays above, matched via originalIndexes instead.
  const rememberedIndexes = new Set([].concat(req.body.rememberRatio || []));

  const receiptToken = typeof req.body.receiptToken === 'string' ? req.body.receiptToken : '';

  const rowCount = drinksToAdd.length;
  if (rowCount === 0) {
    return res.status(400).send('At least one item is required.');
  }
  if (drinksToAdd.some((n) => !Number.isFinite(n) || n <= 0)) {
    return res.status(400).send('Quantity must be a positive whole number for every item.');
  }
  const newItemPriceCents = newItemPrices.map(dollarsToCents);
  for (let i = 0; i < rowCount; i++) {
    if (!itemIds[i] && !(newItemNames[i] && Number.isFinite(newItemPriceCents[i]) && newItemPriceCents[i] >= 0)) {
      return res.status(400).send(`Every row needs either an existing item, or a new item name + valid price.`);
    }
  }

  // Each row is its own Clover round-trip (or two, for a brand-new item),
  // fired sequentially with no gap between them — on a receipt with several
  // lines this can trip Clover's rate limit. Catch failures per row instead
  // of letting one bad row throw away every row that already succeeded.
  const succeeded = [];
  const failed = [];
  const submittedRows = [];
  for (let i = 0; i < rowCount; i++) {
    submittedRows.push({
      originalIndex: originalIndexes[i],
      drinks: drinksToAdd[i],
      name: newItemNames[i] || itemIds[i],
    });
    try {
      let item;
      if (itemIds[i]) {
        item = await clover.getItem(itemIds[i]);
      } else {
        item = await clover.createItem(newItemNames[i], newItemPriceCents[i], newItemCodes[i]);
      }
      const newQuantity = await clover.addToItemStock(item.id, drinksToAdd[i]);
      submittedRows[i].name = item.name;
      const newTag = itemIds[i] ? '' : ' (new item)';
      succeeded.push(`${item.name}${newTag}: +${drinksToAdd[i]} (now ${newQuantity})`);

      if (rememberedIndexes.has(originalIndexes[i]) && Number.isFinite(originalCounts[i]) && originalCounts[i] > 0) {
        db.setDrinksPerUnitOverride(item.id, drinksToAdd[i] / originalCounts[i]);
      }
    } catch (err) {
      const label = itemIds[i] ? itemIds[i] : newItemNames[i];
      failed.push(`${label}: ${err.message}`);
    }
  }

  // Safeguard: tell the owners if anything differs from what the invoice
  // said. Owners editing their own upload don't need the text. Never lets a
  // notification problem get in the way of the inventory update itself.
  try {
    const baseline = receiptToken ? db.getReceiptBaseline(receiptToken) : null;
    if (receiptToken) db.removeReceiptBaseline(receiptToken);
    const actorIsOwner = !!(req.actor && req.actor.isOwner);
    if (!actorIsOwner) {
      const changes = baseline ? findInvoiceChanges(baseline, submittedRows) : null;
      if (changes === null || changes.length > 0) {
        const alert = formatInvoiceAlert(req.actor && req.actor.name, changes);
        console.warn(`[inventory] ${alert.replace(/\n/g, ' | ')}`);
        await sms.notifyOwners(alert);
      }
    }
  } catch (err) {
    console.error('Invoice check failed:', err.message);
  }

  const summaryHtml = [
    ...succeeded.map((line) => `✅ ${line}`),
    ...failed.map((line) => `❌ ${line}`),
  ].join('<br>');

  res.status(failed.length > 0 ? 207 : 200).send(`
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>Inventory Updated</title>
      <link rel="stylesheet" href="/style.css" />
    </head>
    <body>
      <div class="card confirmation">
        <div class="big">${failed.length > 0 ? '⚠️' : '✅'}</div>
        <p>${summaryHtml}</p>
        ${failed.length > 0 ? `<p class="subtitle">${failed.length} item${failed.length > 1 ? 's' : ''} failed — the ones marked ✅ above were still added. Retry the failed ones separately.</p>` : ''}
        <p><a href="/inventory/new">Back to Inventory</a></p>
      </div>
    </body>
    </html>
  `);
});

// --- GET /admin/login — each owner signs in with their own phone + passcode ---
app.get('/admin/login', (req, res) => {
  res.send(`
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>Owner sign in</title>
      <link rel="stylesheet" href="/style.css" />
    </head>
    <body>
      <div class="card">
        <h1>Owner sign in</h1>
        <p class="subtitle">Manage bartenders and owners.</p>
        ${req.query.error ? `<div class="error-banner">${escapeHtml(req.query.error)}</div>` : ''}
        <form method="POST" action="/admin/login">
          <label for="phone">Phone number</label>
          <input type="tel" id="phone" name="phone" placeholder="9105551234" required autofocus />

          <label for="passcode">Passcode</label>
          <input type="password" id="passcode" name="passcode" inputmode="numeric" required />

          <button type="submit">Sign in</button>
        </form>
        <p class="subtitle" style="margin-top: 18px;">
          <a href="/admin/master-login">Sign in with the master passcode instead</a>
        </p>
      </div>
    </body>
    </html>
  `);
});

app.post('/admin/login', loginLimiter, (req, res) => {
  const { phone, passcode } = req.body;
  const owner = phone && db.findOwnerByPhone(phone.trim());

  if (!owner || !passcode || !auth.verifyPasscode(passcode, owner.passcodeHash)) {
    return res.redirect('/admin/login?error=' + encodeURIComponent('Phone number or passcode not recognized.'));
  }

  const token = auth.newToken();
  db.addOwnerSession({ token, ownerId: owner.id, createdAt: Date.now() });
  auth.setCookie(res, auth.ADMIN_COOKIE, token, auth.SESSION_TTL_MS);
  res.redirect(POS_ENABLED ? '/inventory/new?login=1' : LEDGER_ENABLED ? '/stock?login=1' : '/admin/bartenders?login=1');
});

// --- Master passcode — bootstraps the first owner account, and works as a
// recovery path if every owner gets locked out. Not meant for everyday use. ---
app.get('/admin/master-login', (req, res) => {
  res.send(`
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>Master sign in</title>
      <link rel="stylesheet" href="/style.css" />
    </head>
    <body>
      <div class="card">
        <h1>Master sign in</h1>
        <p class="subtitle">For initial setup or if every owner is locked out.</p>
        ${req.query.error ? `<div class="error-banner">${escapeHtml(req.query.error)}</div>` : ''}
        <form method="POST" action="/admin/master-login">
          <label for="passcode">Master passcode</label>
          <input type="password" id="passcode" name="passcode" required autofocus />

          <button type="submit">Sign in</button>
        </form>
      </div>
    </body>
    </html>
  `);
});

app.post('/admin/master-login', masterLoginLimiter, (req, res) => {
  if (!process.env.OWNER_PASSCODE || req.body.passcode !== process.env.OWNER_PASSCODE) {
    return res.redirect('/admin/master-login?error=' + encodeURIComponent('Incorrect passcode.'));
  }
  const token = auth.newToken();
  db.addOwnerSession({ token, ownerId: 'master', createdAt: Date.now() });
  auth.setCookie(res, auth.ADMIN_COOKIE, token, auth.SESSION_TTL_MS);
  res.redirect('/admin/owners?login=1');
});

app.get('/admin/logout', (req, res) => {
  const cookies = auth.parseCookies(req);
  const token = cookies[auth.ADMIN_COOKIE];
  if (token) db.removeOwnerSession(token);
  auth.clearCookie(res, auth.ADMIN_COOKIE);
  res.redirect('/admin/login');
});

// --- GET /admin/owners — list + add owners (owner only) ---
app.get('/admin/owners', requireOwnerAuth, (req, res) => {
  const rows = db.getOwners()
    .map(
      (o) => `
        <li class="bartender-row">
          <div>
            <strong>${o.name}</strong>
            <div class="subtitle">${o.phone}</div>
          </div>
          <form method="POST" action="/admin/owners/${o.id}/delete">
            <button type="submit" class="danger">Remove</button>
          </form>
        </li>`
    )
    .join('');

  res.send(`
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>Owners</title>
      <link rel="stylesheet" href="/style.css" />
    </head>
    <body>
      <div class="card">
        <h1>Owners</h1>
        <p class="subtitle">${ownerSubtitleHtml(req.owner.name, 'owners')}</p>
        ${ownerNavHtml()}
        ${req.query.error ? `<div class="error-banner">${escapeHtml(req.query.error)}</div>` : ''}

        <ul class="bartender-list">${rows || '<li class="subtitle">No owners added yet.</li>'}</ul>

        <h1 style="margin-top: 32px;">Add an owner</h1>
        <form method="POST" action="/admin/owners">
          <label for="name">Name</label>
          <input type="text" id="name" name="name" required />

          <label for="phone">Phone number</label>
          <input type="tel" id="phone" name="phone" placeholder="9105551234" required />

          <label for="passcode">Passcode</label>
          <input type="password" id="passcode" name="passcode" inputmode="numeric" required />

          <button type="submit">Add owner</button>
        </form>
      </div>
    </body>
    </html>
  `);
});

app.post('/admin/owners', requireOwnerAuth, (req, res) => {
  const { name, phone, passcode } = req.body;

  if (!name || !name.trim() || !phone || !phone.trim() || !passcode) {
    return res.redirect('/admin/owners?error=' + encodeURIComponent('Name, phone, and passcode are all required.'));
  }

  const normalizedPhone = db.normalizePhone(phone);
  if (normalizedPhone.length !== 10) {
    return res.redirect('/admin/owners?error=' + encodeURIComponent('Enter a valid 10-digit phone number.'));
  }

  if (db.findOwnerByPhone(normalizedPhone)) {
    return res.redirect('/admin/owners?error=' + encodeURIComponent('That phone number is already registered.'));
  }

  db.addOwner({
    id: shortId(),
    name: name.trim(),
    phone: normalizedPhone,
    passcodeHash: auth.hashPasscode(passcode),
    createdAt: Date.now(),
  });

  res.redirect('/admin/owners');
});

app.post('/admin/owners/:id/delete', requireOwnerAuth, (req, res) => {
  db.removeOwner(req.params.id);
  res.redirect('/admin/owners');
});

// Labels for each grantable manager permission, in the order they should
// appear as checkboxes on the Bartenders admin page and as menu links on a
// manager's own /menu.
const MANAGER_PERMISSION_LABELS = {
  inventory: 'Inventory',
  bartenders: 'Add/Delete Bartenders',
  schedule: 'Modify Schedule',
  audit: 'Stock Counts & Audits',
};

// disabled is set on initial render for a non-manager row/the add-bartender
// form, so the hidden checkboxes underneath the collapsed "Manager" toggle
// can't accidentally submit a stale checked value — the toggleManagerPermissionsHtml
// script below flips `disabled` back off client-side the moment the toggle
// is checked.
function managerPermissionCheckboxesHtml(permissions, disabled) {
  return db.MANAGER_PERMISSION_KEYS.filter(permissionAvailable).map(
    (key) => `
      <label class="permission-checkbox">
        <input type="checkbox" name="${key}" value="1" ${permissions[key] ? 'checked' : ''} ${disabled ? 'disabled' : ''} />
        ${MANAGER_PERMISSION_LABELS[key]}
      </label>`
  ).join('');
}

// A single "Manager" checkbox that expands into the three permission
// checkboxes when clicked, collapsing back down on a second click — rather
// than always showing all three inline (cluttered) or a plain checkbox+label
// (the owner wanted it to read as a tab, matching the app's yellow-button
// look elsewhere). Collapsing hides AND disables the three checkboxes, so
// hitting Save with the tab collapsed submits no permissions at all — the
// same "not a manager" result the old plain checkbox gave when unchecked.
function managerToggleButtonHtml(isManager) {
  return `<button type="button" class="manager-tab-btn" data-expanded="${isManager ? 'true' : 'false'}">Manager</button>`;
}

// Wires every "Manager" tab on the page to show/hide (and enable/disable) its
// own group of permission checkboxes on click — the checkboxes live in a
// sibling element (a separate <form> for a bartender row, sharing an <li>
// with the Manager/Remove buttons; the same <form> for the "Add a bartender"
// form), hence searching up to the nearest li or form rather than assuming
// they're both inside one shared container.
const MANAGER_TOGGLE_SCRIPT = `
  <script>
    document.querySelectorAll('.manager-tab-btn').forEach((btn) => {
      const permsDiv = btn.closest('li, form').querySelector('.manager-permissions');
      btn.addEventListener('click', () => {
        const expanded = btn.dataset.expanded !== 'true';
        btn.dataset.expanded = expanded ? 'true' : 'false';
        permsDiv.style.display = expanded ? 'flex' : 'none';
        permsDiv.querySelectorAll('input[type=checkbox]').forEach((cb) => { cb.disabled = !expanded; });
      });
    });
  </script>`;

// --- GET /admin/bartenders — list + add bartenders (owner, or a manager
// granted the "bartenders" permission) ---
app.get('/admin/bartenders', requireManagerPermission('bartenders'), (req, res) => {
  const rows = db.getBartenders()
    .map((b) => {
      const permissions = db.bartenderManagerPermissions(b);
      const grantedLabels = db.MANAGER_PERMISSION_KEYS.filter((key) => permissions[key] && permissionAvailable(key)).map((key) => MANAGER_PERMISSION_LABELS[key]);
      const isManager = grantedLabels.length > 0;
      return `
        <li class="bartender-row">
          <div>
            <strong>${b.name}</strong>${b.fillIn ? ' <span class="subtitle">(Fill-in: social posts only)</span>' : ''}${isManager ? ` <span class="subtitle">(Manager: ${grantedLabels.join(', ')})</span>` : ''}
            <div class="subtitle">${b.phone}</div>
            <details class="rename-bartender">
              <summary class="subtitle" style="cursor: pointer; margin: 4px 0 0;">Edit name</summary>
              <form method="POST" action="/admin/bartenders/${b.id}/name" style="display: flex; gap: 8px; margin-top: 6px;">
                <input type="text" name="name" value="${escapeHtml(b.name)}" required style="margin: 0;" />
                <button type="submit" class="secondary-btn" style="width: auto; margin: 0;">Save</button>
              </form>
            </details>
            <details class="change-passcode">
              <summary class="subtitle" style="cursor: pointer; margin: 4px 0 0;">Change passcode</summary>
              <form method="POST" action="/admin/bartenders/${b.id}/passcode" style="display: flex; gap: 8px; margin-top: 6px;">
                <input type="text" name="passcode" inputmode="numeric" autocomplete="off" placeholder="New passcode" required style="margin: 0;" />
                <button type="submit" class="secondary-btn" style="width: auto; margin: 0;">Save</button>
              </form>
            </details>
          </div>
          <div class="manager-row-actions">
            <form method="POST" action="/admin/bartenders/${b.id}/fill-in">
              <input type="hidden" name="fillIn" value="${b.fillIn ? '' : '1'}" />
              <button type="submit" class="secondary-btn">${b.fillIn ? 'Move to regular' : 'Make fill-in'}</button>
            </form>
            ${managerToggleButtonHtml(isManager)}
            <form method="POST" action="/admin/bartenders/${b.id}/delete">
              <button type="submit" class="danger">Remove</button>
            </form>
          </div>
          <form method="POST" action="/admin/bartenders/${b.id}/permissions" class="manager-form">
            <div class="permissions-form manager-permissions" style="${isManager ? '' : 'display:none;'}">
              ${managerPermissionCheckboxesHtml(permissions, !isManager)}
            </div>
            <button type="submit" class="secondary-btn">Save</button>
          </form>
        </li>`;
    })
    .join('');

  res.send(`
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>Bartenders</title>
      <link rel="stylesheet" href="/style.css" />
    </head>
    <body>
      <div class="card">
        <h1>Bartenders</h1>
        <p class="subtitle">${actorSubtitleHtml(req.actor, 'bartenders')}</p>
        ${actorNavHtml(req.actor)}
        ${req.query.error ? `<div class="error-banner">${escapeHtml(req.query.error)}</div>` : ''}
        ${req.query.passcode ? `<div class="subtitle" style="color: var(--accent);">New passcode saved for ${escapeHtml(req.query.passcode)}. They'll need it next time they sign in.</div>` : ''}
        ${req.query.fixed ? `<div class="subtitle" style="color: var(--accent);">Fixed ${escapeHtml(req.query.fixed)} phone number(s) — passcodes untouched.</div>` : ''}

        <ul class="bartender-list">${rows || '<li class="subtitle">No bartenders added yet.</li>'}</ul>

        <form method="POST" action="/admin/bartenders/normalize-phones">
          <button type="submit" class="secondary-btn">Fix phone number formatting</button>
        </form>

        <h1 style="margin-top: 32px;">Add a bartender</h1>
        <form method="POST" action="/admin/bartenders">
          <label for="name">Name</label>
          <input type="text" id="name" name="name" required />

          <label for="phone">Phone number</label>
          <input type="tel" id="phone" name="phone" placeholder="9105551234" required />

          <label for="passcode">Passcode</label>
          <input type="password" id="passcode" name="passcode" inputmode="numeric" required />

          <label class="permission-checkbox">
            <input type="checkbox" name="fillIn" value="1" />
            Fill-in only — not on the weekly schedule; texted when a shift goes unclaimed for ${COVERAGE_ESCALATE_AFTER_HOURS} hours; social posts only
          </label>

          ${managerToggleButtonHtml(false)}
          <div class="permissions-form manager-permissions" style="display:none;">
            ${managerPermissionCheckboxesHtml({}, true)}
          </div>

          <button type="submit">Add bartender</button>
        </form>
      </div>
      ${MANAGER_TOGGLE_SCRIPT}
    </body>
    </html>
  `);
});

// --- POST /admin/bartenders/normalize-phones — fixes a stray leading "+1"
// on any bartender's stored phone (breaks outbound texts) without touching
// their passcode or requiring them to be removed and re-added. ---
app.post('/admin/bartenders/normalize-phones', requireManagerPermission('bartenders'), (req, res) => {
  const fixed = db.normalizeAllBartenderPhones();
  res.redirect('/admin/bartenders?fixed=' + fixed);
});

app.post('/admin/bartenders', requireManagerPermission('bartenders'), (req, res) => {
  const { name, phone, passcode } = req.body;

  if (!name || !name.trim() || !phone || !phone.trim() || !passcode) {
    return res.redirect('/admin/bartenders?error=' + encodeURIComponent('Name, phone, and passcode are all required.'));
  }

  const normalizedPhone = db.normalizePhone(phone);
  if (normalizedPhone.length !== 10) {
    return res.redirect('/admin/bartenders?error=' + encodeURIComponent('Enter a valid 10-digit phone number.'));
  }

  if (db.findBartenderByPhone(normalizedPhone)) {
    return res.redirect('/admin/bartenders?error=' + encodeURIComponent('That phone number is already registered.'));
  }

  db.addBartender({
    id: shortId(),
    name: name.trim(),
    phone: normalizedPhone,
    passcodeHash: auth.hashPasscode(passcode),
    createdAt: Date.now(),
    managerPermissions: {
      inventory: !!req.body.inventory,
      bartenders: !!req.body.bartenders,
      schedule: !!req.body.schedule,
      audit: !!req.body.audit,
    },
    fillIn: !!req.body.fillIn,
    // Owner reads the current script live when adding them, so no /consent gate needed.
    smsConsentVersion: SMS_CONSENT_VERSION,
    consentAcceptedAt: Date.now(),
  });

  res.redirect('/admin/bartenders');
});

app.post('/admin/bartenders/:id/permissions', requireManagerPermission('bartenders'), (req, res) => {
  db.setBartenderManagerPermissions(req.params.id, {
    inventory: !!req.body.inventory,
    bartenders: !!req.body.bartenders,
    schedule: !!req.body.schedule,
    audit: !!req.body.audit,
  });
  res.redirect('/admin/bartenders');
});

app.post('/admin/bartenders/:id/fill-in', requireManagerPermission('bartenders'), (req, res) => {
  db.setBartenderFillIn(req.params.id, !!req.body.fillIn);
  res.redirect('/admin/bartenders');
});

// --- POST /admin/bartenders/:id/name — fix a misspelled name in place ---
app.post('/admin/bartenders/:id/name', requireManagerPermission('bartenders'), (req, res) => {
  const name = (req.body.name || '').trim();
  if (!name) {
    return res.redirect('/admin/bartenders?error=' + encodeURIComponent('Name can’t be empty.'));
  }
  db.setBartenderName(req.params.id, name);
  res.redirect('/admin/bartenders');
});

// --- POST /admin/bartenders/:id/passcode — set a new passcode ---
app.post('/admin/bartenders/:id/passcode', requireManagerPermission('bartenders'), (req, res) => {
  const passcode = (req.body.passcode || '').trim();
  if (!passcode) {
    return res.redirect('/admin/bartenders?error=' + encodeURIComponent('Passcode can’t be empty.'));
  }
  const bartender = db.setBartenderPasscode(req.params.id, auth.hashPasscode(passcode));
  if (!bartender) {
    return res.redirect('/admin/bartenders?error=' + encodeURIComponent('Bartender not found.'));
  }
  res.redirect('/admin/bartenders?passcode=' + encodeURIComponent(bartender.name));
});

app.post('/admin/bartenders/:id/delete', requireManagerPermission('bartenders'), (req, res) => {
  db.removeBartender(req.params.id);
  res.redirect('/admin/bartenders');
});

// A venue can add times to the labels with SHIFT_LABEL_OVERRIDES, a JSON
// object, e.g. {"day":"Day 1-7pm","night":"Night 7pm-2am"}.
let shiftLabelOverrides = {};
try { shiftLabelOverrides = JSON.parse(process.env.SHIFT_LABEL_OVERRIDES || '{}'); } catch (err) { /* ignore bad JSON */ }
const SHIFT_LABELS = { day: 'Day', night: 'Night', allDay: 'All day', lateNight: 'Late night', both: 'Day + Night', ...shiftLabelOverrides };

// A coverage request's shiftType is normally a real schedule slot type
// ('day'/'night'/'allDay'), but 'both' is a request-only value meaning "the
// day and night shifts together, as one give-away" for a bartender who is
// scheduled for both individually. This returns which slot(s) it actually
// covers, so two requests that overlap (e.g. a lone 'day' request and a
// 'both' request) can be treated as conflicting. 'allDay' is treated the
// same as 'both' here — it's one continuous shift spanning both halves of
// the day, so a bartender holding it can give up just the day portion, just
// the night portion, or the whole thing, exactly like someone individually
// scheduled for both 'day' and 'night'.
function slotsCoveredBy(shiftType) {
  return (shiftType === 'both' || shiftType === 'allDay') ? ['day', 'night'] : [shiftType];
}

// Every virtual "half-day" slot a bartender actually covers on a given day,
// expanding any 'allDay' assignment into its day+night halves so a partial
// give-up request against it can be recognized as their own shift.
function coveredSlots(realShiftTypes) {
  const set = new Set();
  for (const t of realShiftTypes) for (const slot of slotsCoveredBy(t)) set.add(slot);
  return set;
}
const DAY_LABELS = {
  monday: 'Monday', tuesday: 'Tuesday', wednesday: 'Wednesday', thursday: 'Thursday',
  friday: 'Friday', saturday: 'Saturday', sunday: 'Sunday',
};

// Optional every-other-week rotation. ROTATION_ANCHOR is the Monday (yyyy-mm-dd)
// of a "Week A"; the following week is "Week B", and so on. Unset = every
// shift repeats weekly, exactly as before.
const ROTATION_ANCHOR = /^\d{4}-\d{2}-\d{2}$/.test(process.env.ROTATION_ANCHOR || '') ? process.env.ROTATION_ANCHOR : null;

function mondayOf(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() - ((date.getDay() + 6) % 7));
}
function isWeekB(date) {
  if (!ROTATION_ANCHOR) return false;
  const weeks = Math.round((mondayOf(date) - mondayOf(parseDateKey(ROTATION_ANCHOR))) / (7 * 24 * 3600 * 1000));
  return Math.abs(weeks) % 2 === 1;
}

// Which shifts actually alternate Week A / Week B. Each entry is a weekday
// (every shift that day) or weekday:shiftType (just that one shift), e.g.
// "friday,saturday,sunday:day". Unset = everything can alternate (the
// original behavior). Anything else always uses the Week A person, and the
// schedule page hides its Week B dropdown.
const ROTATION_DAYS = (process.env.ROTATION_DAYS || '')
  .split(',')
  .map((entry) => {
    const [day, shiftType] = entry.trim().split(':').map((s) => s.trim());
    return { day: (day || '').toLowerCase(), shiftType: shiftType || null };
  })
  .filter((r) => db.DAYS.includes(r.day));
function shiftRotates(day, shiftType) {
  if (!ROTATION_ANCHOR) return false;
  if (swapPairFor(day, shiftType)) return false; // swap pairs alternate on their own

  if (ROTATION_DAYS.length === 0) return true;
  return ROTATION_DAYS.some((r) => r.day === day && (!r.shiftType || r.shiftType === shiftType));
}
function rotationSummary() {
  return ROTATION_DAYS
    .map((r) => DAY_LABELS[r.day] + (r.shiftType ? ` ${SHIFT_LABELS[r.shiftType] || r.shiftType}` : ''))
    .join(', ');
}

// Shifts that only run on some days, e.g. {"lateNight":["friday","saturday"]}.
// A shift type not listed runs every day. Days a shift doesn't run get no
// dropdown on the schedule page and never count as anyone's shift.
let shiftDayLimits = {};
try { shiftDayLimits = JSON.parse(process.env.SHIFT_DAYS || '{}'); } catch (err) { /* ignore bad JSON */ }
function shiftRunsOn(shiftType, day) {
  const days = shiftDayLimits[shiftType];
  return !Array.isArray(days) || days.map((d) => String(d).trim().toLowerCase()).includes(day);
}
function shiftTypesFor(day) {
  return db.SHIFT_TYPES.filter((t) => shiftRunsOn(t, day));
}

// Two people who trade a pair of shifts every other week, e.g.
// "friday:night/lateNight,saturday:night/lateNight". The person set on the
// first shift is "Person A" and works it in Week A; the person on the second
// is "Person B". In Week B they swap. Needs ROTATION_ANCHOR for the weeks.
const SWAP_PAIRS = (process.env.SWAP_PAIRS || '')
  .split(',')
  .map((entry) => {
    const [day, pair] = entry.trim().split(':');
    const [first, second] = (pair || '').split('/').map((s) => s.trim());
    return { day: (day || '').trim().toLowerCase(), first, second };
  })
  .filter((p) => db.DAYS.includes(p.day) && p.first && p.second && p.first !== p.second);
function swapPairFor(day, shiftType) {
  return SWAP_PAIRS.find((p) => p.day === day && (p.first === shiftType || p.second === shiftType)) || null;
}

function loadRoster() {
  return { schedule: db.getSchedule(), alt: db.getScheduleAlt() };
}

// Who the recurring roster has on a slot on a specific date, before any
// one-off coverage swap is layered on top.
function regularBartenderId(roster, day, shiftType, date) {
  if (!shiftRunsOn(shiftType, day)) return null;
  const pair = ROTATION_ANCHOR && swapPairFor(day, shiftType);
  if (pair) {
    const partner = pair.first === shiftType ? pair.second : pair.first;
    return (roster.schedule[day] || {})[isWeekB(date) ? partner : shiftType] || null;
  }
  const weekA = (roster.schedule[day] || {})[shiftType] || null;
  if (!shiftRotates(day, shiftType) || !isWeekB(date)) return weekA;
  const weekB = (roster.alt[day] || {})[shiftType];
  if (!weekB) return weekA;
  return weekB === 'none' ? null : weekB;
}

function swapLabel(day, shiftType) {
  const pair = ROTATION_ANCHOR && swapPairFor(day, shiftType);
  if (!pair) return null;
  const isFirst = pair.first === shiftType;
  const [weekA, weekB] = isFirst ? [pair.first, pair.second] : [pair.second, pair.first];
  return `${isFirst ? 'Person A' : 'Person B'}: ${SHIFT_LABELS[weekA]} in Week A, ${SHIFT_LABELS[weekB]} in Week B`;
}

// --- GET /admin/schedule — owner sets the recurring weekly roster ---
app.get('/admin/schedule', requireManagerPermission('schedule'), (req, res) => {
  const schedule = db.getSchedule();
  const bartenders = db.getBartenders();

  const optionsHtml = (selectedId) =>
    `<option value="">— unassigned —</option>` +
    bartenders.filter((b) => !b.fillIn || b.id === selectedId).map((b) => `<option value="${b.id}"${b.id === selectedId ? ' selected' : ''}>${b.name}</option>`).join('');

  const alt = db.getScheduleAlt();
  const altOptionsHtml = (selectedId) =>
    `<option value=""${!selectedId ? ' selected' : ''}>Same as Week A</option>` +
    `<option value="none"${selectedId === 'none' ? ' selected' : ''}>— nobody works this week —</option>` +
    bartenders.filter((b) => !b.fillIn || b.id === selectedId).map((b) => `<option value="${b.id}"${b.id === selectedId ? ' selected' : ''}>${b.name}</option>`).join('');

  const rowsHtml = db.DAYS.map((day) => `
    <div class="schedule-day">
      <h2>${DAY_LABELS[day]}</h2>
      ${shiftTypesFor(day).map((shiftType) => `
        <label for="${day}-${shiftType}">${swapLabel(day, shiftType) || `${SHIFT_LABELS[shiftType]}${shiftRotates(day, shiftType) ? ' — Week A' : ''}`}</label>
        <select id="${day}-${shiftType}" name="${day}-${shiftType}">
          ${optionsHtml(schedule[day][shiftType])}
        </select>
        ${shiftRotates(day, shiftType) ? `
        <label for="${day}-${shiftType}-b">${SHIFT_LABELS[shiftType]} — Week B</label>
        <select id="${day}-${shiftType}-b" name="${day}-${shiftType}-b">
          ${altOptionsHtml((alt[day] || {})[shiftType])}
        </select>` : ''}
      `).join('')}
    </div>
  `).join('');

  res.send(`
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>Weekly Schedule</title>
      <link rel="stylesheet" href="/style.css" />
    </head>
    <body>
      <div class="card">
        <h1>Weekly Schedule</h1>
        <p class="subtitle">${actorSubtitleHtml(req.actor, 'schedule')}</p>
        ${actorNavHtml(req.actor)}
        <p class="subtitle">This repeats every week. Bartenders see only their own shifts and can request coverage from here.</p>
        ${ROTATION_ANCHOR ? `<p class="subtitle">Week A is the week starting ${formatDateLong(parseDateKey(ROTATION_ANCHOR))}; Week B is the week after, and they alternate${ROTATION_DAYS.length ? ` for ${rotationSummary()} only` : ''}. Only set a Week B person for a shift that changes every other week.${SWAP_PAIRS.length ? ` On ${[...new Set(SWAP_PAIRS.map((p) => DAY_LABELS[p.day]))].join(' and ')}, Person A and Person B swap shifts each week.` : ''}</p>` : ''}
        ${req.query.saved ? `<div class="subtitle" style="color: var(--accent);">Schedule saved.</div>` : ''}

        <form method="POST" action="/admin/schedule">
          ${rowsHtml}
          <button type="submit">Save schedule</button>
        </form>
      </div>
    </body>
    </html>
  `);
});

// --- POST /admin/schedule — save the whole grid at once ---
app.post('/admin/schedule', requireManagerPermission('schedule'), (req, res) => {
  for (const day of db.DAYS) {
    for (const shiftType of db.SHIFT_TYPES) {
      // A shift that doesn't run this day is cleared, not left with an old name.
      const bartenderId = shiftRunsOn(shiftType, day) ? (req.body[`${day}-${shiftType}`] || null) : null;
      db.setScheduleSlot(day, shiftType, bartenderId);
      // Days that don't rotate get their Week B cleared, so a leftover entry
      // can't resurface if ROTATION_DAYS is widened later.
      if (ROTATION_ANCHOR) db.setScheduleAltSlot(day, shiftType, shiftRotates(day, shiftType) ? (req.body[`${day}-${shiftType}-b`] || '') : '');
    }
  }
  res.redirect('/admin/schedule?saved=1');
});

// --- GET /admin/coverage — owner view of shift-coverage requests, with a
// way to cancel one that's stuck (e.g. a reply landed on the wrong webhook
// and never advanced) instead of it sitting there blocking a fresh attempt.
app.get('/admin/coverage', requireOwnerAuth, (req, res) => {
  const requests = db.getCoverageRequests();
  const rowsHtml = requests.length
    ? requests.map((r) => `
        <li class="bartender-row">
          <div>
            <strong>${r.emergency ? 'EMERGENCY · ' : ''}${escapeHtml(r.dateLabel)} (${escapeHtml(SHIFT_LABELS[r.shiftType] || r.shiftType)}) · code ${escapeHtml(r.id)}</strong>
            <div class="subtitle">
              ${escapeHtml(r.bartenderName)} gave it up · status: ${escapeHtml(r.status)}
              ${r.claimedByName ? ` · claimed by ${escapeHtml(r.claimedByName)}, waiting on approval` : ''}
            </div>
          </div>
          <form method="POST" action="/admin/coverage/${encodeURIComponent(r.id)}/cancel">
            <button type="submit" class="danger">Cancel</button>
          </form>
        </li>`).join('')
    : '<li class="subtitle">No open shift-coverage requests.</li>';

  res.send(`
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>Coverage Requests</title>
      <link rel="stylesheet" href="/style.css" />
    </head>
    <body>
      <div class="card">
        <h1>Coverage Requests</h1>
        <p class="subtitle">${ownerSubtitleHtml(req.owner.name, 'coverage')}</p>
        ${ownerNavHtml()}
        <p class="subtitle">Cancel a request if it gets stuck instead of waiting on it.</p>
        <ul class="bartender-list">${rowsHtml}</ul>
      </div>
    </body>
    </html>
  `);
});

// --- POST /admin/coverage/:id/cancel — remove a stuck/unwanted request ---
app.post('/admin/coverage/:id/cancel', requireOwnerAuth, (req, res) => {
  db.removeCoverageRequest(req.params.id);
  res.redirect('/admin/coverage');
});

// Returns the date of the next upcoming occurrence of dayName (today counts
// as "upcoming" if it hasn't fully passed — simplest correct behavior for a
// same-day request is to still treat today as the next occurrence).
function nextOccurrenceOf(dayName) {
  const targetIndex = db.DAYS.indexOf(dayName); // 0 = Monday
  const now = new Date();
  const todayIndex = (now.getDay() + 6) % 7; // convert Sunday=0 to Monday=0
  let daysAhead = (targetIndex - todayIndex + 7) % 7;
  const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() + daysAhead);
  return date;
}

// The recurring schedule is a fixed weekly pattern, so a bartender's Monday
// shift is really "every Monday" — this returns the next `count` real
// calendar dates that land on dayName, one week apart, so bartenders/owners
// can look (and give up a shift) further out than just the next occurrence.
const SHIFT_LOOKAHEAD_WEEKS = 52; // "on the calendar for the year"
function occurrencesOf(dayName, count) {
  const first = nextOccurrenceOf(dayName);
  const dates = [];
  for (let i = 0; i < count; i++) {
    dates.push(new Date(first.getFullYear(), first.getMonth(), first.getDate() + i * 7));
  }
  return dates;
}

function formatDateLong(date) {
  return date.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
}

// Local (not UTC) yyyy-mm-dd key, used as the <option> value in date
// dropdowns and stored on a coverage request to identify the exact
// occurrence being given up — distinct from `day`, which only names the
// recurring weekday.
function dateKeyOf(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}
function parseDateKey(key) {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(y, m - 1, d);
}

// Who is on each shift of one date: the recurring roster with any approved one-off swap on top.
// Returns { shiftType: { id, name, regular, covered } | null } for the shifts that run that day.
function resolveDaySlots(date, roster, overrides, nameById) {
  const day = db.DAYS[(date.getDay() + 6) % 7];
  const dateOverrides = overrides[dateKeyOf(date)] || {};
  const slots = {};
  for (const shiftType of shiftTypesFor(day)) {
    const regularId = regularBartenderId(roster, day, shiftType, date);
    const overrideId = dateOverrides[shiftType];
    if (shiftType === 'lateNight' && !shiftDayLimits.lateNight && !regularId && !overrideId) continue;
    const workingId = overrideId || regularId;
    const regular = regularId ? (nameById.get(regularId) || 'Unknown') : null;
    slots[shiftType] = workingId
      ? { id: workingId, name: nameById.get(workingId) || 'Unknown', regular, covered: !!overrideId && overrideId !== regularId }
      : null;
  }
  return slots;
}

// --- Shift history: a record of who worked each date, kept as it happens, so an owner can look
// back when something goes wrong (the recurring roster changes, so the past can't be rebuilt later).
// Today is re-saved every hour (so a swap approved during the day is picked up) and yesterday gets
// one last save just after midnight; older days are never touched again. Days before this feature
// existed are rebuilt once from the schedule as it stands and marked as such.
const HISTORY_START = /^\d{4}-\d{2}-\d{2}$/.test(process.env.HISTORY_START || '') ? process.env.HISTORY_START : '2026-12-03';
function snapshotShiftDay(date, opts = {}) {
  const nameById = new Map(db.getBartenders().map((b) => [b.id, b.name]));
  const slots = resolveDaySlots(date, loadRoster(), db.getScheduleOverrides(), nameById);
  return db.saveShiftDay(dateKeyOf(date), slots, opts);
}
function backfillShiftHistory() {
  const today = new Date();
  const todayMidnight = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  let added = 0;
  const start = parseDateKey(HISTORY_START);
  for (let d = start, n = 0; d < todayMidnight && n < 800; d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1), n++) {
    if (snapshotShiftDay(d, { reconstructed: true, onlyIfMissing: true })) added++;
  }
  return added;
}
function recordShiftHistory({ alsoYesterday = false } = {}) {
  const now = new Date();
  backfillShiftHistory();
  if (alsoYesterday) snapshotShiftDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1));
  snapshotShiftDay(new Date(now.getFullYear(), now.getMonth(), now.getDate()));
}
function startShiftHistory() {
  const cron = require('node-cron');
  const tz = process.env.APP_TIMEZONE || 'America/New_York';
  try { recordShiftHistory(); } catch (err) { console.error('[shift history] startup save failed:', err.message); }
  cron.schedule('5 * * * *', () => { try { recordShiftHistory(); } catch (err) { console.error('[shift history]', err.message); } }, { timezone: tz });
  cron.schedule('2 0 * * *', () => { try { recordShiftHistory({ alsoYesterday: true }); } catch (err) { console.error('[shift history]', err.message); } }, { timezone: tz });
  console.log(`Shift history is recorded hourly (history starts ${HISTORY_START}).`);
}

function calendarTabsHtml(current) {
  const tab = (key, href, label) => `<a href="${href}" class="menu-link${current === key ? ' current' : ''}" style="display:inline-block;margin-right:8px">${label}</a>`;
  return `<p>${tab('upcoming', '/admin/calendar', 'Upcoming')}${tab('past', '/admin/calendar/past', 'Previous shifts')}</p>`;
}

const esc = (v) => String(v == null ? '' : v).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// Past shifts, newest first, for a date range (default: the last 30 days).
function pastShiftsHtml(fromKey, toKey) {
  const history = db.getShiftHistory();
  const from = parseDateKey(fromKey);
  const to = parseDateKey(toKey);
  const days = [];
  for (let d = to, n = 0; d >= from && n < 400; d = new Date(d.getFullYear(), d.getMonth(), d.getDate() - 1), n++) days.push(d);
  const recorded = Object.keys(history).sort();
  const note = recorded.length
    ? `<p class="subtitle">Records start ${formatDateLong(parseDateKey(recorded[0]))}${history[recorded[0]].reconstructed ? ' (earliest days were filled in from the schedule as it stands today)' : ''}.</p>`
    : '';
  const body = days.map((date) => {
    const rec = history[dateKeyOf(date)];
    if (!rec) return `<div class="schedule-day"><h2>${esc(formatDateLong(date))}</h2><p class="subtitle">No record for this day.</p></div>`;
    const rows = Object.entries(rec.slots).map(([shiftType, slot]) => {
      const label = esc(SHIFT_LABELS[shiftType] || shiftType);
      if (!slot) return `<p class="subtitle">${label}: — nobody assigned —</p>`;
      const who = slot.covered ? `<strong>${esc(slot.name)}</strong> (covering for ${esc(slot.regular || 'the regular')})` : esc(slot.name);
      return `<p class="subtitle">${label}: ${who}</p>`;
    }).join('');
    const tag = rec.reconstructed ? ' <span class="subtitle">(from the schedule)</span>' : '';
    return `<div class="schedule-day"><h2>${esc(formatDateLong(date))}${tag}</h2>${rows || '<p class="subtitle">No shifts.</p>'}</div>`;
  }).join('');
  return note + (body || '<p class="subtitle">Nothing in that range.</p>');
}

// Full weekly roster, read-only — who's working each day/shift, for the
// "Calendar" view both bartenders and owners can see (as opposed to
// /admin/schedule's editable dropdowns, or /shifts' bartender-only view).
// Shown chronologically (not grouped by weekday name) since a bartender
// looking several weeks or months out wants an actual calendar order.
function calendarBodyHtml(weeks) {
  const roster = loadRoster();
  const overrides = db.getScheduleOverrides();
  const nameById = new Map(db.getBartenders().map((b) => [b.id, b.name]));

  const entries = [];
  for (const day of db.DAYS) {
    for (const date of occurrencesOf(day, weeks)) entries.push({ day, date });
  }
  entries.sort((a, b) => a.date - b.date);

  return entries.map(({ day, date }) => {
    // An approved coverage swap overrides just this one date (see
    // db.setScheduleOverride, set in /sms/shift-incoming's owner-approval
    // branch) without touching the recurring weekly schedule below it.
    const dateOverrides = overrides[dateKeyOf(date)] || {};
    const rows = shiftTypesFor(day).map((shiftType) => {
      const regularId = regularBartenderId(roster, day, shiftType, date);
      const regularName = regularId ? (nameById.get(regularId) || 'Unknown') : null;
      const overrideId = dateOverrides[shiftType];
      // Late night only exists on the busy nights — don't list it as
      // "unassigned" on the days nobody works it.
      // With SHIFT_DAYS limiting it, an empty late night on its own days is
      // a real gap worth showing as unassigned.
      if (shiftType === 'lateNight' && !shiftDayLimits.lateNight && !regularId && !overrideId) return '';
      if (overrideId) {
        const overrideName = nameById.get(overrideId) || 'Unknown';
        // "Stephen Long being covered by Bob", so everyone can see the swap.
        const who = regularName && regularName !== overrideName
          ? `${regularName} being covered by <strong>${overrideName}</strong>`
          : overrideName;
        return `<p class="subtitle">${SHIFT_LABELS[shiftType]}: ${who}</p>`;
      }
      return `<p class="subtitle">${SHIFT_LABELS[shiftType]}: ${regularName || '— unassigned —'}</p>`;
    }).join('');
    return `
      <div class="schedule-day">
        <h2>${formatDateLong(date)}</h2>
        ${rows}
      </div>`;
  }).join('');
}

// Shown by default; a link on the page expands it to the full year, since
// listing 52 weeks x 7 days up front would be a very long page to load and
// scroll through for what's usually a same-every-week roster.
const CALENDAR_DEFAULT_WEEKS = 8;

function calendarWeeksToggleHtml(weeks, baseHref) {
  return weeks >= SHIFT_LOOKAHEAD_WEEKS
    ? `<p class="subtitle"><a href="${baseHref}">Show fewer weeks</a></p>`
    : `<p class="subtitle"><a href="${baseHref}?weeks=${SHIFT_LOOKAHEAD_WEEKS}">Show the full year</a></p>`;
}

// --- GET /calendar — bartender-facing read-only view of the full roster ---
app.get('/calendar', requireBartenderAuth, requireCurrentConsent, (req, res) => {
  const weeks = req.query.weeks === String(SHIFT_LOOKAHEAD_WEEKS) ? SHIFT_LOOKAHEAD_WEEKS : CALENDAR_DEFAULT_WEEKS;
  res.send(`
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>Calendar</title>
      <link rel="stylesheet" href="/style.css" />
    </head>
    <body>
      <div class="card">
        <h1>Calendar</h1>
        <p class="subtitle">
          Signed in as ${req.bartender.name} · <a href="/menu">Back to menu</a>
        </p>
        ${calendarWeeksToggleHtml(weeks, '/calendar')}
        ${calendarBodyHtml(weeks)}
      </div>
    </body>
    </html>
  `);
});

// --- GET /admin/calendar — owner-facing read-only view of the full roster ---
app.get('/admin/calendar', requireOwnerAuth, (req, res) => {
  const weeks = req.query.weeks === String(SHIFT_LOOKAHEAD_WEEKS) ? SHIFT_LOOKAHEAD_WEEKS : CALENDAR_DEFAULT_WEEKS;
  res.send(`
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>Calendar</title>
      <link rel="stylesheet" href="/style.css" />
    </head>
    <body>
      <div class="card">
        <h1>Calendar</h1>
        <p class="subtitle">${ownerSubtitleHtml(req.owner.name, 'calendar')}</p>
        ${ownerNavHtml()}
        ${calendarTabsHtml('upcoming')}
        ${calendarWeeksToggleHtml(weeks, '/admin/calendar')}
        ${calendarBodyHtml(weeks)}
      </div>
    </body>
    </html>
  `);
});

// --- GET /admin/calendar/past — owner-facing record of who actually worked past shifts ---
app.get('/admin/calendar/past', requireOwnerAuth, (req, res) => {
  const now = new Date();
  const todayKey = dateKeyOf(now);
  const isKey = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v || '');
  let to = isKey(req.query.to) ? req.query.to : dateKeyOf(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1));
  if (to > todayKey) to = todayKey;
  let from = isKey(req.query.from) ? req.query.from : dateKeyOf(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 30));
  if (from > to) from = to;
  res.send(`
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>Previous shifts</title>
      <link rel="stylesheet" href="/style.css" />
    </head>
    <body>
      <div class="card">
        <h1>Previous shifts</h1>
        <p class="subtitle">${ownerSubtitleHtml(req.owner.name, 'calendar')}</p>
        ${ownerNavHtml()}
        ${calendarTabsHtml('past')}
        <form method="GET" action="/admin/calendar/past" class="row-form">
          <label>From <input type="date" name="from" value="${esc(from)}" max="${esc(todayKey)}" /></label>
          <label>To <input type="date" name="to" value="${esc(to)}" max="${esc(todayKey)}" /></label>
          <button type="submit">Show</button>
        </form>
        ${pastShiftsHtml(from, to)}
      </div>
    </body>
    </html>
  `);
});

// --- GET /shifts — bartender's own upcoming shifts, with a way to give one away ---
app.get('/shifts', requireBartenderAuth, requireCurrentConsent, (req, res) => {
  const roster = loadRoster();
  const myOpenRequests = db.getCoverageRequests().filter((r) => r.bartenderId === req.bartender.id && r.status !== 'denied');

  const pendingHtml = myOpenRequests.length
    ? `<div class="subtitle" style="margin-bottom: 20px;">
        <strong>Pending requests:</strong><br/>
        ${myOpenRequests.map((r) =>
          `${r.dateLabel} (${SHIFT_LABELS[r.shiftType]})${r.emergency ? ' · emergency' : ''} — ${
            r.status === 'claimed' ? `claimed by ${r.claimedByName}, waiting on an owner` : 'waiting for someone to claim it'
          }`
        ).join('<br/>')}
      </div>`
    : '';

  // One card per weekday and set of shifts held. A bartender working both Day
  // and Night the same day can give up either one, or both together as a
  // single "Day + Night" request. With an every-other-week rotation the same
  // weekday can hold different shifts on different weeks, so dates are
  // grouped by what the bartender actually holds on each date.
  const cards = [];
  for (const day of db.DAYS) {
    const groups = new Map();
    for (const date of occurrencesOf(day, SHIFT_LOOKAHEAD_WEEKS)) {
      const held = shiftTypesFor(day).filter((t) => regularBartenderId(roster, day, t, date) === req.bartender.id);
      if (!held.length) continue;
      const key = held.join(',');
      if (!groups.has(key)) groups.set(key, { shiftTypes: held, dates: [] });
      groups.get(key).dates.push(date);
    }
    let n = 0;
    for (const g of groups.values()) cards.push({ day, ...g, n: n++ });
  }

  const rowsHtml = cards.length
    ? cards.map(({ day, shiftTypes, dates, n }) => {
        const hasAllDay = shiftTypes.includes('allDay');
        const hasBoth = shiftTypes.includes('day') && shiftTypes.includes('night');
        // A lone 'allDay' shift can be given up as just its day half, just
        // its night half, or the whole thing — same three-way choice as
        // being individually scheduled for both 'day' and 'night'.
        const offerDay = shiftTypes.includes('day') || hasAllDay;
        const offerNight = shiftTypes.includes('night') || hasAllDay;

        const buttons = [];
        if (offerDay) buttons.push(`<button type="submit" name="shiftType" value="day" class="danger">Give up Day</button>`);
        if (offerNight) buttons.push(`<button type="submit" name="shiftType" value="night" class="danger">Give up Night</button>`);
        if (shiftTypes.includes('lateNight')) buttons.push(`<button type="submit" name="shiftType" value="lateNight" class="danger">Give up ${SHIFT_LABELS.lateNight}</button>`);
        if (hasBoth) buttons.push(`<button type="submit" name="shiftType" value="both" class="danger">Give up Day + Night</button>`);
        if (hasAllDay) buttons.push(`<button type="submit" name="shiftType" value="allDay" class="danger">Give up All day</button>`);

        const dateOptionsHtml = dates
          .map((d) => `<option value="${dateKeyOf(d)}">${formatDateLong(d)}</option>`)
          .join('');
        const everyWeek = dates.length >= SHIFT_LOOKAHEAD_WEEKS;
        const selectId = n === 0 ? `date-${day}` : `date-${day}-${n + 1}`;

        return `
          <div class="bartender-row" style="flex-direction: column; align-items: stretch; gap: 10px;">
            <strong>${DAY_LABELS[day]} · ${shiftTypes.map((st) => SHIFT_LABELS[st]).join(' + ')}${everyWeek ? '' : ' (every other week)'}</strong>
            <form method="POST" action="/shifts/cover">
              <input type="hidden" name="day" value="${day}" />
              <label for="${selectId}">Which date?</label>
              <select id="${selectId}" name="date">${dateOptionsHtml}</select>
              <div style="display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 10px;">
                ${buttons.join('')}
                <label style="display: flex; align-items: center; gap: 8px; margin: 0 0 0 auto; padding-left: 16px; white-space: nowrap; cursor: pointer;">
                  <input type="checkbox" name="emergency" value="1" style="width: 22px; height: 22px; margin: 0;" />
                  <strong>Emergency</strong>
                </label>
              </div>
              <p class="subtitle" style="margin: 6px 0 0;">Tick Emergency if you can't make it: fill-ins get it if nobody takes it in ${EMERGENCY_ESCALATE_MINUTES} minutes.</p>
            </form>
          </div>`;
      }).join('')
    : req.bartender.fillIn
      ? `<p class="subtitle">You're on the fill-in list. When a shift goes unclaimed, you'll get a text — reply YES with the code to take it.</p>`
      : '<p class="subtitle">You have no shifts on the schedule yet — check with an owner.</p>';

  res.send(`
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>My Shifts</title>
      <link rel="stylesheet" href="/style.css" />
    </head>
    <body>
      <div class="card">
        <h1>My Shifts</h1>
        <p class="subtitle">
          Signed in as ${req.bartender.name} · <a href="/calendar">Calendar</a> · <a href="/menu">Back to menu</a>
        </p>
        ${req.query.sent ? `<div class="subtitle" style="color: var(--accent);">Sent to the other bartenders.</div>` : ''}
        ${req.query.error ? `<div class="error-banner">${escapeHtml(req.query.error)}</div>` : ''}
        ${pendingHtml}
        <div class="bartender-list">${rowsHtml}</div>
      </div>
    </body>
    </html>
  `);
});

// --- POST /shifts/cover — bartender asks the other bartenders to take a shift ---
app.post('/shifts/cover', requireBartenderAuth, requireCurrentConsent, async (req, res) => {
  const { day, shiftType, date } = req.body;
  const validShiftType = db.SHIFT_TYPES.includes(shiftType) || shiftType === 'both';
  if (!db.DAYS.includes(day) || !validShiftType) {
    return res.redirect('/shifts?error=' + encodeURIComponent('Invalid shift.'));
  }

  // Confirm the submitted date is actually a real upcoming occurrence of
  // that weekday, rather than trusting the client — defends against a
  // tampered form value pointing at some unrelated date.
  const validDates = new Set(occurrencesOf(day, SHIFT_LOOKAHEAD_WEEKS).map(dateKeyOf));
  if (!validDates.has(date)) {
    return res.redirect('/shifts?error=' + encodeURIComponent('Pick a valid upcoming date.'));
  }

  const roster = loadRoster();
  const dateObj = parseDateKey(date);
  const myShiftTypesThatDay = shiftTypesFor(day).filter((t) => regularBartenderId(roster, day, t, dateObj) === req.bartender.id);
  const requestedSlots = slotsCoveredBy(shiftType);
  const myCoveredSlots = coveredSlots(myShiftTypesThatDay);
  const mine = requestedSlots.every((slot) => myCoveredSlots.has(slot));
  if (!mine) {
    return res.redirect('/shifts?error=' + encodeURIComponent('That is not one of your shifts.'));
  }

  // Conflicts are checked against this specific date, not just the weekday —
  // giving up "Monday" three weeks out doesn't touch next Monday's slot.
  const alreadyOpen = db.getCoverageRequests()
    .filter((r) => r.date === date && r.status !== 'denied')
    .some((r) => slotsCoveredBy(r.shiftType).some((slot) => requestedSlots.includes(slot)));
  if (alreadyOpen) {
    return res.redirect('/shifts?error=' + encodeURIComponent('A coverage request overlapping that date is already pending.'));
  }

  const request = {
    id: String(db.nextCoverageRequestNumber()),
    bartenderId: req.bartender.id,
    bartenderName: req.bartender.name,
    bartenderPhone: req.bartender.phone,
    day,
    date,
    shiftType,
    dateLabel: formatDateLong(parseDateKey(date)),
    status: 'open',
    createdAt: Date.now(),
    emergency: req.body.emergency === '1',
  };
  db.addCoverageRequest(request);

  // Emergency: regulars get first crack, and runCoverageEscalation hands it
  // to the fill-in list after EMERGENCY_ESCALATE_MINUTES if nobody claims it.
  const opener = request.emergency
    ? `URGENT: ${req.bartender.name} can't make ${request.dateLabel} (${SHIFT_LABELS[shiftType]}). Can you cover it?`
    : `${req.bartender.name} wants to give up ${request.dateLabel} (${SHIFT_LABELS[shiftType]}). Would you like this shift?`;
  await sms.notifyBartendersShift(
    `${opener} Reply YES ${request.id} to take it. Reply STOP to opt out.`,
    [req.bartender.id]
  );

  res.redirect('/shifts?sent=1');
});

// --- POST /sms/incoming — Twilio webhook for approval replies ---
app.post('/sms/incoming', verifyTwilioRequest, async (req, res) => {
  const from = req.body.From;
  const body = (req.body.Body || '').trim();

  res.set('Content-Type', 'text/xml');

  if (!sms.approverNumbers.includes(from)) {
    // Not a recognized approver number — ignore silently.
    return res.send('<Response></Response>');
  }

  // \s* (not \s+) so "YES1a2b3c" and "YES 1a2b3c" both work: a fast phone
  // keyboard doesn't always get the space in.
  const match =
    body.match(/^(YES|NO)\s*([a-zA-Z0-9]+)$/i) || body.match(/^(YES|NO)$/i);
  if (!match) {
    return res.send('<Response><Message>Reply "YES [code]" to approve or "NO [code]" to deny a special.</Message></Response>');
  }

  const decision = match[1].toUpperCase();
  const code = match[2];

  const pending = db.getPendingRequests();
  let request;

  if (code) {
    request = pending.find((r) => r.id.toLowerCase() === code.toLowerCase());
  } else if (pending.length === 1) {
    request = pending[0];
  }

  if (!request) {
    return res.send('<Response><Message>No matching pending special found. Include the code, e.g. YES a1b2c3.</Message></Response>');
  }

  db.removePendingRequest(request.id);

  if (decision === 'NO') {
    await sms.notifyApprovers(`${request.bartenderName}'s special was denied by ${from}.`);
    if (request.bartenderPhone) {
      await sms.sendText(
        request.bartenderPhone,
        `Your special (${request.items.map((i) => i.itemName).join(', ')}) was denied.`
      );
    }
    return res.send('<Response></Response>');
  }

  const results = [];
  for (const item of request.items) {
    try {
      await clover.updateItemPrice(item.itemId, item.specialPriceCents);
      db.addActiveSpecial({
        itemId: item.itemId,
        itemName: item.itemName,
        originalPrice: item.originalPrice,
        specialPriceCents: item.specialPriceCents,
        bartenderName: request.bartenderName,
        createdAt: Date.now(),
      });
      results.push(`${item.itemName} is now ${formatMoney(item.specialPriceCents)}`);
    } catch (err) {
      results.push(`FAILED to update ${item.itemName}: ${err.message}`);
    }
  }

  await sms.notifyApprovers(
    `${results.join('\n')}\nApproved by ${from}. Reverts automatically at 8am.`
  );

  if (request.bartenderPhone) {
    await sms.sendText(
      request.bartenderPhone,
      `Your special was approved:\n${results.join('\n')}\nReverts automatically at 8am.`
    );
  }

  res.send('<Response></Response>');
});

// A fill-in's sign-in link goes as its own text, so that if a carrier blocks
// the link, the shift confirmation still arrives.
function fillInSignInText(url) {
  return `On the day of your shift, please sign in and make a social media post before opening: ${url} (use your phone number and passcode).`;
}

// Makes a claimed coverage request final: records who's covering this one
// specific date (without touching the recurring weekly schedule — the
// regular person is still on the roster for every other future occurrence
// of this weekday), removes the request, and texts everyone involved.
// autoApproved = the claim itself settled it (no owner step); owners then
// get a heads-up instead of an approval request.
async function finalizeCoverage(request, { autoApproved, signInUrl }) {
  if (request.date) {
    for (const slot of slotsCoveredBy(request.shiftType)) {
      db.setScheduleOverride(request.date, slot, request.claimedByBartenderId);
    }
  }
  db.removeCoverageRequest(request.id);

  const label = `${request.dateLabel} (${SHIFT_LABELS[request.shiftType]})`;
  const settledMessage = autoApproved
    ? `${label} is now covered by ${request.claimedByName}.`
    : `${label} is now covered by ${request.claimedByName}, approved by an owner.`;

  // The swap is already saved, so a text that fails to send must not make
  // the whole claim look like it failed.
  const attempt = (promise) => Promise.resolve(promise).catch((err) =>
    console.error('Coverage notification failed:', err.message));

  if (autoApproved) {
    await attempt(sms.notifyOwnersShift(
      `${request.claimedByName} is covering ${request.bartenderName}'s ${label} shift. It's on the schedule, no approval needed.`
    ));
  }
  await attempt(sms.notifyBartendersShift(settledMessage, [request.bartenderId, request.claimedByBartenderId]));
  if (request.escalatedAt) {
    await attempt(sms.notifyFillInsShift(settledMessage, [request.bartenderId, request.claimedByBartenderId]));
  }
  if (request.bartenderPhone) await attempt(sms.sendShiftText(request.bartenderPhone, settledMessage));
  // When auto-approved, the claimer's confirmation is the reply to their own
  // YES text (sent by the webhook), so only the owner-approval path texts them.
  if (!autoApproved && request.claimedByPhone) {
    await attempt(sms.sendShiftText(
      request.claimedByPhone,
      `You're confirmed for ${label}, approved by an owner.`
    ));
    if (db.getBartenders().some((b) => b.id === request.claimedByBartenderId && b.fillIn)) {
      await attempt(sms.sendShiftText(request.claimedByPhone, fillInSignInText(signInUrl)));
    }
  }
}

// --- POST /sms/shift-incoming — Twilio webhook for the shift-coverage number.
// A bartender's "YES [code]" claims an open shift; an owner's "YES [code]"
// approves a claimed one. Which behavior applies is decided purely by whose
// phone number sent it, since both roles reply with the same word. ---
app.post('/sms/shift-incoming', verifyTwilioRequest, async (req, res) => {
  const from = req.body.From;
  const body = (req.body.Body || '').trim();

  res.set('Content-Type', 'text/xml');

  // \s* (not \s+) so "YES1"/"YES 1" both work — a bartender texting fast on
  // a phone keyboard won't always get the space in, and there's no reason
  // to bounce a perfectly clear reply just for missing it.
  const match = body.match(/^(YES|NO)\s*([a-zA-Z0-9]+)$/i) || body.match(/^(YES|NO)$/i);
  const decision = match ? match[1].toUpperCase() : null;
  const code = match ? match[2] : undefined;

  const bartender = db.findBartenderByPhone(from);
  const owner = db.findOwnerByPhone(from);
  const signInUrl = `${process.env.RENDER_EXTERNAL_URL || `${req.protocol}://${req.get('host')}`}/login`;

  // Owners approve or cancel a weekly order ("YES O12" / "NO O12").
  if (owner && decision) {
    const orderReply = await handleOrderReply(owner, decision, code);
    if (orderReply) return res.send(sms.shiftReplyTwiml(orderReply));
  }
  // Owners add a heavy-weekend boost to an order that is waiting ("BOOST O12 50").
  const boostMatch = owner && stockOrders ? body.match(/^BOOST\s*O(\d+)\s+(\d{1,3})\s*%?\s*(.*)$/i) : null;
  if (boostMatch) {
    try {
      const id = Number(boostMatch[1]);
      const before = stockOrders.getOrder(id);
      if (!before) return res.send(sms.shiftReplyTwiml('No matching order. Check the code in the text, e.g. BOOST O12 50.'));
      const o = stockOrders.applyBoost(id, Number(boostMatch[2]), { note: (boostMatch[3] || '').trim().slice(0, 80) || null, user: owner.name });
      const text = `${owner.name} boosted order O${id} (${o.vendor_name}) by +${o.boost_pct || 0}%${o.boost_note ? ` (${o.boost_note})` : ''}. Earlier approvals no longer count.\n${stockOrders.approvalText(o)}`;
      if (before.status === 'pending') await Promise.allSettled(stockOwnersToText(owner.id).map((x) => sms.sendShiftText(`+1${x.phone}`, text)));
      return res.send(sms.shiftReplyTwiml(before.status === 'pending' ? text : `Boost applied to draft O${id}: now ${o.lines.length} items, about $${(o.totalCents / 100).toFixed(2)}.`));
    } catch (err) { return res.send(sms.shiftReplyTwiml(err.message)); }
  }
  // Owners decide on a drink recipe a bartender proposed ("YES R5" / "NO R5").
  if (owner && decision) {
    const recipeReply = await handleRecipeReply(owner, decision, code);
    if (recipeReply) return res.send(sms.shiftReplyTwiml(recipeReply));
  }
  // Owners decide whether to email a rep about a confirmation problem ("YES F3" / "NO F3").
  if (owner && decision) {
    const followReply = await handleFollowupReply(owner, decision, code);
    if (followReply) return res.send(sms.shiftReplyTwiml(followReply));
  }
  // Owners answer idle-item questions ("YES I12" / "NO ALL").
  if (owner && decision) {
    const idleReply = handleIdleReply(owner, decision, code);
    if (idleReply) return res.send(sms.shiftReplyTwiml(idleReply));
  }
  // Owners can answer a manual special request with YES or NO.
  if (owner && decision && (await handleManualSpecialReply(owner, decision, code))) {
    return res.send('<Response></Response>');
  }
  if (owner && decision === 'NO') {
    return res.send(sms.shiftReplyTwiml('No matching pending special found. Check the code in the text, e.g. NO a1b2c3.'));
  }

  // Everything below is about shift coverage, which only ever uses YES.
  if (!match || decision !== 'YES') {
    return res.send(sms.shiftReplyTwiml('Reply "YES [code]" to take or approve a shift.'));
  }

  // The shift number is always required, even when only one shift is open:
  // a bare YES to an old text could otherwise claim or approve whatever
  // shift happens to be open now.
  if ((bartender || owner) && !code) {
    return res.send(sms.shiftReplyTwiml('Please include the shift number from the text, e.g. YES 3.'));
  }

  if (bartender) {
    const open = db.getCoverageRequests().filter((r) => r.status === 'open');
    const request = open.find((r) => r.id.toLowerCase() === code.toLowerCase());

    if (!request) {
      return res.send(sms.shiftReplyTwiml('No matching open shift found. Check the number in the text, e.g. YES 3.'));
    }
    if (request.bartenderId === bartender.id) {
      return res.send(sms.shiftReplyTwiml("That's your own shift, so you can't claim it yourself."));
    }

    // Auto-approved: the moment someone claims it, the swap is final. The
    // schedule shows who's covering, both bartenders get a confirmation,
    // and the owners get an FYI text instead of an approval request.
    await finalizeCoverage(
      { ...request, claimedByBartenderId: bartender.id, claimedByName: bartender.name, claimedByPhone: bartender.phone },
      { autoApproved: true }
    );
    if (bartender.fillIn) {
      await sms.sendShiftText(from, fillInSignInText(signInUrl))
        .catch((err) => console.error('Could not text the sign-in link:', err.message));
    }

    return res.send(sms.shiftReplyTwiml("Got it. You're confirmed for that shift. It's on the schedule."));
  }

  if (owner) {
    const claimed = db.getCoverageRequests().filter((r) => r.status === 'claimed');
    const request = claimed.find((r) => r.id.toLowerCase() === code.toLowerCase());

    if (!request) {
      return res.send(sms.shiftReplyTwiml('No matching claimed shift found. Check the number in the text, e.g. YES 3.'));
    }

    await finalizeCoverage(request, { autoApproved: false, signInUrl });

    return res.send('<Response></Response>');
  }

  // Unrecognized number — ignore silently.
  res.send('<Response></Response>');
});

// --- Fill-in list escalation ---
// A coverage request nobody has claimed goes to the fill-in list after
// COVERAGE_ESCALATE_AFTER_HOURS, or once the shift is FILL_IN_CUTOFF_HOURS
// away, whichever comes first (so a same-day request doesn't wait a full day).
// If it's still unclaimed OWNER_ALERT_HOURS before the shift, owners get a
// heads-up. Runs on its own timer, independent of the POS scheduler (which
// is off when POS_PROVIDER=none).
const COVERAGE_ESCALATE_AFTER_HOURS = 24;
const FILL_IN_CUTOFF_HOURS = 12;
const OWNER_ALERT_HOURS = 4;
const HOUR_MS = 60 * 60 * 1000;
// Emergency requests skip the 24h/12h rule: regulars get them first, and if
// nobody claims within this many minutes the fill-in list is texted.
const EMERGENCY_ESCALATE_MINUTES = Number(process.env.EMERGENCY_ESCALATE_MINUTES) || 15;
// Checked every minute (a single small file read) so a 15-minute emergency
// window isn't stretched to 30 by a coarse timer.
const COVERAGE_CHECK_INTERVAL_MS = Number(process.env.COVERAGE_CHECK_INTERVAL_MS) || 60 * 1000;

// When each shift starts, in local hours (13.5 = 1:30pm). Override per venue
// with SHIFT_START_HOURS, e.g. {"day":13,"night":19,"lateNight":21}.
let shiftStartOverrides = {};
try { shiftStartOverrides = JSON.parse(process.env.SHIFT_START_HOURS || '{}'); } catch (err) { /* ignore bad JSON */ }
const SHIFT_START_HOURS = { day: 13, night: 19, lateNight: 21, allDay: 11, ...shiftStartOverrides };

function shiftStartMs(request) {
  const hours = SHIFT_START_HOURS[request.shiftType] !== undefined
    ? SHIFT_START_HOURS[request.shiftType]
    : Math.min(...slotsCoveredBy(request.shiftType).map((slot) => SHIFT_START_HOURS[slot] ?? 0));
  return parseDateKey(request.date).getTime() + hours * HOUR_MS;
}

async function runCoverageEscalation(now = Date.now()) {
  const open = db.getCoverageRequests().filter((r) => r.status === 'open' && r.date);
  for (const request of open) {
    const start = shiftStartMs(request);
    if (now >= start) continue; // shift already started — nothing useful to send

    const label = `${request.dateLabel} (${SHIFT_LABELS[request.shiftType]})`;
    // An emergency request keeps the regulars-only window even when the
    // shift is close, so the 12h cutoff and the owner alert both wait for it.
    const regularsWindowOver = !request.emergency || now >= request.createdAt + EMERGENCY_ESCALATE_MINUTES * 60 * 1000;

    const escalateDue = request.emergency
      ? regularsWindowOver
      : (now >= request.createdAt + COVERAGE_ESCALATE_AFTER_HOURS * HOUR_MS || now >= start - FILL_IN_CUTOFF_HOURS * HOUR_MS);
    if (!request.escalatedAt && escalateDue) {
      db.updateCoverageRequest(request.id, { escalatedAt: now });
      await sms.notifyFillInsShift(
        `${request.emergency ? 'URGENT: ' : ''}${request.bartenderName}'s ${label} still needs coverage. Would you like this shift? ` +
        `Reply YES ${request.id} to take it. Reply STOP to opt out.`,
        [request.bartenderId]
      );
    }

    if (!request.ownerAlertedAt && regularsWindowOver && now >= start - OWNER_ALERT_HOURS * HOUR_MS) {
      db.updateCoverageRequest(request.id, { ownerAlertedAt: now });
      await sms.notifyOwnersShift(`${request.bartenderName}'s ${label} still has no coverage. Nobody has claimed it.`);
    }
  }
}

function startCoverageEscalation() {
  const tick = () => runCoverageEscalation().catch((err) => console.error('Coverage escalation failed:', err.message));
  tick();
  setInterval(tick, COVERAGE_CHECK_INTERVAL_MS);
}

const IDLE_DAYS = Number(process.env.IDLE_DAYS) || 90;
let runIdleCheck = null;
let toastSales = null;
if (LEDGER_ENABLED) {
  const stockLedger = require('./src/ledger').open();
  stockIdle = require('./src/idle').makeIdle(stockLedger);
  stockOrders = require('./src/orders').makeOrders(stockLedger, { mailer: require('./src/mailer'), venueName: VENUE_NAME, ownerCount: () => db.getOwners().length });
  stockInbox = require('./src/inbox').makeInbox(stockLedger, {
    orders: stockOrders, receipt, prepareImage: prepareReceiptImage,
    notifyOwners: notifyStockOwners, venueName: VENUE_NAME,
    baseUrl: process.env.PUBLIC_BASE_URL || '', dataDir: require('path').dirname(process.env.INVENTORY_DB_PATH || require('path').join(__dirname, 'data', 'inventory.sqlite')),
  });
  const feed = require('./src/toast-sales').makeToastSales(stockLedger);
  if (feed.configured()) toastSales = feed;
  stockRecipes = require('./src/recipes').makeRecipes(stockLedger, { venueName: VENUE_NAME });
  require('./src/recipes').mountBartender(app, { ledger: stockLedger, recipes: stockRecipes, requireBartenderAuth, requireCurrentConsent, notifyOwners: notifyStockOwners, venueName: VENUE_NAME });
  require('./src/stock-routes').mount(app, {
    recipes: stockRecipes, toastSales,
    ledger: stockLedger, idle: stockIdle, idleDays: IDLE_DAYS, orders: stockOrders, inbox: stockInbox,
    notifyOwners: notifyStockOwners, notifyAllOwners: (text) => sms.notifyOwnersShift(text),
    listOwners: () => db.getOwners().map((o) => ({ id: o.id, name: o.name })),
    venueName: VENUE_NAME,
    registerIdleJob: (fn) => { runIdleCheck = fn; },
    requireManagerPermission, actorNavHtml, actorSubtitleHtml, receipt, prepareReceiptImage,
  });
  console.log('INVENTORY_MODE=ledger: local stock ledger is on at /stock.');
}

// Mondays 10am: ask the owners about anything that hasn't sold in IDLE_DAYS days.
function startIdleChecks() {
  if (!runIdleCheck) return;
  const cron = require('node-cron');
  const tz = process.env.APP_TIMEZONE || 'America/New_York';
  cron.schedule('0 10 * * 1', () => {
    runIdleCheck().then((out) => console.log('[idle]', out.message)).catch((err) => console.error('Idle check failed:', err.message));
  }, { timezone: tz });
  console.log(`Idle-item check scheduled for Mondays 10:00 (${tz}).`);
}

// Toast sales: pull yesterday each morning, after the bar's business day closes.
function startToastSales() {
  if (!toastSales) return;
  const cron = require('node-cron');
  const tz = process.env.APP_TIMEZONE || 'America/New_York';
  const pull = (scheduled) => toastSales.run()
    .then((r) => console.log(`[toast] sales through ${r.through}; ${r.applied.length} day(s) taken off stock.${r.skipped ? ` ${r.skipped}` : ''}`))
    .catch((err) => {
      console.error('[toast]', err.message);
      if (scheduled) notifyStockOwners(`Last night's Toast sales did not come in, so inventory is behind. ${err.message}`.slice(0, 300)).catch((e) => console.error('[toast] could not text owners:', e.message));
    });
  cron.schedule('30 6 * * *', () => pull(true), { timezone: tz });
  if (toastSales.needsCatchUp()) setTimeout(() => pull(false), 20000).unref();
  console.log(`Toast sales are pulled daily at 6:30 (${tz}); taking them off stock is ${toastSales.toStock ? 'ON' : 'OFF'}.`);
}

// The orders mailbox: read new vendor confirmations every few minutes, and once an
// hour warn about placed orders that still have no confirmation.
function startOrderMailbox() {
  if (!stockInbox) return;
  const cron = require('node-cron');
  const tz = process.env.APP_TIMEZONE || 'America/New_York';
  if (stockInbox.configured()) {
    cron.schedule('*/5 * * * *', () => {
      stockInbox.pollOnce().then((r) => { if (r.results && r.results.length) console.log(`[inbox] processed ${r.results.length}:`, r.results.map((x) => x.status).join(',')); })
        .catch((err) => console.error('[inbox] poll error:', err.message));
    }, { timezone: tz });
    console.log('Orders mailbox is checked every 5 minutes.');
  } else {
    console.log('Orders mailbox is not set up (IMAP_HOST / IMAP_USER / IMAP_PASS).');
  }
  cron.schedule('15 * * * *', () => {
    stockInbox.checkMissingConfirmations().then((r) => { if (r.length) console.log(`[inbox] ${r.length} order(s) still unconfirmed`); })
      .catch((err) => console.error('[inbox] watchdog error:', err.message));
  }, { timezone: tz });
}

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
  const postAlert = require('./src/post-alert');
  // Both kinds of shift text already put SMS_BRAND_NAME in front.
  const alertLabel = process.env.SMS_BRAND_NAME ? '' : `${VENUE_NAME || 'Duck & Dive'}: `;
  postAlert.startPostAlert({
    getLastPostAt: db.getLastSocialPostAt,
    getOnShift: () => {
      const bartenders = db.getBartenders();
      const slots = resolveDaySlots(new Date(), loadRoster(), db.getScheduleOverrides(), new Map(bartenders.map((b) => [b.id, b.name])));
      return postAlert.peopleFor([(slots.day || slots.allDay || {}).id], bartenders, sms.hasCurrentConsent);
    },
    ownerPhones: () => db.getOwners().map((o) => o.phone),
    sendStaff: (phone, text) => sms.sendShiftText(`+1${phone}`, text),
    notifyOwners: (text) => sms.notifyOwnersShift(text),
    ownerLabel: alertLabel,
    staffLabel: alertLabel,
  });
  if (!POS_ENABLED) {
    console.log('POS_PROVIDER=none: specials, inventory and price/report jobs are disabled.');
  }
  if (process.env.CLOVER_DRY_RUN === 'true') {
    console.log('CLOVER_DRY_RUN: Clover calls are mocked/logged, not sent for real.');
  }
  if (process.env.TOAST_DRY_RUN === 'true') {
    // src/toast.js isn't wired into any routes yet — scaffolding only,
    // pending Toast's response to the custom integration application.
    console.log('TOAST_DRY_RUN: Toast calls are mocked/logged, not sent for real.');
  }
  if (process.env.TWILIO_DRY_RUN === 'true') {
    console.log('TWILIO_DRY_RUN: Twilio texts are logged, not sent for real.');
  }
  scheduler.start();
  startCoverageEscalation();
  startIdleChecks();
  startOrderMailbox();
  startToastSales();
  startDrawerReport();
  startShiftHistory();
});
