#!/usr/bin/env node
/**
 * Creates (or updates) the schema on TiDB Serverless.
 * Reads db/schema.sql so there is exactly one place the schema is defined.
 *
 * Usage: npm run db:init
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { db, host, sslEnabled } = require('../lib/db');

async function main() {
  const sql = fs.readFileSync(path.join(__dirname, '..', 'db', 'schema.sql'), 'utf8');
  const statements = sql
    .split(';')
    .map((s) => s.replace(/^\s*--.*$/gm, '').trim())
    .filter(Boolean);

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
