const net = require('node:net');
const mysql = require('mysql2');

/**
 * Serverless-safe MySQL access for TiDB Serverless.
 *
 * Vercel runs each concurrent request in its own isolate, and every warm
 * isolate holds its own pool. A large connectionLimit therefore multiplies
 * across instances and exhausts the cluster's connection budget, so the limit
 * here is deliberately small and idle sockets are reclaimed quickly.
 *
 * The other half of that environment is that connections die quietly: an
 * isolate is frozen between requests, the server hangs up on the idle socket,
 * and the next visitor is handed a dead one. Everything goes through
 * createDb() below, which retries on a fresh connection instead of turning
 * that into a 500.
 */
const isLocal = (host) => ['localhost', '127.0.0.1', '::1', ''].includes((host || '').trim());

const host = process.env.DB_HOST || 'localhost';

// TiDB Serverless (and every other managed provider) rejects plaintext
// connections. Default SSL on for any non-local host so a missing env var can
// never silently take production down; DB_SSL=false is the explicit override.
const sslEnabled = process.env.DB_SSL ? process.env.DB_SSL !== 'false' : !isLocal(host);

const connectionOptions = {
  host,
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'lost_found_db',
  port: Number(process.env.DB_PORT) || 4000,
  ssl: sslEnabled ? { minVersion: 'TLSv1.3', rejectUnauthorized: true } : undefined,
  connectTimeout: 5000,
  // Timestamps are read and written as UTC whatever the host's own zone is.
  // DATE columns stay plain 'YYYY-MM-DD' strings: turned into a JS Date they
  // become local midnight, which serialises as the previous day anywhere east
  // of Greenwich.
  timezone: 'Z',
  dateStrings: ['DATE']
};

const missingConfig = ['DB_HOST', 'DB_USER', 'DB_PASSWORD', 'DB_NAME'].filter(
  (name) => !process.env[name]
);
if (process.env.NODE_ENV === 'production' && missingConfig.length) {
  console.error(`[db] not configured: ${missingConfig.join(', ')} missing from the environment`);
}

/* ---------------------------------------------------------- classification */

/** The socket failed, or the reply never came. The connection is unusable. */
const CONNECTION_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'EPIPE',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ERR_STREAM_DESTROYED',
  'ERR_STREAM_WRITE_AFTER_END',
  'PROTOCOL_CONNECTION_LOST',
  'PROTOCOL_SEQUENCE_TIMEOUT',
  'DB_ACQUIRE_TIMEOUT'
]);

/** The server answered, and said to try again. The connection is still good. */
const RETRYABLE_ERRNOS = new Set([
  1040, // too many connections
  1053, // server shutdown in progress
  1205, // lock wait timeout
  1213, // deadlock
  8002, // TiDB: SELECT FOR UPDATE write conflict
  8005, // TiDB: write conflict, transaction is stale
  8022, // TiDB: commit failed and was rolled back
  8028, // TiDB: schema changed during the transaction
  9001, // TiDB: PD timeout
  9002, // TiDB: TiKV timeout
  9003, // TiDB: TiKV busy
  9004, // TiDB: resolve lock timeout
  9005, // TiDB: region unavailable
  9007, // TiDB: write conflict
  9008 // TiDB: too many requests to TiKV
]);

const DUPLICATE_KEY = 1062;
const NO_SUCH_TABLE = 1146;

const breaksConnection = (err) => Boolean(err && (err.fatal || CONNECTION_CODES.has(err.code)));

const isTransient = (err) =>
  Boolean(
    err &&
    (CONNECTION_CODES.has(err.code) ||
      RETRYABLE_ERRNOS.has(err.errno) ||
      // Fatal without a server error number: mysql2 itself found the
      // connection closed. A refused login is fatal too, but has a number.
      (err.fatal && !err.errno) ||
      // mysql2 raises this one with no code at all.
      err.message === 'Queue limit reached.')
  );

/**
 * Raised once retries are exhausted. Carries a 503 so the error middleware
 * tells the visitor to try again rather than that something is broken.
 *
 * `uncertain` means a COMMIT, or a statement outside a transaction, was sent
 * and its outcome never came back, so the write may have been applied. Callers
 * must not undo side effects then.
 */
class DbUnavailableError extends Error {
  constructor(cause, uncertain) {
    super(`Database unavailable: ${cause.message}`, { cause });
    this.name = 'DbUnavailableError';
    this.status = 503;
    this.code = cause.code;
    this.uncertain = uncertain;
  }
}

/* ----------------------------------------------------------------- access */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Reject if `promise` takes longer than `ms`.
 *
 * mysql2 has a query timeout of its own, but starts counting only when the
 * query reaches the front of the connection's queue, so one stuck behind an
 * unanswered statement would wait for ever.
 */
