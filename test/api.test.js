const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { makeApp, PROOF } = require('./helpers');

const validItem = {
  type: 'FOUND',
  item_name: 'Blue Umbrella',
  location: 'Central Park',
  date_found_lost: '2026-09-01',
  time_found_lost: '14:30',
  contact_info: 'finder@example.com',
  email_proof: PROOF,
  unique_identifiers: 'Bent spoke'
};

test('health check reports the database is reachable', async () => {
  const { app } = makeApp();
  const res = await request(app).get('/api/health').expect(200);
  assert.equal(res.body.ok, true);
});

test('health check reports whether photo uploads are configured', async () => {
  // A green health check on a server that cannot accept a single report is
  // worse than a red one, so the upload dependency is surfaced too.
  const { app } = makeApp();
  const res = await request(app).get('/api/health').expect(200);
  assert.equal(res.body.uploads, true);
});

test('reports are refused honestly when uploads are unconfigured', async () => {
  const previous = process.env.CLOUDINARY_API_KEY;
  delete process.env.CLOUDINARY_API_KEY;

  const { app, state } = makeApp();
  const res = await request(app).post('/api/items').send(validItem).expect(503);
  assert.match(res.body.error, /not configured/i);
  assert.equal(state.items.length, 0, 'a report was stored despite the refusal');

  const health = await request(app).get('/api/health').expect(200);
  assert.equal(health.body.uploads, false);

  process.env.CLOUDINARY_API_KEY = previous;
});

/* ------------------------------------------------------------ map config */

test('the front-end config names a map provider and never leaks a server key', async () => {
  const previous = process.env.GOOGLE_MAPS_API_KEY;
  delete process.env.GOOGLE_MAPS_API_KEY;

  const { app } = makeApp();
  const res = await request(app).get('/api/config').expect(200);

  // No key configured: the page must still get a usable provider.
  assert.equal(res.body.maps_provider, 'osm');
  assert.equal(res.body.maps_api_key, '');
  // Only map fields belong in this response.
  assert.deepEqual(Object.keys(res.body).sort(), [
    'maps_api_key',
    'maps_map_id',
    'maps_provider',
    'maps_region'
  ]);

  if (previous === undefined) delete process.env.GOOGLE_MAPS_API_KEY;
  else process.env.GOOGLE_MAPS_API_KEY = previous;
});

test('a map opens on the region of the visitor, and no shared cache keeps it', async () => {
  const { app } = makeApp();
  const regionFor = async (headers) => {
    const res = await request(app).get('/api/config').set(headers).expect(200);
    assert.match(res.headers['cache-control'], /^private/);
    return res.body.maps_region;
  };

  // Whole degrees: enough for a first view, and not a place.
  const chennai = { 'x-vercel-ip-latitude': '13.0843', 'x-vercel-ip-longitude': '80.2705' };
  assert.deepEqual(await regionFor(chennai), { lat: 13, lng: 80 });
  assert.equal(await regionFor({}), null);
  assert.equal(await regionFor({ ...chennai, 'x-vercel-ip-latitude': 'unknown' }), null);
  assert.equal(await regionFor({ ...chennai, 'x-vercel-ip-longitude': '999' }), null);
});

test('a configured maps key switches the provider to google', async () => {
  const previous = process.env.GOOGLE_MAPS_API_KEY;
  process.env.GOOGLE_MAPS_API_KEY = '  AIzaTestKey  ';

  const { app } = makeApp();
  const res = await request(app).get('/api/config').expect(200);

  assert.equal(res.body.maps_provider, 'google');
  assert.equal(res.body.maps_api_key, 'AIzaTestKey');

  if (previous === undefined) delete process.env.GOOGLE_MAPS_API_KEY;
  else process.env.GOOGLE_MAPS_API_KEY = previous;
});

/* ------------------------------------------------------------ report flow */

test('a valid report is accepted and confirmed by email', async () => {
  const { app, state } = makeApp();
  const res = await request(app).post('/api/items').send(validItem).expect(201);

  assert.equal(typeof res.body.id, 'number');
  assert.equal(res.body.confirmation_email_sent, true);
  assert.equal(state.items.length, 1);
  assert.equal(state.items[0].item_name, 'Blue Umbrella');
});

