require('dotenv').config();

const path = require('path');
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const multer = require('multer');
const cloudinary = require('cloudinary').v2;
const { CloudinaryStorage } = require('multer-storage-cloudinary');

const { db } = require('./lib/db');
const { validateItem, validateClaim, validId } = require('./lib/validate');
const mailer = require('./lib/mailer');

const app = express();
const PORT = process.env.PORT || 3000;

// Vercel terminates TLS upstream; without this, req.ip is the proxy address
// and every visitor shares one rate-limit bucket.
app.set('trust proxy', 1);

/* ---------------------------------------------------------------- security */

// Leaflet is served from public/vendor, not a CDN: an unreachable unpkg.com
// used to leave the map a blank bordered box with nothing in the UI to say
// why. The only third-party map origins left are Google's, and those are
// reached solely when GOOGLE_MAPS_API_KEY is configured.
const GOOGLE_MAPS_ORIGINS = {
  script: ['https://maps.googleapis.com'],
  style: ['https://fonts.googleapis.com'],
  font: ['https://fonts.gstatic.com'],
  img: [
    'https://maps.googleapis.com',
    'https://maps.gstatic.com',
    'https://*.googleapis.com',
    'https://*.gstatic.com',
    'https://*.ggpht.com',
    'https://*.google.com'
  ],
  connect: ['https://maps.googleapis.com']
};

app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        // 'unsafe-inline' covers the pre-paint theme script in index.html,
        // which must run before first paint to avoid a flash of the wrong
        // theme and so cannot be deferred to an external file.
        scriptSrc: ["'self'", "'unsafe-inline'", ...GOOGLE_MAPS_ORIGINS.script],
        styleSrc: ["'self'", "'unsafe-inline'", ...GOOGLE_MAPS_ORIGINS.style],
        fontSrc: ["'self'", ...GOOGLE_MAPS_ORIGINS.font],
        imgSrc: [
          "'self'",
          'data:',
          'blob:',
          'https://res.cloudinary.com',
          'https://*.tile.openstreetmap.org',
          ...GOOGLE_MAPS_ORIGINS.img
        ],
        connectSrc: ["'self'", ...GOOGLE_MAPS_ORIGINS.connect],
        // The Maps JS API spins up its renderer in a blob worker.
        workerSrc: ["'self'", 'blob:'],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"]
      }
    },
    // Cross-origin isolation would block the map assets above.
    crossOriginEmbedderPolicy: false
  })
);

app.use(cors({ origin: process.env.CORS_ORIGIN || true, methods: ['GET', 'POST'] }));
app.use(express.json({ limit: '32kb' }));
app.use(express.urlencoded({ extended: false, limit: '32kb' }));

const limiter = (windowMs, max, message) =>
  rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: message },
    // The suite deliberately drives the same endpoint many times in a row.
    // Gated on NODE_ENV so this can never be switched off in production.
    skip: () => process.env.NODE_ENV === 'test'
  });

// NOTE: the default store is per-instance memory. On Vercel each warm isolate
// keeps its own counters, so these are a speed bump against casual scripted
// abuse, not a hard global cap. See README for the Redis-backed upgrade.
const readLimiter = limiter(60000, 120, 'Too many requests. Try again shortly.');
const writeLimiter = limiter(
  15 * 60000,
  5,
  'Too many reports from this address. Try again in 15 minutes.'
);
const claimLimiter = limiter(
  15 * 60000,
  10,
  'Too many claims from this address. Try again in 15 minutes.'
);
// Health runs a database round trip per hit against a pool only DB_POOL_SIZE
// connections wide, so it is capped too - loosely, since real monitors poll
// every 30 to 60 seconds.
const healthLimiter = limiter(60000, 30, 'Too many requests. Try again shortly.');

/* ----------------------------------------------------------------- statics */

app.use(
  express.static(path.join(__dirname, 'public'), {
    setHeaders: (res, filePath) => {
      if (filePath.endsWith('manifest.json')) {
        res.setHeader('Content-Type', 'application/manifest+json');
      }
      // The service worker must never be served stale or it can pin an old
      // build in place indefinitely.
      if (filePath.endsWith('sw.js')) res.setHeader('Cache-Control', 'no-cache');
    }
  })
);

/* ----------------------------------------------------------------- uploads */

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET
});

// A photo is mandatory on a report, and every photo goes to Cloudinary, so
// without these three variables the report form cannot accept a single
// submission. Checked up front: the failure is a misconfigured server, not a
// bad request, and it must not masquerade as a transient upload error the
// visitor can retry away.
const uploadsConfigured = Boolean(
  process.env.CLOUDINARY_CLOUD_NAME &&
  process.env.CLOUDINARY_API_KEY &&
  process.env.CLOUDINARY_API_SECRET
);

