/**
 * Boots the real Express app against an in-memory fake of a mysql2 pool, so
 * the suite needs no live TiDB cluster and sends no real email.
 *
 * The fake sits under lib/db rather than in place of it: the retry, timeout
 * and transaction code is what runs in production. It understands only the
 * statements the app sends. Whether TiDB accepts them is test/live's job.
 */
// The rate limiters in server.js skip themselves when NODE_ENV is 'test', and
// the suite deliberately drives the same endpoint many times in a row. Setting
// it here rather than in the npm script keeps `npm test` working on Windows,
// where a VAR=value prefix is not shell syntax.
process.env.NODE_ENV = 'test';

// server.js refuses reports with a 503 when Cloudinary is unconfigured, which
// is the whole point of that guard. The suite exercises a *configured* server,
// so stand in dummy credentials; no upload is ever performed, because the
// tests post JSON rather than multipart.
process.env.CLOUDINARY_CLOUD_NAME = process.env.CLOUDINARY_CLOUD_NAME || 'test-cloud';
process.env.CLOUDINARY_API_KEY = process.env.CLOUDINARY_API_KEY || 'test-key';
process.env.CLOUDINARY_API_SECRET = process.env.CLOUDINARY_API_SECRET || 'test-secret';

const Module = require('module');
const crypto = require('crypto');

/** Proves finder@example.com, the address the tests report with. */
const PROOF = 'f'.repeat(64);
const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

// server.js loads .env. A developer's real credentials have no place in a test
// run, and would undo any variable a test deliberately unsets.
require('dotenv').config = () => ({ parsed: {} });

const dbPath = require.resolve('../lib/db');
const realDb = require('../lib/db');
const storePath = require.resolve('../lib/store');
const mailPath = require.resolve('../lib/mailer');
const serverPath = require.resolve('../server');
const multerPath = require.resolve('multer');
const cloudinaryPath = require.resolve('cloudinary');

/** Install `exports` as the cached copy of an already-resolved module path. */
function stub(path, exports) {
  require.cache[path] = new Module(path, null);
  require.cache[path].filename = path;
  require.cache[path].loaded = true;
  require.cache[path].exports = exports;
}

/**
 * Replace multer with a pass-through that attaches a fixed `req.file`, so the
 * upload-cleanup paths can be exercised without a network round trip to
 * Cloudinary. Only used when a test asks for a file.
 */
function fakeMulter(file, uploadError) {
  const realMulter = require('multer');
  const fake = () => ({
    single: () => (req, res, next) => {
      if (uploadError) return next(uploadError);
      req.file = { ...file };
      next();
    }
  });
  fake.MulterError = realMulter.MulterError;
  return fake;
}

const columnsOf = (text) =>
  text
    .replace(/^SELECT /, '')
    .replace(/ FROM .*$/, '')
    .split(',')
    .map((c) => c.trim());

// Projects exactly the columns the SELECT asks for. Returning whole rows would
// make the "feed hides contact_info" test pass whatever the real query does.
const project = (rows, text) =>
  rows.map((row) => Object.fromEntries(columnsOf(text).map((c) => [c, row[c]])));

const duplicate = () =>
  Object.assign(new Error('Duplicate entry'), { code: 'ER_DUP_ENTRY', errno: 1062 });

