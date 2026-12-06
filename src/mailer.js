// Sends order emails to vendor reps over plain SMTP, so it works with a Gmail
// app password, SendGrid's SMTP relay, or anything else. Configure with:
//   SMTP_HOST, SMTP_PORT (default 587), SMTP_USER, SMTP_PASS,
//   SMTP_FROM (default SMTP_USER), ORDER_EMAIL_CC (optional, comma separated),
//   EMAIL_DRY_RUN=true to log instead of send.
// Returns { ok, error? } and never throws, so a mail problem can't lose an approval.

function configured() {
  return !!(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
}

async function sendMail({ to, subject, text, cc, replyTo }) {
  if (process.env.EMAIL_DRY_RUN === 'true') {
    console.log(`[DRY RUN] Would email ${to}${cc ? ` (cc ${cc})` : ''}: ${subject}\n${text}`);
    return { ok: true, dryRun: true };
  }
  if (!configured()) return { ok: false, error: 'Email is not set up yet (SMTP_HOST, SMTP_USER and SMTP_PASS are missing on the server).' };
  try {
    const nodemailer = require('nodemailer');
    const port = Number(process.env.SMTP_PORT) || 587;
    const transport = nodemailer.createTransport({
      host: process.env.SMTP_HOST, port, secure: port === 465,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    });
    await transport.sendMail({ from: process.env.SMTP_FROM || process.env.SMTP_USER, to, cc: cc || undefined, replyTo: replyTo || undefined, subject, text });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: `Email failed: ${err.message}` };
  }
}

module.exports = { sendMail, configured };