if (!uploadsConfigured) {
  console.warn('[upload] CLOUDINARY_* not set - reports will be refused with 503');
}

class UploadError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UploadError';
    this.status = 400;
  }
}

const ALLOWED_MIME = new Set(['image/jpeg', 'image/png', 'image/webp']);
// Vercel caps serverless request bodies at 4.5 MB; stay clear of the ceiling
// so oversized uploads fail as a readable JSON error, not an opaque 413.
const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;

const upload = multer({
  storage: new CloudinaryStorage({
    cloudinary,
    params: {
      folder: 'lost_found_platform',
      allowed_formats: ['jpg', 'jpeg', 'png', 'webp'],
      transformation: [{ width: 1600, height: 1600, crop: 'limit', quality: 'auto:good' }]
    }
  }),
  limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 20 },
  // Reject by declared type before a single byte reaches Cloudinary.
  fileFilter: (req, file, cb) => {
    if (!ALLOWED_MIME.has(file.mimetype)) {
      return cb(new UploadError('Only JPEG, PNG and WebP images are accepted.'));
    }
    cb(null, true);
  }
});

/**
 * multer-storage-cloudinary uploads the image as part of parsing the request,
 * so by the time a route body runs the asset already exists. A request that is
 * rejected after that point leaves behind an asset no database row will ever
 * reference again - invisible to the app, and billable storage for good.
 *
 * Best effort: a failed cleanup is logged and swallowed, so it can never mask
 * the error that triggered it.
 */
const discardUpload = async (file) => {
  if (!file || !file.filename) return;
  try {
    await cloudinary.uploader.destroy(file.filename);
  } catch (err) {
    console.error('[upload] orphan cleanup failed', {
      public_id: file.filename,
      message: err.message
    });
  }
};

/** Run multer and convert its errors into clean 400s instead of crashes. */
const handleUpload = (req, res, next) => {
  if (!uploadsConfigured) {
    return res.status(503).json({
      error: 'Photo uploads are not configured on this server, so reports cannot be accepted yet.'
    });
  }
  return upload.single('image')(req, res, (err) => {
    if (!err) return next();
    if (err instanceof multer.MulterError) {
      const msg =
        err.code === 'LIMIT_FILE_SIZE'
          ? 'Image is larger than 4 MB. Please choose a smaller photo.'
          : 'Image upload rejected.';
      return res.status(400).json({ error: msg });
    }
    if (err instanceof UploadError) return res.status(400).json({ error: err.message });
    console.error('[upload] cloudinary failure', { message: err.message });
    return res.status(502).json({ error: 'Image upload failed. Please try again.' });
  });
};

/* ------------------------------------------------------------------- utils */

/**
 * Wrap an async handler so a rejected promise reaches the error middleware
 * instead of terminating the process.
 */
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const PUBLIC_COLUMNS = `id, type, item_name, location, date_found_lost, time_found_lost,
  unique_identifiers, image_url, status, latitude, longitude, created_at`;

// A known salt makes these hashes reversible: the whole IPv4 space is 2^32
// values, which is minutes of brute force against a constant anyone can read
// in this file, and the 32-hex truncation does not hide an input space that
// small. db/schema.sql promises this column cannot re-identify anyone, so a
// real secret is mandatory wherever that promise matters.
if (!process.env.IP_SALT) {
  const message =
    'IP_SALT is not set. Submitter hashes would be reversible against a published default.';
  // Fail fast rather than warn: a warning in a serverless log goes unread,
  // and every claim written under a bad salt stays compromised afterwards.
  if (process.env.NODE_ENV === 'production') throw new Error(message);
  console.warn(`[privacy] ${message} Using a random per-process salt.`);
}

// Random per process when unset. Hashes then stop correlating across
// restarts, which costs nothing in development and beats a known constant.
const IP_SALT = process.env.IP_SALT || crypto.randomBytes(32).toString('hex');

const hashIp = (ip) =>
  crypto
    .createHash('sha256')
    .update(String(ip) + IP_SALT)
    .digest('hex')
    .slice(0, 32);

const baseUrl = (req) => process.env.PUBLIC_BASE_URL || `${req.protocol}://${req.get('host')}`;

const page = (title, body, extra = '') => `<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} - Inocreal</title>
<style>body{font-family:system-ui,sans-serif;background:#0f172a;color:#f8fafc;display:grid;
place-items:center;min-height:100vh;margin:0;padding:24px;text-align:center}
a{color:#7dd3fc}main{max-width:32rem}
button{font:inherit;background:#0284c7;color:#fff;border:0;border-radius:6px;
padding:12px 22px;cursor:pointer}</style>
<main><h1>${title}</h1><p>${body}</p>${extra}<p><a href="/">Back to Inocreal</a></p></main>`;