/** Run one statement against `state`. */
function execute(state, text, params) {
  const { items, claims, outbox, codes } = state;
  const age = (row) => Date.now() - row.created_at;
  const isDue = (r) =>
    !r.sent_at &&
    r.attempts < 8 &&
    r.next_attempt_at <= Date.now() &&
    (!r.lease_until || r.lease_until < Date.now());

  if (/^SELECT version FROM schema_migrations/.test(text)) {
    if (!state.migrated) {
      throw Object.assign(new Error('no such table'), { code: 'ER_NO_SUCH_TABLE', errno: 1146 });
    }
    return [{ version: params[0] }];
  }
  if (/FROM items WHERE status = 'OPEN'/.test(text)) {
    return project(
      items.filter((i) => i.status === 'OPEN' && (!params.length || i.id < Number(params[0]))),
      text
    );
  }
  if (/FROM items WHERE request_key = \?/.test(text)) {
    return project(
      items.filter((i) => i.request_key === params[0]),
      text
    );
  }
  if (/FROM items WHERE id = \? AND resolve_token = \?/.test(text)) {
    return project(
      items.filter((i) => i.id === Number(params[0]) && i.resolve_token === params[1]),
      text
    );
  }
  if (/FROM items WHERE id = \? FOR UPDATE/.test(text)) {
    return project(
      items.filter((i) => i.id === Number(params[0])),
      text
    );
  }
  if (/^INSERT INTO items/.test(text)) {
    const names = /\(([^)]+)\)/.exec(text)[1].split(',');
    const row = Object.fromEntries(names.map((name, i) => [name.trim(), params[i]]));
    if (items.some((i) => i.request_key === row.request_key)) throw duplicate();
    const id = items.length + 1;
    items.push({ ...row, id, status: 'OPEN', created_at: new Date().toISOString() });
    return { insertId: id };
  }
  if (/^UPDATE items SET status = 'CLAIMED'/.test(text)) {
    const item = items.find(
      (i) => i.id === Number(params[0]) && i.resolve_token === params[1] && i.status === 'OPEN'
    );
    if (item) item.status = 'CLAIMED';
    return { affectedRows: item ? 1 : 0 };
  }
  if (/FROM claims WHERE request_key = \?/.test(text)) {
    return project(
      claims.filter((c) => c.request_key === params[0]),
      text
    );
  }
  if (/FROM claims WHERE item_id = \?/.test(text)) {
    return project(
      claims.filter((c) => c.item_id === params[0]),
      text
    );
  }
  if (/^INSERT INTO claims/.test(text)) {
    const [item_id, claimant_contact, message, submitter_hash, request_key] = params;
    if (claims.some((c) => c.request_key === request_key)) throw duplicate();
    const id = claims.length + 1;
    claims.push({
      id,
      item_id,
      claimant_contact,
      message,
      submitter_hash,
      request_key,
      created_at: new Date()
    });
    return { insertId: id };
  }
  if (/^INSERT INTO email_outbox/.test(text)) {
    const [kind, item_id, claim_id] = params;
    outbox.push({
      id: outbox.length + 1,
      kind,
      item_id,
      claim_id,
      attempts: 0,
      next_attempt_at: 0,
      lease_token: null,
      lease_until: null,
      sent_at: null
    });
    return { insertId: outbox.length };
  }
  if (/^SELECT o\.id/.test(text)) {
    const match = /WHERE o\.id = \?/.test(text)
      ? (r) => r.id === params[0]
      : /WHERE o\.claim_id = \?/.test(text)
        ? (r) => r.claim_id === params[0]
        : (r) => r.item_id === params[0] && r.claim_id === null;
    return outbox.filter(match).map((r) => ({
      ...items.find((i) => i.id === r.item_id),
      ...claims.find((c) => c.id === r.claim_id),
      ...r
    }));
  }
  if (/^SELECT id FROM email_outbox/.test(text))
    return outbox.filter(isDue).map(({ id }) => ({ id }));
  if (/^UPDATE email_outbox SET attempts/.test(text)) {
    const [, lease, id] = params;
    const row = outbox.find((r) => r.id === id && (r.lease_token === lease || isDue(r)));
    if (row) {
      if (row.lease_token !== lease) row.attempts += 1;
      row.lease_token = lease;
      row.lease_until = Date.now() + 60000;
    }
    return { affectedRows: row ? 1 : 0 };
  }
  if (/^UPDATE email_outbox SET sent_at/.test(text)) {
    const row = outbox.find((r) => r.id === params[0] && r.lease_token === params[1]);
    if (row) Object.assign(row, { sent_at: new Date(), lease_until: null });
    return { affectedRows: row ? 1 : 0 };
  }
  if (/^UPDATE email_outbox SET lease_until = NULL/.test(text)) {
    const [last_error, minutes, id, lease] = params;
    const row = outbox.find((r) => r.id === id && r.lease_token === lease);
    if (row) {
      const next_attempt_at = Date.now() + minutes * 60000;
      Object.assign(row, { last_error, next_attempt_at, lease_until: null });
    }
    return { affectedRows: row ? 1 : 0 };
  }
  if (/^DELETE FROM email_codes WHERE NOT/.test(text)) {
    state.codes = codes.filter((c) => age(c) < 86400000);
    return { affectedRows: codes.length - state.codes.length };
  }
  if (/^DELETE FROM email_codes WHERE challenge_hash/.test(text)) {
    state.codes = codes.filter((c) => c.challenge_hash !== params[0] || c.code_hash !== params[1]);
    return { affectedRows: codes.length - state.codes.length };
  }
  if (/^INSERT INTO email_codes/.test(text)) {
    const [challenge_hash, code_hash, email, mailbox, requester_hash] = params;
    if (codes.some((c) => c.challenge_hash === challenge_hash)) throw duplicate();
    codes.push({
      email,
      mailbox,
      challenge_hash,
      requester_hash,
      code_hash,
      proof_hash: null,
      attempts: 0,
      created_at: Date.now()
    });
    return {};
  }
  if (/^SELECT email, code_hash/.test(text)) {
    return codes
      .filter((c) => c.challenge_hash === params[0])
      .map((c) => ({ email: c.email, code_hash: c.code_hash, fresh: age(c) < 600000 ? 1 : 0 }));
  }
  if (/^SELECT COUNT\(\*\) AS everyone/.test(text)) {
    const [requester, mailbox] = params;
    const kept = codes.filter((c) => age(c) < 86400000);
    const inbox = kept.filter((c) => c.mailbox === mailbox && age(c) < 3600000);
    const own = (c) => c.requester_hash === requester;
    return [
      {
        everyone: kept.length,
        visitor: kept.filter(own).length,
        inbox: inbox.length,
        own: inbox.filter(own).length
      }
    ];
  }
  if (/^UPDATE email_codes SET attempts/.test(text)) {
    const [email, challenge] = params;
    const mine = codes.filter(
      (c) => c.email === email && c.challenge_hash === challenge && age(c) < 600000
    );
    mine.forEach((c) => (c.attempts += 1));
    return { affectedRows: mine.length };
  }
  if (/^UPDATE email_codes SET proof_hash/.test(text)) {
    const [proof_hash, email, challenge, code_hash] = params;
    const mine = codes.filter(
      (c) =>
        c.email === email &&
        c.challenge_hash === challenge &&
        c.code_hash === code_hash &&
        c.attempts <= 5 &&
        age(c) < 600000
    );
    mine.forEach((c) => (c.proof_hash = proof_hash));
    return { affectedRows: mine.length };
  }
  if (/^SELECT id FROM email_codes/.test(text)) {
    return codes.filter(
      (c) => c.email === params[0] && c.proof_hash === params[1] && age(c) < 86400000
    );
  }
  throw new Error('Unhandled SQL in test fake: ' + text.slice(0, 80));
}

