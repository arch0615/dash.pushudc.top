const { Pool, types } = require('pg');

// Return PostgreSQL DATE (OID 1082) as a literal "YYYY-MM-DD" string instead
// of a JavaScript Date. node-postgres defaults to parsing DATE into a Date
// object set to midnight UTC; serialising that with res.json() produces an
// ISO timestamp like "2026-05-29T00:00:00.000Z", which the frontend then
// re-parses through the user's local timezone — flipping the displayed day
// for users west of UTC. PostgREST returns the bare "2026-05-29" form for
// DATE columns, and we mirror that here so the supabase-js client and any
// date-eq filters behave the same way.
types.setTypeParser(1082, (val) => val);

// Return numeric (OID 1700) as JS number rather than the pg driver's default
// of "preserve as string." PostgREST does the same — it serialises numeric
// as JSON number — and the Lovable frontend reads numerics directly into
// .toFixed()/arithmetic without coercion. Without this every numeric column
// (last_roi_pct, last_delivery_rate, current_budget, etc.) reaches React
// as a string, which crashes formatters that assume Number. The trade-off
// is precision loss for values above 2^53 (~9 quadrillion) — money/ratios
// in this app never come close.
types.setTypeParser(1700, (val) => (val == null ? null : parseFloat(val)));

// Return bigint (OID 20 = int8) as JS number too. By default node-postgres
// returns int8 as a STRING — safe for values above Number.MAX_SAFE_INTEGER
// (2^53 ≈ 9e15) but a footgun for the React side: any reducer that does
// `acc + row.impressions` without coercing through Number() ends up
// concatenating strings ("5504" + "332" → "5504332"), producing the
// 60-digit impression counts Julio reported in the Criativos tab on
// 2026-06-12. Every "impressions"/"clicks" column in the schema is bigint;
// none of them ever approach 2^53 in practice (the biggest creative in
// the dataset has ~50M lifetime impressions, ~7 orders below the limit),
// so the precision trade-off is theoretical. PostgREST's default for int8
// is also a JSON number, so this brings us back in line with Supabase.
types.setTypeParser(20, (val) => (val == null ? null : parseInt(val, 10)));

// Connection settings come from PGHOST/PGUSER/PGDATABASE/PGPASSWORD env vars
// (the pg library reads them automatically). We connect over the local Unix
// socket — PGHOST=/var/run/postgresql.
const pool = new Pool({
  max: 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
});

pool.on('error', (err) => {
  console.error('[pg] idle client error', err);
});

module.exports = { pool };