/* ------------------------------------------------------------------ routes */

/**
 * Public front-end configuration.
 *
 * The Maps key here is a *browser* key. Browser keys are designed to be
 * visible - the protection is the HTTP-referrer restriction set on the key in
 * the Google Cloud console, not secrecy. Never put a server key in this
 * response. When the variable is unset the front end falls back to the
 * self-hosted Leaflet build, so the map still works with nothing configured.
 */
app.get(
  '/api/config',
  readLimiter,
  wrap(async (req, res) => {
    const key = (process.env.GOOGLE_MAPS_API_KEY || '').trim();
    res.set('Cache-Control', 'public, max-age=300');
    res.json({
      maps_provider: key ? 'google' : 'osm',
      maps_api_key: key,
      maps_map_id: (process.env.GOOGLE_MAPS_MAP_ID || '').trim()
    });
  })
);

app.get(
  '/api/health',
  healthLimiter,
  wrap(async (req, res) => {
    await db.query('SELECT 1');
    res.json({ ok: true, mail: mailer.configured, uploads: uploadsConfigured });
  })
);

/**
 * Public feed. Deliberately omits contact_info and resolve_token, and hides
 * items that have already been reunited with their owner.
 */
app.get(
  '/api/items',
  readLimiter,
  wrap(async (req, res) => {
    const [rows] = await db.query(
      `SELECT ${PUBLIC_COLUMNS} FROM items WHERE status = 'OPEN' ORDER BY created_at DESC LIMIT 200`
    );
    res.json(rows);
  })
);