test('the confirmation email escapes attacker-controlled markup', async () => {
  const { app, state } = makeApp();
  await request(app)
    .post('/api/items')
    .send({ ...validItem, item_name: '<script>alert(1)</script>' })
    .expect(201);

  const mail = state.sent[0];
  assert.ok(!mail.html.includes('<script>'), 'raw script tag reached the email body');
  assert.ok(mail.html.includes('&lt;script&gt;'), 'markup was not escaped');
});

test('the report handler survives a non-string contact_info', async () => {
  // Previously threw a TypeError inside a mysql2 callback and killed the process.
  const { app } = makeApp();
  const res = await request(app)
    .post('/api/items')
    .send({ ...validItem, contact_info: 12345 })
    .expect(400);
  assert.match(res.body.error, /contact_info/);
});

test('invalid reports are rejected with a field-level reason', async () => {
  const { app } = makeApp();
  const cases = [
    [{ ...validItem, type: 'STOLEN' }, /type/],
    [{ ...validItem, item_name: 'x' }, /item_name/],
    [{ ...validItem, date_found_lost: '2099-01-01' }, /date_found_lost/],
    [{ ...validItem, time_found_lost: '99:99' }, /time_found_lost/],
    [{ ...validItem, contact_info: 'not-a-contact' }, /contact_info/],
    [{ ...validItem, latitude: 9999 }, /latitude/]
  ];
  for (const [body, expected] of cases) {
    const res = await request(app).post('/api/items').send(body).expect(400);
    assert.match(res.body.errors.join(' '), expected);
  }
});

test('dates that are not real calendar days are rejected', async () => {
  const { app } = makeApp();

  for (const bad of ['2026-02-30', '2026-04-31', '2026-02-29', '2025-11-31']) {
    const res = await request(app)
      .post('/api/items')
      .send({ ...validItem, date_found_lost: bad })
      .expect(400);
    assert.match(res.body.errors.join(' '), /date_found_lost/, bad + ' was accepted');
  }

  // A genuine leap day must still get through.
  await request(app)
    .post('/api/items')
    .send({ ...validItem, date_found_lost: '2024-02-29' })
    .expect(201);
});

test('a rejected report deletes the image it already uploaded', async () => {
  // multer-storage-cloudinary uploads during request parsing, so a validation
  // failure after that point used to leave the asset orphaned for good.
  const file = { path: 'https://res.cloudinary.com/x/a.jpg', filename: 'lost_found_platform/a' };
  const { app, state } = makeApp({ file });

  await request(app)
    .post('/api/items')
    .send({ ...validItem, contact_info: 'not-a-contact' })
    .expect(400);

  assert.deepEqual(state.destroyed, ['lost_found_platform/a']);
  assert.equal(state.items.length, 0);
});

test('an insert failure deletes the image too', async () => {
  const file = { path: 'https://res.cloudinary.com/x/b.jpg', filename: 'lost_found_platform/b' };

  // With a proof the first query to fail is its lookup, without one the insert.
  for (const email_proof of [PROOF, undefined]) {
    const { app, state } = makeApp({ file, failQuery: true });
    await request(app)
      .post('/api/items')
      .send({ ...validItem, email_proof, without_email: '1' })
      .expect(503);
    assert.deepEqual(state.destroyed, ['lost_found_platform/b']);
  }
});

test('an accepted report keeps its image', async () => {
  const file = { path: 'https://res.cloudinary.com/x/c.jpg', filename: 'lost_found_platform/c' };
  const { app, state } = makeApp({ file });

  await request(app).post('/api/items').send(validItem).expect(201);

  assert.deepEqual(state.destroyed, [], 'a stored report had its image deleted');
  assert.equal(state.items[0].image_url, file.path);
});

test('a map pin must carry both coordinates or neither', async () => {
  const { app } = makeApp();

  for (const half of [{ latitude: '12.3' }, { longitude: '45.6' }]) {
    const res = await request(app)
      .post('/api/items')
      .send({ ...validItem, ...half })
      .expect(400);
    assert.match(res.body.errors.join(' '), /together/);
  }

  await request(app)
    .post('/api/items')
    .send({ ...validItem, latitude: '12.3', longitude: '45.6' })
    .expect(201);

  // No pin at all stays valid: the typed location is the required field.
  await request(app).post('/api/items').send(validItem).expect(201);
});

