const fs = require('fs');
const path = require('path');

const SCHEMA_PATH = path.join(__dirname, '..', 'db', 'schema.sql');

/**
 * Split a .sql file into executable statements.
 *
 * Comments are stripped before the split, not after. A semicolon inside a
 * comment would otherwise cut a statement in half, and neither fragment is
 * valid SQL - db/schema.sql has several such comments, which is why the
 * original split-then-strip order meant `npm run db:init` had never once
 * applied the schema successfully.
 *
 * @param {string} sql
 * @returns {string[]}
 */
function parseStatements(sql) {
  return sql
    .replace(/^\s*--.*$/gm, '')
    .split(';')
    .map((statement) => statement.trim())
    .filter(Boolean);
}

/** The project schema, parsed into statements, in file order. */
function schemaStatements() {
  return parseStatements(fs.readFileSync(SCHEMA_PATH, 'utf8'));
}

module.exports = { parseStatements, schemaStatements, SCHEMA_PATH };
