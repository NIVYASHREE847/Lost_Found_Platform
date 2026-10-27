const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', 'public', p), 'utf8');

/** The versioned script URLs index.html actually requests. */
function scriptUrlsInHtml() {
  const html = read('index.html');
  return [...html.matchAll(/<script[^>]+src="([^"]+)"/g)].map((m) => '/' + m[1]).sort();
}

/** The versioned script URLs the service worker precaches. */
function scriptUrlsInServiceWorker() {
  const sw = read('sw.js');
  const match = /const SCRIPT_URLS = \[([^\]]+)\]/.exec(sw);
  assert.ok(match, 'SCRIPT_URLS not found in sw.js');
  return [...match[1].matchAll(/'([^']+)'/g)].map((m) => m[1]).sort();
}

test('the service worker precaches the exact script URLs the page requests', () => {
  // The Cache API keys on the full URL, query string included, so a bumped
  // ?v= in one file and not the other silently dead-ends the precache.
  assert.deepEqual(scriptUrlsInServiceWorker(), scriptUrlsInHtml());
});

test('every precached shell asset exists on disk', () => {
  const sw = read('sw.js');
  const block = /const SHELL_ASSETS = \[([\s\S]+?)\];/.exec(sw);
  assert.ok(block, 'SHELL_ASSETS not found in sw.js');

  const urls = [...block[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  const files = urls
    .concat(scriptUrlsInServiceWorker())
    .filter((url) => url !== '/')
    .map((url) => url.split('?')[0]);

  for (const file of files) {
    const full = path.join(__dirname, '..', 'public', file);
    assert.ok(fs.existsSync(full), 'precached asset is missing from disk: ' + file);
  }
});

test('both font subsets are precached', () => {
  const sw = read('sw.js');
  assert.match(sw, /outfit-latin\.woff2/);
  assert.match(sw, /outfit-latin-ext\.woff2/);
});
