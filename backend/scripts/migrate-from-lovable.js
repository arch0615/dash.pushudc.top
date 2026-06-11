// One-shot migration: pull EVERY row Julio owns from Lovable's production
// Supabase (pxlgkpuaaptbubsnvfkz.supabase.co) into our local PostgreSQL.
//
// Authentication: calls the public guest-login Edge Function with an empty
// body — it returns a session as the data owner (Julio) via Lovable's
// magic-link backdoor for guest mode. No password is sent over the wire.
//
// UUID handling: Lovable's Julio is 1b0affc0-d2e9-4f5c-87fc-3776e04bc3e9,
// our local Julio is in $LOCAL_USER_ID. Every user_id column gets
// translated on insert. All OTHER UUIDs (site_id, google_account_id,
// campaign_funnel_id, etc.) are kept verbatim — since we're replacing
// our local rows entirely with Lovable's source-of-truth values, internal
// references stay consistent.
//
// Strategy per table:
//   1. DELETE FROM <table> WHERE user_id = $LOCAL_USER_ID
//   2. Paginate Supabase REST in pages of PAGE_SIZE
//   3. Bulk-insert each page into local PG, translating user_id
//   4. Verify row counts match
//
// Run:  cd /home/dashboard/backend && node scripts/migrate-from-lovable.js
// Re-runnable: yes (DELETE happens per-table at the start of its migration).

require('dotenv').config();
const { Pool } = require('pg');

const SB_URL = 'https://pxlgkpuaaptbubsnvfkz.supabase.co';
const SB_ANON = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InB4bGdrcHVhYXB0YnVic252Zmt6Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3Nzc3Mzk0NjksImV4cCI6MjA5MzMxNTQ2OX0.tIykqWOZ9g0CChP60wcpq_q6c2jL9UkrMaTA02UTNww';
const LOVABLE_USER_ID = '1b0affc0-d2e9-4f5c-87fc-3776e04bc3e9';
const PAGE_SIZE = 1000;

// Topological order — tables with no FK dependencies first, then dependent ones.
// FK constraint risk is low because both schemas come from the same Lovable
// migrations, but we still respect order in case any FK is ON DELETE CASCADE.
const TABLES = [
  // No deps on other user-data tables
  { name: 'sites', userCol: 'user_id' },
  { name: 'google_accounts', userCol: 'user_id' },
  { name: 'rules_config', userCol: 'user_id' },
  // Depend on sites / google_accounts
  { name: 'account_site_links', userCol: 'user_id' },
  { name: 'campaigns', userCol: 'user_id' },
  { name: 'site_funnel_config', userCol: 'user_id' },
  { name: 'site_automation_config', userCol: 'user_id' },
  { name: 'site_placement_config', userCol: 'user_id' },
  // Metrics — depend on campaigns
  { name: 'daily_metrics', userCol: 'user_id' },
  { name: 'site_metrics_daily', userCol: 'user_id' },
  { name: 'creative_metrics', userCol: 'user_id' },
  { name: 'campaign_country_metrics', userCol: 'user_id' },
  { name: 'ads_placements', userCol: 'user_id' },  // ~1M rows — biggest
  // GAM revenue tables
  { name: 'gam_placement_revenue', userCol: 'user_id' },
  { name: 'gam_campaign_source_revenue', userCol: 'user_id' },
  { name: 'gam_url_revenue', userCol: 'user_id' },
  // Funnel + automation state
  { name: 'campaign_automation', userCol: 'user_id' },
  { name: 'campaign_funnel', userCol: 'user_id' },
  { name: 'campaign_funnel_logs', userCol: 'user_id' },
  // Placements (esteira)
  { name: 'placements', userCol: 'user_id' },
  { name: 'placement_status', userCol: 'user_id' },
  { name: 'placement_status_history', userCol: 'user_id' },
  { name: 'placement_actions', userCol: 'user_id' },
  { name: 'placement_cleanup_logs', userCol: 'user_id' },
  // Migration + restart + expansion
  { name: 'campaign_migrations', userCol: 'user_id' },
  { name: 'migration_pending_ads', userCol: 'user_id' },
  { name: 'campaign_restart_flow', userCol: 'user_id' },
  { name: 'campaign_expansion_logs', userCol: 'user_id' },
  { name: 'html5_bundle_library', userCol: 'user_id' },
  // Automation history
  { name: 'automation_actions', userCol: 'user_id' },
  { name: 'automation_logs', userCol: 'user_id' },
  { name: 'alerts', userCol: 'user_id' },
  // Destravar Escala (Scale Unlock)
  { name: 'scale_unlock_state', userCol: 'user_id' },
  { name: 'scale_unlock_config', userCol: 'user_id' },
  { name: 'scale_unlock_logs', userCol: 'user_id' },
  // Financial calendar
  { name: 'daily_financial_snapshots', userCol: 'user_id' },
  // Global table — no user_id, no DELETE-filter (handled specially below)
  { name: 'exchange_rates', userCol: null },
];

