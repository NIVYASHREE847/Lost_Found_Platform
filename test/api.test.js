const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { makeApp } = require('./helpers');

const validItem = {
  type: 'FOUND',
  item_name: 'Blue Umbrella',
  location: 'Central Park',
  date_found_lost: '2026-09-01',
  time_found_lost: '14:30',
  contact_info: 'finder@example.com',
  unique_identifiers: 'Bent spoke'
};

test('health check reports the database is reachable', async () => {
  const { app } = makeApp();
  const res = await request(app).get('/api/health').expect(200);
  assert.equal(res.body.ok, true);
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
  assert.deepEqual(Object.keys(res.body).sort(), ['maps_api_key', 'maps_map_id', 'maps_provider']);

  if (previous === undefined) delete process.env.GOOGLE_MAPS_API_KEY;
  else process.env.GOOGLE_MAPS_API_KEY = previous;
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
  const res = await request(app).get('/api/items').expect(500);
  assert.ok(!/ECONNREFUSED/.test(JSON.stringify(res.body)), 'driver detail leaked to the client');
  assert.match(res.body.error, /something went wrong/i);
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
    .get('/api/items/1/resolve?token=' + 'b'.repeat(64))
    .expect(404);
  assert.equal(state.items[0].status, 'OPEN');

  await request(app)
    .get('/api/items/1/resolve?token=' + 'a'.repeat(64))
    .expect(200);
  assert.equal(state.items[0].status, 'CLAIMED');

  // Replaying the same link must not resurrect or re-close it.
  await request(app)
    .get('/api/items/1/resolve?token=' + 'a'.repeat(64))
    .expect(404);
});

test('a claim on a closed item is refused', async () => {
  const { app } = makeApp({ items: [{ ...validItem, status: 'CLAIMED' }] });
  await request(app)
    .post('/api/items/1/claim')
    .send({ message: 'A long enough message here.', claimant_contact: 'a@b.com' })
    .expect(409);
});

/* ------------------------------------------------------------- responses */

test('unknown API routes return JSON, not the HTML shell', async () => {
  const { app } = makeApp();
  const res = await request(app).get('/api/does-not-exist').expect(404);
  assert.equal(res.body.error, 'Not found');
});

test('security headers are present', async () => {
  const { app } = makeApp();
  const res = await request(app).get('/api/health').expect(200);
  assert.ok(res.headers['content-security-policy']);
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
});
