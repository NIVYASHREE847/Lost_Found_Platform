#!/usr/bin/env node
/**
 * DESTRUCTIVE. Deletes every row from `claims` and `items`.
 *
 * Cloudinary assets are NOT touched: the old version of this script tried to
 * unlink files from public/uploads, a directory that stopped existing when
 * uploads moved to Cloudinary, so it failed halfway and left orphans behind.
 * Clearing the `lost_found_platform` folder is a deliberate, separate action
 * you take in the Cloudinary console.
 *
 * Refuses to run unless you pass --yes, and refuses to touch a non-local
 * database unless you also pass --i-understand-this-is-production.
 *
 *   node scripts/reset_platform.js --yes
 */
require('dotenv').config();
const { db, host } = require('../lib/db');

const args = process.argv.slice(2);
const confirmed = args.includes('--yes');
const productionAck = args.includes('--i-understand-this-is-production');
const isLocal = ['localhost', '127.0.0.1', '::1'].includes(host);

async function main() {
  if (!confirmed) {
    console.error('Refusing to run. This deletes ALL items and claims.');
    console.error('Re-run with --yes if that is what you want.');
    process.exit(1);
  }
  if (!isLocal && !productionAck) {
    console.error(`Refusing to wipe a remote database (${host}).`);
    console.error('Re-run with --yes --i-understand-this-is-production.');
    process.exit(1);
  }

  const [[before]] = await db.query('SELECT COUNT(*) AS n FROM items');
  console.log(`Deleting ${before.n} item(s) from ${host}...`);

  // claims first: it references items.
  await db.query('DELETE FROM claims');
  await db.query('DELETE FROM items');

  console.log('Done. Cloudinary assets were left untouched.');
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('Reset failed:', err.message);
    process.exit(1);
  });