function within(ms, promise) {
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(
      () => {
        const err = new Error('The database did not answer in time');
        err.code = 'PROTOCOL_SEQUENCE_TIMEOUT';
        reject(err);
      },
      Math.max(1, ms)
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Wrap a promise pool with timeouts, retries and transactions.
 *
 * Retrying re-runs a statement whose first attempt may have been applied with
 * only the reply lost. Every write in this app is therefore safe to repeat:
 * inserts carry a unique request_key (lib/store.js) and updates are guarded by
 * the state they expect to change. Keep it that way when adding one.
 *
 * The defaults fit inside Vercel's 30 second function limit alongside a photo
 * upload and an SMTP handshake.
 */
function createDb(
  pool,
  { attempts = 3, budgetMs = 10000, queryTimeoutMs = 8000, baseDelayMs = 100 } = {}
) {
  // mysql2 bounds the connect but not the wait for a free pool slot.
  function acquire(ms) {
    return new Promise((resolve, reject) => {
      let expired = false;
      const timer = setTimeout(
        () => {
          expired = true;
          const err = new Error('Timed out waiting for a database connection');
          err.code = 'DB_ACQUIRE_TIMEOUT';
          reject(err);
        },
        Math.max(1, ms)
      );
      pool.getConnection().then(
        (conn) => {
          clearTimeout(timer);
          // Nobody is waiting any more; hand it back rather than leak a slot.
          if (expired) conn.release();
          else resolve(conn);
        },
        (err) => {
          clearTimeout(timer);
          if (!expired) reject(err);
        }
      );
    });
  }

  async function run(work) {
    const deadline = Date.now() + budgetMs;
    const remaining = () => deadline - Date.now();
    let uncertain = false;

    for (let attempt = 1; ; attempt += 1) {
      let conn = null;
      const session = {
        query: (sql, params) =>
          within(Math.min(queryTimeoutMs, remaining()), conn.query(sql, params || [])),
        // Set when the connection must not be reused, whatever the error was.
        discard: false,
        // Set while losing the connection is certain to undo everything.
        undoable: false
      };
      try {
        conn = await acquire(remaining());
        const result = await work(session);
        conn.release();
        return result;
      } catch (err) {
        if (conn) {
          // After a client-side timeout the server is still working and its
          // late reply would land on whoever used the connection next, so it
          // is closed, never returned to the pool.
          if (breaksConnection(err) && !session.undoable) uncertain = true;
          if (session.discard || breaksConnection(err)) conn.destroy();
          else conn.release();
        }
        if (!isTransient(err)) {
          // An earlier attempt may have gone through even if this one was refused.
          if (uncertain) err.uncertain = true;
          throw err;
        }

        // Full jitter, so instances that failed together do not retry together.
        const delay = baseDelayMs * 3 ** (attempt - 1) * (0.5 + Math.random() / 2);
        if (attempt >= attempts || remaining() <= delay) {
          throw new DbUnavailableError(err, uncertain);
        }
        console.warn('[db] retrying', { attempt, code: err.code, errno: err.errno });
        await sleep(delay);
      }
    }
  }

  /** Run one statement. Resolves to mysql2's [rows, fields]. */
  const query = (sql, params) => run((conn) => conn.query(sql, params));

  /**
   * Run `work(tx)` in a transaction on a single connection. The whole callback
   * is repeated on a transient failure, so it must contain nothing but SQL.
   */
  const transaction = (work) =>
    run(async (session) => {
      session.undoable = true;
      await session.query('START TRANSACTION');
      let result;
      try {
        result = await work(session);
      } catch (err) {
        // Releasing a connection with an open transaction would hand its locks
        // to the next request.
        if (!breaksConnection(err)) {
          await session.query('ROLLBACK').catch(() => {
            session.discard = true;
          });
        }
        throw err;
      }
      session.undoable = false;
      session.discard = true; // until the server confirms the transaction ended
      await session.query('COMMIT');
      return result;
    });

  return { query, transaction };
}

/* ------------------------------------------------------------------- pool */

/**
 * A promise pool that sets up every new connection the way the app needs.
 *
 * TiDB Serverless shuts an idle database down. Its gateway still greets a new
 * connection, then leaves the login unanswered until the database has started:
 * two seconds as a rule, but three minutes after a night without visitors.
 * mysql2's connectTimeout ends with the greeting,
 * so such a login would hold its place in the pool for ever, and two of them
 * would keep this instance broken after the database is back. Hence
 * `loginTimeoutMs`, which covers everything up to the first usable moment.
 */
function createPool({ loginTimeoutMs = 9000, ...overrides } = {}) {
  let opened = null;
  const created = mysql.createPool({
    ...connectionOptions,
    waitForConnections: true,
    connectionLimit: Number(process.env.DB_POOL_SIZE) || 2,
    maxIdle: 1,
    idleTimeout: 30000,
    queueLimit: 20,
    stream: ({ config }) => {
      opened = net.connect(config.port, config.host);
      opened.setKeepAlive(true);
      opened.setNoDelay(true);
      return opened;
    },
    ...overrides
  });

  const getConnection = created.getConnection.bind(created);
  created.getConnection = (done) => {
    let timer = null;
    opened = null;
    getConnection((err, conn) => {
      clearTimeout(timer);
      done(err, conn);
    });
    // Set only if the pool had to open a connection for this caller.
    const socket = opened;
    if (!socket) return;
    timer = setTimeout(() => {
      const err = new Error('The database did not answer the login in time');
      err.code = 'ETIMEDOUT';
      socket.destroy(err);
    }, loginTimeoutMs);
  };

  // Queued ahead of the first real statement. The default lock wait is 50
  // seconds, longer than the function may run.
  created.on('connection', (conn) => {
    conn.query("SET time_zone = '+00:00', innodb_lock_wait_timeout = 5", (err) => {
      if (err) console.error('[db] session setup failed', { code: err.code, message: err.message });
    });
  });
  return created.promise();
}

// Built on first use: a pool starts a timer the moment it exists, which would
// keep every script and test that merely loads this file from exiting.
let pool = null;

function getPool() {
  if (!pool) pool = createPool();
  return pool;
}

async function close() {
  const closing = pool;
  pool = null;
  if (closing) await closing.end();
}

/** A single dedicated connection, for scripts that need one session. */
const connect = (overrides = {}) =>
  require('mysql2/promise').createConnection({ ...connectionOptions, ...overrides });

module.exports = {
  db: createDb({ getConnection: () => getPool().getConnection() }),
  close,
  connect,
  createPool,
  createDb,
  DbUnavailableError,
  DUPLICATE_KEY,
  NO_SUCH_TABLE,
  sslEnabled,
  host
};
