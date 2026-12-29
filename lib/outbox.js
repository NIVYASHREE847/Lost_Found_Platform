const crypto = require('crypto');

/**
 * Delivery of queued email.
 *
 * lib/store.js writes a row to email_outbox in the same transaction as the
 * report or claim it belongs to. The request that wrote it tries to send
 * straight away; whatever is left - mail server down, function killed, mail
 * not configured yet - is picked up later by the cron route or, on a
 * long-running server, by a timer.
 *
 * A sender takes a row by writing a lease onto it with a conditional UPDATE,
 * so two of them never work on one row. (TiDB has no SKIP LOCKED.) If a sender
 * dies between the mail server accepting a message and the row being marked,
 * the lease runs out and the message goes twice. SMTP offers no way to rule
 * that out, and twice beats never.
 */
const MAX_ATTEMPTS = 8;
const LEASE_SECONDS = 60;

const DUE = `sent_at IS NULL AND attempts < ${MAX_ATTEMPTS}
  AND next_attempt_at <= CURRENT_TIMESTAMP
  AND (lease_until IS NULL OR lease_until < CURRENT_TIMESTAMP)`;

/**
 * How long to wait after each failed attempt; the last value repeats. All of
 * them together span more than three days, so nobody can use up a message's
 * attempts sooner by calling the cron route in a loop. Twenty hours rather than
 * a day, or a job that runs daily would find messages not quite due yet.
 */
const RETRY_MINUTES = [5, 60, 360, 1200];
const backoffMinutes = (attempts) => RETRY_MINUTES[Math.min(attempts, RETRY_MINUTES.length) - 1];

function render(mailer, row, resolveUrl) {
  switch (row.kind) {
    case 'REPORT_CONFIRMATION':
      return { to: row.contact_info, ...mailer.reportConfirmation(row, resolveUrl) };
    case 'CLAIM_NOTIFICATION':
      return { to: row.contact_info, ...mailer.claimNotification(row, row) };
    case 'CLAIM_RECEIPT':
      return { to: row.claimant_contact, ...mailer.claimReceipt(row) };
    default:
      throw new Error(`Unknown email kind ${row.kind}`);
  }
}

/**
 * @param {boolean} deps.enabled false leaves everything queued, using up no attempts
 * @param {(itemId: number, token: string) => string} deps.resolveUrl
 */
function createOutbox({ db, mailer, enabled, resolveUrl }) {
  /**
   * Lease, send and mark one row.
   * @returns {Promise<'sent'|'failed'|'skipped'>} skipped: someone else has it
   */
  async function deliver(row) {
    const lease = crypto.randomUUID();
    const [taken] = await db.query(
      `UPDATE email_outbox
       SET attempts = attempts + IF(lease_token <=> ?, 0, 1), lease_token = ?,
           lease_until = CURRENT_TIMESTAMP + INTERVAL ${LEASE_SECONDS} SECOND
       WHERE id = ? AND (lease_token = ? OR (${DUE}))`,
      // Matching our own token too means a repeat of this statement, after its
      // first reply was lost, still finds the lease it already took. It must not
      // count as another attempt then, so the count is set before the token.
      [lease, lease, row.id, lease]
    );
    if (taken.affectedRows !== 1) return 'skipped';

    const mail = render(mailer, row, resolveUrl(row.item_id, row.resolve_token));
    const result = await mailer.send(mail);

    // Both updates check the lease, so a sender that overran it cannot
    // overwrite the state of whoever took the row next.
    if (result.sent) {
      await db.query(
        `UPDATE email_outbox SET sent_at = CURRENT_TIMESTAMP, lease_until = NULL, last_error = NULL
         WHERE id = ? AND lease_token = ?`,
        [row.id, lease]
      );
      return 'sent';
    }
    await db.query(
      `UPDATE email_outbox
       SET lease_until = NULL, last_error = ?,
           next_attempt_at = CURRENT_TIMESTAMP + INTERVAL ? MINUTE
       WHERE id = ? AND lease_token = ?`,
      [
        String(result.reason || 'unknown').slice(0, 64),
        backoffMinutes(row.attempts + 1),
        row.id,
        lease
      ]
    );
    return 'failed';
  }

  const select = async (where, params) => {
    const [rows] = await db.query(
      `SELECT o.id, o.kind, o.item_id, o.attempts, o.sent_at,
              i.type, i.item_name, i.location, i.date_found_lost, i.time_found_lost,
              i.contact_info, i.resolve_token, c.message, c.claimant_contact
       FROM email_outbox o
       JOIN items i ON i.id = o.item_id
       LEFT JOIN claims c ON c.id = o.claim_id
       WHERE ${where}`,
      params
    );
    return rows;
  };

  /**
   * Send what one report or claim has queued, right now.
   *
   * Never rejects and never takes longer than `timeoutMs`: the submission is
   * already committed by the time this runs, and a slow mail server must not
   * turn it into an error. Resolves to the kinds known to have been sent.
   */
  async function sendFor({ itemId, claimId = null }, timeoutMs = 6000) {
    const sent = new Set();
    if (!enabled) return sent;

    const work = async () => {
      const rows =
        claimId === null
          ? await select('o.item_id = ? AND o.claim_id IS NULL', [itemId])
          : await select('o.claim_id = ?', [claimId]);
      await Promise.all(
        rows.map(async (row) => {
          if (row.sent_at || (await deliver(row)) === 'sent') sent.add(row.kind);
        })
      );
    };

    let timer;
    await Promise.race([
      work().catch((err) => console.error('[outbox] send failed', { message: err.message })),
      new Promise((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      })
    ]);
    clearTimeout(timer);
    // A copy: work that outlives the timeout must not change an answer already given.
    return new Set(sent);
  }

  /** Send everything that is due, oldest first, until done or out of time. */
  async function drain({ limit = 50, budgetMs = 15000 } = {}) {
    if (!enabled) return { configured: false, sent: 0, failed: 0 };
    const deadline = Date.now() + budgetMs;
    const [due] = await db.query(
      `SELECT id FROM email_outbox WHERE ${DUE} ORDER BY next_attempt_at, id LIMIT ${Number(limit)}`
    );
    const totals = { configured: true, sent: 0, failed: 0 };
    for (const { id } of due) {
      if (Date.now() >= deadline) break;
      const [row] = await select('o.id = ?', [id]);
      if (!row) continue;
      const outcome = await deliver(row);
      if (outcome !== 'skipped') totals[outcome] += 1;
    }
    return totals;
  }

  return { sendFor, drain };
}

module.exports = { createOutbox, MAX_ATTEMPTS };
