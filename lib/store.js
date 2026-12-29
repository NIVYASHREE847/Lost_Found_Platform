const { DUPLICATE_KEY } = require('./db');

/**
 * Reads and writes for reports and claims.
 *
 * Every submission carries a request_key: a UUID the browser makes up once per
 * form submission and repeats if it has to send the form again. A unique index
 * on it means a retry - ours after a dropped connection, or the visitor
 * pressing the button twice on a bad network - finds the first result instead
 * of creating a second one.
 */

/** The same request_key arrived with different content. */
class RequestConflictError extends Error {
  constructor() {
    super('request_key was already used for a different submission');
    this.name = 'RequestConflictError';
    this.status = 409;
  }
}

/** The proof that came with a report was not given out for its address. */
class EmailNotConfirmedError extends Error {
  constructor() {
    super('email_proof does not match contact_info');
    this.name = 'EmailNotConfirmedError';
    this.status = 400;
  }
}

/**
 * Guard a replay. The key alone must not be enough to read a report's private
 * link back, so what was submitted has to match what is stored as well.
 */
function assertSame(row, value, fields) {
  if (fields.some((field) => String(row[field]) !== String(value[field]))) {
    throw new RequestConflictError();
  }
}

/** Two copies of one request can race; the loser of the index reads the winner. */
async function insertOnce(db, work, findExisting) {
  try {
    return await db.transaction(async (tx) => (await findExisting(tx)) || work(tx));
  } catch (err) {
    if (err.errno !== DUPLICATE_KEY) throw err;
    const existing = await findExisting(db);
    if (!existing) throw err;
    return existing;
  }
}

/* ---------------------------------------------------------------- reports */

const ITEM_FIELDS = [
  'type',
  'item_name',
  'location',
  'date_found_lost',
  'time_found_lost',
  'contact_info',
  'unique_identifiers'
];

/** Coordinates come back as DECIMAL strings, rounded to eight places. */
const samePlace = (a, b) =>
  a === null || b === null ? a === b : Math.abs(Number(a) - Number(b)) < 1e-7;

/**
 * Store a report, and queue its confirmation email in the same transaction so
 * neither can exist without the other. Nothing is ever sent to an email address
 * that is not known to be the reporter's: `checkProof` looks that up, and is
 * null if they chose to post without email. It runs in the transaction, so that
 * it shares its time limit, and after the search for an earlier copy, which
 * stays valid when the proof has run out.
 * @returns {Promise<{id: number, resolveToken: string, imageUrl: string|null,
 *   contactConfirmed: boolean}>}
 */
