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

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i;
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

  const latitude = validCoord(body.latitude, 90);
  const longitude = validCoord(body.longitude, 180);
  if (latitude === undefined) errors.push('latitude is out of range');
  if (longitude === undefined) errors.push('longitude is out of range');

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
  const kind = contactKind(claimant_contact);
  if (!kind) errors.push('claimant_contact must be a valid email address or phone number');

  if (errors.length) return { errors };
  return { errors, value: { message, claimant_contact, claimant_kind: kind } };
}

const validId = (value) => /^\d{1,10}$/.test(String(value));

module.exports = { validateItem, validateClaim, validId, contactKind, clean, LIMITS };
