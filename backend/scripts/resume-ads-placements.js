// Resume ads_placements migration after the timeout at id=e9502225-...
// Uses smaller pages (200) to stay under Supabase's statement_timeout.
require('dotenv').config();
const { Pool } = require('pg');

const SB_URL = 'https://pxlgkpuaaptbubsnvfkz.supabase.co';
const SB_ANON = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InB4bGdrcHVhYXB0YnVic252Zmt6Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3Nzc3Mzk0NjksImV4cCI6MjA5MzMxNTQ2OX0.tIykqWOZ9g0CChP60wcpq_q6c2jL9UkrMaTA02UTNww';
const PAGE_SIZE = 200;
const MAX_RETRIES = 3;

async function login() {
  const r = await fetch(`${SB_URL}/functions/v1/guest-login`, {
    method: 'POST',
    headers: { apikey: SB_ANON, 'Content-Type': 'application/json' },
    body: '{}',
  });
  return (await r.json()).access_token;
}

async function fetchKeyset(jwt, afterKey, limit) {
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    const url = `${SB_URL}/rest/v1/ads_placements?select=*&order=id&limit=${limit}&id=gt.${encodeURIComponent(afterKey)}`;
    const r = await fetch(url, {
      headers: { apikey: SB_ANON, Authorization: `Bearer ${jwt}` },
    });
    if (r.ok) return r.json();
    const txt = await r.text();
    if (r.status === 500 && txt.includes('57014')) {
      // Statement timeout — try with even smaller page
      const newLimit = Math.max(20, Math.floor(limit / 2));
      console.log(`  ⚠ timeout at ${afterKey} limit ${limit}, retry with ${newLimit}`);
      limit = newLimit;
      continue;
    }
    throw new Error(`HTTP ${r.status}: ${txt.slice(0, 200)}`);
  }
  throw new Error(`Gave up after ${MAX_RETRIES} retries from ${afterKey}`);
}

async function getColumns(pool) {
  const r = await pool.query(
    `SELECT column_name, data_type FROM information_schema.columns
      WHERE table_schema='public' AND table_name='ads_placements'`,
  );
  return Object.fromEntries(r.rows.map((r) => [r.column_name, r.data_type]));
}

function coerce(v, type) {
  if (v === null || v === undefined) return null;
  if (type === 'jsonb' || type === 'json') return typeof v === 'string' ? v : JSON.stringify(v);
  return v;
}

async function insertBatch(pool, rows, colTypes, localUserId) {
  const cols = Object.keys(rows[0]).filter((c) => c in colTypes);
  const valuesSql = [];
  const params = [];
  for (const row of rows) {
    const ph = cols.map((c) => {
      params.push(c === 'user_id' ? localUserId : coerce(row[c], colTypes[c]));
      return `$${params.length}`;
    });
    valuesSql.push(`(${ph.join(',')})`);
  }
  const sql = `INSERT INTO public.ads_placements (${cols.join(',')}) VALUES ${valuesSql.join(',')} ON CONFLICT (id) DO NOTHING`;
  try {
    const r = await pool.query(sql, params);
    return r.rowCount;
  } catch (e) {
    // Per-row fallback
    let ok = 0;
    for (const row of rows) {
      try {
        const oneCols = Object.keys(row).filter((c) => c in colTypes);
        const oneSql = `INSERT INTO public.ads_placements (${oneCols.join(',')}) VALUES (${oneCols.map((_, i) => `$${i + 1}`).join(',')}) ON CONFLICT (id) DO NOTHING`;
        const p = oneCols.map((c) => (c === 'user_id' ? localUserId : coerce(row[c], colTypes[c])));
        const res = await pool.query(oneSql, p);
        ok += res.rowCount;
      } catch { /* skip */ }
    }
    return ok;
  }
}

(async () => {
  const t0 = Date.now();
  const jwt = await login();
  const pool = new Pool({ max: 5 });

  const u = await pool.query(`SELECT id FROM auth.users WHERE email LIKE 'julio%' LIMIT 1`);
  const LOCAL_UID = u.rows[0].id;
  const colTypes = await getColumns(pool);

  // Find resume point — max id we already have
  const start = await pool.query(
    `SELECT id FROM public.ads_placements WHERE user_id = $1 ORDER BY id DESC LIMIT 1`,
    [LOCAL_UID],
  );
  let lastKey = start.rows[0]?.id;
  if (!lastKey) {
    console.log('No existing rows — starting from scratch');
    lastKey = '00000000-0000-0000-0000-000000000000';
  }
  console.log(`Resuming from id > ${lastKey}`);

  let total = 0;
  let pageNum = 0;
  let currentPageSize = PAGE_SIZE;
  while (true) {
    pageNum++;
    let rows;
    try {
      rows = await fetchKeyset(jwt, lastKey, currentPageSize);
    } catch (e) {
      console.error(`✗ Page ${pageNum} fatal: ${e.message}`);
      break;
    }
    if (rows.length === 0) {
      console.log('✓ No more rows — migration complete');
      break;
    }
    const ok = await insertBatch(pool, rows, colTypes, LOCAL_UID);
    total += ok;
    lastKey = rows[rows.length - 1].id;

    if (pageNum % 20 === 0 || rows.length < currentPageSize) {
      process.stdout.write(`  page ${pageNum} (size ${currentPageSize}): +${ok} (total resumed: ${total})\n`);
    }
    if (rows.length < currentPageSize) break;

    // Gradually grow page size back if successful
    if (currentPageSize < PAGE_SIZE) currentPageSize = Math.min(PAGE_SIZE, currentPageSize * 2);
  }
  const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`\n══ Resumed ${total} additional rows in ${elapsed}s ══`);

  const finalCount = await pool.query(
    `SELECT COUNT(*)::int AS n FROM public.ads_placements WHERE user_id = $1`,
    [LOCAL_UID],
  );
  console.log(`Total ads_placements in DB: ${finalCount.rows[0].n}`);

  await pool.end();
})().catch((e) => { console.error(e); process.exit(1); });
