/**
 * Boots the real Express app against an in-memory fake of lib/db, so the
 * smoke tests exercise routing, validation, privacy and error handling
 * without needing a live TiDB cluster or sending real email.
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

const dbPath = require.resolve('../lib/db');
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
function fakeMulter(file) {
  const realMulter = require('multer');
  const fake = () => ({
    single: () => (req, res, next) => {
      req.file = { ...file };
      next();
    }
  });
  fake.MulterError = realMulter.MulterError;
  return fake;
}

function makeApp({ items = [], failQuery = false, file = null } = {}) {
  const state = {
    items: items.map((it, i) => ({
      id: i + 1,
      status: 'OPEN',
      resolve_token: 'a'.repeat(64),
      contact_info: 'finder@example.com',
      latitude: null,
      longitude: null,
      created_at: new Date().toISOString(),
      ...it
    })),
    claims: [],
    sent: [],
    destroyed: []
  };

  const query = async (sql, params = []) => {
    if (failQuery)
      throw Object.assign(new Error('ECONNREFUSED deep internal detail'), { code: 'ECONNREFUSED' });
    const text = String(sql).replace(/\s+/g, ' ');

    if (/^SELECT 1/.test(text)) return [[{ 1: 1 }]];

    if (/FROM items WHERE status = 'OPEN'/.test(text)) {
      // Project exactly the columns the SELECT asks for. Returning whole rows
      // here would make the "feed hides contact_info" test pass no matter what
      // the real query does.
      const columns = text
        .replace(/^SELECT /, '')
        .replace(/ FROM items.*$/, '')
        .split(',')
        .map((c) => c.trim());
      return [
        state.items
          .filter((i) => i.status === 'OPEN')
          .map((row) => Object.fromEntries(columns.map((c) => [c, row[c]])))
      ];
    }
    if (/FROM items WHERE id = \?/.test(text)) {
      return [state.items.filter((i) => i.id === Number(params[0]))];
    }
    if (/^INSERT INTO items/.test(text)) {
      const id = state.items.length + 1;
      state.items.push({
        id,
        type: params[0],
        item_name: params[1],
        location: params[2],
        date_found_lost: params[3],
        time_found_lost: params[4],
        contact_info: params[5],
        unique_identifiers: params[6],
        image_url: params[7],
        latitude: params[8],
        longitude: params[9],
        resolve_token: params[10],
        status: 'OPEN',
        created_at: new Date().toISOString()
      });
      return [{ insertId: id }];
    }
    if (/^INSERT INTO claims/.test(text)) {
      state.claims.push({
        item_id: params[0],
        claimant_contact: params[1],
        message: params[2],
        submitter_hash: params[3]
      });
      return [{ insertId: state.claims.length }];
    }
    if (/^UPDATE items SET status = 'CLAIMED'/.test(text)) {
      const item = state.items.find(
        (i) => i.id === Number(params[0]) && i.resolve_token === params[1] && i.status === 'OPEN'
      );
      if (item) item.status = 'CLAIMED';
      return [{ affectedRows: item ? 1 : 0 }];
    }
    if (/^DELETE FROM/.test(text)) return [{ affectedRows: 0 }];
    throw new Error('Unhandled SQL in test fake: ' + text.slice(0, 80));
  };

  // Replace the dependency modules with fakes, then load a fresh copy of the
  // app so it binds to them.
  const realMulter = file ? fakeMulter(file) : null;
  const realCloudinary = require('cloudinary');

  for (const p of [dbPath, mailPath, serverPath, multerPath, cloudinaryPath]) {
    delete require.cache[p];
  }

  stub(dbPath, { db: { query }, sslEnabled: true, host: 'test' });

  const realMailer = require('../lib/mailer');
  stub(mailPath, {
    ...realMailer,
    configured: true,
    send: async (msg) => {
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
  return { app, state };
}

module.exports = { makeApp };
