# Inocreal — Lost & Found

A public lost-and-found board. Someone reports an item they lost or found; anyone
who recognises it sends a message; the platform relays it by email. Contact
details are never published.

**Live:** https://lost-found-platform-six.vercel.app

- Node.js 20+ / Express 5
- TiDB Serverless (MySQL wire protocol) via `mysql2`
- Cloudinary for image storage, Multer for upload handling
- Nodemailer for the claim relay
- Vanilla JS frontend, installable as a PWA
- Google Maps where a key is configured, self-hosted Leaflet/OpenStreetMap otherwise
- Deployed on Vercel

---

## How it works

```
  Reporter                     Inocreal                    Claimant
     |                            |                            |
     |-- POST /api/items -------->|                            |
     |   (photo -> Cloudinary)    |                            |
     |<-- private report link ----|                            |
     |    (on screen and by email)|                            |
     |                            |<-- POST /:id/claim --------|
     |<-- "someone claimed it" ---|                            |
     |    + claimant's contact    |--- receipt --------------->|
     |                            |                            |
     |-- GET /:id/resolve?token ->|                            |
     |   messages, close button   |                            |
```

The reporter's contact details never appear in an API response or in the page.
Only the reporter can read the messages about a report, or close it, using a
private link shown once after posting and also emailed to them — there are no
user accounts. Someone who left a phone number has only that link: nothing can be
emailed to them, so the messages wait on the page.

## API

| Method | Path                            | Purpose                                                                                    |
| ------ | ------------------------------- | ------------------------------------------------------------------------------------------ |
| `GET`  | `/api/health`                   | 200 when the database answers and is migrated, otherwise 503                               |
| `GET`  | `/api/config`                   | Which map provider the page should use, and the browser key if there is one                |
| `GET`  | `/api/items`                    | Open items. Excludes `contact_info` and `resolve_token`                                    |
| `POST` | `/api/email-codes`              | Email a 6-digit code to `email`. `challenge` is a new version 4 UUID, kept secret. JSON    |
| `POST` | `/api/email-codes/confirm`      | Exchange `email`, `challenge` and `code` for an `email_proof`, valid for a day. JSON       |
| `POST` | `/api/items`                    | Report an item. `multipart/form-data` with an `image` field                                |
| `POST` | `/api/items/:id/claim`          | Send a message to the reporter. JSON                                                       |
| `GET`  | `/api/items/:id/resolve?token=` | The reporter's private page: messages received, and a button to close                      |
| `POST` | `/api/items/:id/resolve`        | Close a report. Takes the same `token`                                                     |
| `GET`  | `/api/cron/outbox`              | Send email that is still queued. Needs `Authorization: Bearer $CRON_SECRET` if that is set |

Both submissions accept an optional `request_key`, a version 4 UUID. Sending the
same key and content again returns the first result instead of storing a second
copy, so a client that lost the reply can simply repeat the request.

A report with an email address needs either the matching `email_proof`, or
`without_email=1`, and then nothing is ever sent to that address.
The confirmation contains the private link, so a mistyped address would otherwise
give a stranger control of the report.

Rate limits: 5 reports, 10 claims and 6 codes per 15 minutes per IP, 120 reads per
minute. Codes are also counted in the database: 3 an hour from one visitor to one
inbox, 10 an hour to one inbox, 20 a day for one visitor and 300 a day in all.
Visitors are recognised across server instances only if `IP_SALT` is set.

---

## Local setup

```bash
git clone https://github.com/NIVYASHREE847/Lost_Found_Platform.git
cd Lost_Found_Platform
npm install
cp .env.example .env      # then fill it in — see below
npm run db:init           # creates the tables
npm run dev               # http://localhost:3000
```

### Environment variables

Every value is read from the environment; nothing is hardcoded. `.env` is
gitignored and must never be committed. `.env.example` lists all of these with
placeholder values.

