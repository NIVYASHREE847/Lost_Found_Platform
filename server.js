require('dotenv').config();

const path = require('path');
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
const multer = require('multer');
const cloudinary = require('cloudinary').v2;
const { CloudinaryStorage } = require('multer-storage-cloudinary');

const { db, close: closeDb, DbUnavailableError, NO_SUCH_TABLE } = require('./lib/db');
const {
  validateItem,
  validateClaim,
  validateEmail,
  validId,
  validRequestKey,
  clean
} = require('./lib/validate');
const store = require('./lib/store');
const mailer = require('./lib/mailer');
const { createOutbox } = require('./lib/outbox');
const { createEmailCodes } = require('./lib/email-codes');
const { LATEST_MIGRATION } = require('./lib/migrate');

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
          'https://tile.openstreetmap.org',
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
    // Failed requests count too. By the time one fails its photo may already
    // have been uploaded, so refunding them would leave uploads unlimited.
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
const codeLimiter = limiter(
  15 * 60000,
  6,
  'Too many codes requested. Try again in 15 minutes, or post without email.'
);
const confirmLimiter = limiter(
  15 * 60000,
  20,
  'Too many attempts. Try again in 15 minutes, or post without email.'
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
      // Vercel's network keeps the pages near the visitor, so opening one does
      // not wait for this function. It drops them with every deployment, and
      // browsers still ask each time.
      if (filePath.endsWith('.html')) {
        res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
        res.setHeader('Vercel-CDN-Cache-Control', 'public, max-age=86400');
      }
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
      transformation: [{ width: 1600, height: 1600, crop: 'limit', quality: 'auto:good' }],
      // Leaves room for the insert and the email inside Vercel's 30 seconds.
      timeout: 12000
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
    // Cloudinary's own 400: the bytes are not the image they claim to be.
    if (err.http_code === 400) {
      return res.status(400).json({ error: 'That file could not be read as a photo.' });
    }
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

// A known salt makes these hashes reversible: the whole IPv4 space is 2^32
// values, which is minutes of brute force against a constant anyone can read
// in this file, and the 32-hex truncation does not hide an input space that
// small. db/schema.sql promises this column cannot re-identify anyone, so
// there is no default to fall back on.
//
// Random per process when unset. That keeps the promise, as nobody knows the
// salt, and only costs abuse tracking: hashes stop matching across instances.
// It must not be derived from the database credentials. Whoever can read the
// hashes holds those, and could then reverse every one.
if (!process.env.IP_SALT) {
  console.warn('[privacy] IP_SALT is not set. Using a random one; claims cannot be correlated.');
}
const IP_SALT = process.env.IP_SALT || crypto.randomBytes(32).toString('hex');

// One IPv6 customer has a whole network of addresses, so those are reduced to
// the network, as the rate limiters above do by themselves.
const hashIp = (ip) =>
  crypto
    .createHash('sha256')
    .update(String(ipKeyGenerator(ip)) + IP_SALT)
    .digest('hex')
    .slice(0, 32);

// VERCEL_PROJECT_PRODUCTION_URL is set by Vercel itself, without a scheme.
const configuredBaseUrl =
  process.env.PUBLIC_BASE_URL ||
  (process.env.VERCEL_PROJECT_PRODUCTION_URL &&
    `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`);

// Only for the reply to whoever sent the request: the Host header is theirs to
// choose, so a link built from it must never reach anybody else.
const baseUrl = (req) => configuredBaseUrl || `${req.protocol}://${req.get('host')}`;

// Emailed links carry the recipient's private token, and the request that
// triggers the email often comes from someone else. A claimant could send a
// Host of their own and have the reporter click their token away. So these use
// the configured address or, in production without one, are not sent: the email
// stays queued until PUBLIC_BASE_URL is set.
const emailBaseUrl =
  configuredBaseUrl || (process.env.NODE_ENV === 'production' ? null : `http://localhost:${PORT}`);
if (!emailBaseUrl) console.error('[mail] PUBLIC_BASE_URL is not set. Email is held in the queue.');

/** The private page of one report. Whoever holds this link controls it. */
const reportUrl = (base, id, token) =>
  `${base.replace(/\/+$/, '')}/api/items/${id}/resolve?token=${token}`;

const mailReady = mailer.configured && Boolean(emailBaseUrl);
// Names only, never values. Shown by the health check, as "no email" is all
// that can be seen from outside, and it has three possible causes.
const mailMissing = [
  ...(mailer.configured ? [] : ['EMAIL_USER', 'EMAIL_PASS'].filter((name) => !process.env[name])),
  ...(emailBaseUrl ? [] : ['PUBLIC_BASE_URL'])
];
const outbox = createOutbox({
  db,
  mailer,
  enabled: mailReady,
  resolveUrl: (id, token) => reportUrl(emailBaseUrl, id, token)
});
const emailCodes = createEmailCodes({ db, mailer });
const purgeCodes = () =>
  emailCodes
    .purge()
    .catch((err) => console.error('[codes] purge failed', { message: err.message }));

/**
 * The key identifying one form submission, or undefined if it is malformed.
 * A client that sends none still gets one, so our own retries stay safe.
 */
const requestKey = (body) => {
  if (body.request_key === undefined || body.request_key === '') return crypto.randomUUID();
  return validRequestKey(body.request_key) ? String(body.request_key).toLowerCase() : undefined;
};
const BAD_REQUEST_KEY = { error: 'request_key must be a version 4 UUID' };

const page = (title, body, extra = '') => `<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} - Inocreal</title>
<style>@font-face{font-family:Pixel;src:url(/fonts/inocreal-pixel.woff) format("woff")}
body{font:1rem/1.55 system-ui,sans-serif;background:#141931;color:#f3f4ff;display:grid;
place-items:center;min-height:100vh;margin:0;padding:24px;box-sizing:border-box}
main{width:100%;max-width:36rem;box-sizing:border-box;padding:24px;background:#28315f;
box-shadow:0 -4px 0 #070a19,0 4px 0 #070a19,-4px 0 0 #070a19,4px 0 0 #070a19}
h1{font-size:1.75rem;line-height:1.2;margin:0 0 16px;overflow-wrap:anywhere}
h2{font:20px/1.2 Pixel,sans-serif;margin:32px 0 12px}a{color:#a9b8ff}
ul{list-style:none;padding:0}
li{background:#1a2147;border:3px solid #6b77b5;padding:12px 16px;margin:12px 0;
overflow-wrap:anywhere}li p{margin:0 0 8px}small{color:#c3c9ee}
button{font:20px/1 Pixel,sans-serif;background:#ffc53d;color:#2a1f45;border:0;margin:4px;
padding:14px 20px;cursor:pointer;box-shadow:0 -4px 0 #070a19,0 4px 0 #070a19,-4px 0 0 #070a19,4px 0 0 #070a19}
:focus-visible{outline:3px solid #ffc53d;outline-offset:6px}</style>
<main><h1>${title}</h1><p>${body}</p>${extra}<p><a href="/">Back to Inocreal</a></p></main>`;

/* ------------------------------------------------------------------ routes */

/**
 * Roughly where the visitor is, for the first view of a map. Vercel works it out
 * from the IP address. Whole degrees, about 100 km, are all a first view needs.
 */
function regionOf(req) {
  const [lat, lng] = ['latitude', 'longitude'].map((name) =>
    Math.round(parseFloat(req.get('x-vercel-ip-' + name)))
  );
  return Math.abs(lat) <= 85 && Math.abs(lng) <= 180 ? { lat, lng } : null;
}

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
    // Differs from visitor to visitor, so no shared cache may keep it.
    res.set('Cache-Control', 'private, max-age=300');
    res.json({
      maps_provider: key ? 'google' : 'osm',
      maps_api_key: key,
      maps_map_id: (process.env.GOOGLE_MAPS_MAP_ID || '').trim(),
      maps_region: regionOf(req)
    });
  })
);

