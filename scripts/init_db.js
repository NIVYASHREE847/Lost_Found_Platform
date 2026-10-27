#!/usr/bin/env node
/**
 * Creates (or updates) the schema on TiDB Serverless.
 * Reads db/schema.sql so there is exactly one place the schema is defined.
 *
 * Usage: npm run db:init
 */
require('dotenv').config();
const { db, host, sslEnabled } = require('../lib/db');
const { schemaStatements } = require('../lib/schema');

async function main() {
  const statements = schemaStatements();

  console.log(`Connecting to ${host} (ssl: ${sslEnabled ? 'on' : 'off'})`);
  for (const statement of statements) {
    const label = statement.slice(0, 60).replace(/\s+/g, ' ');
    await db.query(statement);
    console.log(`  ok  ${label}...`);
  }
  console.log(`Schema applied: ${statements.length} statement(s).`);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('Schema init failed:', err.message);
    process.exit(1);
  });