| Variable                | Required | Notes                                                                                   |
| ----------------------- | -------- | --------------------------------------------------------------------------------------- |
| `DB_HOST`               | yes      | TiDB Serverless gateway host                                                            |
| `DB_PORT`               | yes      | `4000` for TiDB (not 3306)                                                              |
| `DB_USER`               | yes      | TiDB users look like `xxxxxxxx.root`                                                    |
| `DB_PASSWORD`           | yes      |                                                                                         |
| `DB_NAME`               | yes      | e.g. `lost_found_db`                                                                    |
| `DB_SSL`                | no       | TLS is **on by default** for any non-local host. Set `false` only for a local container |
| `DB_POOL_SIZE`          | no       | Default `2`. See [Serverless notes](#serverless-notes) before raising it                |
| `GOOGLE_MAPS_API_KEY`   | no       | Browser key. Unset means the map falls back to OpenStreetMap                            |
| `GOOGLE_MAPS_MAP_ID`    | no       | Cloud-styled map ID. Unset is fine — the dark palette lives in `public/map.js`          |
| `CLOUDINARY_CLOUD_NAME` | yes      |                                                                                         |
| `CLOUDINARY_API_KEY`    | yes      |                                                                                         |
| `CLOUDINARY_API_SECRET` | yes      |                                                                                         |
| `EMAIL_USER`            | yes      | Sending address                                                                         |
| `EMAIL_PASS`            | yes      | Gmail **App Password**, 16 characters — not the account password                        |
| `EMAIL_SERVICE`         | no       | Default `gmail`                                                                         |
| `PUBLIC_BASE_URL`       | prod     | Base URL for private links in email; email is held until it is known                    |
| `CORS_ORIGIN`           | no       | Lock the browser API to one origin. Unset allows any                                    |
| `IP_SALT`               | no       | Salts the stored hashes of visitor IPs. Random per instance if unset                    |
| `CRON_SECRET`           | no       | Restricts the email retry route to Vercel                                               |
| `PORT`                  | no       | Default `3000`                                                                          |

If `EMAIL_USER`/`EMAIL_PASS` are absent the app still runs. Email stays queued in
the database and goes out once they are set; until then reporters read their
messages on their private page. `/api/health` shows `"mail": false` and
lists the missing settings in `mail_missing`.

### Maps

The map is provider-agnostic. `public/map.js` asks `/api/config` which provider
to use and loads only that one:

| `GOOGLE_MAPS_API_KEY` | Provider                   | Notes                                            |
| --------------------- | -------------------------- | ------------------------------------------------ |
| set                   | Google Maps JavaScript API | Loaded from `maps.googleapis.com` on demand      |
| unset                 | Leaflet + OpenStreetMap    | Served from `public/vendor/leaflet`, same origin |

Both paths draw the same popups, the same loading shimmer and the same dark
palette, so switching between them changes nothing the reader can see except the
base map itself.

Leaflet is committed under `public/vendor/` rather than pulled from a CDN. It
used to load from `unpkg.com`, and whenever that request was slow or blocked the
page showed an empty bordered box with nothing to say why. A same-origin file
cannot fail that way.

**First view.** A map opens on the visitor's part of the world. `/api/config`
returns it as `maps_region`, in whole degrees, from the `x-vercel-ip-latitude` and
`x-vercel-ip-longitude` headers that Vercel adds. Locally there are none, and the
map opens on India. The browser asks for the exact location only when a button is
pressed.

**Live.** While the board is shown as a map, the page loads the newest items again
every 30 seconds. "Not live" means the last try failed; it keeps trying.

**Weak connections.** A map picture that fails is asked for again until it arrives.
After three more tries the map says that some are missing. A map script that fails
can be loaded again without reloading the page.

**Tile address.** Use `https://tile.openstreetmap.org` without a subdomain and send
a referrer, as the [tile policy](https://operations.osmfoundation.org/policies/tiles/)
asks. Otherwise the map consists of "Access blocked" pictures.

### Taking a photo

The report form has two buttons. "Browse files" opens the normal file window.
"Take photo" depends on the browser:

| Browser                                    | What opens                                |
| ------------------------------------------ | ----------------------------------------- |
| Knows `capture` on a file field (phones)   | The camera app of the phone               |
| Does not (laptops)                         | A camera on the page, with `getUserMedia` |
| Has neither, or the page is not over HTTPS | Nothing: the button is hidden             |

Either way `script.js` scales the photo down and sends it as `image`. It does not
write it back into the file field, which old iPhones do not allow.

**Getting a browser key.** Google Cloud console → APIs & Services →
Credentials → Create API key. Then, on the key itself:

- _Application restrictions_: **HTTP referrers**, listing your domain and
  `http://localhost:3000/*`.
- _API restrictions_: **Maps JavaScript API** only.

The key is served to every visitor by `/api/config`, which is how the Maps JS
API works — a browser key is public by design and the referrer restriction is
what protects it. Never put a server key or an unrestricted key in this
variable. `server.js` already allows Google's origins in the Content Security
Policy; no further change is needed.

If the key is wrong, restricted to the wrong referrer, or has billing disabled,
Google calls `gm_authFailure`. `public/map.js` catches that, rebuilds every live
map on OpenStreetMap and tells the reader — instead of leaving a grey rectangle.

### Database

TiDB Serverless is the only supported database. It speaks the MySQL protocol, has
a free tier that needs no card, and tolerates the connection churn a serverless
host produces.

`npm run db:init` creates or updates the database and is safe to re-run. It
applies `db/schema.sql`, the shape of a new database, then every file in
`db/migrations/` not yet recorded in the `schema_migrations` table. Do not
hand-edit tables in the console, or the two will drift.

To change an existing table, edit `db/schema.sql`, add the matching `ALTER` as the
next file in `db/migrations/`, and set `LATEST_MIGRATION` in `lib/migrate.js`.
**Run `npm run db:init` before deploying** code that comes with a migration;
`/api/health` answers 503 with `"schema": false` until it has been run.

For local iteration without a network round trip, a MySQL 8 container works:

```bash
docker run --name lostfound -e MYSQL_ROOT_PASSWORD=dev \
  -e MYSQL_DATABASE=lost_found_db -p 3306:3306 -d mysql:8
# then in .env: DB_HOST=localhost  DB_PORT=3306  DB_USER=root
#               DB_PASSWORD=dev    DB_SSL=false
npm run db:init
```

## Scripts

| Command             | Does                                                               |
| ------------------- | ------------------------------------------------------------------ |
| `npm start`         | Run the server                                                     |
| `npm run dev`       | Run with `--watch`                                                 |
| `npm run db:init`   | Create or migrate the database                                     |
| `npm test`          | Test suite (no database or network needed)                         |
| `npm run test:live` | Test the storage code on the real server, in a database of its own |
| `npm run lint`      | ESLint                                                             |
| `npm run format`    | Prettier                                                           |

### `scripts/reset_platform.js` — destructive

Deletes **every** item and claim. It refuses to run without `--yes`, and refuses
a non-local database without `--i-understand-this-is-production`. Cloudinary
assets are left alone; clear the `lost_found_platform` folder from the Cloudinary
console if you want those gone too.

```bash
node scripts/reset_platform.js --yes
```

## Tests

```bash
npm test
```

`node:test` plus `supertest`, against an in-memory fake of the database driver and
mailer, so the suite is offline and quick. The fake can drop connections and lose
replies on demand, which is how the retry behaviour is tested. It covers the report flow, input
validation, the claim relay, resolve-token authorisation, and two properties
worth keeping honest: the feed never serialises `contact_info`, and a database
error never leaks driver internals to the client.

A fake cannot say whether TiDB accepts the SQL or honours a lock. `npm run
test:live` checks that on the server in `.env`. It creates a database with a
random name, works only there, and drops it afterwards.

---

## Deploying to Vercel

The repo deploys as-is. `vercel.json` rewrites every path to `server.js`, which
exports the Express app, and runs the email retry job daily.

1. Import the repository in Vercel.
2. Add every variable from the table above under **Settings → Environment
   Variables** for Production (and Preview, if you use it).
3. Run `npm run db:init` against the production database.
4. Deploy, then check `https://<your-domain>/api/health` returns `"ok": true`.

### Serverless notes

**Connections.** Each warm Vercel instance holds its own pool, so the effective
connection count is `DB_POOL_SIZE × live instances`. It is set to `2` for that
reason. TiDB Serverless terminates idle connections on its own and is built for
this pattern, so an external pooling proxy is not needed at current traffic. If
you ever see `ER_CON_COUNT_ERROR`, lower `DB_POOL_SIZE` to `1` before reaching
for a proxy.

**Dropped connections.** An instance frozen between requests wakes up holding
sockets the server has already closed. `lib/db.js` retries on a fresh connection,
up to three attempts within ten seconds, and then answers 503 with `Retry-After`.
A retried write may already have been applied with only its reply lost, so every
write must be safe to repeat: inserts carry a unique `request_key`, updates check
the state they expect.

**A sleeping database.** TiDB Serverless shuts a database down after five to
eight idle minutes, and the next connection starts it again. That was measured to
take about two seconds, but about three minutes after a night without visitors.
Until then the gateway accepts connections and leaves the login unanswered. TiDB
documents neither figure. Three things deal with that:

- `schedules` in `vercel.json` calls `/api/cron/outbox` every 15 minutes, the
  most Vercel's Hobby plan allows. It does not keep the database running, but no
  night passes without use. Do not make it rarer. `SHOW STATUS LIKE 'Uptime'`
  tells how long the database has been up.
- A login that is not answered within nine seconds is closed. The driver's own
  timeout ends with the greeting, so it would keep its place in the pool for ever.
- The page waits and tries again by itself, for up to five minutes.

**Email.** A message is queued in the same transaction as the report or claim it
belongs to, then sent straight away. If that fails, `/api/cron/outbox` tries again,
up to eight times over at least three days. Delivery is at least once: if the
function dies right after the mail server accepts a message, it is sent twice.

**Payload limit.** Vercel caps request bodies at 4.5 MB. Uploads are capped at
4 MB server-side so oversized photos get a readable error instead of an opaque 413. The page scales larger
photos down before upload.

**Duration.** `maxDuration` is 30s. The report path does a Cloudinary upload, a
database insert and an SMTP handshake in sequence; SMTP is the slow part.

**Rate limiting** uses in-memory counters, which are per-instance. That stops
casual scripted abuse but is not a hard global cap. For a real one, back
`express-rate-limit` with Redis (Upstash has a free tier) via
`rate-limit-redis`.

## Known gaps

- **Unverified claimants.** Anyone can send a claim message. The relay hides
  contact details and rate-limits submissions, but does not prove ownership.
  Emails tell reporters to ask for proof before handing anything over.
- **Rate limiting is per-instance.** See above.
- **Codes can be used up.** Someone with many IP addresses can request all codes
  of a day. Reports can then still be posted, but only without email. A bot check
  before sending would prevent that.
- **No moderation queue.** Nothing screens uploaded images or text.

## Licence

ISC

## Look and speed

The interface is a small pixel-art town: the light theme is day, the dark theme
is night. `public/game.js` draws it, along with the hidden-object game, sounds
(off by default) and confetti. Nothing else depends on that file.

- **After changing a script, stylesheet or the manifest in `public/`, run
  `npm run stamp`.** Browsers keep these files for a year, so each is requested
  with a fingerprint of its content. `npm test` fails if that was forgotten.
- The headline font is drawn in `scripts/build-pixel-font.js`. Run that file to
  rebuild `public/fonts/inocreal-pixel.woff`.
- `regions` in `vercel.json` places the function in Singapore, next to the
  database. Every query is a round trip, so keep the two together if the
  database ever moves.
- Pages are kept on Vercel's network until the next deployment, and photos are
  shown as small copies made by Cloudinary.
