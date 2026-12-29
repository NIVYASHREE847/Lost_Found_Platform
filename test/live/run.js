#!/usr/bin/env node
/**
 * Runs the storage code against the real database server named in .env.
 *
 * `npm test` uses a fake, so it cannot tell whether TiDB accepts the SQL,
 * holds a row lock, or enforces an index. This can. It works in a database of
 * its own, created here under a random name and dropped at the end; the one in
 * DB_NAME is never touched. Nothing is emailed and nothing is uploaded.
 *
 * Usage: npm run test:live
 */
require('dotenv').config({ quiet: true });
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const NAME = `lost_found_test_${crypto.randomBytes(4).toString('hex')}`;
process.env.DB_POOL_SIZE = '4';

const { validateItem, validateClaim } = require('../../lib/validate');
const { migrate, migrationNames } = require('../../lib/migrate');
const mailer = require('../../lib/mailer');
const dbModule = require('../../lib/db');

const steps = [];
const step = (name, fn) => steps.push([name, fn]);

const token = () => crypto.randomBytes(32).toString('hex');
const report = (overrides) =>
  validateItem({
    type: 'FOUND',
    item_name: 'Blue Umbrella ☂️',
    location: 'Central Park',
    date_found_lost: '2026-09-01',
    time_found_lost: '14:30',
    contact_info: 'finder@example.com',
    unique_identifiers: 'Bent spoke',
    latitude: '12.9716',
    longitude: '77.5946',
    ...overrides
  }).value;
const message = validateClaim({
  message: 'It has my initials inside the handle.',
  claimant_contact: 'owner@example.com'
}).value;

let conn; // one dedicated session, used by the database under test
let db; // the app's own wrapper, pointed at the temporary database
let store;
let rawPool;

const count = async (table) => (await db.query(`SELECT COUNT(*) AS n FROM ${table}`))[0][0].n;
const post = (key = crypto.randomUUID(), overrides = {}, contactConfirmed = true) =>
  store.createItem(db, {
    value: report(overrides),
    imageUrl: null,
    requestKey: key,
    checkProof: contactConfirmed ? async () => true : null,
    resolveToken: token()
  });
const claimOn = (itemId, key = crypto.randomUUID()) =>
  store.createClaim(db, { itemId, value: message, requestKey: key, submitterHash: null });

step('an old database is upgraded in place, keeping its rows', async () => {
  // The two tables as they were before the first migration.
  const { schemaStatements } = require('../../lib/schema');
  const old = schemaStatements()
    .slice(0, 2)
    .map((sql) =>
      sql.replace(
        /^\s*(UNIQUE INDEX uq_\w+ \(request_key\)|request_key .*|contact_confirmed .*),\n/gm,
        ''
      )
    );
  for (const sql of old) {
    assert.doesNotMatch(sql, /request_key|contact_confirmed/);
    await conn.query(sql);
  }
  await conn.query(
    `INSERT INTO items (type, item_name, location, date_found_lost, time_found_lost, contact_info,
     resolve_token) VALUES ('LOST', 'Old row', 'Here', '2026-01-02', '10:00:00', 'a@b.com', ?)`,
    [token()]
  );
  assert.deepEqual(await migrate(conn), migrationNames());
  const [rows] = await conn.query('SELECT item_name, request_key, contact_confirmed FROM items');
  assert.deepEqual(rows, [{ item_name: 'Old row', request_key: null, contact_confirmed: 1 }]);
});

step('running the migrations again changes nothing', async () => {
  assert.deepEqual(await migrate(conn), []);
});

step('a report round-trips unchanged', async () => {
  const { id } = await post();
  const [[row]] = await db.query('SELECT * FROM items WHERE id = ?', [id]);
  assert.equal(row.item_name, 'Blue Umbrella ☂️');
  assert.equal(row.date_found_lost, '2026-09-01');
  assert.equal(row.time_found_lost, '14:30:00');
  assert.equal(Number(row.latitude), 12.9716);
  assert.ok(Math.abs(Date.now() - row.created_at.getTime()) < 60000, 'created_at is not UTC');
});

step('four copies of one report sent at once store one row', async () => {
  const before = await count('items');
  const key = crypto.randomUUID();
  const results = await Promise.all([post(key), post(key), post(key), post(key)]);
  assert.equal(new Set(results.map((r) => r.id)).size, 1);
  await assert.rejects(post(key, { latitude: '13.0827' }), { status: 409 });
  assert.equal(new Set(results.map((r) => r.resolveToken)).size, 1);
  assert.equal(await count('items'), before + 1);
});

step('a reused key with different content is refused', async () => {
  const key = crypto.randomUUID();
  await post(key);
  await assert.rejects(post(key, { contact_info: 'other@example.com' }), { status: 409 });
});