const TABLES = ['items', 'claims', 'outbox'];

/**
 * A stand-in for a mysql2 promise pool.
 *
 * `state.faults` breaks statements on purpose. Each entry fails the next
 * `times` statements matching `match` with `code` or `errno`. With `after` the
 * statement takes effect first and only its reply is lost, which is the case
 * that makes careless retries create duplicates. `then` is the next fault to
 * arm once this one has fired. `hang` never answers at all.
 */
function fakePool(state) {
  const connect = () => {
    let snapshot = null;
    const rollback = () => {
      if (snapshot) Object.assign(state, snapshot);
      snapshot = null;
    };
    const apply = (text, params) => {
      if (text === 'START TRANSACTION') {
        snapshot = structuredClone(Object.fromEntries(TABLES.map((t) => [t, state[t]])));
        return {};
      }
      if (text === 'COMMIT') {
        snapshot = null;
        return {};
      }
      if (text === 'ROLLBACK') {
        rollback();
        return {};
      }
      return execute(state, text, params);
    };
    return {
      async query(sql, params = []) {
        const text = sql.replace(/\s+/g, ' ').trim();
        state.log.push(text);
        const fault = state.faults.find((f) => f.times > 0 && f.match.test(text));
        if (fault) {
          fault.times -= 1;
          if (fault.after) apply(text, params);
          if (fault.then) state.faults.push({ times: 1, ...fault.then });
          if (fault.hang) return new Promise(() => {});
          throw Object.assign(new Error('deep internal detail'), {
            code: fault.code,
            errno: fault.errno,
            fatal: fault.fatal
          });
        }
        return [apply(text, params)];
      },
      release() {
        if (snapshot) throw new Error('a connection was released with a transaction open');
        state.released += 1;
      },
      destroy() {
        rollback(); // what the server does when a client disappears
        state.destroyed_connections += 1;
      }
    };
  };
  return { getConnection: async () => connect() };
}

