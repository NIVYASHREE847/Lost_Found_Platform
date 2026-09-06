const mysql = require('mysql2');

/**
 * Serverless-safe MySQL pool for TiDB Serverless.
 *
 * Vercel runs each concurrent request in its own isolate, and every warm
 * isolate holds its own pool. A large connectionLimit therefore multiplies
 * across instances and exhausts the cluster's connection budget, so the limit
 * here is deliberately small and idle sockets are reclaimed quickly.
 */
const isLocal = (host) => ['localhost', '127.0.0.1', '::1', ''].includes((host || '').trim());

const host = process.env.DB_HOST || 'localhost';

// TiDB Serverless (and every other managed provider) rejects plaintext
// connections. Default SSL on for any non-local host so a missing env var can
// never silently take production down; DB_SSL=false is the explicit override.
const sslEnabled = process.env.DB_SSL ? process.env.DB_SSL !== 'false' : !isLocal(host);

const pool = mysql.createPool({
  host,
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'lost_found_db',
  port: Number(process.env.DB_PORT) || 4000,
  ssl: sslEnabled ? { minVersion: 'TLSv1.2', rejectUnauthorized: true } : undefined,
  waitForConnections: true,
  connectionLimit: Number(process.env.DB_POOL_SIZE) || 2,
  maxIdle: 1,
  idleTimeout: 30000,
  queueLimit: 20,
  connectTimeout: 10000
});

pool.on('error', (err) => {
  console.error('[db] pool error', { code: err.code, message: err.message });
});

module.exports = { db: pool.promise(), sslEnabled, host };
