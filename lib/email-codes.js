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
const CODES_PER_HOUR = 3; // to one address, so nobody can flood a stranger's inbox
const CODES_PER_DAY = 200; // to everyone; Gmail stops a mailbox at about 500 emails

// A proof lasts as long as its row, so several reports need only one code.
const KEEP = 'created_at > CURRENT_TIMESTAMP - INTERVAL 1 DAY';
const FRESH = `created_at > CURRENT_TIMESTAMP - INTERVAL ${CODE_MINUTES} MINUTE`;

const hash = (...parts) => crypto.createHash('sha256').update(parts.join('\n')).digest('hex');
const normalise = (email) => email.trim().toLowerCase();

function createEmailCodes({ db, mailer }) {
  /**
   * Email a new code.
   * @returns {Promise<'sent'|'limited'|'unavailable'>} limited: this address has
   *   had enough of them. unavailable: no email can be sent at the moment.
   */
  async function send(email) {
    if (!mailer.configured) return 'unavailable';
    const address = normalise(email);
    const code = String(crypto.randomInt(1e6)).padStart(6, '0');

    await db.query(`DELETE FROM email_codes WHERE NOT (${KEEP})`);
    const [{ insertId }] = await db.query(
      'INSERT INTO email_codes (email, code_hash) VALUES (?, ?)',
      [address, hash(address, code)]
    );
    const withdraw = () => db.query('DELETE FROM email_codes WHERE id = ?', [insertId]);

    // Counted after inserting, so requests arriving together see each other.
    const [[{ today, recent }]] = await db.query(
      `SELECT COUNT(*) AS today,
              SUM(email = ? AND created_at > CURRENT_TIMESTAMP - INTERVAL 1 HOUR) AS recent
       FROM email_codes`,
      [address]
    );
    if (Number(recent) > CODES_PER_HOUR) {
      await withdraw();
      return 'limited';
    }
    if (Number(today) > CODES_PER_DAY) {
      console.error('[codes] daily limit reached');
      await withdraw();
      return 'unavailable';
    }

    const result = await mailer.send({
      to: email,
      ...mailer.confirmationCode(code, CODE_MINUTES)
    });
    if (result.sent) return 'sent';
    await withdraw();
    return 'unavailable';
  }

  /**
   * Exchange a code for a proof.
   * @returns {Promise<string|null>} null if it is wrong, too old, or guessed at too often
   */
  async function confirm(email, code) {
    const address = normalise(email);
    // Counted before comparing. The other way round, many guesses sent at the
    // same moment would all be compared before the first one was counted.
    await db.query(`UPDATE email_codes SET attempts = attempts + 1 WHERE email = ? AND ${FRESH}`, [
      address
    ]);
    const proof = crypto.randomBytes(32).toString('hex');
    const [result] = await db.query(
      `UPDATE email_codes SET proof_hash = ?
       WHERE email = ? AND code_hash = ? AND attempts <= ${MAX_TRIES} AND ${FRESH}`,
      [hash(proof), address, hash(address, code)]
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

module.exports = { createEmailCodes, MAX_TRIES, CODES_PER_HOUR };