app.get(
  '/api/health',
  healthLimiter,
  wrap(async (req, res) => {
    // Reads the migration record rather than SELECT 1: a database that answers
    // but lacks the tables this build needs is just as broken for a visitor.
    let database = true;
    let schema = false;
    try {
      const [rows] = await db.query('SELECT version FROM schema_migrations WHERE version = ?', [
        LATEST_MIGRATION
      ]);
      schema = rows.length > 0;
    } catch (err) {
      if (err.errno !== NO_SUCH_TABLE) {
        database = false;
        console.error('[health] database check failed', { code: err.code, message: err.message });
      }
    }
    const ok = database && schema;
    res.set('Cache-Control', 'no-store');
    res.status(ok ? 200 : 503).json({
      ok,
      database,
      schema,
      mail: mailReady,
      ...(mailReady ? {} : { mail_missing: mailMissing }),
      uploads: uploadsConfigured
    });
  })
);

/**
 * Public feed. Deliberately omits contact_info and resolve_token, and hides
 * items that have already been reunited with their owner. Answers one page;
 * `?before=<id of the last item>` continues it.
 */
app.get(
  '/api/items',
  readLimiter,
  wrap(async (req, res) => {
    const { before } = req.query;
    if (before !== undefined && !validId(before)) {
      return res.status(400).json({ error: 'before must be the id of an item' });
    }
    res.json(await store.listOpenItems(db, before));
  })
);

