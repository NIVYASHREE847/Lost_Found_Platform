const TYPES = ['LOST', 'FOUND'];

const LIMITS = {
  item_name: 120,
  location: 180,
  contact_info: 180,
  unique_identifiers: 1000,
  message: 1000
};

/** Collapse whitespace and coerce to string; non-strings become ''. */
function clean(value, max) {
  if (typeof value === 'number') value = String(value);
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').trim().slice(0, max);
}

// Narrower than the standard, on purpose. Quotes, commas and angle brackets can
// make a mail program read one "address" as another: x<victim@example.com would
// pass as new every time and still arrive at the same inbox.
const EMAIL_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/i;
const PHONE_RE = /^\+?[\d\s().-]{7,20}$/;

function contactKind(value) {
  if (EMAIL_RE.test(value)) return 'email';
  if (PHONE_RE.test(value)) return 'phone';
  return null;
}

/** Reject dates in the future or absurdly far in the past. */
function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(value + 'T00:00:00Z');
  if (Number.isNaN(d.getTime())) return false;
  // JavaScript rolls overflowing days forward - new Date('2026-02-30') is
  // 2 March, not an error - so the shape check above is not enough on its own.
  // Only a date that survives the round trip unchanged is a real calendar day.
  // Without this, '2026-02-30' validated, then MySQL strict mode rejected the
  // INSERT with error 1292 and the reporter saw a generic 500.
  if (d.toISOString().slice(0, 10) !== value) return false;
  const now = Date.now();
  return d.getTime() <= now + 86400000 && d.getTime() > now - 10 * 365 * 86400000;
}

const validTime = (value) => /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/.test(value);

function validCoord(value, max) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || Math.abs(n) > max) return undefined; // undefined = invalid
  return n;
}

/**
 * True when `value` is longer than `max` once cleaned.
 *
 * clean() truncates, which is right for the short identity fields - a cut
 * item_name is still a usable label - but wrong for the free-text fields that
 * carry the evidence of ownership, where the detail that proves it may be the
 * part that falls off the end. Those are rejected instead, because accepting a
 * quietly shortened version and reporting success is worse than refusing it.
 */
const overLength = (value, max) => clean(value, max + 1).length > max;

/**
 * Validate a new item report.
 * @returns {{errors: string[], value?: object}}
 */
function validateItem(body) {
  const errors = [];
  const type = clean(body.type, 10).toUpperCase();
  const item_name = clean(body.item_name, LIMITS.item_name);
  const location = clean(body.location, LIMITS.location);
  const date_found_lost = clean(body.date_found_lost, 10);
  const time_found_lost = clean(body.time_found_lost, 8);
  const contact_info = clean(body.contact_info, LIMITS.contact_info);
  const unique_identifiers = clean(body.unique_identifiers, LIMITS.unique_identifiers);

  if (!TYPES.includes(type)) errors.push('type must be LOST or FOUND');
  if (item_name.length < 2) errors.push('item_name must be at least 2 characters');
  if (location.length < 2) errors.push('location must be at least 2 characters');
  if (!validDate(date_found_lost))
    errors.push('date_found_lost must be a valid past date (YYYY-MM-DD)');
  if (!validTime(time_found_lost)) errors.push('time_found_lost must be HH:MM');

  const kind = contactKind(contact_info);
  if (!kind) errors.push('contact_info must be a valid email address or phone number');

  if (overLength(body.unique_identifiers, LIMITS.unique_identifiers)) {
    errors.push(`unique_identifiers must be ${LIMITS.unique_identifiers} characters or fewer`);
  }

  const latitude = validCoord(body.latitude, 90);
  const longitude = validCoord(body.longitude, 180);
  if (latitude === undefined) errors.push('latitude is out of range');
  if (longitude === undefined) errors.push('longitude is out of range');
  // A pin needs both halves. One on its own locates nothing, and the map
  // filters such a row out, so the pin the reporter placed would silently
  // never appear. Compared against null only, so a value already reported as
  // out of range does not raise a second error for the same mistake.
  if ((latitude === null) !== (longitude === null)) {
    errors.push('latitude and longitude must be given together');
  }

  if (errors.length) return { errors };
  return {
    errors,
    value: {
      type,
      item_name,
      location,
      date_found_lost,
      time_found_lost: time_found_lost.length === 5 ? time_found_lost + ':00' : time_found_lost,
      contact_info,
      contact_kind: kind,
      unique_identifiers,
      latitude,
      longitude
    }
  };
}

/** Validate a claim submitted against an existing item. */
function validateClaim(body) {
  const errors = [];
  const message = clean(body.message, LIMITS.message);
  const claimant_contact = clean(body.claimant_contact, LIMITS.contact_info);

  if (message.length < 10) errors.push('message must be at least 10 characters');
  if (overLength(body.message, LIMITS.message)) {
    errors.push(`message must be ${LIMITS.message} characters or fewer`);
  }
  const kind = contactKind(claimant_contact);
  if (!kind) errors.push('claimant_contact must be a valid email address or phone number');

  if (errors.length) return { errors };
  return { errors, value: { message, claimant_contact, claimant_kind: kind } };
}

/** An address to confirm, or null if it is not one. */
function validateEmail(value) {
  if (overLength(value, LIMITS.contact_info)) return null;
  const email = clean(value, LIMITS.contact_info);
  return contactKind(email) === 'email' ? email : null;
}

const validId = (value) => /^\d{1,10}$/.test(String(value));

/** A version 4 UUID, which is what crypto.randomUUID() in the browser makes. */
const validRequestKey = (value) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(value));

module.exports = {
  validateItem,
  validateClaim,
  validateEmail,
  validId,
  validRequestKey,
  contactKind,
  clean,
  LIMITS
};
