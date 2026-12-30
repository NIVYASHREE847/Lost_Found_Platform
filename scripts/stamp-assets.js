/**
 * Puts a fingerprint of each script, stylesheet and the manifest into the
 * addresses the pages request, and into the service worker.
 *
 *   npm run stamp            after changing anything in public/
 *   npm run stamp -- --check to only see whether it is needed
 *
 * Browsers keep these files for a year (see vercel.json), so a changed file has
 * to have a new address. The test suite runs the check.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PUBLIC = path.join(__dirname, '..', 'public');
const STAMPED = ['style.css', 'script.js', 'map.js', 'game.js', 'manifest.json'];
const PAGES = ['index.html', 'PandP.html', 'TandC.html', 'sw.js'];

// Line endings differ between a Windows checkout and the server.
const read = (name) => fs.readFileSync(path.join(PUBLIC, name), 'utf8').replace(/\r\n/g, '\n');
const fingerprint = (text) => crypto.createHash('sha256').update(text).digest('hex').slice(0, 8);

/** @returns {Map<string, string>} the files that need changing, with their new content */
function stale() {
  const prints = STAMPED.map((name) => [name, fingerprint(read(name))]);
  const pages = new Map(
    PAGES.map((name) => [
      name,
      prints.reduce(
        (text, [asset, print]) =>
          text.replaceAll(
            new RegExp(`${asset.replace('.', '\\.')}\\?v=\\w+`, 'g'),
            `${asset}?v=${print}`
          ),
        read(name)
      )
    ])
  );
  // A new VERSION makes the service worker fetch everything again. It covers the
  // other pages and itself, as those are kept for offline use too.
  const VERSION = /const VERSION = '[^']*'/;
  const rest = [...pages.values(), read('offline.html')].join('').replace(VERSION, '');
  pages.set('sw.js', pages.get('sw.js').replace(VERSION, `const VERSION = '${fingerprint(rest)}'`));
  return new Map([...pages].filter(([name, text]) => text !== read(name)));
}

if (require.main === module) {
  const changes = stale();
  const check = process.argv.includes('--check');
  for (const [name, text] of changes) {
    if (!check) fs.writeFileSync(path.join(PUBLIC, name), text);
    console.log(`${check ? 'out of date' : 'updated'}: public/${name}`);
  }
  if (!changes.size) console.log('All addresses are up to date.');
  if (check && changes.size) process.exitCode = 1;
}

module.exports = { stale };
