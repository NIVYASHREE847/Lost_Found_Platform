const nodemailer = require('nodemailer');

/**
 * Every value interpolated into an outbound email is attacker-controlled
 * (anyone can post an item), so all of it is HTML-escaped. Without this the
 * report endpoint is a relay for arbitrary attacker-authored HTML sent from
 * our own mailbox.
 */
function esc(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const configured = Boolean(process.env.EMAIL_USER && process.env.EMAIL_PASS);

const transporter = configured
  ? nodemailer.createTransport({
      service: process.env.EMAIL_SERVICE || 'gmail',
      auth: { user: process.env.EMAIL_USER, pass: process.env.EMAIL_PASS }
    })
  : null;

if (!configured) {
  console.warn('[mail] EMAIL_USER/EMAIL_PASS not set — emails will be skipped');
}

const BRAND = 'Inocreal Lost &amp; Found';

function layout(bodyHtml) {
  return `<div style="font-family:Arial,Helvetica,sans-serif;color:#1e293b;max-width:560px">
  <h2 style="color:#0284c7;margin:0 0 16px">${BRAND}</h2>
  ${bodyHtml}
  <hr style="border:none;border-top:1px solid #e2e8f0;margin:24px 0">
  <p style="font-size:12px;color:#64748b">You received this because this address was given
  when reporting or claiming an item on Inocreal. If that wasn't you, ignore this email.</p>
</div>`;
}

/**
 * Send mail without ever rejecting: a mail failure must not fail the request
 * that triggered it. Resolves to a result object the caller can surface.
 */
async function send({ to, subject, html }) {
  if (!transporter) return { sent: false, reason: 'not_configured' };
  try {
    const info = await transporter.sendMail({
      from: `"Inocreal Lost & Found" <${process.env.EMAIL_USER}>`,
      to,
      subject,
      html
    });
    return { sent: true, id: info.messageId };
  } catch (err) {
    console.error('[mail] send failed', { subject, code: err.code, message: err.message });
    return { sent: false, reason: 'send_failed' };
  }
}

function reportConfirmation(item, resolveUrl) {
  return {
    subject: `You reported a ${esc(item.type)} item — Inocreal`,
    html: layout(`
      <p>Your <strong>${esc(item.type)}</strong> report is live: <strong>${esc(item.item_name)}</strong>.</p>
      <ul>
        <li><strong>Location:</strong> ${esc(item.location)}</li>
        <li><strong>Date:</strong> ${esc(item.date_found_lost)}</li>
        <li><strong>Time:</strong> ${esc(item.time_found_lost)}</li>
      </ul>
      <p>Your contact details are <strong>never shown publicly</strong>. When someone claims this
      item we forward their message to you, and you decide whether to reply.</p>
      <p>When the item is back with its owner, close the report:</p>
      <p><a href="${esc(resolveUrl)}" style="background:#0284c7;color:#fff;padding:10px 18px;
      border-radius:6px;text-decoration:none;display:inline-block">Mark as claimed</a></p>
      <p style="font-size:12px;color:#64748b">Keep that link private — it is the only key to closing this report.</p>`)
  };
}

function claimNotification(item, claim) {
  return {
    subject: `Someone claimed your ${esc(item.type)} item: ${esc(item.item_name)}`,
    html: layout(`
      <p>Someone believes <strong>${esc(item.item_name)}</strong> (${esc(item.location)}) is theirs.</p>
      <blockquote style="border-left:3px solid #0284c7;margin:16px 0;padding:8px 16px;color:#334155;
      background:#f8fafc">${esc(claim.message)}</blockquote>
      <p><strong>Reply to them at:</strong> ${esc(claim.claimant_contact)}</p>
      <p style="font-size:13px;color:#64748b">We do not verify claimants. Ask for proof of ownership
      before handing anything over, and meet in a public place.</p>`)
  };
}

function claimReceipt(item) {
  return {
    subject: `Your claim was sent — ${esc(item.item_name)}`,
    html: layout(`
      <p>We passed your message to the person who reported
      <strong>${esc(item.item_name)}</strong>.</p>
      <p>They have your contact details and will reach out if it's a match.
      We never share their details with you directly.</p>`)
  };
}

module.exports = { send, esc, reportConfirmation, claimNotification, claimReceipt, configured };