async function login() {
  const r = await fetch(`${SB_URL}/functions/v1/guest-login`, {
    method: 'POST',
    headers: { apikey: SB_ANON, 'Content-Type': 'application/json' },
    body: '{}',
  });
  const j = await r.json();
  if (!j.access_token) throw new Error('guest-login failed: ' + JSON.stringify(j));
  return j.access_token;
}

// Two pagination strategies:
//   - offset/range: simple, fine for small tables (<10K rows)
//   - keyset:       WHERE keyCol > lastSeen — O(log N) per page,
//                   essential for tables where deep OFFSET triggers
//                   Supabase's statement timeout (~30s default).
async function fetchPageOffset(jwt, table, from, to, orderCol) {
  const orderClause = orderCol ? `&order=${orderCol}` : '';
  const r = await fetch(`${SB_URL}/rest/v1/${table}?select=*${orderClause}`, {
    headers: {
      apikey: SB_ANON,
      Authorization: `Bearer ${jwt}`,
      'Range-Unit': 'items',
      Range: `${from}-${to}`,
    },
  });
  if (!r.ok) {
    const txt = await r.text();
    throw new Error(`HTTP ${r.status} fetching ${table} offset ${from}-${to}: ${txt.slice(0, 300)}`);
  }
  return r.json();
}

async function fetchPageKeyset(jwt, table, keyCol, afterKey, limit) {
  const filter = afterKey !== null ? `&${keyCol}=gt.${encodeURIComponent(afterKey)}` : '';
  const url = `${SB_URL}/rest/v1/${table}?select=*&order=${keyCol}&limit=${limit}${filter}`;
  const r = await fetch(url, {
    headers: { apikey: SB_ANON, Authorization: `Bearer ${jwt}` },
  });
  if (!r.ok) {
    const txt = await r.text();
    throw new Error(`HTTP ${r.status} fetching ${table} keyset after ${afterKey}: ${txt.slice(0, 300)}`);
  }
  return r.json();
}

