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

const service = process.env.EMAIL_SERVICE || 'gmail';

/** A setting as it was meant, without the quotes or spaces pasted around it. */
const setting = (name) =>
  (process.env[name] || '')
    .trim()
    .replace(/^(["'])(.*)\1$/, '$2')
    .trim();

const user = setting('EMAIL_USER');
// Google displays an App Password in four groups, and copying it can bring along
// spaces that are not ordinary ones. The password itself is only letters.
const pass =
  service === 'gmail' ? setting('EMAIL_PASS').replace(/[^\x21-\x7e]+/g, '') : setting('EMAIL_PASS');

const configured = Boolean(user && pass);

/**
 * The name this server introduces itself with to the mail server, which records
 * it in every message. nodemailer takes that of the machine. On Vercel this is
 * an internal address (169.254.x.x), which no honest mail server has.
 */
function serverName() {
  const site =
    process.env.PUBLIC_BASE_URL || `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`;
  try {
    const { hostname } = new URL(site);
    return /\.[a-z]+$/i.test(hostname) ? hostname : undefined;
  } catch {
    return undefined;
  }
}

const transporter = configured
  ? nodemailer.createTransport({
      service,
      name: serverName(),
      auth: { user, pass },
      // The defaults run to minutes, past the 30 seconds Vercel allows, so a
      // hung mail server would kill the request that triggered the email.
      connectionTimeout: 5000,
      greetingTimeout: 5000,
      socketTimeout: 8000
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
 * The same message as plain text. Mail filters distrust HTML that comes without
 * it, and some mail programs show nothing else. Only ever given the templates
 * in this file, whose values are escaped, so every tag here is one of ours.
 */
function plainText(html) {
  return html
    .replace(/\s+/g, ' ')
    .replace(/<li>/g, '\n- ')
    .replace(/<\/(p|h2|ul|blockquote)>|<hr[^>]*>/g, '\n\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&') // last, or "&amp;lt;" would turn into "<"
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** A link that shows its real address, as one hidden behind words looks like phishing. */
const visibleLink = (url) => `<a href="${esc(url)}">${esc(url)}</a>`;

/**
 * Send mail without ever rejecting: a mail failure must not fail the request
 * that triggered it. Resolves to a result object the caller can surface.
 * With `textOnly` the message goes out as plain text, without the HTML version.
 */
async function send({ to, subject, html, textOnly = false }) {
  if (!transporter) return { sent: false, reason: 'not_configured' };
  let timer;
  const tooSlow = new Error('Mail server too slow');
  try {
    // The transport's own limits apply to each step, so a server that is slow
    // at every one of them could still outlast the function.
    const info = await Promise.race([
      transporter.sendMail({
        from: `"Inocreal Lost & Found" <${user}>`,
        // As an object it is used as it is. A string would be parsed as a list.
        to: { name: '', address: to },
        subject,
        ...(!textOnly && { html }),
        text: plainText(html)
      }),
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(tooSlow), 10000);
      })
    ]);
    return { sent: true, id: info.messageId };
  } catch (err) {
    console.error('[mail] send failed', {
      subject: subject.replace(/^\d{6}\b/, '(code)'), // a secret does not belong in a log
      code: err.code,
      message: err.message
    });
    // Kept with the queued email, where it can be read without the server logs.
    // EAUTH 535 is a refused login, ETIMEDOUT a server that cannot be reached.
    // For that one, say if a setting does not even look right. No part of
    // either is kept: someone may have swapped the two.
    const tried = err.code === 'EAUTH' && [
      !/^[^\s@]+@[^\s@]+\.[a-z]+$/i.test(user) && 'user:unexpected-format',
      service === 'gmail' && !/^[a-z]{16}$/i.test(pass) && 'password:unexpected-format'
    ];
    const reason = [err.code, err.responseCode, ...(tried || [])].filter(Boolean).join(' ');
    // Given up on without a refusal, so the message may still arrive.
    const uncertain = err === tooSlow || (err.command === 'DATA' && !err.responseCode);
    return { sent: false, reason: reason || 'send_failed', ...(uncertain && { uncertain }) };
  } finally {
    clearTimeout(timer);
  }
}

/** Goes to an address nobody has confirmed yet, so it repeats nothing they typed. */
function confirmationCode(code, minutes) {
  return {
    subject: `${code} is your Inocreal code`,
    textOnly: true,
    html: layout(`
      <p>Enter this code on the page where you are reporting an item:</p>
      <p style="font-size:28px;letter-spacing:4px"><strong>${esc(code)}</strong></p>
      <p>It works for ${Number(minutes)} minutes. Do not share it with anyone.</p>`)
  };
}

// Subjects carry the number of the report, never the name of the item. The
// address of a claimant is not confirmed, so a name in the subject would let
// anyone send a headline of their choice from our mailbox.
// The number also keeps mail programs from grouping different reports, where
// one message in the spam folder takes the others with it.

function reportConfirmation(item, resolveUrl) {
  return {
    subject: `Your ${item.type} report no. ${item.item_id} is live`,
    html: layout(`
      <p>Your <strong>${esc(item.type)}</strong> report is live: <strong>${esc(item.item_name)}</strong>.</p>
      <ul>
        <li><strong>Location:</strong> ${esc(item.location)}</li>
        <li><strong>Date:</strong> ${esc(item.date_found_lost)}</li>
        <li><strong>Time:</strong> ${esc(item.time_found_lost)}</li>
      </ul>
      <p>Your contact details are <strong>never shown publicly</strong>. When someone claims this
      item we forward their message to you, and you decide whether to reply.</p>
      <p>Your private page shows every message sent about this item, and closes the report once it
      is back with its owner:</p>
      <p>${visibleLink(resolveUrl)}</p>
      <p style="font-size:12px;color:#64748b">Keep that link private — it is the only key to this report.</p>`)
  };
}

/**
 * Has no link on purpose. Gmail delivered this message to the spam folder with
 * the private link in it and to the inbox without, and it is the one message a
 * reporter must not miss.
 */
function claimNotification(item, claim) {
  return {
    subject: `Someone claimed your ${item.type} item, report no. ${item.item_id}`,
    html: layout(`
      <p>Someone believes <strong>${esc(item.item_name)}</strong> (${esc(item.location)}) is theirs.</p>
      <blockquote style="border-left:3px solid #0284c7;margin:16px 0;padding:8px 16px;color:#334155;
      background:#f8fafc">${esc(claim.message)}</blockquote>
      <p><strong>Reply to them at:</strong> ${esc(claim.claimant_contact)}</p>
      <p style="font-size:13px;color:#64748b">We do not verify claimants. Ask for proof of ownership
      before handing anything over, and meet in a public place.</p>
      <p style="font-size:13px">To see all messages or close this report, open the private page you
      were given when you posted it. Its address is also in your confirmation email.</p>`)
  };
}

function claimReceipt(item) {
  return {
    subject: `Your message about report no. ${item.item_id} was received`,
    html: layout(`
      <p>We saved your message for the person who reported
      <strong>${esc(item.item_name)}</strong>.</p>
      <p>They have your contact details and will reach out if it's a match.
      We never share their details with you directly.</p>`)
  };
}

module.exports = {
  send,
  esc,
  plainText,
  confirmationCode,
  reportConfirmation,
  claimNotification,
  claimReceipt,
  configured
};
