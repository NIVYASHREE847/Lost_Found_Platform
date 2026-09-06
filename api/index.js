/**
 * Vercel serverless entry point.
 *
 * Vercel builds files under api/ as functions; a bare server.js at the repo
 * root is only picked up by framework auto-detection, which stopped applying
 * once app.listen() was placed behind a require.main guard. Keeping the entry
 * point here makes the contract explicit instead of inferred.
 *
 * The Express app is a valid (req, res) handler, so it is exported directly.
 */
module.exports = require('../server.js');
