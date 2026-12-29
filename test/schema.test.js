const test = require('node:test');
const assert = require('node:assert/strict');
const { parseStatements, schemaStatements } = require('../lib/schema');
const { migrationNames, LATEST_MIGRATION } = require('../lib/migrate');

test('the project schema parses into exactly its CREATE TABLE statements', () => {
  // Guards db/schema.sql as much as the parser: a semicolon added inside a
  // comment used to cut a statement in half and send invalid SQL to the
  // cluster, so `npm run db:init` failed and no table was ever created.
  const statements = schemaStatements();

  assert.equal(statements.length, 5);
  for (const statement of statements) {
    assert.match(statement, /^CREATE TABLE IF NOT EXISTS /);
  }
  assert.match(statements[0], /\bitems\b/);
  assert.match(statements[1], /\bclaims\b/);
  assert.match(statements[2], /\bemail_outbox\b/);
  assert.match(statements[3], /\bemail_codes\b/);
  assert.match(statements[4], /\bschema_migrations\b/);
});

test('every parsed statement is balanced and keeps its tail', () => {
  for (const statement of schemaStatements()) {
    const opens = (statement.match(/\(/g) || []).length;
    const closes = (statement.match(/\)/g) || []).length;
    assert.equal(opens, closes, 'unbalanced parentheses: ' + statement.slice(0, 40));
    assert.match(statement, /\)$/, 'statement was truncated: ' + statement.slice(0, 40));
  }
});

test('a semicolon inside a comment does not split a statement', () => {
  const sql = `
-- a comment; with a semicolon
CREATE TABLE a (id INT);
CREATE TABLE b (id INT);
`;
  assert.deepEqual(parseStatements(sql), ['CREATE TABLE a (id INT)', 'CREATE TABLE b (id INT)']);
});

test('the claims table declares its foreign key to items', () => {
  const claims = schemaStatements()[1];
  assert.match(claims, /FOREIGN KEY \(item_id\) REFERENCES items \(id\) ON DELETE CASCADE/);
});

test('the health check waits for the newest migration', () => {
  // LATEST_MIGRATION is a constant, so adding a migration without updating it
  // would report a database as ready when it is not.
  assert.equal(LATEST_MIGRATION, migrationNames().at(-1));
});
