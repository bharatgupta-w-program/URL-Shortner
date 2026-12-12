// Seeds 1,000 test links (slugs bench0000 .. bench0999) for benchmarking.
// Run: npm run seed
// Safe to re-run: ON CONFLICT DO NOTHING skips slugs that already exist.
const pool = require('../src/db');

const COUNT = 1000;

async function main() {
  // generate_series makes Postgres create all 1,000 rows in ONE query (fast),
  // instead of 1,000 round trips from Node.
  const { rowCount } = await pool.query(
    `INSERT INTO links (slug, target_url, user_id)
     SELECT 'bench' || lpad(i::text, 4, '0'),
            'https://example.com/page/' || i,
            1
       FROM generate_series(0, $1 - 1) AS i
     ON CONFLICT (slug) DO NOTHING`,
    [COUNT]
  );
  console.log(`seeded ${rowCount} new links (${COUNT} total bench links)`);
  await pool.end();
}

main().catch((e) => { console.error(e); process.exit(1); });
