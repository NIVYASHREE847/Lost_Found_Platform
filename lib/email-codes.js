const crypto = require('crypto');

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
const CODES_PER_HOUR = 3; // to one mailbox, so nobody can flood a stranger's inbox
const VISITOR_PER_DAY = 30; // generous, as a whole campus can share one address
const CODES_PER_DAY = 200; // to everyone; Gmail stops a mailbox at about 500 emails

// A proof lasts as long as its row, so several reports need only one code.
const KEEP = 'created_at > CURRENT_TIMESTAMP - INTERVAL 1 DAY';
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
   * Email a new code. The challenge goes back to the browser that asked and has
   * to come with the code. Without it a stranger who knows the address could
   * use up the guesses of its owner.
   * @returns {Promise<{outcome: 'sent'|'limited'|'unavailable', challenge?: string}>}
   *   limited: this inbox or visitor has had enough codes. unavailable: no email
   *   can be sent at the moment.
   */
  async function send(email, requesterHash = null) {
    if (!mailer.configured) return { outcome: 'unavailable' };
    const address = normalise(email);
    const inbox = mailbox(address);
    const challenge = crypto.randomBytes(32).toString('hex');
    const code = String(crypto.randomInt(1e6)).padStart(6, '0');

    await db.query(`DELETE FROM email_codes WHERE NOT (${KEEP})`);
    const [{ insertId }] = await db.query(
      `INSERT INTO email_codes (email, mailbox, challenge_hash, requester_hash, code_hash)
       VALUES (?, ?, ?, ?, ?)`,
      [address, inbox, hash(challenge), requesterHash, hash(challenge, code)]
    );
    const withdraw = async (outcome) => {
      await db.query('DELETE FROM email_codes WHERE id = ?', [insertId]);
      return { outcome };
    };

    // Counted after inserting, so requests arriving together see each other.
    const [[counts]] = await db.query(
      `SELECT COUNT(*) AS today,
              SUM(mailbox = ? AND created_at > CURRENT_TIMESTAMP - INTERVAL 1 HOUR) AS recent,
              COUNT(IF(requester_hash = ?, 1, NULL)) AS visitor
       FROM email_codes`,
      [inbox, requesterHash]
    );
    if (Number(counts.recent) > CODES_PER_HOUR || Number(counts.visitor) > VISITOR_PER_DAY) {
      return withdraw('limited');
    }
    if (Number(counts.today) > CODES_PER_DAY) {
      console.error('[codes] daily limit reached');
      return withdraw('unavailable');
    }

    const result = await mailer.send({
      to: email,
      ...mailer.confirmationCode(code, CODE_MINUTES)
    });
    return result.sent ? { outcome: 'sent', challenge } : withdraw('unavailable');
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

  /** Whether `proof` was given out for this very address. */
  async function isConfirmed(email, proof) {
    const [[row]] = await db.query(
      `SELECT id FROM email_codes WHERE email = ? AND proof_hash = ? AND ${KEEP} LIMIT 1`,
      [normalise(email), hash(proof)]
    );
    return Boolean(row);
  }

  return { send, confirm, isConfirmed };
}

module.exports = { createEmailCodes, mailbox };
