const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const request = require('supertest');
const { makeApp, PROOF } = require('./helpers');
const mysql = require('mysql2');
const { createDb, createPool, DbUnavailableError } = require('../lib/db');

const item = {
  type: 'FOUND',
  item_name: 'Blue Umbrella',
  location: 'Central Park',
  date_found_lost: '2026-09-01',
  time_found_lost: '14:30:00',
  contact_info: 'finder@example.com',
  email_proof: PROOF,
  unique_identifiers: 'Bent spoke'
};
const claim = {
  message: 'It has my initials scratched inside the handle.',
  claimant_contact: 'owner@example.com'
};
const uuid = () => crypto.randomUUID();
const photo = (name) => ({
  path: `https://res.cloudinary.com/x/${name}.jpg`,
  filename: `lost_found_platform/${name}`
});
const pathOf = (url) => new URL(url).pathname + new URL(url).search;

/* --------------------------------------------------------------- retries */

test('a dropped connection is retried without the visitor noticing', async () => {
  const { app, state } = makeApp({
    items: [item],
    faults: [{ match: /FROM items/, code: 'PROTOCOL_CONNECTION_LOST' }]
  });
  const res = await request(app).get('/api/items').expect(200);
  assert.equal(res.body.length, 1);
  assert.equal(state.destroyed_connections, 1, 'the dead connection went back to the pool');
});

test('a socket found dead before the query is sent is replaced', async () => {
  for (const fault of [{ code: 'ERR_STREAM_DESTROYED' }, { fatal: true }]) {
    const { app, state } = makeApp({ items: [item], faults: [{ match: /FROM items/, ...fault }] });
    await request(app).get('/api/items').expect(200);
    assert.equal(state.destroyed_connections, 1);
  }
});

test('a refused login is not retried', async () => {
  const { app, state } = makeApp({
    faults: [{ match: /FROM items/, errno: 1045, fatal: true, times: Infinity }]
  });
  await request(app).get('/api/items').expect(500);
  assert.equal(state.log.length, 1);
});

test('a timed-out connection is closed, not reused', async () => {
  const { app, state } = makeApp({
    items: [item],
    faults: [{ match: /FROM items/, code: 'PROTOCOL_SEQUENCE_TIMEOUT' }]
  });
  await request(app).get('/api/items').expect(200);
  assert.equal(state.destroyed_connections, 1);
});

test('a query that never answers is abandoned', async () => {
  const { app, state } = makeApp({ items: [item], faults: [{ match: /FROM items/, hang: true }] });
  await request(app).get('/api/items').expect(200);
  assert.equal(state.destroyed_connections, 1);
});

test('a mistake in a query is not retried', async () => {
  const { app, state } = makeApp({
    faults: [{ match: /FROM items/, errno: 1064, code: 'ER_PARSE_ERROR', times: Infinity }]
  });
  await request(app).get('/api/items').expect(500);
  assert.equal(state.log.length, 1);
});

test('a write conflict repeats the whole transaction', async () => {
  const { app, state } = makeApp({
    faults: [{ match: /^INSERT INTO items/, errno: 9007, then: { match: /^COMMIT/, errno: 8022 } }]
  });
  await request(app).post('/api/items').send(item).expect(201);
  assert.equal(state.items.length, 1);
  assert.equal(state.outbox.length, 1);
});