step('a claim waits for a close in progress, then is refused', async () => {
  const { id, resolveToken } = await post();
  await conn.query('START TRANSACTION');
  await conn.query("UPDATE items SET status = 'CLAIMED' WHERE id = ?", [id]);
  const pending = claimOn(id);
  await new Promise((resolve) => setTimeout(resolve, 500));
  await conn.query('COMMIT');
  assert.equal((await pending).outcome, 'closed');
  assert.equal(await store.closeReport(db, id, resolveToken), 'already_closed');
});

step('claims and closing', async () => {
  const { id, resolveToken } = await post();
  const key = crypto.randomUUID();
  const [a, b] = await Promise.all([claimOn(id, key), claimOn(id, key)]);
  assert.equal(a.id, b.id);
  assert.equal((await claimOn(999999999)).outcome, 'not_found');
  assert.equal((await store.getReport(db, id, resolveToken)).claims.length, 1);
  assert.equal(await store.getReport(db, id, token()), null);
  assert.equal(await store.closeReport(db, id, token()), 'not_found');
  assert.equal(await store.closeReport(db, id, resolveToken), 'closed');
  assert.equal((await claimOn(id, key)).id, a.id, 'an accepted claim was forgotten');
  assert.equal((await claimOn(id)).outcome, 'closed');
});

step('the feed can be read in pages without losing or repeating a report', async () => {
  // Posted within the same second or so, which is the hard case.
  for (let i = 0; i < 5; i += 1) await post();
  const all = (await store.listOpenItems(db)).map((it) => it.id);
  const paged = [];
  for (let page = await store.listOpenItems(db, null, 2); page.length;) {
    paged.push(...page.map((it) => it.id));
    page = await store.listOpenItems(db, paged[paged.length - 1], 2);
  }
  assert.ok(all.length >= 5);
  assert.deepEqual(paged, all);
});

step('two senders draining together send each email once', async () => {
  const { createOutbox } = require('../../lib/outbox');
  const sent = [];
  let working = false;
  const fakeMail = {
    ...mailer,
    configured: true,
    send: async ({ to, subject }) => {
      if (!working) return { sent: false, reason: 'send_failed' };
      sent.push(`${to} ${subject}`);
      return { sent: true };
    }
  };
  const outbox = createOutbox({
    db,
    mailer: fakeMail,
    enabled: true,
    resolveUrl: () => 'https://example.com/'
  });

  await db.query('DELETE FROM email_outbox');
  const { id } = await post();
  const { id: claimId } = await claimOn(id);
  assert.equal((await outbox.sendFor({ itemId: id, claimId }, 20000)).size, 0);
  const [failed] = await db.query(
    `SELECT attempts, last_error, next_attempt_at > CURRENT_TIMESTAMP AS later
     FROM email_outbox WHERE claim_id = ?`,
    [claimId]
  );
  assert.deepEqual(failed, Array(2).fill({ attempts: 1, last_error: 'send_failed', later: 1 }));

  working = true;
  await db.query('UPDATE email_outbox SET next_attempt_at = CURRENT_TIMESTAMP - INTERVAL 1 MINUTE');
  const totals = await Promise.all([outbox.drain(), outbox.drain()]);
  assert.equal(totals[0].sent + totals[1].sent, 3);
  assert.equal(
    totals[0].failed + totals[1].failed,
    0,
    'a row taken by the other counted as failed'
  );
  assert.equal(new Set(sent).size, 3);
  assert.equal(sent.length, 3);
  assert.equal((await outbox.drain()).sent, 0);
});

step('nothing is queued for an address that was not confirmed', async () => {
  const { id } = await post(undefined, {}, false);
  await claimOn(id);
  const [rows] = await db.query('SELECT kind FROM email_outbox WHERE item_id = ?', [id]);
  assert.deepEqual(rows, [{ kind: 'CLAIM_RECEIPT' }]);
});