/**
 * @param {object} [options]
 * @param {object[]} [options.items] reports that already exist
 * @param {object[]} [options.faults] see fakePool
 * @param {'ok'|'fail'|'slow'|'off'} [options.mail] how the mail server behaves
 */
function makeApp({
  items = [],
  faults = [],
  failQuery = false,
  file = null,
  uploadError = null,
  mail = 'ok',
  migrated = true
} = {}) {
  const state = {
    items: items.map((it, i) => ({
      id: i + 1,
      status: 'OPEN',
      resolve_token: 'a'.repeat(64),
      contact_info: 'finder@example.com',
      contact_confirmed: 1,
      latitude: null,
      longitude: null,
      created_at: new Date().toISOString(),
      ...it
    })),
    claims: [],
    outbox: [],
    codes: [
      {
        id: 1,
        email: 'finder@example.com',
        code_hash: null,
        proof_hash: sha256(PROOF),
        attempts: 0,
        created_at: Date.now() - 2 * 3600000
      }
    ],
    sent: [],
    destroyed: [],
    log: [],
    released: 0,
    destroyed_connections: 0,
    migrated,
    mail,
    faults: failQuery
      ? [{ match: /./, code: 'ECONNREFUSED', times: Infinity }]
      : faults.map((f) => ({ times: 1, ...f }))
  };

  // Replace the dependency modules with fakes, then load a fresh copy of the
  // app so it binds to them.
  const realMulter = file || uploadError ? fakeMulter(file, uploadError) : null;
  const realCloudinary = require('cloudinary');

  for (const p of [dbPath, storePath, mailPath, serverPath, multerPath, cloudinaryPath]) {
    delete require.cache[p];
  }

  // Real wrapper, fake pool. The short times only keep the suite quick.
  const db = realDb.createDb(fakePool(state), { baseDelayMs: 1, queryTimeoutMs: 200 });
  stub(dbPath, { ...realDb, db });

  const realMailer = require('../lib/mailer');
  stub(mailPath, {
    ...realMailer,
    configured: mail !== 'off',
    send: async (msg) => {
      if (state.mail === 'slow') return { sent: false, reason: 'send_failed', uncertain: true };
      if (state.mail !== 'ok') return { sent: false, reason: 'send_failed' };
      state.sent.push(msg);
      return { sent: true, id: 'test' };
    }
  });

  // Record every Cloudinary deletion so the orphan-cleanup paths are testable.
  stub(cloudinaryPath, {
    ...realCloudinary,
    v2: {
      ...realCloudinary.v2,
      config: () => {},
      uploader: {
        ...realCloudinary.v2.uploader,
        destroy: async (publicId) => {
          state.destroyed.push(publicId);
          return { result: 'ok' };
        }
      }
    }
  });

  if (realMulter) stub(multerPath, realMulter);

  const app = require('../server');
  return { app, state, db };
}

module.exports = { makeApp, PROOF };
