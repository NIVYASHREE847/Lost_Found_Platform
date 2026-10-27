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

/** Run multer and convert its errors into clean 400s instead of crashes. */
const handleUpload = (req, res, next) =>
  upload.single('image')(req, res, (err) => {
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

/* ------------------------------------------------------------------- utils */

/**
 * Wrap an async handler so a rejected promise reaches the error middleware
 * instead of terminating the process.
 */
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const PUBLIC_COLUMNS = `id, type, item_name, location, date_found_lost, time_found_lost,
  unique_identifiers, image_url, status, latitude, longitude, created_at`;

const IP_SALT = process.env.IP_SALT || 'inocreal-default-salt';

const hashIp = (ip) =>
  crypto
    .createHash('sha256')
    .update(String(ip) + IP_SALT)
    .digest('hex')
    .slice(0, 32);

const baseUrl = (req) => process.env.PUBLIC_BASE_URL || `${req.protocol}://${req.get('host')}`;

const page = (title, body) => `<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} - Inocreal</title>
<style>body{font-family:system-ui,sans-serif;background:#0f172a;color:#f8fafc;display:grid;
place-items:center;min-height:100vh;margin:0;padding:24px;text-align:center}
a{color:#7dd3fc}main{max-width:32rem}</style>
<main><h1>${title}</h1><p>${body}</p><p><a href="/">Back to Inocreal</a></p></main>`;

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
  wrap(async (req, res) => {
    await db.query('SELECT 1');
    res.json({ ok: true, mail: mailer.configured });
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
    if (errors.length) return res.status(400).json({ error: errors[0], errors });

    const imageUrl = req.file ? req.file.path : null;
    const resolveToken = crypto.randomBytes(32).toString('hex');

    const [result] = await db.query(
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

/** Close a report. Authorised by the capability token emailed to the reporter. */
app.get(
  '/api/items/:id/resolve',
  writeLimiter,
  wrap(async (req, res) => {
    const token = String(req.query.token || '');
    if (!validId(req.params.id) || !/^[a-f0-9]{64}$/.test(token)) {
      return res.status(400).type('html').send(page('Invalid link', 'That link is not valid.'));
    }

    const [result] = await db.query(
      `UPDATE items SET status = 'CLAIMED', resolved_at = CURRENT_TIMESTAMP
       WHERE id = ? AND resolve_token = ? AND status = 'OPEN'`,
      [req.params.id, token]
    );

    if (result.affectedRows === 0) {
      return res
        .status(404)
        .type('html')
        .send(page('Nothing to close', 'This report is already closed, or the link is not valid.'));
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

// Last line of defence. Anything thrown anywhere above lands here and becomes
// a generic 500 - internal messages are logged, never returned to the caller.
app.use((err, req, res, _next) => {
  const status = err.status || 500;
  console.error('[error]', { path: req.path, status, message: err.message, code: err.code });
  if (res.headersSent) return;
  res.status(status).json({
    error: status === 500 ? 'Something went wrong on our end. Please try again.' : err.message
  });
});

// A crash in a callback would otherwise take the whole function down silently.
process.on('unhandledRejection', (reason) => console.error('[fatal] unhandled rejection', reason));
process.on('uncaughtException', (err) => console.error('[fatal] uncaught exception', err));

if (require.main === module) {
  app.listen(PORT, () => console.log(`Server running on http://localhost:${PORT}`));
}

module.exports = app;
