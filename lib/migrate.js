const fs = require('fs');
const path = require('path');
const { parseStatements, schemaStatements } = require('./schema');

const MIGRATIONS_DIR = path.join(__dirname, '..', 'db', 'migrations');

/**
 * The newest migration this code depends on; /api/health checks it was
 * applied. A constant rather than a directory listing because the .sql files
 * are not guaranteed to be bundled into the serverless function.
 * test/schema.test.js fails if it falls behind db/migrations.
 */
const LATEST_MIGRATION = '006_unique_code_challenge';

/**
 * "It is already there", or already gone. Expected in two cases: a new database, where
 * db/schema.sql created the final shape before the migrations ran, and a
 * migration that stopped halfway, since DDL commits statement by statement and
 * cannot be rolled back.
 */
const ALREADY_THERE = new Set([
  1050, // table exists
  1060, // duplicate column
  1061, // duplicate index
  1091, // index to drop is already gone
  1826 // duplicate foreign key
]);

const migrationNames = () =>
  fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((file) => file.endsWith('.sql'))
    .map((file) => file.slice(0, -4))
    .sort();

/**
 * Bring a database up to date: create what is missing from db/schema.sql, then
 * apply each migration not yet recorded in schema_migrations. Safe to re-run,
 * and safe to run twice at once.
 *
 * @param {object} conn one dedicated mysql2 promise connection
 * @param {(line: string) => void} log
 * @returns {Promise<string[]>} the migrations applied by this run
 */
async function migrate(conn, log = () => {}) {
  const [[{ locked }]] = await conn.query("SELECT GET_LOCK('lost_found_migrate', 15) AS locked");
  if (Number(locked) !== 1) throw new Error('Another migration is running. Try again shortly.');

  try {
    for (const statement of schemaStatements()) {
      await conn.query(statement);
    }
    log('schema  up to date with db/schema.sql');

    const [rows] = await conn.query('SELECT version FROM schema_migrations');
    const done = new Set(rows.map((row) => row.version));
    const applied = [];

    for (const name of migrationNames()) {
      if (done.has(name)) continue;
      const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, `${name}.sql`), 'utf8');
      for (const statement of parseStatements(sql)) {
        try {
          await conn.query(statement);
        } catch (err) {
          if (!ALREADY_THERE.has(err.errno)) {
            err.message = `${name}: ${err.message}`;
            throw err;
          }
        }
      }
      await conn.query('INSERT INTO schema_migrations (version) VALUES (?)', [name]);
      applied.push(name);
      log(`applied ${name}`);
    }
    return applied;
  } finally {
    await conn.query("SELECT RELEASE_LOCK('lost_found_migrate')").catch(() => {});
  }
}

module.exports = { migrate, migrationNames, LATEST_MIGRATION };
