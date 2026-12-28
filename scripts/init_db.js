#!/usr/bin/env node
/**
 * Creates or updates the database: db/schema.sql, then db/migrations/*.sql.
 * Safe to re-run. Run it before deploying code that comes with a migration.
 *
 * Usage: npm run db:init
 */
require('dotenv').config();
const { connect, host, sslEnabled } = require('../lib/db');
const { migrate } = require('../lib/migrate');

async function main() {
  console.log(`Connecting to ${host} (ssl: ${sslEnabled ? 'on' : 'off'})`);
  const conn = await connect();
  try {
    const applied = await migrate(conn, (line) => console.log(`  ${line}`));
    console.log(applied.length ? `Applied ${applied.length} migration(s).` : 'Nothing to apply.');
  } finally {
    await conn.end();
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('Schema init failed:', err.message);
    process.exit(1);
  });