test('a login the server never answers gives its place in the pool back', async () => {
  let asleep = true;
  let logins = 0;
  const server = mysql.createServer((conn) => {
    conn.on('error', () => {});
    conn.on('query', () => conn.writeOk());
    conn.on('stmt_prepare', () => conn.writeOk()); // how mysql2 announces SET
    conn.serverHandshake({
      protocolVersion: 10,
      serverVersion: '8.0.11',
      connectionId: 1,
      statusFlags: 2,
      characterSet: 33,
      capabilityFlags: 0xffffff & ~0x800, // no TLS
      authCallback: (_params, done) => {
        logins += 1;
        if (!asleep) done(null);
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const pool = createPool({
    host: '127.0.0.1',
    port: server._server.address().port,
    ssl: undefined,
    connectionLimit: 1,
    loginTimeoutMs: 150
  });
  try {
    const db = createDb(pool, { attempts: 2, budgetMs: 1000, baseDelayMs: 1 });
    await assert.rejects(db.query('SELECT 1'), DbUnavailableError);
    assert.equal(logins, 2, 'the second attempt was still waiting behind the first');

    asleep = false;
    await db.query('SELECT 1');

    // The limit ends with the login: a connection in use is left alone.
    await new Promise((resolve) => setTimeout(resolve, 250));
    await db.query('SELECT 1');
    assert.equal(logins, 3);
  } finally {
    await pool.end();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('a private page opened while the database is down loads again by itself', async () => {
  const { app } = makeApp({
    items: [item],
    faults: [{ match: /./, code: 'ETIMEDOUT', times: Infinity }]
  });
  const url = `/api/items/1/resolve?token=${'a'.repeat(64)}`;
  const page = await request(app).get(url).set('Accept', 'text/html').expect(503);
  assert.match(page.headers['content-type'], /html/);
  assert.equal(page.headers.refresh, '8');
  assert.equal(page.headers['cache-control'], 'no-store');

  const feed = await request(app).get('/api/items').set('Accept', '*/*').expect(503);
  assert.ok(feed.body.error);
  assert.equal(feed.headers['retry-after'], '5', 'the page waits only if it sees this');
});

test('the database is used every 15 minutes, as it starts slowly after a long idle time', () => {
  const { schedules } = require('../vercel.json');
  assert.equal(schedules.outbox.path, '/api/cron/outbox');
  assert.equal(schedules.outbox.schedule, '*/15 * * * *');
  assert.equal(schedules.outbox.requestMethod, 'GET', 'the route answers GET only');
});

test('waiting for a connection is bounded', async () => {
  const db = createDb({ getConnection: () => new Promise(() => {}) }, { budgetMs: 50 });
  await assert.rejects(db.query('SELECT 1'), (err) => {
    assert.ok(err instanceof DbUnavailableError);
    assert.equal(err.uncertain, false, 'nothing was sent, so nothing is uncertain');
    return true;
  });
});

/* ------------------------------------------------------------ duplicates */

for (const match of [/^INSERT INTO items/, /^COMMIT/]) {
  test(`a report whose reply is lost at ${match} is stored once`, async () => {
    const { app, state } = makeApp({
      file: photo('a'),
      faults: [{ match, code: 'ECONNRESET', after: true }]
    });
    const res = await request(app).post('/api/items').send(item).expect(201);
    assert.equal(state.items.length, 1);
    assert.equal(res.body.id, 1);
    assert.equal(state.sent.length, 1, 'the confirmation went out more than once');
    assert.deepEqual(state.destroyed, [], 'the photo of a stored report was deleted');
  });
}

test('sending a report twice returns the first one', async () => {
  const { app, state } = makeApp({ file: photo('first') });
  const body = { ...item, request_key: crypto.randomUUID() };
  const first = await request(app).post('/api/items').send(body).expect(201);

  // The browser uploads its photo again on a retry.
  state.items[0].image_url = photo('original').path;
  const second = await request(app).post('/api/items').send(body).expect(201);

  assert.equal(state.items.length, 1);
  // Supertest listens on a new port per request, so compare from the path on.
  assert.equal(second.body.id, first.body.id);
  assert.equal(pathOf(second.body.manage_url), pathOf(first.body.manage_url));
  assert.deepEqual(state.destroyed, [photo('first').filename], 'the second photo was kept');
  assert.equal(state.sent.length, 1);
});

test('moving the pin makes it a different report', async () => {
  const { app } = makeApp();
  const body = { ...item, latitude: 12.9716, longitude: 77.5946, request_key: crypto.randomUUID() };
  await request(app).post('/api/items').send(body).expect(201);
  await request(app).post('/api/items').send(body).expect(201);
  await request(app)
    .post('/api/items')
    .send({ ...body, latitude: 13.0827 })
    .expect(409);
  await request(app)
    .post('/api/items')
    .send({ ...body, latitude: '', longitude: '' })
    .expect(409);
});

test('a request key does not reveal a report to someone who only has the key', async () => {
  const { app, state } = makeApp();
  const request_key = crypto.randomUUID();
  await request(app)
    .post('/api/items')
    .send({ ...item, request_key })
    .expect(201);
  const res = await request(app)
    .post('/api/items')
    .send({
      ...item,
      contact_info: 'other@example.com',
      email_proof: undefined,
      without_email: '1',
      request_key
    })
    .expect(409);
  assert.equal(res.body.manage_url, undefined);
  assert.equal(state.items.length, 1);
});

test('a malformed request key is refused', async () => {
  const { app, state } = makeApp({ items: [item] });
  await request(app)
    .post('/api/items')
    .send({ ...item, request_key: '1' })
    .expect(400);
  await request(app)
    .post('/api/items/1/claim')
    .send({ ...claim, request_key: '1' })
    .expect(400);
  assert.equal(state.items.length, 1);
  assert.equal(state.claims.length, 0);
});

test('a claim sent twice is stored and emailed once', async () => {
  const { app, state } = makeApp({ items: [item] });
  const body = { ...claim, request_key: crypto.randomUUID() };
  await request(app).post('/api/items/1/claim').send(body).expect(201);

  // Even when the report was closed in between: this claim got in before that.
  state.items[0].status = 'CLAIMED';
  const again = await request(app).post('/api/items/1/claim').send(body).expect(201);

  assert.equal(again.body.delivered, true);
  assert.equal(state.claims.length, 1);
  assert.equal(state.sent.length, 2, 'expected one notification and one receipt');
});

test('a photo is kept while it is unknown whether its report was stored', async () => {
  // The commit lands, its reply is lost, and the database stays away after.
  const { app, state } = makeApp({
    file: photo('a'),
    faults: [
      {
        match: /^COMMIT/,
        code: 'ECONNRESET',
        after: true,
        then: { match: /./, code: 'ECONNREFUSED', times: Infinity }
      }
    ]
  });
  await request(app).post('/api/items').send(item).expect(503);
  assert.equal(state.items.length, 1);
  assert.deepEqual(state.destroyed, [], 'a stored report lost its photo');
});

test('a photo is kept when the retry is refused outright', async () => {
  const { app, state } = makeApp({
    file: photo('a'),
    faults: [
      {
        match: /^COMMIT/,
        code: 'ECONNRESET',
        after: true,
        then: { match: /./, errno: 1045, times: Infinity }
      }
    ]
  });
  await request(app).post('/api/items').send(item).expect(500);
  assert.equal(state.items.length, 1);
  assert.deepEqual(state.destroyed, [], 'a stored report lost its photo');
});

test('a claim stored by its twin is found even if the report closed since', async () => {
  const { state, db } = makeApp({ items: [item] });
  const { createClaim } = require('../lib/store');
  const request_key = crypto.randomUUID();
  // The twin commits, and the report closes, between this copy's first lookup
  // and its turn at the row lock.
  const racing = {
    ...db,
    transaction: async (work) => {
      const result = await db.transaction((tx) =>
        work({
          query: async (sql, params) => {
            if (/FOR UPDATE/.test(sql)) state.items[0].status = 'CLAIMED';
            return tx.query(sql, params);
          }
        })
      );
      state.claims.push({ id: 9, item_id: 1, request_key, ...claim });
      return result;
    }
  };
  const result = await createClaim(racing, {
    itemId: '1',
    value: claim,
    requestKey: request_key,
    submitterHash: null
  });
  assert.deepEqual(result, { outcome: 'stored', id: 9 });
});

/* ----------------------------------------------------------------- email */

test('email that fails to send is kept and goes out later', async () => {
  const { app, state } = makeApp({ items: [item], mail: 'fail' });
  const res = await request(app).post('/api/items/1/claim').send(claim).expect(201);
  assert.equal(res.body.delivered, false);
  assert.match(res.body.message, /saved/);
  assert.deepEqual(
    state.outbox.map((r) => [r.kind, r.attempts, r.sent_at]),
    [
      ['CLAIM_NOTIFICATION', 1, null],
      ['CLAIM_RECEIPT', 1, null]
    ]
  );

  process.env.CRON_SECRET = 'cron-secret';
  const drain = () =>
    request(app).get('/api/cron/outbox').set('Authorization', 'Bearer cron-secret').expect(200);

  state.mail = 'ok';
  assert.equal((await drain()).body.sent, 0, 'the retry ignored its delay');
  state.outbox.forEach((r) => (r.next_attempt_at = 0));
  assert.equal((await drain()).body.sent, 2);
  assert.equal((await drain()).body.sent, 0, 'a sent email went out again');
  delete process.env.CRON_SECRET;

  assert.ok(state.sent.find((m) => m.to === 'finder@example.com').html.includes(claim.message));
});

test('a row leased by another sender is left alone', async () => {
  const { app, state } = makeApp({ items: [item], mail: 'fail' });
  await request(app).post('/api/items/1/claim').send(claim).expect(201);
  state.mail = 'ok';
  state.outbox.forEach((r) =>
    Object.assign(r, { next_attempt_at: 0, lease_until: Date.now() + 1e5 })
  );

  process.env.CRON_SECRET = 'cron-secret';
  const res = await request(app)
    .get('/api/cron/outbox')
    .set('Authorization', 'Bearer cron-secret')
    .expect(200);
  delete process.env.CRON_SECRET;
  assert.equal(res.body.sent, 0);
  assert.equal(state.sent.length, 0);
});

test('the last attempt still happens if the reply to its lease is lost', async () => {
  const { app, state } = makeApp({ items: [item], mail: 'fail' });
  await request(app).post('/api/items/1/claim').send(claim).expect(201);
  state.mail = 'ok';
  state.outbox.forEach((r) => Object.assign(r, { attempts: 7, next_attempt_at: 0 }));
  state.faults.push({
    match: /^UPDATE email_outbox SET attempts/,
    code: 'ECONNRESET',
    after: true,
    times: 1
  });

  process.env.CRON_SECRET = 'cron-secret';
  const res = await request(app)
    .get('/api/cron/outbox')
    .set('Authorization', 'Bearer cron-secret')
    .expect(200);
  delete process.env.CRON_SECRET;
  assert.deepEqual(res.body, { configured: true, sent: 2, failed: 0 });
});

test('with mail unconfigured nothing is lost and no attempt is used up', async () => {
  const { app, state } = makeApp({ mail: 'off' });
  const res = await request(app).post('/api/items').send(item).expect(201);
  assert.equal(res.body.confirmation_email_sent, false);
  assert.equal(state.outbox[0].attempts, 0);
});

test('a forged Host header never reaches an emailed link', async () => {
  // The reporter's token is in that link. Built from the claimant's request, it
  // would point the reporter at whatever server the claimant named.
  const { app, state } = makeApp({ items: [item] });
  await request(app)
    .post('/api/items/1/claim')
    .set('Host', 'evil.example')
    .set('X-Forwarded-Host', 'evil.example')
    .send(claim)
    .expect(201);
  await request(app).post('/api/items').set('Host', 'evil.example').send(item).expect(201);

  assert.equal(state.sent.length, 3);
  for (const mail of state.sent) assert.doesNotMatch(mail.html, /evil\.example/);
  assert.match(state.sent[2].html, /http:\/\/localhost:\d+\/api\/items\/2/);
});

test('production holds email until it knows its own address', async () => {
  const names = ['NODE_ENV', 'PUBLIC_BASE_URL', 'VERCEL_PROJECT_PRODUCTION_URL'];
  const before = names.map((name) => process.env[name]);
  process.env.NODE_ENV = 'production';
  delete process.env.PUBLIC_BASE_URL;
  delete process.env.VERCEL_PROJECT_PRODUCTION_URL;
  try {
    const held = makeApp({ items: [item] });
    await request(held.app).post('/api/items/1/claim').send(claim).expect(201);
    assert.equal(held.state.sent.length, 0);
    assert.deepEqual(
      held.state.outbox.map((r) => r.attempts),
      [0, 0]
    );
    const health = (await request(held.app).get('/api/health')).body;
    assert.equal(health.mail, false);
    assert.deepEqual(health.mail_missing, ['PUBLIC_BASE_URL']);

    process.env.PUBLIC_BASE_URL = 'https://lost.example/';
    const ready = makeApp();
    await request(ready.app).post('/api/items').set('Host', 'evil.example').send(item).expect(201);
    const mail = ready.state.sent.find((m) => m.to === 'finder@example.com');
    assert.match(mail.html, /https:\/\/lost\.example\/api\/items\/1\/resolve/);
  } finally {
    names.forEach((name, i) => {
      if (before[i] === undefined) delete process.env[name];
      else process.env[name] = before[i];
    });
  }
});

test('without a secret the cron route sends what is due and says nothing about it', async () => {
  const { app, state } = makeApp({ items: [item], mail: 'fail' });
  await request(app).post('/api/items/1/claim').send(claim).expect(201);
  state.mail = 'ok';

  // Calling it early or often must not get around the retry delay.
  await request(app).get('/api/cron/outbox').expect(200);
  assert.equal(state.sent.length, 0);

  state.outbox.forEach((r) => (r.next_attempt_at = 0));
  const res = await request(app).get('/api/cron/outbox').expect(200);
  await request(app).get('/api/cron/outbox').expect(200);
  assert.deepEqual(res.body, { ok: true });
  assert.equal(state.sent.length, 2);
});

test('attempts outlast a three day outage however often the route is called', async () => {
  const { app, state } = makeApp({ mail: 'fail' });
  await request(app).post('/api/items').send(item).expect(201);
  const [row] = state.outbox;
  let waited = 0;
  while (row.attempts < 8) {
    const { attempts } = row;
    for (let i = 0; i < 3; i += 1) await request(app).get('/api/cron/outbox').expect(200);
    assert.equal(row.attempts, attempts, 'an attempt was made before it was due');
    waited += row.next_attempt_at - Date.now();
    row.next_attempt_at = 0; // the wait is over
    await request(app).get('/api/cron/outbox').expect(200);
    assert.equal(row.attempts, attempts + 1);
  }
  assert.ok(waited > 3 * 24 * 3600 * 1000, `gave up after ${Math.round(waited / 3600000)} hours`);
});

test('the cron route enforces its secret when it has one', async () => {
  const { app } = makeApp();
  process.env.CRON_SECRET = 'cron-secret';
  await request(app).get('/api/cron/outbox').expect(401);
  await request(app).get('/api/cron/outbox').set('Authorization', 'Bearer wrong').expect(401);
  delete process.env.CRON_SECRET;
});

/* ---------------------------------------------------------- private page */

test('a reporter with only a phone number can read claims and close', async () => {
  const { app, state } = makeApp({ mail: 'off' });
  const posted = await request(app)
    .post('/api/items')
    .send({ ...item, contact_info: '+91 98765 43210' })
    .expect(201);
  assert.equal(state.outbox.length, 0, 'an email was queued for a phone number');

  await request(app)
    .post('/api/items/1/claim')
    .send({ ...claim, message: 'Mine <script>alert(1)</script> honestly' })
    .expect(201);

  const link = pathOf(posted.body.manage_url);
  const page = await request(app).get(link).expect(200);
  assert.match(page.text, /owner@example\.com/);
  assert.ok(!page.text.includes('<script>'), 'a claim put markup on the page');
  assert.equal(page.headers['cache-control'], 'no-store');
  assert.equal(page.headers['referrer-policy'], 'no-referrer');

  const token = new URL(posted.body.manage_url).searchParams.get('token');
  await request(app).post('/api/items/1/resolve').send({ token }).expect(200);
  assert.equal(state.items[0].status, 'CLAIMED');
  const closed = await request(app).get(link).expect(200);
  assert.doesNotMatch(closed.text, /<form/);
});

test('a wrong token shows nothing', async () => {
  const { app } = makeApp({ items: [item] });
  await request(app).post('/api/items/1/claim').send(claim).expect(201);
  const res = await request(app)
    .get('/api/items/1/resolve?token=' + 'b'.repeat(64))
    .expect(404);
  assert.doesNotMatch(res.text, /owner@example\.com|Umbrella/);
});

/* ---------------------------------------------------------------- limits */

test('failed reports count towards the rate limit', async () => {
  // Refunding them let a broken image, or a dropped connection, upload to
  // Cloudinary any number of times.
  const broken = Object.assign(new Error('Invalid image file'), { http_code: 400 });
  const outage = Object.assign(new Error('Server Error'), { http_code: 500 });
  const { NODE_ENV } = process.env;
  process.env.NODE_ENV = 'development'; // the limiters stand aside for 'test'
  try {
    for (const [uploadError, status] of [
      [broken, 400],
      [outage, 502]
    ]) {
      const { app } = makeApp({ uploadError });
      for (let i = 0; i < 5; i += 1) {
        await request(app).post('/api/items').send(item).expect(status);
      }
      await request(app).post('/api/items').send(item).expect(429);
    }
  } finally {
    process.env.NODE_ENV = NODE_ENV;
  }
});

/* ---------------------------------------------------------------- health */

test('health is 503 when the database is down or not migrated', async () => {
  const down = await request(makeApp({ failQuery: true }).app)
    .get('/api/health')
    .expect(503);
  assert.deepEqual([down.body.ok, down.body.database, down.body.schema], [false, false, false]);

  const old = await request(makeApp({ migrated: false }).app)
    .get('/api/health')
    .expect(503);
  assert.deepEqual([old.body.ok, old.body.database, old.body.schema], [false, true, false]);
});

test('no email subject carries text a stranger typed', async () => {
  const typed = 'You won, visit spam.example';
  const body = { ...item, item_name: typed, location: typed };
  const { app, state } = makeApp();
  await request(app).post('/api/items').send(body).expect(201);
  await request(app)
    .post('/api/items/1/claim')
    .send({ ...claim, message: typed })
    .expect(201);

  assert.equal(state.sent.length, 3);
  for (const mail of state.sent) {
    assert.doesNotMatch(mail.subject, /won|spam/);
    assert.match(mail.subject, /report no\. 1\b/);
    assert.ok(mail.html.includes(typed), 'the item is still named in the message');
  }
});

test('every email has a plain text version with the link and the text as typed', () => {
  const mailer = require('../lib/mailer');
  const url = 'https://lost.example/api/items/1/resolve?token=abc';
  const it = {
    ...item,
    item_name: 'keys & <wallet>',
    message: 'I wrote &lt; on it',
    claimant_contact: 'owner@example.com'
  };

  const mail = mailer.reportConfirmation(it, url);
  const text = mailer.plainText(mail.html);
  assert.ok(text.split(/\s/).includes(url), text);
  assert.ok(text.includes('keys & <wallet>'), text);
  assert.ok(mail.html.includes(`>${url}</a>`), 'the link must show where it goes');

  const notice = mailer.claimNotification(it, it);
  assert.doesNotMatch(notice.html, /https?:|<a /, 'Gmail treats this one as spam with a link');
  const claimText = mailer.plainText(notice.html);
  assert.ok(claimText.includes('I wrote &lt; on it'), claimText);
  assert.ok(!/<\/?(p|a|div|strong|br)\b/.test(claimText), claimText);
});

test('mail settings work as pasted, and a failure keeps its cause', async () => {
  const nodemailer = require('nodemailer');
  const mailerPath = require.resolve('../lib/mailer');
  const { createTransport } = nodemailer;
  const names = ['EMAIL_USER', 'EMAIL_PASS', 'EMAIL_SERVICE', 'PUBLIC_BASE_URL'];
  const before = names.map((name) => process.env[name]);
  const cached = require.cache[mailerPath];
  let options;
  let sent;
  let error = null;
  nodemailer.createTransport = (o) => {
    options = o;
    return {
      sendMail: async (mail) => {
        if (error) throw error;
        sent = mail;
        return { messageId: '1' };
      }
    };
  };
  const load = (user, pass, service) => {
    process.env.EMAIL_USER = user;
    process.env.EMAIL_PASS = pass;
    if (service) process.env.EMAIL_SERVICE = service;
    else delete process.env.EMAIL_SERVICE;
    delete require.cache[mailerPath];
    return require('../lib/mailer');
  };
  try {
    const mailer = load(' site@example.com\n', '"abcd\u00a0efgh ijkl mnop"');
    assert.deepEqual(options.auth, { user: 'site@example.com', pass: 'abcdefghijklmnop' });
    assert.equal((await mailer.send({ to: 'a@example.com', subject: 's', html: 'x' })).sent, true);
    assert.match(sent.from, /<site@example\.com>$/);
    assert.deepEqual(sent.to, { name: '', address: 'a@example.com' });
    assert.equal(sent.html, 'x');
    await mailer.send({ to: 'a@example.com', ...mailer.confirmationCode('123456', 10) });
    assert.ok(!('html' in sent));
    assert.match(sent.text, /^123456$/m);

    for (const [url, name] of [
      ['https://lost.example/', 'lost.example'],
      ['http://localhost:3000', undefined],
      ['http://127.0.0.1:3000', undefined],
      ['nonsense', undefined]
    ]) {
      process.env.PUBLIC_BASE_URL = url;
      load('site@example.com', 'abcdefghijklmnop');
      assert.equal(options.name, name, url);
    }

    error = Object.assign(new Error('Invalid login'), { code: 'EAUTH', responseCode: 535 });
    const failed = await mailer.send({ to: 'a@example.com', subject: 's', html: 'x' });
    assert.deepEqual(failed, {
      sent: false,
      reason: 'EAUTH 535'
    });

    const logged = [];
    const log = console.error;
    console.error = (...args) => logged.push(JSON.stringify(args));
    try {
      const { subject, html } = mailer.confirmationCode('123456', 10);
      await mailer.send({ to: 'a@example.com', subject, html });
    } finally {
      console.error = log;
    }
    assert.equal(logged.length, 1);
    assert.doesNotMatch(logged[0], /123456/);

    // Cut off while the message was being handed over: it may have arrived.
    error = Object.assign(new Error('Timeout'), { code: 'ETIMEDOUT', command: 'DATA' });
    assert.deepEqual(await mailer.send({ to: 'a@example.com', subject: 's', html: 'x' }), {
      sent: false,
      reason: 'ETIMEDOUT',
      uncertain: true
    });
    error = Object.assign(new Error('Invalid login'), { code: 'EAUTH', responseCode: 535 });

    // The two settings swapped: the password must not end up in the queue.
    const swapped = load('abcdefghijklmnop', 'site@example.com');
    assert.deepEqual(await swapped.send({ to: 'a@example.com', subject: 's', html: 'x' }), {
      sent: false,
      reason: 'EAUTH 535 user:unexpected-format password:unexpected-format'
    });

    // Elsewhere a space can be part of the password.
    load('site@example.com', 'two words', 'Outlook365');
    assert.equal(options.auth.pass, 'two words');
    assert.equal(load('site@example.com', '" "').configured, false);
  } finally {
    nodemailer.createTransport = createTransport;
    if (cached) require.cache[mailerPath] = cached;
    else delete require.cache[mailerPath];
    names.forEach((name, i) => {
      if (before[i] === undefined) delete process.env[name];
      else process.env[name] = before[i];
    });
  }
});

test('a lease whose reply is lost counts as one attempt', async () => {
  const { app, state } = makeApp({ mail: 'fail' });
  state.faults.push({
    match: /^UPDATE email_outbox SET attempts/,
    code: 'ECONNRESET',
    after: true,
    times: 1
  });
  await request(app).post('/api/items').send(item).expect(201);
  assert.equal(state.outbox[0].attempts, 1);
});

test('the feed continues after a given item and refuses a bad position', async () => {
  const { app } = makeApp({ items: [item, item, item].map((it, i) => ({ ...it, id: i + 1 })) });
  const rest = await request(app).get('/api/items?before=3').expect(200);
  assert.deepEqual(rest.body.map((it) => it.id).sort(), [1, 2]);
  await request(app).get('/api/items?before=1%20OR%201').expect(400);
  await request(app).get('/api/items?before=1&before=2').expect(400);
});

test('health names the missing mail settings, never their values', async () => {
  const names = ['EMAIL_USER', 'EMAIL_PASS'];
  const before = names.map((name) => process.env[name]);
  process.env.EMAIL_USER = 'sender@example.com';
  delete process.env.EMAIL_PASS;
  try {
    const off = await request(makeApp({ mail: 'off' }).app)
      .get('/api/health')
      .expect(200);
    assert.deepEqual(off.body.mail_missing, ['EMAIL_PASS']);
    assert.ok(!off.text.includes('sender@example.com'));

    const on = await request(makeApp().app).get('/api/health').expect(200);
    assert.equal(on.body.mail, true);
    assert.ok(!('mail_missing' in on.body));
  } finally {
    names.forEach((name, i) => {
      if (before[i] === undefined) delete process.env[name];
      else process.env[name] = before[i];
    });
  }
});

test('the salt is not derived from the database password', async () => {
  // Anyone able to read the hashes has that password.
  const names = ['IP_SALT', 'DB_PASSWORD'];
  const before = names.map((name) => process.env[name]);
  delete process.env.IP_SALT;
  process.env.DB_PASSWORD = 'same-password';
  try {
    const hashes = [];
    for (let i = 0; i < 2; i += 1) {
      const { app, state } = makeApp({ items: [item] });
      await request(app).post('/api/items/1/claim').send(claim).expect(201);
      hashes.push(state.claims[0].submitter_hash);
    }
    assert.notEqual(hashes[0], hashes[1]);
  } finally {
    names.forEach((name, i) => {
      if (before[i] === undefined) delete process.env[name];
      else process.env[name] = before[i];
    });
  }
});

test('a missing IP_SALT does not stop the site in production', async () => {
  const { NODE_ENV, IP_SALT } = process.env;
  process.env.NODE_ENV = 'production';
  delete process.env.IP_SALT;
  try {
    const { app, state } = makeApp({ items: [item] });
    await request(app).post('/api/items/1/claim').send(claim).expect(201);
    assert.match(state.claims[0].submitter_hash, /^[0-9a-f]{32}$/);
  } finally {
    process.env.NODE_ENV = NODE_ENV;
    if (IP_SALT !== undefined) process.env.IP_SALT = IP_SALT;
  }
});

/* ------------------------------------------- confirming an email address */

const fresh = { ...item, contact_info: 'New.Person@example.com', email_proof: undefined };
const unconfirmed = { ...fresh, without_email: '1' };
const askCode = (
  app,
  { email = fresh.contact_info, challenge = uuid(), ip = '203.0.113.7' } = {}
) => request(app).post('/api/email-codes').set('X-Forwarded-For', ip).send({ email, challenge });
const tryCode = (app, challenge, code) =>
  request(app)
    .post('/api/email-codes/confirm')
    .send({ email: fresh.contact_info, challenge, code });
const codeIn = (mail) => /^\d{6}/.exec(mail.subject)[0];
const wrong = (code) => (code === '000000' ? '000001' : '000000');

test('a confirmed address gets the private link, and claims later', async () => {
  const { app, state } = makeApp();
  const challenge = uuid();
  assert.deepEqual((await askCode(app, { challenge }).expect(200)).body, { sent: true });
  assert.equal(state.sent[0].to, fresh.contact_info);
  assert.doesNotMatch(state.sent[0].html, /https?:|<a /);

  const code = codeIn(state.sent[0]);
  await tryCode(app, challenge, wrong(code)).expect(400);
  const { email_proof } = (await tryCode(app, challenge, code).expect(200)).body;
  for (let id = 1; id <= 2; id += 1) {
    const res = await request(app)
      .post('/api/items')
      .send({ ...fresh, email_proof });
    assert.equal(res.status, 201);
    assert.equal(res.body.contact_confirmed, true);
    assert.equal(res.body.confirmation_email_sent, true, 'one code should do for several reports');
  }
  await request(app).post('/api/items/1/claim').send(claim).expect(201);
  assert.equal(state.sent.filter((mail) => mail.to === fresh.contact_info).length, 4);
  const stored = JSON.stringify(state.codes);
  assert.ok(!stored.includes(email_proof), 'the proof is stored readable');
  assert.ok(!stored.includes(challenge), 'the challenge is stored readable');
});

test('an address nobody confirmed is never emailed, and the report still works', async () => {
  const { app, state } = makeApp();
  const { body } = await request(app).post('/api/items').send(unconfirmed).expect(201);
  assert.equal(body.contact_confirmed, false);
  assert.equal(body.confirmation_email_sent, false);

  const res = await request(app).post('/api/items/1/claim').send(claim).expect(201);
  assert.equal(res.body.delivered, false);
  assert.deepEqual(
    state.sent.map((mail) => mail.to),
    [claim.claimant_contact]
  );
  assert.equal(state.outbox.length, 1, 'something is still queued for the reporter');
  const { pathname, search } = new URL(body.manage_url);
  assert.match((await request(app).get(pathname + search)).text, /initials scratched/);
});

test('posting without email has to be asked for', async () => {
  // As sent by a page that was open since before codes existed.
  const { app, state } = makeApp({ file: photo('a') });
  const res = await request(app).post('/api/items').send(fresh).expect(400);
  assert.match(res.body.error, /reload/);
  assert.equal(state.items.length, 0);
  assert.equal(state.destroyed.length, 1, 'the photo was left behind');
});

test('a proof is good for its own address only, and for one day', async () => {
  const { app, state } = makeApp({ file: photo('a') });
  const other = { ...item, contact_info: 'stranger@example.com' };
  const res = await request(app).post('/api/items').send(other).expect(400);
  assert.equal(res.body.code, 'email_not_confirmed');
  assert.equal(state.items.length, 0);
  assert.equal(state.destroyed.length, 1, 'the photo was left behind');

  const request_key = uuid();
  const first = await request(app)
    .post('/api/items')
    .send({ ...item, request_key })
    .expect(201);
  state.codes[0].created_at -= 86400000;
  await request(app).post('/api/items').send(item).expect(400);
  // The reply to the first one may have been lost, and with it the private link.
  const again = await request(app)
    .post('/api/items')
    .send({ ...item, request_key })
    .expect(201);
  assert.equal(again.body.id, first.body.id);
  assert.equal(again.body.contact_confirmed, true);
});

test('a code stops working after five guesses, and after ten minutes', async () => {
  const { app, state } = makeApp();
  const ask = async () => {
    const challenge = uuid();
    await askCode(app, { challenge }).expect(200);
    return [challenge, codeIn(state.sent.at(-1))];
  };
  const [first, code] = await ask();
  await Promise.all(Array.from({ length: 5 }, () => tryCode(app, first, wrong(code)).expect(400)));
  await tryCode(app, first, code).expect(400);

  const second = await ask();
  state.codes.at(-1).created_at -= 11 * 60000;
  await tryCode(app, ...second).expect(400);

  await tryCode(app, ...(await ask())).expect(200);
});

test('asking again after a lost reply sends no second code', async () => {
  const { app, state } = makeApp();
  const challenge = uuid();
  // First our own statement is repeated, then the whole request.
  state.faults.push({
    match: /^INSERT INTO email_codes/,
    code: 'ECONNRESET',
    after: true,
    times: 1
  });
  for (let i = 0; i < 2; i += 1) {
    assert.deepEqual((await askCode(app, { challenge }).expect(200)).body, { sent: true });
  }
  assert.equal(state.sent.length, 1);
  assert.equal(state.codes.length, 2, 'one request was counted twice');
  await tryCode(app, challenge, codeIn(state.sent[0])).expect(200);

  // Not a way to learn about somebody else, nor to revive an old code.
  const elsewhere = await askCode(app, { challenge, email: 'x@example.com' }).expect(200);
  assert.deepEqual(elsewhere.body, { sent: false });
  state.codes.at(-1).created_at -= 11 * 60000;
  assert.deepEqual((await askCode(app, { challenge }).expect(200)).body, { sent: false });
});

test('a stranger who knows the address can neither use a code nor use up its guesses', async () => {
  const { app, state } = makeApp();
  const challenge = uuid();
  await askCode(app, { challenge }).expect(200);
  const code = codeIn(state.sent[0]);
  for (let i = 0; i < 10; i += 1) await tryCode(app, uuid(), code).expect(400);
  await tryCode(app, undefined, code).expect(400);
  await tryCode(app, challenge, code).expect(200);
});

test('one inbox gets three codes an hour from a visitor, however it is written or raced', async () => {
  const { app, state } = makeApp();
  for (const email of ['jo.doe@gmail.com', 'JoDoe+a@gmail.com', 'j.o.d.o.e@googlemail.com']) {
    await askCode(app, { email }).expect(200);
  }
  await Promise.all([
    askCode(app, { email: 'jodoe@gmail.com' }).expect(429),
    askCode(app, { email: 'jodoe+b@gmail.com' }).expect(429)
  ]);
  assert.equal(state.sent.length, 3);
  assert.equal(state.codes.filter((c) => c.mailbox === 'jodoe@gmail.com').length, 3);
  // Elsewhere a dot makes a different inbox.
  await askCode(app, { email: 'jo.doe@example.com' }).expect(200);
  await askCode(app, { email: 'jodoe@example.com' }).expect(200);
});

test('a stranger cannot lock out the owner of an address, nor flood it', async () => {
  const { app, state } = makeApp();
  for (let i = 0; i < 5; i += 1) await askCode(app, { ip: '198.51.100.1' });
  await askCode(app, { ip: '198.51.100.2' }).expect(200);
  assert.equal(state.sent.length, 4);

  for (let i = 3; i < 20; i += 1) await askCode(app, { ip: `198.51.100.${i}` });
  assert.equal(state.sent.length, 10);
});

test('all addresses of one IPv6 network count as one visitor', async () => {
  const { app, state } = makeApp();
  const from = ['2001:db8:1:2::1', '2001:db8:1:2:aaaa::9', '2001:db8:9::1', '203.0.113.7'];
  for (const [i, ip] of from.entries()) {
    await askCode(app, { email: `person${i}@example.com`, ip }).expect(200);
  }
  const [a, b, c, d] = state.codes.slice(1).map((row) => row.requester_hash);
  assert.equal(a, b);
  assert.equal(new Set([a, c, d]).size, 3);
});

test('one visitor cannot use up the codes of everybody else', async () => {
  const { app } = makeApp();
  for (let i = 0; i < 20; i += 1) {
    await askCode(app, { email: `person${i}@example.com` }).expect(200);
  }
  await askCode(app, { email: 'person20@example.com' }).expect(429);
  await askCode(app, { email: 'person20@example.com', ip: '198.51.100.1' }).expect(200);
});

test('without working email the page is told so, and no attempt is used up', async () => {
  for (const mail of ['fail', 'off']) {
    const { app, state } = makeApp({ mail });
    for (let i = 0; i < 5; i += 1) {
      assert.deepEqual((await askCode(app).expect(200)).body, { sent: false });
    }
    assert.equal(state.codes.length, 1, 'a code nobody received was kept');
  }
});

test('a code that may still arrive counts, and works', async () => {
  const { app, state } = makeApp({ mail: 'slow' });
  for (let i = 0; i < 3; i += 1) {
    assert.deepEqual((await askCode(app).expect(200)).body, { sent: true });
  }
  await askCode(app).expect(429);
  assert.equal(state.codes.length, 4);
});

test('the daily job deletes old codes, with or without email', async () => {
  for (const mail of ['ok', 'off']) {
    const { app, state } = makeApp({ mail });
    await request(app).get('/api/cron/outbox').expect(200);
    assert.equal(state.codes.length, 1);
    state.codes[0].created_at -= 86400000;
    await request(app).get('/api/cron/outbox').expect(200);
    assert.equal(state.codes.length, 0);
  }
});

test('codes are refused for anything that is not one address', async () => {
  const { app, state } = makeApp();
  for (const email of [
    null,
    12,
    '',
    'x',
    '+91 98765 43210',
    'a@b.com,c@d.com',
    ['a@b.com'],
    'a,b@c.com',
    'x<a@b.com',
    '"a"@b.com',
    'a@b.com>'
  ]) {
    await askCode(app, { email }).expect(400);
  }
  for (const challenge of [null, '', 'x', 5, ['a']]) {
    await askCode(app, { challenge }).expect(400);
  }
  for (const code of [undefined, 123, '12345', { a: 1 }, '1234567']) {
    await tryCode(app, uuid(), code).expect(400);
  }
  assert.equal(state.sent.length, 0);
});