app.post(
  '/api/items',
  writeLimiter,
  handleUpload,
  wrap(async (req, res) => {
    const { errors, value } = validateItem(req.body || {});
    if (errors.length) {
      await discardUpload(req.file);
      return res.status(400).json({ error: errors[0], errors });
    }

    const imageUrl = req.file ? req.file.path : null;
    const resolveToken = crypto.randomBytes(32).toString('hex');

    let result;
    try {
      [result] = await db.query(
        `INSERT INTO items (type, item_name, location, date_found_lost, time_found_lost,
         contact_info, unique_identifiers, image_url, latitude, longitude, resolve_token)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          value.type,
          value.item_name,
          value.location,
          value.date_found_lost,
          value.time_found_lost,
          value.contact_info,
          value.unique_identifiers,
          imageUrl,
          value.latitude,
          value.longitude,
          resolveToken
        ]
      );
    } catch (err) {
      // No row means nothing will ever point at the image either.
      await discardUpload(req.file);
      throw err;
    }

    // Email is best-effort: a mail outage must not lose a report that is
    // already committed, but the response says plainly whether it went out.
    let emailed = false;
    if (value.contact_kind === 'email') {
      const resolveUrl = `${baseUrl(req)}/api/items/${result.insertId}/resolve?token=${resolveToken}`;
      const mail = mailer.reportConfirmation(value, resolveUrl);
      emailed = (await mailer.send({ to: value.contact_info, ...mail })).sent;
    }

    res.status(201).json({
      message: 'Item reported successfully',
      id: result.insertId,
      confirmation_email_sent: emailed
    });
  })
);

/**
 * Claim relay. The claimant's message is forwarded to the reporter by email;
 * the reporter's contact details never enter a response body.
 */
app.post(
  '/api/items/:id/claim',
  claimLimiter,
  wrap(async (req, res) => {
    if (!validId(req.params.id)) return res.status(400).json({ error: 'Invalid item id' });

    const { errors, value } = validateClaim(req.body || {});
    if (errors.length) return res.status(400).json({ error: errors[0], errors });

    const [rows] = await db.query(
      'SELECT id, type, item_name, location, contact_info, status FROM items WHERE id = ?',
      [req.params.id]
    );
    const item = rows[0];
    if (!item) return res.status(404).json({ error: 'Item not found' });
    if (item.status === 'CLAIMED') {
      return res.status(409).json({ error: 'This item is already closed.' });
    }

    await db.query(
      'INSERT INTO claims (item_id, claimant_contact, message, submitter_hash) VALUES (?, ?, ?, ?)',
      [item.id, value.claimant_contact, value.message, hashIp(req.ip)]
    );

    let delivered = false;
    if (item.contact_info.includes('@')) {
      const mail = mailer.claimNotification(item, value);
      delivered = (await mailer.send({ to: item.contact_info, ...mail })).sent;
    }
    if (value.claimant_kind === 'email') {
      await mailer.send({ to: value.claimant_contact, ...mailer.claimReceipt(item) });
    }

    res.status(201).json({
      message: delivered
        ? 'Your message was sent to the person who reported this item.'
        : 'Your claim was recorded. We will pass it on as soon as we can reach them.',
      delivered
    });
  })
);

const NOT_FOUND_PAGE = page('Page not found', 'That page does not exist.');
const INVALID_LINK = page('Invalid link', 'That link is not valid.');
const NOTHING_TO_CLOSE = page(
  'Nothing to close',
  'This report is already closed, or the link is not valid.'
);

const validToken = (value) => /^[a-f0-9]{64}$/.test(value);

/**
 * Confirmation page for the "mark as claimed" link emailed to the reporter.
 *
 * This is deliberately a read-only GET. Mail security gateways, link preview
 * generators and browser prefetch all fetch URLs that arrive by email, and
 * when the close lived on this GET every report closed itself the moment the
 * confirmation mail was scanned - with no click from the reporter and no way
 * back, since the token is single use. The write now sits behind the POST
 * below, which a scanner will not submit.
 */
app.get(
  '/api/items/:id/resolve',
  readLimiter,
  wrap(async (req, res) => {
    const token = String(req.query.token || '');
    if (!validId(req.params.id) || !validToken(token)) {
      return res.status(400).type('html').send(INVALID_LINK);
    }

    // Both values are pattern-checked above, so neither can break out of the
    // attribute it is written into.
    res.type('html').send(
      page(
        'Close this report?',
        'This marks the item as claimed and removes it from the public feed. It cannot be undone.',
        `<form method="post" action="/api/items/${req.params.id}/resolve">
  <input type="hidden" name="token" value="${token}">
  <button type="submit">Yes, mark as claimed</button>
</form>`
      )
    );
  })
);

/** Close a report. Authorised by the capability token emailed to the reporter. */
app.post(
  '/api/items/:id/resolve',
  writeLimiter,
  wrap(async (req, res) => {
    const token = String((req.body || {}).token || '');
    if (!validId(req.params.id) || !validToken(token)) {
      return res.status(400).type('html').send(INVALID_LINK);
    }

    const [result] = await db.query(
      `UPDATE items SET status = 'CLAIMED', resolved_at = CURRENT_TIMESTAMP
       WHERE id = ? AND resolve_token = ? AND status = 'OPEN'`,
      [req.params.id, token]
    );

    if (result.affectedRows === 0) {
      return res.status(404).type('html').send(NOTHING_TO_CLOSE);
    }

    res
      .type('html')
      .send(
        page(
          'Report closed',
          'Thanks - this item is now marked as claimed and has been removed from the public feed.'
        )
      );
  })
);

/* --------------------------------------------------------- error handling */

app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

// Only /api/* above answers an unknown path. Everything else fell through to
// Express's built-in "Cannot GET /x" page - and vercel.json rewrites every
// path to this function, so that bare default was what production served. A
// real navigation gets the styled shell instead.
//
// Still a 404, deliberately: a soft 200 would have crawlers index every typo
// as a real page.
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  // A fetch or curl asking for JSON should not receive an HTML body.
  if (!req.accepts('html')) return next();
  res.status(404).type('html').send(NOT_FOUND_PAGE);
});

// Errors thrown by the body parsers carry a 4xx status and an internal
// message - raw V8 parser output, for instance - so the status alone is not
// enough to decide a message is safe to echo. Route handlers send their own
// worded responses, so anything that reaches this middleware was thrown and
// gets a generic message chosen by status instead.
const CLIENT_ERRORS = {
  400: 'That request could not be read. Please check the form and try again.',
  413: 'That request was too large.',
  415: 'That content type is not supported.'
};

// Last line of defence. Anything thrown anywhere above lands here - internal
// messages are logged, never returned to the caller.
app.use((err, req, res, _next) => {
  const status = err.status || err.statusCode || 500;
  console.error('[error]', {
    path: req.path,
    status,
    type: err.type,
    message: err.message,
    code: err.code
  });
  if (res.headersSent) return;
  res.status(status).json({
    error: CLIENT_ERRORS[status] || 'Something went wrong on our end. Please try again.'
  });
});

// A crash in a callback would otherwise take the whole function down silently.
process.on('unhandledRejection', (reason) => console.error('[fatal] unhandled rejection', reason));
process.on('uncaughtException', (err) => console.error('[fatal] uncaught exception', err));

if (require.main === module) {
  app.listen(PORT, () => console.log(`Server running on http://localhost:${PORT}`));
}

module.exports = app;