// Also what a page still open from before a deploy gets, as the site relied on
// something it did not send.
const OUTDATED_PAGE = 'This page is out of date. Please reload it, then post again.';

/**
 * Email a code to the address someone wants to report with. `sent: false` means
 * that no email can be sent right now.
 */
app.post(
  '/api/email-codes',
  codeLimiter,
  wrap(async (req, res) => {
    const { email: typed, challenge } = req.body || {};
    const email = validateEmail(typed);
    if (!email) return res.status(400).json({ error: 'email must be a valid email address' });
    if (!validRequestKey(challenge)) return res.status(400).json({ error: OUTDATED_PAGE });

    const outcome = await emailCodes.send(email, challenge, hashIp(req.ip));
    if (outcome === 'limited') {
      return res.status(429).json({
        error: 'Too many codes were requested. Try again in an hour, or post without email.'
      });
    }
    res.json({ sent: outcome === 'sent' });
  })
);

/** Exchange the code for the `email_proof` that a report is submitted with. */
app.post(
  '/api/email-codes/confirm',
  confirmLimiter,
  wrap(async (req, res) => {
    const { email: typed, code: typedCode, challenge } = req.body || {};
    const email = validateEmail(typed);
    const code = clean(typedCode, 20).replace(/ /g, '');
    if (!email) return res.status(400).json({ error: 'email must be a valid email address' });

    const proof =
      validRequestKey(challenge) && /^\d{6}$/.test(code)
        ? await emailCodes.confirm(email, challenge, code)
        : null;
    if (!proof) {
      return res.status(400).json({
        error: 'That code is wrong or no longer works. Check it, or ask for a new one.'
      });
    }
    res.set('Cache-Control', 'no-store').json({ email_proof: proof });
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

    const key = requestKey(req.body || {});
    if (!key) {
      await discardUpload(req.file);
      return res.status(400).json(BAD_REQUEST_KEY);
    }

    const imageUrl = req.file ? req.file.path : null;
    const isEmail = value.contact_kind === 'email';
    const proof = isEmail && clean(req.body.email_proof, 64);
    // Posting without email has to be asked for. Someone who merely sent no
    // proof would wait for messages that never come.
    if (isEmail && !proof && req.body.without_email !== '1') {
      await discardUpload(req.file);
      return res.status(400).json({ error: OUTDATED_PAGE });
    }

    let item;
    try {
      item = await store.createItem(db, {
        checkProof: proof ? (tx) => emailCodes.isConfirmed(value.contact_info, proof, tx) : null,
        value,
        imageUrl,
        requestKey: key,
        resolveToken: crypto.randomBytes(32).toString('hex')
      });
    } catch (err) {
      // No row means nothing will ever point at the image either. If the
      // outcome is unknown the row may well exist, and an orphaned image is
      // cheaper than a live report whose photo was deleted.
      if (!err.uncertain) await discardUpload(req.file);
      if (err instanceof store.EmailNotConfirmedError) {
        return res.status(400).json({
          error: 'Please confirm your email address again.',
          code: 'email_not_confirmed'
        });
      }
      throw err;
    }
    // A replayed submission uploaded its photo a second time.
    if (item.imageUrl !== imageUrl) await discardUpload(req.file);

    const sent = await outbox.sendFor({ itemId: item.id });

    res
      .status(201)
      .set('Cache-Control', 'no-store')
      .json({
        message: 'Item reported successfully',
        id: item.id,
        contact_confirmed: item.contactConfirmed,
        confirmation_email_sent: sent.has('REPORT_CONFIRMATION'),
        // Shown to the person who just posted, and to nobody else. Email was
        // once the only way to get it, so a report made with a phone number,
        // or during a mail outage, could never be closed.
        manage_url: reportUrl(baseUrl(req), item.id, item.resolveToken)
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

    const key = requestKey(req.body || {});
    if (!key) return res.status(400).json(BAD_REQUEST_KEY);

    const claim = await store.createClaim(db, {
      itemId: req.params.id,
      value,
      requestKey: key,
      submitterHash: hashIp(req.ip)
    });
    if (claim.outcome === 'not_found') return res.status(404).json({ error: 'Item not found' });
    if (claim.outcome === 'closed') {
      return res.status(409).json({ error: 'This item is already closed.' });
    }

    const sent = await outbox.sendFor({ itemId: Number(req.params.id), claimId: claim.id });
    const delivered = sent.has('CLAIM_NOTIFICATION');

    res.status(201).json({
      message: delivered
        ? 'Your message was sent to the person who reported this item.'
        : 'Your message was saved. The person who reported this item can read it on their private page.',
      delivered
    });
  })
);

const NOT_FOUND_PAGE = page('Page not found', 'That page does not exist.');
const DATABASE_WAKING = page(
  'One moment',
  'Our database is starting up. This can take a few minutes. Keep this page open: it loads by itself.'
);
const INVALID_LINK = page('Invalid link', 'That link is not valid.');
const NO_SUCH_REPORT = page('Report not found', 'That link does not match any report.');
const REPORT_CLOSED = page(
  'Report closed',
  'Thanks - this item is now marked as claimed and has been removed from the public feed.'
);

const validToken = (value) => /^[a-f0-9]{64}$/.test(value);

const claimList = (claims) => {
  if (!claims.length) return '<p>No messages yet.</p>';
  const entries = claims.map(
    (claim) => `<li><p>${mailer.esc(claim.message)}</p>
<small>Reply to: ${mailer.esc(claim.claimant_contact)} &middot; ${mailer.esc(
      new Date(claim.created_at).toISOString().slice(0, 10)
    )}</small></li>`
  );
  const cut =
    claims.length < store.MAX_CLAIMS_SHOWN
      ? ''
      : `<p><small>Only the newest ${store.MAX_CLAIMS_SHOWN} messages are shown.</small></p>`;
  return `<h2>Messages</h2><ul>${entries.join('')}</ul>${cut}
<p><small>We do not verify claimants. Ask for proof of ownership before handing anything over,
and meet in a public place.</small></p>`;
};

/**
 * The reporter's private page: messages received, and the button that closes
 * the report. For someone who left a phone number this is the only place the
 * messages appear, as there is no address to forward them to.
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

    // The address is a credential and the page holds claimants' contact
    // details. Helmet already sends Referrer-Policy: no-referrer.
    res.set('Cache-Control', 'no-store');

    const report = await store.getReport(db, req.params.id, token);
    if (!report) return res.status(404).type('html').send(NO_SUCH_REPORT);

    // Both values are pattern-checked above, so neither can break out of the
    // attribute it is written into.
    const closeForm = `<h2>Close this report?</h2>
<p>This marks the item as claimed and removes it from the public feed. It cannot be undone.</p>
<form method="post" action="/api/items/${req.params.id}/resolve">
  <input type="hidden" name="token" value="${token}">
  <button type="submit">Yes, mark as claimed</button>
</form>`;
    const open = report.item.status === 'OPEN';
    res
      .type('html')
      .send(
        page(
          mailer.esc(report.item.item_name),
          open
            ? 'Your report is live. Keep this link private: anyone who has it can read these messages.'
            : 'This report is closed.',
          claimList(report.claims) + (open ? closeForm : '')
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

    const outcome = await store.closeReport(db, req.params.id, token);
    if (outcome === 'not_found') return res.status(404).type('html').send(NO_SUCH_REPORT);
    res.type('html').send(REPORT_CLOSED);
  })
);

/* -------------------------------------------------------------- scheduled */

/** Compared as digests, so neither content nor length shows in the timing. */
const sameSecret = (a, b) => {
  const digest = (value) => crypto.createHash('sha256').update(String(value)).digest();
  return crypto.timingSafeEqual(digest(a), digest(b));
};

/**
 * Sends email that could not go out with the request that caused it. Called by
 * Vercel Cron (see vercel.json), which authenticates with CRON_SECRET if there
 * is one.
 *
 * Without one the route is open. A caller cannot choose what is sent or to
 * whom, and calling often achieves nothing: when a message is next due is kept
 * in the database, spaced so that its attempts outlast a long outage (see
 * RETRY_MINUTES in lib/outbox.js). The totals are left out then, as they are
 * nobody else's business.
 *
 * The same job deletes the addresses kept with old codes.
 */
app.get(
  '/api/cron/outbox',
  healthLimiter,
  wrap(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const secret = process.env.CRON_SECRET;
    if (secret && !sameSecret(req.get('authorization') || '', `Bearer ${secret}`)) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    await purgeCodes();
    const totals = await outbox.drain();
    res.json(secret ? totals : { ok: true });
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
  409: 'That form was already sent with different details. Please reload the page and try again.',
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
  if (err instanceof DbUnavailableError) {
    res.status(503).set({ 'Retry-After': '5', 'Cache-Control': 'no-store' });
    // Someone opening their private page. It loads again by itself.
    if (req.method === 'GET' && req.accepts(['json', 'html']) === 'html') {
      return res.set('Refresh', '8').type('html').send(DATABASE_WAKING);
    }
    return res.json({
      error: 'We are having trouble reaching our database. Please try again in a moment.'
    });
  }
  res.status(status).json({
    error: CLIENT_ERRORS[status] || 'Something went wrong on our end. Please try again.'
  });
});

// A crash in a callback would otherwise take the whole function down silently.
process.on('unhandledRejection', (reason) => console.error('[fatal] unhandled rejection', reason));
process.on('uncaughtException', (err) => console.error('[fatal] uncaught exception', err));

if (require.main === module) {
  // Express 5 passes a failed listen to this same callback. Ignoring it printed
  // "Server running" for a server that had not started.
  const server = app.listen(PORT, (err) => {
    if (err) {
      console.error(`Could not listen on port ${PORT}: ${err.message}`);
      process.exit(1);
    }
    console.log(`Server running on http://localhost:${PORT}`);
  });

  // No cron here, so a long-running server retries unsent email itself.
  const retryMail = setInterval(() => {
    purgeCodes();
    outbox.drain().catch((err) => console.error('[outbox] drain failed', { message: err.message }));
  }, 5 * 60000);

  // Let requests in flight finish, then hang up on the database properly.
  const shutdown = () => {
    clearInterval(retryMail);
    server.close(() => closeDb().finally(() => process.exit(0)));
    setTimeout(() => process.exit(1), 10000).unref();
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

module.exports = app;