test('over-long evidence fields are refused, not silently truncated', async () => {
  const { app, state } = makeApp({ items: [validItem] });

  const report = await request(app)
    .post('/api/items')
    .send({ ...validItem, unique_identifiers: 'x'.repeat(1001) })
    .expect(400);
  assert.match(report.body.errors.join(' '), /unique_identifiers must be 1000/);
  assert.equal(state.items.length, 1, 'a truncated report was stored anyway');

  const claim = await request(app)
    .post('/api/items/1/claim')
    .send({ message: 'y'.repeat(1001), claimant_contact: 'a@b.com' })
    .expect(400);
  assert.match(claim.body.errors.join(' '), /message must be 1000/);
  assert.equal(state.claims.length, 0);

  // Exactly at the limit still goes through.
  await request(app)
    .post('/api/items')
    .send({ ...validItem, unique_identifiers: 'x'.repeat(1000) })
    .expect(201);
});

/* ------------------------------------------------------------ search feed */

test('the public feed never exposes contact details or the resolve token', async () => {
  const { app } = makeApp({ items: [{ ...validItem, contact_info: 'secret@example.com' }] });
  const res = await request(app).get('/api/items').expect(200);

  assert.equal(res.body.length, 1);
  const serialised = JSON.stringify(res.body);
  assert.ok(!serialised.includes('secret@example.com'), 'contact_info leaked into the feed');
  assert.ok(!serialised.includes('resolve_token'), 'resolve_token leaked into the feed');
  assert.equal(res.body[0].contact_info, undefined);
});

test('claimed items are hidden from the feed', async () => {
  const { app } = makeApp({
    items: [validItem, { ...validItem, item_name: 'Gone', status: 'CLAIMED' }]
  });
  const res = await request(app).get('/api/items').expect(200);
  assert.deepEqual(
    res.body.map((i) => i.item_name),
    ['Blue Umbrella']
  );
});

test('a database failure returns a generic message, not internals', async () => {
  const { app } = makeApp({ failQuery: true });
  const res = await request(app).get('/api/items').expect(503);
  assert.ok(
    !/ECONNREFUSED|internal detail/.test(JSON.stringify(res.body)),
    'driver detail leaked to the client'
  );
  assert.match(res.body.error, /try again/i);
  assert.ok(res.headers['retry-after'], 'nothing tells the client when to come back');
});

/* ------------------------------------------------------- claim + resolve */

test('a claim is relayed to the finder without revealing their contact', async () => {
  const { app, state } = makeApp({ items: [validItem] });
  const res = await request(app)
    .post('/api/items/1/claim')
    .send({
      message: 'It has my initials scratched inside the handle.',
      claimant_contact: 'owner@example.com'
    })
    .expect(201);

  assert.equal(res.body.delivered, true);
  assert.ok(!JSON.stringify(res.body).includes('finder@example.com'));
  assert.equal(state.claims.length, 1);

  const toFinder = state.sent.find((m) => m.to === 'finder@example.com');
  assert.ok(toFinder, 'the finder was not notified');
  assert.ok(toFinder.html.includes('owner@example.com'), 'the finder cannot reply to the claimant');

  const toClaimant = state.sent.find((m) => m.to === 'owner@example.com');
  assert.ok(toClaimant, 'the claimant got no receipt');
  assert.ok(
    !toClaimant.html.includes('finder@example.com'),
    "the finder's address leaked to the claimant"
  );
});

test('claims are rejected for missing items and thin messages', async () => {
  const { app } = makeApp({ items: [validItem] });
  await request(app)
    .post('/api/items/999/claim')
    .send({ message: 'A long enough message here.', claimant_contact: 'a@b.com' })
    .expect(404);
  await request(app)
    .post('/api/items/1/claim')
    .send({ message: 'mine', claimant_contact: 'a@b.com' })
    .expect(400);
});

test('a report is closed only by its own resolve token', async () => {
  const { app, state } = makeApp({ items: [validItem] });

  await request(app)
    .post('/api/items/1/resolve')
    .send({ token: 'b'.repeat(64) })
    .expect(404);
  assert.equal(state.items[0].status, 'OPEN');

  await request(app)
    .post('/api/items/1/resolve')
    .send({ token: 'a'.repeat(64) })
    .expect(200);
  assert.equal(state.items[0].status, 'CLAIMED');

  // Sending the form twice is a refresh or a retry, not a mistake: it gets the
  // same answer and changes nothing.
  await request(app)
    .post('/api/items/1/resolve')
    .send({ token: 'a'.repeat(64) })
    .expect(200);
  assert.equal(state.items[0].status, 'CLAIMED');
});