step('codes: guesses, limits and expiry', async () => {
  const { createEmailCodes } = require('../../lib/email-codes');
  const sent = [];
  let working = true;
  const send = async ({ subject }) => {
    if (working) sent.push(subject.slice(0, 6));
    return { sent: working };
  };
  const codes = createEmailCodes({ db, mailer: { ...mailer, configured: true, send } });
  const email = 'Someone@example.com';
  const visitor = 'v'.repeat(32);
  const wrong = () => (sent.at(-1) === '000000' ? '000001' : '000000');
  const ask = async (address = email, from = visitor) => {
    const challenge = crypto.randomUUID();
    return { challenge, outcome: await codes.send(address, challenge, from) };
  };

  // Six together: however they interleave, no more than three may go out.
  const results = await Promise.all(Array.from({ length: 6 }, () => ask()));
  assert.equal(results.filter((r) => r.outcome === 'sent').length, sent.length);
  assert.ok(sent.length <= 3, `${sent.length} codes were sent`);
  await db.query('DELETE FROM email_codes');

  // One request that arrives four times.
  const before = sent.length;
  const same = crypto.randomUUID();
  await Promise.all(Array.from({ length: 4 }, () => codes.send(email, same, visitor)));
  assert.equal(sent.length, before + 1);
  assert.equal(await count('email_codes'), 1);

  assert.equal(await codes.confirm(email, same, wrong()), null);
  assert.equal(await codes.confirm('other@example.com', same, sent.at(-1)), null);
  assert.equal(await codes.confirm(email, crypto.randomUUID(), sent.at(-1)), null);
  const proof = await codes.confirm('someone@EXAMPLE.com', same, sent.at(-1));
  assert.equal(await codes.isConfirmed(email, proof), true);
  assert.equal(await codes.isConfirmed('other@example.com', proof), false);

  const second = await ask();
  await Promise.all(
    Array.from({ length: 5 }, () => codes.confirm(email, second.challenge, wrong()))
  );
  assert.equal(await codes.confirm(email, second.challenge, sent.at(-1)), null, 'a sixth guess');

  const third = await ask();
  await db.query('UPDATE email_codes SET created_at = CURRENT_TIMESTAMP - INTERVAL 11 MINUTE');
  assert.equal(await codes.confirm(email, third.challenge, sent.at(-1)), null, 'an old code');
  assert.equal((await ask()).outcome, 'limited');
  assert.equal((await ask(email, 'w'.repeat(32))).outcome, 'sent', 'the owner was locked out');

  await db.query(
    `INSERT INTO email_codes (email, mailbox, challenge_hash, requester_hash, code_hash)
     SELECT 'x@example.com', 'x@example.com', SHA2(CONCAT(a.id, '-', b.id, '-', c.id), 256), ?, ''
     FROM email_codes a, email_codes b, email_codes c`,
    [visitor]
  );
  assert.equal((await ask('new@example.com')).outcome, 'limited');
  assert.equal((await ask('new@example.com', 'w'.repeat(32))).outcome, 'sent');

  const key = crypto.randomUUID();
  const checked = { value: report({ contact_info: email }), imageUrl: null, requestKey: key };
  const checkProof = (tx) => codes.isConfirmed(email, proof, tx);
  const stored = await store.createItem(db, { ...checked, resolveToken: token(), checkProof });
  await db.query('UPDATE email_codes SET created_at = CURRENT_TIMESTAMP - INTERVAL 25 HOUR');
  const again = await store.createItem(db, { ...checked, resolveToken: token(), checkProof });
  assert.deepEqual([again.id, again.contactConfirmed], [stored.id, true]);
  await assert.rejects(
    store.createItem(db, {
      ...checked,
      requestKey: crypto.randomUUID(),
      resolveToken: token(),
      checkProof
    }),
    { name: 'EmailNotConfirmedError' }
  );

  await codes.purge();
  assert.equal(await count('email_codes'), 0);
  working = false;
  assert.equal((await ask()).outcome, 'unavailable');
  assert.equal(await count('email_codes'), 0);
});

step('a connection killed by the server is replaced', async () => {
  const [[{ id }]] = await db.query('SELECT CONNECTION_ID() AS id');
  // Cut the sockets underneath the pool, as a frozen serverless instance sees.
  for (const c of [...rawPool.pool._allConnections.toArray()]) c.stream.destroy();
  const [[after]] = await db.query('SELECT CONNECTION_ID() AS id');
  assert.notEqual(after.id, id);
});

step('a query that never answers is cut off, and the pool still works', async () => {
  const quick = dbModule.createDb(rawPool, { queryTimeoutMs: 400, attempts: 1 });
  await assert.rejects(quick.query('SELECT SLEEP(3)'), { status: 503 });
  const [[row]] = await db.query('SELECT 7 AS n');
  assert.equal(row.n, 7);
});

async function main() {
  const admin = await dbModule.connect({ database: undefined });
  let failed = 0;
  try {
    await admin.query(`CREATE DATABASE ${NAME}`);
    console.log(`Using temporary database ${NAME} on ${dbModule.host}`);

    conn = await dbModule.connect({ database: NAME });
    rawPool = dbModule.createPool({ database: NAME });
    db = dbModule.createDb(rawPool);
    store = require('../../lib/store');

    for (const [name, fn] of steps) {
      const started = Date.now();
      try {
        await fn();
        console.log(`  ok    ${name} (${Date.now() - started} ms)`);
      } catch (err) {
        failed += 1;
        console.log(`  FAIL  ${name}\n${err.stack}`);
      }
    }
  } finally {
    await rawPool?.end().catch(() => {});
    await conn?.end().catch(() => {});
    // NAME is generated above and never read from the environment, so this
    // cannot reach a database that holds anything real.
    await admin.query(`DROP DATABASE IF EXISTS ${NAME}`);
    await admin.end();
    console.log(`Dropped ${NAME}`);
  }
  console.log(failed ? `${failed} of ${steps.length} failed` : `All ${steps.length} passed`);
  return failed;
}

main()
  .then((failed) => process.exit(failed ? 1 : 0))
  .catch((err) => {
    console.error('Live test could not run:', err.message);
    process.exit(1);
  });
