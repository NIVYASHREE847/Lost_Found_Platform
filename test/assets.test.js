const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { stale } = require('../scripts/stamp-assets');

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

test('the service worker precaches the exact stylesheet and manifest the page requests', () => {
  const urls = [...read('index.html').matchAll(/href="([^":]+\?v=\w+)"/g)].map((m) => '/' + m[1]);
  assert.equal(urls.length, 2);
  for (const url of urls) assert.ok(read('sw.js').includes(`'${url}'`), url + ' is not precached');
});

test('the page and the server agree on the size of a feed page', () => {
  const [, size] = /const FEED_PAGE = (\d+)/.exec(read('script.js'));
  assert.equal(Number(size), require('../lib/store').FEED_PAGE);
});

test('without its script the report form does not put contact details in the address', () => {
  assert.match(read('index.html'), /id="report-form"[^>]*method="post"/);
});

test('map tiles are requested with a referrer, as OpenStreetMap requires', () => {
  assert.match(read('map.js'), /tileLayer\(OSM_TILES, \{[^}]*referrerPolicy: 'origin'/);
});

test('the server lets the page load pictures from the map server it uses', async () => {
  const { origin } = new URL(/OSM_TILES = '([^']+)'/.exec(read('map.js'))[1]);
  const { app } = require('./helpers').makeApp();
  const { headers } = await require('supertest')(app).get('/api/config');
  const images = /img-src ([^;]+)/.exec(headers['content-security-policy'])[1].split(' ');
  assert.ok(images.includes(origin), origin + ' is blocked by the security policy');
});

test('the report form offers the camera as well as files, and sends one photo', () => {
  const html = read('index.html');
  assert.match(html, /id="take-photo"/);
  assert.match(html, /id="browse-photo"/);
  // Without a name the camera's own field is not part of the report.
  const [camera] = /<input[^>]*id="phone-camera"[^>]*>/.exec(html);
  assert.match(camera, /capture="environment"/);
  assert.doesNotMatch(camera, /name=/);
  assert.equal(html.match(/name="image"/g).length, 1);
});

test('the report form asks for no email unless its script confirms the address', () => {
  assert.match(read('index.html'), /<input type="hidden" name="without_email" value="1"/);
  assert.match(read('script.js'), /body\.delete\('without_email'\)/);
});

test('every changed file has a new address: run "npm run stamp" if this fails', () => {
  assert.deepEqual([...stale().keys()], []);
});

test('files browsers may keep for a year are only requested by fingerprint', () => {
  const { headers } = require('../vercel.json');
  const rule = headers.find(({ source }) => source.includes('style.css'));
  const kept = /\((.+)\)/.exec(rule.source)[1].split('|');
  for (const page of ['index.html', 'PandP.html', 'TandC.html', 'sw.js']) {
    for (const file of kept) {
      const bare = new RegExp(`["'/]${file.replace('.', '\\.')}["']`);
      assert.doesNotMatch(read(page), bare, `${page} requests ${file} without a fingerprint`);
    }
  }
});

test('all fonts are precached', () => {
  const sw = read('sw.js');
  assert.match(sw, /inocreal-pixel\.woff/);
  assert.match(sw, /outfit-latin\.woff2/);
  assert.match(sw, /outfit-latin-ext\.woff2/);
});