test('following the emailed resolve link does not close the report', async () => {
  // Mail scanners and link previewers fetch URLs that arrive by email. When
  // the close lived on this GET, every report closed itself unread.
  const { app, state } = makeApp({ items: [validItem] });

  const res = await request(app)
    .get('/api/items/1/resolve?token=' + 'a'.repeat(64))
    .expect(200);

  assert.equal(state.items[0].status, 'OPEN', 'a GET closed the report');
  assert.match(res.text, /<form method="post"/, 'no confirmation form was offered');
});

test('a malformed resolve token is refused on both methods', async () => {
  const { app, state } = makeApp({ items: [validItem] });
  await request(app).get('/api/items/1/resolve?token=nope').expect(400);
  await request(app).post('/api/items/1/resolve').send({ token: 'nope' }).expect(400);
  assert.equal(state.items[0].status, 'OPEN');
});

test('a claim on a closed item is refused', async () => {
  const { app } = makeApp({ items: [{ ...validItem, status: 'CLAIMED' }] });
  await request(app)
    .post('/api/items/1/claim')
    .send({ message: 'A long enough message here.', claimant_contact: 'a@b.com' })
    .expect(409);
});

test('submitter hashes do not fall back to a published salt', async () => {
  const previous = process.env.IP_SALT;
  delete process.env.IP_SALT;

  const claim = { message: 'A long enough message here.', claimant_contact: 'a@b.com' };

  // Two separate app instances, same client address. With a hardcoded default
  // salt both hashes would be identical - and reversible by anyone who has
  // read the source.
  const first = makeApp({ items: [validItem] });
  await request(first.app).post('/api/items/1/claim').send(claim).expect(201);

  const second = makeApp({ items: [validItem] });
  await request(second.app).post('/api/items/1/claim').send(claim).expect(201);

  const a = first.state.claims[0].submitter_hash;
  const b = second.state.claims[0].submitter_hash;
  assert.ok(a && b, 'no submitter hash was stored');
  assert.notEqual(a, b, 'the salt is a constant, so the hashes are reversible');

  if (previous === undefined) delete process.env.IP_SALT;
  else process.env.IP_SALT = previous;
});

test('a configured salt produces stable hashes', async () => {
  const previous = process.env.IP_SALT;
  process.env.IP_SALT = 'a-fixed-test-salt';

  const claim = { message: 'A long enough message here.', claimant_contact: 'a@b.com' };

  const first = makeApp({ items: [validItem] });
  await request(first.app).post('/api/items/1/claim').send(claim).expect(201);

  const second = makeApp({ items: [validItem] });
  await request(second.app).post('/api/items/1/claim').send(claim).expect(201);

  assert.equal(first.state.claims[0].submitter_hash, second.state.claims[0].submitter_hash);

  if (previous === undefined) delete process.env.IP_SALT;
  else process.env.IP_SALT = previous;
});

/* ------------------------------------------------------------- responses */

test('unknown API routes return JSON, not the HTML shell', async () => {
  const { app } = makeApp();
  const res = await request(app).get('/api/does-not-exist').expect(404);
  assert.equal(res.body.error, 'Not found');
});

test('a malformed request body does not echo parser internals', async () => {
  const { app } = makeApp({ items: [validItem] });
  const res = await request(app)
    .post('/api/items/1/claim')
    .set('Content-Type', 'application/json')
    .send('{bad json')
    .expect(400);

  assert.doesNotMatch(res.body.error, /position|JSON|token/i, 'parser detail reached the client');
  assert.match(res.body.error, /could not be read/i);
});

test('an unknown page returns the branded shell, not the Express default', async () => {
  const { app } = makeApp();
  const res = await request(app).get('/nonexistent-page').set('Accept', 'text/html').expect(404);

  assert.match(res.text, /Inocreal/);
  assert.doesNotMatch(res.text, /Cannot GET/);
});

test('a non-browser request for an unknown page gets no HTML', async () => {
  const { app } = makeApp();
  const res = await request(app)
    .get('/nonexistent-page')
    .set('Accept', 'application/json')
    .expect(404);

  assert.doesNotMatch(res.text, /<main>/);
});

test('security headers are present', async () => {
  const { app } = makeApp();
  const res = await request(app).get('/api/health').expect(200);
  assert.ok(res.headers['content-security-policy']);
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
});
