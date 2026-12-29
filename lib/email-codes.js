const crypto = require('crypto');
const { DUPLICATE_KEY } = require('./db');

/**
 * Confirming that an email address belongs to the person who typed it.
 *
 * A report's confirmation email carries the private link that controls the
 * report. Sent to a mistyped address it would hand that control to a stranger.
 * So a code goes there first, and whoever enters it gets a proof to submit with
 * their reports. Without a proof a report is still accepted, but nothing is
 * ever emailed to its address: a mail outage must not stop anyone from posting.
 */
const CODE_MINUTES = 10;
const MAX_TRIES = 5;
// Per hour to one mailbox, so nobody can flood a stranger's inbox. A visitor has
// an allowance of their own, or three requests by a stranger would lock out the
// owner of the address.
const INBOX_PER_VISITOR = 3;
const INBOX_TOTAL = 10;
// Per day. Gmail stops a mailbox at about 500 emails, and the rest is needed for
// claims. The share of one visitor is generous, as a campus can look like one.
const VISITOR_TOTAL = 20;
const EVERYONE_TOTAL = 300;

// A proof lasts as long as its row, so several reports need only one code.
const KEEP = 'created_at > CURRENT_TIMESTAMP - INTERVAL 1 DAY';
const LAST_HOUR = 'created_at > CURRENT_TIMESTAMP - INTERVAL 1 HOUR';
const FRESH = `created_at > CURRENT_TIMESTAMP - INTERVAL ${CODE_MINUTES} MINUTE`;

const hash = (...parts) => crypto.createHash('sha256').update(parts.join('\n')).digest('hex');
const normalise = (email) => email.trim().toLowerCase();

/**
 * The inbox an address leads to, for counting only. Anything after a plus sign
 * is a label, and Gmail ignores dots, so one inbox has any number of addresses.
 */
function mailbox(address) {
  const at = address.lastIndexOf('@');
  const domain = address.slice(at + 1).replace(/^googlemail\.com$/, 'gmail.com');
  const name = address.slice(0, at).replace(/(.)\+.*$/, '$1');
  return `${domain === 'gmail.com' ? name.replace(/\./g, '') : name}@${domain}`;
}

function createEmailCodes({ db, mailer }) {
  /**
   * Email a new code.
   *
   * The challenge is a secret made up by the page that asks, and has to come
   * with the code. Without it a stranger who knows the address could use up the
   * guesses of its owner. It also identifies the request: repeated after a lost
   * reply, it does not cause a second email.
   * @returns {Promise<'sent'|'limited'|'unavailable'>} limited: this inbox or
   *   visitor has had enough codes. unavailable: no email can be sent right now.
   */
  async function send(email, challenge, requesterHash = null) {
    if (!mailer.configured) return 'unavailable';
    const address = normalise(email);
    const inbox = mailbox(address);
    const code = String(crypto.randomInt(1e6)).padStart(6, '0');
    const key = [hash(challenge), hash(challenge, code)];

    try {
      await db.query(
        `INSERT INTO email_codes (challenge_hash, code_hash, email, mailbox, requester_hash)
         VALUES (?, ?, ?, ?, ?)`,
        [...key, address, inbox, requesterHash]
      );
    } catch (err) {
      if (err.errno !== DUPLICATE_KEY) throw err;
      const [[row]] = await db.query(
        `SELECT email, code_hash, ${FRESH} AS fresh FROM email_codes WHERE challenge_hash = ?`,
        [key[0]]
      );
      // With our own code in it, the row is ours: lib/db.js repeated the insert
      // after losing its reply. Otherwise the page repeated its request, and
      // the first one has taken care of the email.
      if (row?.code_hash !== key[1]) {
        return row?.email === address && row.fresh ? 'sent' : 'unavailable';
      }
    }
    const withdraw = async (outcome) => {
      await db.query('DELETE FROM email_codes WHERE challenge_hash = ? AND code_hash = ?', key);
      return outcome;
    };

    // Counted after inserting, so requests arriving together see each other.
    const [[counts]] = await db.query(
      `SELECT COUNT(*) AS everyone,
              COUNT(IF(requester_hash = ?, 1, NULL)) AS visitor,
              COUNT(IF(mailbox = ? AND ${LAST_HOUR}, 1, NULL)) AS inbox,
              COUNT(IF(mailbox = ? AND requester_hash = ? AND ${LAST_HOUR}, 1, NULL)) AS own
       FROM email_codes WHERE ${KEEP}`,
      [requesterHash, inbox, inbox, requesterHash]
    );
    if (
      counts.own > INBOX_PER_VISITOR ||
      counts.inbox > INBOX_TOTAL ||
      counts.visitor > VISITOR_TOTAL
    ) {
      return withdraw('limited');
    }
    if (counts.everyone > EVERYONE_TOTAL) {
      console.error('[codes] daily limit reached');
      return withdraw('unavailable');
    }

    const result = await mailer.send({
      to: email,
      ...mailer.confirmationCode(code, CODE_MINUTES)
    });
    // One that may still arrive has to work then, and has to count.
    return result.sent || result.uncertain ? 'sent' : withdraw('unavailable');
  }

  /**
   * Exchange a code for a proof.
   * @returns {Promise<string|null>} null if it is wrong, too old, or guessed at too often
   */
  async function confirm(email, challenge, code) {
    const mine = [normalise(email), hash(challenge)];
    // Counted before comparing. The other way round, many guesses sent at the
    // same moment would all be compared before the first one was counted.
    await db.query(
      `UPDATE email_codes SET attempts = attempts + 1
       WHERE email = ? AND challenge_hash = ? AND ${FRESH}`,
      mine
    );
    const proof = crypto.randomBytes(32).toString('hex');
    const [result] = await db.query(
      `UPDATE email_codes SET proof_hash = ?
       WHERE email = ? AND challenge_hash = ? AND code_hash = ?
         AND attempts <= ${MAX_TRIES} AND ${FRESH}`,
      [hash(proof), ...mine, hash(challenge, code)]
    );
    return result.affectedRows > 0 ? proof : null;
  }

  /**
   * Whether `proof` was given out for this very address.
   * @param {object} [conn] a transaction to look it up in
   */
  async function isConfirmed(email, proof, conn = db) {
    const [[row]] = await conn.query(
      `SELECT id FROM email_codes WHERE email = ? AND proof_hash = ? AND ${KEEP} LIMIT 1`,
      [normalise(email), hash(proof)]
    );
    return Boolean(row);
  }

  /** Forget addresses that are no longer needed. Run by the daily job. */
  const purge = () => db.query(`DELETE FROM email_codes WHERE NOT (${KEEP})`);

  return { send, confirm, isConfirmed, purge };
}

module.exports = { createEmailCodes, mailbox };