function createItem(db, { value, imageUrl, requestKey, resolveToken, checkProof = null }) {
  const findExisting = async (conn) => {
    const [[row]] = await conn.query(
      `SELECT id, resolve_token, image_url, latitude, longitude, contact_confirmed,
              ${ITEM_FIELDS.join(', ')}
       FROM items WHERE request_key = ?`,
      [requestKey]
    );
    if (!row) return null;
    assertSame(row, value, ITEM_FIELDS);
    if (!samePlace(row.latitude, value.latitude) || !samePlace(row.longitude, value.longitude)) {
      throw new RequestConflictError();
    }
    return {
      id: row.id,
      resolveToken: row.resolve_token,
      imageUrl: row.image_url,
      contactConfirmed: Boolean(row.contact_confirmed)
    };
  };

  return insertOnce(
    db,
    async (tx) => {
      const contactConfirmed = checkProof !== null;
      if (contactConfirmed && !(await checkProof(tx))) throw new EmailNotConfirmedError();

      const [result] = await tx.query(
        `INSERT INTO items (type, item_name, location, date_found_lost, time_found_lost,
         contact_info, unique_identifiers, image_url, latitude, longitude, resolve_token,
         request_key, contact_confirmed)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          ...ITEM_FIELDS.map((field) => value[field]),
          imageUrl,
          value.latitude,
          value.longitude,
          resolveToken,
          requestKey,
          contactConfirmed ? 1 : 0
        ]
      );
      if (value.contact_kind === 'email' && contactConfirmed) {
        await enqueue(tx, 'REPORT_CONFIRMATION', result.insertId, null);
      }
      return { id: result.insertId, resolveToken, imageUrl, contactConfirmed };
    },
    findExisting
  );
}

const PUBLIC_COLUMNS = `id, type, item_name, location, date_found_lost, time_found_lost,
  unique_identifiers, image_url, status, latitude, longitude, created_at`;

const FEED_PAGE = 200;
const MAX_CLAIMS_SHOWN = 500;

/**
 * One page of open reports, newest first.
 *
 * `before` is the id of the last report already seen. Its creation time is the
 * position, not its id: TiDB hands out ids in blocks per server, so a higher id
 * is not always newer. A report closed in the meantime still marks its place.
 */
async function listOpenItems(db, before = null, limit = FEED_PAGE) {
  const older = `AND (created_at < (SELECT created_at FROM items WHERE id = ?)
    OR (created_at = (SELECT created_at FROM items WHERE id = ?) AND id < ?))`;
  const [rows] = await db.query(
    `SELECT ${PUBLIC_COLUMNS} FROM items WHERE status = 'OPEN' ${before === null ? '' : older}
     ORDER BY created_at DESC, id DESC LIMIT ${Number(limit)}`,
    before === null ? [] : [before, before, before]
  );
  return rows;
}

/** A report and the claims against it, for the holder of its private link. */
async function getReport(db, id, token) {
  const [[item]] = await db.query(
    `SELECT id, type, item_name, location, status FROM items WHERE id = ? AND resolve_token = ?`,
    [id, token]
  );
  if (!item) return null;
  const [claims] = await db.query(
    `SELECT claimant_contact, message, created_at FROM claims
     WHERE item_id = ? ORDER BY created_at DESC, id DESC LIMIT ${MAX_CLAIMS_SHOWN}`,
    [item.id]
  );
  return { item, claims };
}

/**
 * Close a report. Closing twice is not an error: the second request is a
 * refresh, or a retry whose first reply was lost.
 * @returns {Promise<'closed'|'already_closed'|'not_found'>}
 */
async function closeReport(db, id, token) {
  const [result] = await db.query(
    `UPDATE items SET status = 'CLAIMED', resolved_at = CURRENT_TIMESTAMP
     WHERE id = ? AND resolve_token = ? AND status = 'OPEN'`,
    [id, token]
  );
  if (result.affectedRows > 0) return 'closed';
  const [[item]] = await db.query('SELECT id FROM items WHERE id = ? AND resolve_token = ?', [
    id,
    token
  ]);
  return item ? 'already_closed' : 'not_found';
}

/* ----------------------------------------------------------------- claims */

/**
 * Store a claim and queue the emails it causes.
 *
 * The item row is locked while its status is checked, so a claim can never
 * land on a report that is being closed at the same moment. A replay is looked
 * up first: a claim that was accepted stays accepted even if the report has
 * been closed since.
 * @returns {Promise<{outcome: 'stored'|'not_found'|'closed', id?: number}>}
 */
async function createClaim(db, { itemId, value, requestKey, submitterHash }) {
  const findExisting = async (conn) => {
    const [[row]] = await conn.query(
      'SELECT id, item_id, claimant_contact, message FROM claims WHERE request_key = ?',
      [requestKey]
    );
    if (!row) return null;
    assertSame(row, { ...value, item_id: Number(itemId) }, [
      'item_id',
      'claimant_contact',
      'message'
    ]);
    return { outcome: 'stored', id: row.id };
  };

  const claim = await insertOnce(
    db,
    async (tx) => {
      const [[item]] = await tx.query(
        'SELECT id, contact_info, contact_confirmed, status FROM items WHERE id = ? FOR UPDATE',
        [itemId]
      );
      if (!item) return { outcome: 'not_found' };
      if (item.status === 'CLAIMED') return { outcome: 'closed' };

      const [result] = await tx.query(
        `INSERT INTO claims (item_id, claimant_contact, message, submitter_hash, request_key)
         VALUES (?, ?, ?, ?, ?)`,
        [item.id, value.claimant_contact, value.message, submitterHash, requestKey]
      );
      if (item.contact_confirmed && item.contact_info.includes('@')) {
        await enqueue(tx, 'CLAIM_NOTIFICATION', item.id, result.insertId);
      }
      if (value.claimant_kind === 'email') {
        await enqueue(tx, 'CLAIM_RECEIPT', item.id, result.insertId);
      }
      return { outcome: 'stored', id: result.insertId };
    },
    findExisting
  );
  // While this copy waited for the lock, another copy of the same request may
  // have been stored and the report closed after it.
  if (claim.outcome === 'closed') return (await findExisting(db)) || claim;
  return claim;
}

const enqueue = (tx, kind, itemId, claimId) =>
  tx.query('INSERT INTO email_outbox (kind, item_id, claim_id) VALUES (?, ?, ?)', [
    kind,
    itemId,
    claimId
  ]);

module.exports = {
  FEED_PAGE,
  MAX_CLAIMS_SHOWN,
  listOpenItems,
  createItem,
  getReport,
  closeReport,
  createClaim,
  RequestConflictError,
  EmailNotConfirmedError
};
