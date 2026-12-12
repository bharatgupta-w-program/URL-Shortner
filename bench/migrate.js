// Runs schema.sql against DATABASE_URL using the pg driver (no local psql CLI needed).
// Safe to re-run: every statement in schema.sql uses IF NOT EXISTS.
const fs = require('node:fs');
const path = require('node:path');
const pool = require('../src/db');

async function main() {
  const sql = fs.readFileSync(path.join(__dirname, '..', 'schema.sql'), 'utf8');
  await pool.query(sql);
  console.log('schema.sql applied successfully');
  await pool.end();
}

main().catch((e) => { console.error(e); process.exit(1); });