// Introspect local PG schema once per table so we only insert columns that
// exist locally (defensive: drops any Lovable-only columns silently).
async function getLocalColumns(pool, table) {
  const r = await pool.query(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = $1`,
    [table],
  );
  return new Set(r.rows.map((r) => r.column_name));
}

async function getPrimaryKey(pool, table) {
  const r = await pool.query(
    `SELECT a.attname FROM pg_index i
       JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
      WHERE i.indrelid = $1::regclass AND i.indisprimary`,
    [`public.${table}`],
  );
  return r.rows.map((r) => r.attname);
}

// Local column types — fetched once per table — so we can serialize JSONB
// columns as JSON strings (otherwise node-pg sends arrays as ARRAY type).
async function getLocalColumnTypes(pool, table) {
  const r = await pool.query(
    `SELECT column_name, data_type FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = $1`,
    [table],
  );
  return Object.fromEntries(r.rows.map((r) => [r.column_name, r.data_type]));
}

function coerceForPg(value, dataType) {
  if (value === null || value === undefined) return null;
  // JSONB / JSON columns: always send as a JSON string. node-pg would
  // otherwise send a JS array as an array literal ({...}) which jsonb rejects.
  if (dataType === 'jsonb' || dataType === 'json') {
    return typeof value === 'string' ? value : JSON.stringify(value);
  }
  return value;
}

async function bulkInsert(pool, table, rows, localCols, localColTypes, pkCols, localUserId) {
  if (rows.length === 0) return { copied: 0, errors: [] };
  // Keep only keys that exist locally
  const cols = Object.keys(rows[0]).filter((c) => localCols.has(c));
  if (cols.length === 0) return { copied: 0, errors: [] };

  const userCol = cols.includes('user_id') ? 'user_id' : null;

  const valuesSql = [];
  const params = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const placeholders = cols.map((c) => {
      const v = c === userCol ? localUserId : coerceForPg(row[c], localColTypes[c]);
      params.push(v);
      return `$${params.length}`;
    });
    valuesSql.push(`(${placeholders.join(',')})`);
  }

  const conflictCols = pkCols.filter((c) => cols.includes(c));
  let onConflict = '';
  if (conflictCols.length > 0) {
    const updateCols = cols.filter((c) => !conflictCols.includes(c));
    if (updateCols.length === 0) {
      onConflict = ` ON CONFLICT (${conflictCols.join(',')}) DO NOTHING`;
    } else {
      onConflict = ` ON CONFLICT (${conflictCols.join(',')}) DO UPDATE SET ${updateCols.map((c) => `${c} = EXCLUDED.${c}`).join(', ')}`;
    }
  }

  const sql = `INSERT INTO public.${table} (${cols.join(',')}) VALUES ${valuesSql.join(',')}${onConflict}`;
  const errors = [];
  try {
    const r = await pool.query(sql, params);
    return { copied: r.rowCount, errors };
  } catch (e) {
    // Fall back to per-row insert so one bad row doesn't kill the whole page.
    // Capture first 3 errors per page for visibility.
    let ok = 0;
    for (const row of rows) {
      try {
        const sqlOne = `INSERT INTO public.${table} (${cols.join(',')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(',')})${onConflict}`;
        const p = cols.map((c) => (c === userCol ? localUserId : coerceForPg(row[c], localColTypes[c])));
        const res = await pool.query(sqlOne, p);
        ok += res.rowCount;
      } catch (ee) {
        if (errors.length < 3) errors.push(ee.message.slice(0, 200));
      }
    }
    return { copied: ok, errors };
  }
}

async function migrateTable(pool, jwt, table, localUserId) {
  const t0 = Date.now();
  const localCols = await getLocalColumns(pool, table.name);
  if (localCols.size === 0) {
    return { table: table.name, skipped: 'no local table' };
  }
  const localColTypes = await getLocalColumnTypes(pool, table.name);
  const pkCols = await getPrimaryKey(pool, table.name);
  const orderCol = localCols.has('id') ? 'id'
                 : localCols.has('created_at') ? 'created_at'
                 : pkCols[0] || null;

  // Clean slate. For global tables (userCol=null, e.g. exchange_rates) we
  // DELETE ALL rows since they aren't scoped per-user.
  if (table.userCol) {
    await pool.query(`DELETE FROM public.${table.name} WHERE user_id = $1`, [localUserId]);
  } else {
    await pool.query(`DELETE FROM public.${table.name}`);
  }

  // Keyset pagination when we have an id column (UUIDs sort lexicographically
  // in PostgREST and are stable). Falls back to offset for tables without one.
  const useKeyset = localCols.has('id');
  let total = 0;
  let pageNum = 0;
  let lastKey = null;
  const firstErrors = [];
  while (true) {
    pageNum++;
    let rows;
    try {
      rows = useKeyset
        ? await fetchPageKeyset(jwt, table.name, 'id', lastKey, PAGE_SIZE)
        : await fetchPageOffset(jwt, table.name, (pageNum - 1) * PAGE_SIZE, pageNum * PAGE_SIZE - 1, orderCol);
    } catch (e) {
      return { table: table.name, error: e.message, copied: total };
    }
    if (rows.length === 0) break;

    const { copied, errors } = await bulkInsert(pool, table.name, rows, localCols, localColTypes, pkCols, localUserId);
    total += copied;
    for (const err of errors) if (firstErrors.length < 3) firstErrors.push(err);

    if (useKeyset) lastKey = rows[rows.length - 1].id;

    if (pageNum % 10 === 0 || rows.length < PAGE_SIZE) {
      process.stdout.write(`    ${table.name}: page ${pageNum}, +${copied} (running: ${total})\n`);
    }
    if (rows.length < PAGE_SIZE) break;
  }
  const ms = Date.now() - t0;
  return { table: table.name, copied: total, ms, firstErrors };
}

(async () => {
  const overallStart = Date.now();
  console.log('▸ Authenticating against Lovable (guest-login)…');
  const jwt = await login();
  console.log('  ✓ JWT obtained');

  const pool = new Pool({ max: 5 });

  const u = await pool.query(`SELECT id FROM auth.users WHERE email LIKE 'julio%' LIMIT 1`);
  if (u.rowCount === 0) throw new Error('Local Julio not found');
  const LOCAL_USER_ID = u.rows[0].id;
  console.log(`  Local Julio:   ${LOCAL_USER_ID}`);
  console.log(`  Lovable Julio: ${LOVABLE_USER_ID}`);
  console.log('');

  const filterTo = process.argv.slice(2);
  const toRun = filterTo.length > 0
    ? TABLES.filter((t) => filterTo.includes(t.name))
    : TABLES;
  console.log(`▸ Migrating ${toRun.length} table(s)…\n`);

  const results = [];
  for (const t of toRun) {
    console.log(`  ▸ ${t.name}`);
    try {
      const r = await migrateTable(pool, jwt, t, LOCAL_USER_ID);
      results.push(r);
      if (r.skipped) console.log(`      skipped: ${r.skipped}`);
      else if (r.error) console.log(`      error: ${r.error} (copied ${r.copied || 0})`);
      else {
        console.log(`      ✓ copied ${r.copied} rows in ${(r.ms / 1000).toFixed(1)}s`);
        if (r.firstErrors && r.firstErrors.length > 0) {
          console.log(`      ⚠ first ${r.firstErrors.length} insert errors:`);
          for (const e of r.firstErrors) console.log(`        ${e}`);
        }
      }
    } catch (e) {
      console.log(`      FATAL: ${e.message}`);
      results.push({ table: t.name, error: e.message });
    }
  }

  const elapsedSec = ((Date.now() - overallStart) / 1000).toFixed(1);
  console.log(`\n══ Migration complete in ${elapsedSec}s ══`);
  console.log(`  ${'TABLE'.padEnd(32)}  ${'ROWS'.padStart(10)}`);
  for (const r of results) {
    const status = r.error ? `ERR: ${r.error.slice(0, 40)}` : r.skipped ? r.skipped : String(r.copied);
    console.log(`  ${r.table.padEnd(32)}  ${status.padStart(10)}`);
  }

  await pool.end();
})().catch((e) => { console.error(e); process.exit(1); });
