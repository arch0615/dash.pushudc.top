// Generalized incremental sync from Lovable's Supabase → our local PG.
// One config-driven sync that covers every user-state tab.
//
// Why this exists: the initial migration (scripts/migrate-from-lovable.js)
// is a one-shot bulk copy. After it, Julio may still touch Lovable in
// parallel (the Lovable engine cron runs, or he opens its UI), creating
// new rows that wouldn't reach us. This module catches those deltas on
// a schedule.
//
// Tables EXCLUDED on purpose:
//   - daily_metrics, ads_placements, creative_metrics, campaign_country_metrics
//     ← our own google-ads-sync-* crons fetch these from Google Ads directly
//   - gam_placement_revenue, gam_campaign_source_revenue, gam_url_revenue,
//     site_metrics_daily   ← our gam-sync-revenue cron fetches these
//   - team_members, team_site_permissions, sync_state, sync_logs ← local-only
//   - placements (legacy, replaced by placement_status)
//
// Tables INCLUDED — anything reflecting user actions or engine state:
//   campaign_funnel, campaign_funnel_logs
//   campaign_automation, automation_actions, automation_logs
//   campaign_migrations, migration_pending_ads, html5_bundle_library
//   campaign_restart_flow, campaign_expansion_logs
//   placement_status, placement_status_history, placement_actions,
//   placement_cleanup_logs
//   scale_unlock_state, scale_unlock_config, scale_unlock_logs
//   sites, google_accounts, account_site_links
//   site_funnel_config, site_automation_config, site_placement_config
//   rules_config, alerts, exchange_rates, daily_financial_snapshots
//
// Auth: empty-body POST to Lovable's /functions/v1/guest-login. The
// function returns a session as the data owner (Julio) via the magic-link
// backdoor configured server-side for tester mode. No password is sent.

const { pool } = require('./db');

const SB_URL = process.env.LOVABLE_SB_URL || 'https://pxlgkpuaaptbubsnvfkz.supabase.co';
const SB_ANON = process.env.LOVABLE_SB_ANON
  || 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InB4bGdrcHVhYXB0YnVic252Zmt6Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3Nzc3Mzk0NjksImV4cCI6MjA5MzMxNTQ2OX0.tIykqWOZ9g0CChP60wcpq_q6c2jL9UkrMaTA02UTNww';

// Each table picks the timestamp column that's actually updated when rows
// change. For most user-state tables it's updated_at; created_at for tables
// that don't track updates (they're append-only).
//
// scope='user' → translate user_id on insert, DELETE-filter per user
// scope='global' → no user_id (exchange_rates), pull all rows
//
// conflictKey overrides the default `id` UPSERT target with the table's
// actual unique business key. Needed because Lovable's row id and ours
// differ for the same business row (we re-INSERT with their id, but our
// existing row blocks via a unique constraint on (user_id, account_id,
// campaign_id, date), and the ON CONFLICT (id) clause doesn't catch it).
const SYNC_TABLES = [
  // Dashboard cards — primary metric tables. Pulling these from Lovable
  // (instead of running our own google-ads-sync-* / gam-sync-revenue
  // crons) gives byte-identical KPIs to ad-genius-tracker.lovable.app.
  // Trade-off: if Lovable's sync stalls (it has for some tables in the
  // past), we surface stale numbers too.
  //
  // conflictKey overrides come from each table's UNIQUE business-key index
  // (see daily_metrics_user_account_campaign_date_unique etc.) so the
  // UPSERT actually overwrites our local revenue/profit/roi values.
  // conflictKey values mirror each table's real UNIQUE index — pulled
  // directly from pg_index, not guessed. Some are subtle: creative_metrics
  // needs ad_group_id even though ad_id alone would be intuitive;
  // gam_campaign_source_revenue includes site_id.
  // paginate: 'keyset' switches fetchSince() from offset-based pagination
  // (which times out past ~80K rows due to Supabase's 30s statement_timeout)
  // to keyset-by-id (O(log N) per page, no timeout regardless of depth).
  { name: 'daily_metrics', ts: 'updated_at', scope: 'user',
    conflictKey: ['user_id', 'google_account_id', 'campaign_id', 'date'] },
  { name: 'site_metrics_daily', ts: 'updated_at', scope: 'user',
    conflictKey: ['user_id', 'site_id', 'date'] },
  { name: 'ads_placements', ts: 'updated_at', scope: 'user', paginate: 'keyset',
    conflictKey: ['user_id', 'google_account_id', 'campaign_id', 'ad_group_id', 'placement', 'date'] },
  { name: 'creative_metrics', ts: 'updated_at', scope: 'user',
    conflictKey: ['user_id', 'campaign_id', 'ad_group_id', 'ad_id', 'date'] },
  { name: 'campaign_country_metrics', ts: 'updated_at', scope: 'user',
    conflictKey: ['user_id', 'campaign_id', 'country_code', 'date'] },
  { name: 'gam_placement_revenue', ts: 'created_at', scope: 'user', paginate: 'keyset',
    conflictKey: ['user_id', 'campaign_id', 'placement', 'date'] },
  { name: 'gam_campaign_source_revenue', ts: 'created_at', scope: 'user', paginate: 'keyset',
    conflictKey: ['user_id', 'site_id', 'campaign_id', 'date', 'utm_source'] },
  // gam_url_revenue: one row per (site, url, utm_source, date) — for sites
  // with heavy traffic this easily exceeds 80K rows, blowing past Lovable's
  // 30s statement_timeout on offset-based pagination. Same fix we applied
  // to ads_placements + gam_placement_revenue. Julio reported on 2026-06-12
  // that the Retenção/Push tab showed 0 URLs because the data was stale
  // back to 2026-05-25 — sync had been silently erroring out for weeks.
  { name: 'gam_url_revenue', ts: 'created_at', scope: 'user', paginate: 'keyset',
    conflictKey: ['user_id', 'site_id', 'url', 'date'] },
  // Migração tab
  { name: 'campaign_migrations', ts: 'created_at', scope: 'user' },
  { name: 'migration_pending_ads', ts: 'updated_at', scope: 'user' },
  { name: 'html5_bundle_library', ts: 'updated_at', scope: 'user' },
  // Funil tab
  { name: 'campaign_funnel', ts: 'updated_at', scope: 'user' },
  { name: 'campaign_funnel_logs', ts: 'created_at', scope: 'user' },
  { name: 'site_funnel_config', ts: 'updated_at', scope: 'user' },
  // Placements tab
  { name: 'placement_status', ts: 'updated_at', scope: 'user' },
  { name: 'placement_status_history', ts: 'created_at', scope: 'user' },
  { name: 'placement_actions', ts: 'created_at', scope: 'user' },
  { name: 'placement_cleanup_logs', ts: 'executed_at', scope: 'user' },
  { name: 'site_placement_config', ts: 'updated_at', scope: 'user' },
  // Automação tab
  { name: 'campaign_automation', ts: 'updated_at', scope: 'user' },
  { name: 'automation_actions', ts: 'created_at', scope: 'user' },
  { name: 'automation_logs', ts: 'created_at', scope: 'user' },
  { name: 'site_automation_config', ts: 'updated_at', scope: 'user' },
  // Destravar Escala tab
  { name: 'scale_unlock_state', ts: 'updated_at', scope: 'user' },
  { name: 'scale_unlock_logs', ts: 'created_at', scope: 'user' },
  { name: 'scale_unlock_config', ts: 'updated_at', scope: 'user' },
  // Campaign restart + expansion (Funil sub-flows)
  { name: 'campaign_restart_flow', ts: 'updated_at', scope: 'user' },
  { name: 'campaign_expansion_logs', ts: 'created_at', scope: 'user' },
  // Integrações tab
  { name: 'sites', ts: 'updated_at', scope: 'user' },
  { name: 'google_accounts', ts: 'last_synced_at', scope: 'user' },
  { name: 'account_site_links', ts: 'created_at', scope: 'user' },
  // Regras tab
  { name: 'rules_config', ts: 'updated_at', scope: 'user' },
  // Histórico tab + global state
  { name: 'alerts', ts: 'created_at', scope: 'user' },
  // Lovable's daily_financial_snapshots is append-only (no updated_at column)
  { name: 'daily_financial_snapshots', ts: 'created_at', scope: 'user' },
  { name: 'exchange_rates', ts: 'updated_at', scope: 'global' },
];

let cachedJwt = null;
let cachedJwtExpiresAt = 0;
async function getLovableJwt() {
  if (cachedJwt && Date.now() < cachedJwtExpiresAt) return cachedJwt;
  const r = await fetch(`${SB_URL}/functions/v1/guest-login`, {
    method: 'POST',
    headers: { apikey: SB_ANON, 'Content-Type': 'application/json' },
    body: '{}',
  });
  const j = await r.json();
  if (!j.access_token) throw new Error('guest-login failed: ' + JSON.stringify(j).slice(0, 200));
  cachedJwt = j.access_token;
  cachedJwtExpiresAt = Date.now() + 55 * 60_000;
  return cachedJwt;
}

// Offset-based pagination — fine for small/medium tables, but Supabase's
// 30s statement_timeout kicks in past ~80K rows when PostgREST translates
// LIMIT/OFFSET to a full scan.
async function fetchOffset(jwt, table, tsCol, sinceIso) {
  const all = [];
  let offset = 0;
  const PAGE = 1000;
  while (true) {
    const params = new URLSearchParams();
    params.set('select', '*');
    params.set('order', `${tsCol}.asc`);
    if (sinceIso) params.set(tsCol, `gt.${sinceIso}`);
    const r = await fetch(`${SB_URL}/rest/v1/${table}?${params.toString()}`, {
      headers: {
        apikey: SB_ANON,
        Authorization: `Bearer ${jwt}`,
        'Range-Unit': 'items',
        Range: `${offset}-${offset + PAGE - 1}`,
      },
    });
    if (!r.ok) {
      const txt = await r.text();
      if (r.status === 400 && txt.includes('does not exist') && sinceIso) {
        return fetchOffset(jwt, table, tsCol, null);
      }
      throw new Error(`HTTP ${r.status} fetching ${table}: ${txt.slice(0, 200)}`);
    }
    const rows = await r.json();
    if (rows.length === 0) break;
    all.push(...rows);
    if (rows.length < PAGE) break;
    offset += PAGE;
  }
  return all;
}

// Keyset pagination: WHERE id > lastSeenId ORDER BY id LIMIT N. Each page
// scans one B-tree branch (O(log N)) instead of the whole table (O(N)),
// so a 1M-row backfill stays well under Supabase's statement_timeout.
// Used for ads_placements + gam_placement_revenue via paginate: 'keyset'.
//
// Subtle: when sinceIso is very old (initial backfill, or sync_state was
// rewound), combining `updated_at > X` with `ORDER BY id` makes the planner
// pick a sort over the updated_at index — slow enough to time out on 1M
// rows. We drop the timestamp filter on the FIRST call (lastId == null)
// for "very old" cutoffs so the planner uses the PK index. Subsequent calls
// add the filter because the keyset already narrows scan range and the
// timestamp filter becomes a cheap row check.
// Largest sane horizon for a single keyset run. Past this, the table is
// too big for one cron tick to backfill safely — we cap at this and let
// subsequent runs catch up via incremental sinceIso.
const KEYSET_BACKFILL_WINDOW_DAYS = 30;

async function fetchKeyset(jwt, table, tsCol, sinceIso) {
  const all = [];
  const PAGE = 1000;
  let lastId = null;

  // Effective cutoff:
  //   - When sinceIso is recent, use it directly.
  //   - When sinceIso is missing or older than 30 days, cap at 30 days ago
  //     so the planner can use the timestamp index to narrow the scan
  //     instead of sorting all 1M rows in memory. Older rows are assumed
  //     to have come from the initial bulk migrate-from-lovable.js.
  const cutoffMs = Date.now() - KEYSET_BACKFILL_WINDOW_DAYS * 86400_000;
  let effectiveSinceIso = sinceIso;
  if (!effectiveSinceIso || new Date(effectiveSinceIso).getTime() < cutoffMs) {
    effectiveSinceIso = new Date(cutoffMs).toISOString();
  }

  while (true) {
    const params = new URLSearchParams();
    params.set('select', '*');
    params.set('order', 'id.asc');
    params.set('limit', String(PAGE));
    params.set(tsCol, `gt.${effectiveSinceIso}`);
    if (lastId) params.set('id', `gt.${lastId}`);
    const r = await fetch(`${SB_URL}/rest/v1/${table}?${params.toString()}`, {
      headers: { apikey: SB_ANON, Authorization: `Bearer ${jwt}` },
    });
    if (!r.ok) {
      const txt = await r.text();
      throw new Error(`HTTP ${r.status} fetching ${table} keyset after ${lastId}: ${txt.slice(0, 200)}`);
    }
    const rows = await r.json();
    if (rows.length === 0) break;
    all.push(...rows);
    lastId = rows[rows.length - 1].id;
    if (rows.length < PAGE) break;
  }
  return all;
}

// Dispatch on the table's preferred pagination mode (default = offset).
async function fetchSince(jwt, table, tsCol, sinceIso, paginate) {
  return paginate === 'keyset'
    ? fetchKeyset(jwt, table, tsCol, sinceIso)
    : fetchOffset(jwt, table, tsCol, sinceIso);
}

const colTypeCache = new Map();
async function getColTypes(table) {
  if (colTypeCache.has(table)) return colTypeCache.get(table);
  const r = await pool.query(
    `SELECT column_name, data_type FROM information_schema.columns
      WHERE table_schema='public' AND table_name=$1`,
    [table],
  );
  if (r.rows.length === 0) {
    colTypeCache.set(table, null);
    return null;
  }
  const map = Object.fromEntries(r.rows.map((r) => [r.column_name, r.data_type]));
  colTypeCache.set(table, map);
  return map;
}

function coerce(v, type) {
  if (v === null || v === undefined) return null;
  if (type === 'jsonb' || type === 'json') return typeof v === 'string' ? v : JSON.stringify(v);
  return v;
}

async function upsertRows(table, rows, localUserId, scope, conflictKey) {
  if (rows.length === 0) return 0;
  const colTypes = await getColTypes(table);
  if (!colTypes) return 0;
  const cols = Object.keys(rows[0]).filter((c) => c in colTypes);
  if (cols.length === 0) return 0;
  const userCol = scope === 'user' && cols.includes('user_id') ? 'user_id' : null;

  let written = 0;
  const ROWS_PER_INSERT = Math.max(1, Math.floor(60000 / cols.length));
  for (let i = 0; i < rows.length; i += ROWS_PER_INSERT) {
    const chunk = rows.slice(i, i + ROWS_PER_INSERT);
    const valuesSql = [];
    const params = [];
    for (const row of chunk) {
      const ph = cols.map((c) => {
        params.push(c === userCol ? localUserId : coerce(row[c], colTypes[c]));
        return `$${params.length}`;
      });
      valuesSql.push(`(${ph.join(',')})`);
    }
    // Conflict target: explicit per-table business key when provided,
    // otherwise fall back to 'id'. Skip the id column from the update list
    // so the conflicting row's PK stays intact.
    let conflictTarget = ['id'];
    if (conflictKey && conflictKey.length > 0 && conflictKey.every((c) => cols.includes(c))) {
      conflictTarget = conflictKey;
    } else if (!cols.includes('id')) {
      conflictTarget = [cols[0]];
    }
    const updateCols = cols.filter((c) => !conflictTarget.includes(c) && c !== 'id');
    const onConflict = updateCols.length > 0
      ? ` ON CONFLICT (${conflictTarget.join(',')}) DO UPDATE SET ${updateCols.map((c) => `${c} = EXCLUDED.${c}`).join(', ')}`
      : ` ON CONFLICT (${conflictTarget.join(',')}) DO NOTHING`;
    // Exclude id from the INSERT column list when using a business-key
    // conflict — otherwise we'd try to INSERT Lovable's id, fail on the
    // PK unique index, never reach the DO UPDATE clause.
    const useId = conflictTarget.includes('id');
    const insertCols = useId ? cols : cols.filter((c) => c !== 'id');
    const insertSql = insertCols.length === cols.length
      ? `INSERT INTO public.${table} (${cols.join(',')}) VALUES ${valuesSql.join(',')}${onConflict}`
      : (() => {
          // Re-build VALUES dropping the id position
          const idIdx = cols.indexOf('id');
          const newValuesSql = [];
          const newParams = [];
          for (let r = 0; r < chunk.length; r++) {
            const ph = [];
            for (let c = 0; c < cols.length; c++) {
              if (c === idIdx) continue;
              const colName = cols[c];
              const orig = chunk[r];
              newParams.push(colName === userCol ? localUserId : coerce(orig[colName], colTypes[colName]));
              ph.push(`$${newParams.length}`);
            }
            newValuesSql.push(`(${ph.join(',')})`);
          }
          params.length = 0;
          params.push(...newParams);
          return `INSERT INTO public.${table} (${insertCols.join(',')}) VALUES ${newValuesSql.join(',')}${onConflict}`;
        })();
    const sql = insertSql;
    try {
      const r = await pool.query(sql, params);
      written += r.rowCount;
    } catch (e) {
      // Per-row fallback. Skip rows that can't be inserted (FK violations,
      // schema mismatches) so a single bad row doesn't break the whole sync.
      for (const row of chunk) {
        try {
          const oneCols = Object.keys(row).filter((c) => c in colTypes);
          const oneSql = `INSERT INTO public.${table} (${oneCols.join(',')}) VALUES (${oneCols.map((_, i) => `$${i + 1}`).join(',')}) ${onConflict}`;
          const p = oneCols.map((c) => (c === userCol ? localUserId : coerce(row[c], colTypes[c])));
          const r = await pool.query(oneSql, p);
          written += r.rowCount;
        } catch { /* skip */ }
      }
    }
  }
  return written;
}

async function loadSyncState(source) {
  const r = await pool.query(
    `SELECT last_finished_at FROM public.sync_state
      WHERE source = $1 ORDER BY updated_at DESC LIMIT 1`,
    [source],
  );
  return r.rows[0]?.last_finished_at || null;
}

async function recordSyncState(userId, source, status, rowsSynced, error) {
  await pool.query(
    `INSERT INTO public.sync_state
       (user_id, source, last_started_at, last_finished_at, last_status, last_error, rows_synced)
     VALUES ($1, $2, now(), now(), $3, $4, $5)
     ON CONFLICT (user_id, source,
                  COALESCE(google_account_id, '00000000-0000-0000-0000-000000000000'::uuid),
                  COALESCE(site_id, '00000000-0000-0000-0000-000000000000'::uuid))
     DO UPDATE SET last_started_at = now(), last_finished_at = now(),
                   last_status = EXCLUDED.last_status, last_error = EXCLUDED.last_error,
                   rows_synced = EXCLUDED.rows_synced, updated_at = now()`,
    [userId, source, status, error || null, rowsSynced],
  );
}

async function getLocalUserId() {
  const r = await pool.query(
    `SELECT id FROM auth.users WHERE email LIKE 'julio%' ORDER BY created_at ASC LIMIT 1`,
  );
  return r.rows[0]?.id || null;
}

// Run a sync for a subset of tables, tagged with a unique source name so
// each schedule (HOT, COLD) keeps its own sync_state row.
async function syncTables(source, tableNames) {
  const t0 = Date.now();
  const localUserId = await getLocalUserId();
  if (!localUserId) return { skipped: 'no local user' };

  const tables = tableNames
    ? SYNC_TABLES.filter((t) => tableNames.includes(t.name))
    : SYNC_TABLES;

  let jwt;
  try { jwt = await getLovableJwt(); }
  catch (e) {
    await recordSyncState(localUserId, source, 'failed', 0, `auth: ${e.message}`);
    return { error: 'auth_failed', message: e.message };
  }

  const since = await loadSyncState(source);
  const sinceIso = since ? new Date(since).toISOString() : null;

  let totalRows = 0;
  const perTable = {};
  for (const t of tables) {
    try {
      const rows = await fetchSince(jwt, t.name, t.ts, sinceIso, t.paginate);
      const written = await upsertRows(t.name, rows, localUserId, t.scope, t.conflictKey);
      if (rows.length > 0) perTable[t.name] = { fetched: rows.length, written };
      totalRows += written;
    } catch (e) {
      perTable[t.name] = { error: e.message.slice(0, 200) };
    }
  }

  await recordSyncState(localUserId, source, 'success', totalRows, null);
  const elapsed = Date.now() - t0;
  if (totalRows > 0 || Object.values(perTable).some((v) => v.error)) {
    console.log(`[${source}] +${totalRows} rows in ${elapsed}ms`, perTable);
  }
  return { source, rows: totalRows, perTable, elapsed_ms: elapsed, since: sinceIso };
}

// Public API: one entry point per schedule frequency.
// HOT — user-action tables + dashboard primary metrics: pulled every 2 min
// for sub-2-min latency. We include the Google Ads / GAM-fed tables here
// (in display-parity mode) so the Dashboard KPIs always match Lovable.
const HOT_TABLES = [
  // INDEPENDENT MODE (2026-06-12): primary metric tables are now produced
  // by our own crons (runDaily + runIntraday in cron.js), so they're
  // REMOVED from this list. Reason: Lovable's pipeline went stale on
  // 2026-05-25 — Julio saw empty Retenção/Push panels for 18 days because
  // we mirrored their stale gam_url_revenue. By generating these tables
  // ourselves from GAM + Google Ads APIs, we control freshness.
  //
  // Tables NO LONGER pulled from Lovable (we write them ourselves):
  //   daily_metrics, site_metrics_daily, ads_placements, creative_metrics,
  //   campaign_country_metrics, gam_placement_revenue,
  //   gam_campaign_source_revenue, gam_url_revenue
  //
  // Tables STILL pulled from Lovable (user-action state — users still
  // perform actions in Lovable's UI for now; once we ship matching UI
  // these can be dropped too):
  'campaign_migrations', 'migration_pending_ads', 'html5_bundle_library',
  'campaign_funnel', 'campaign_funnel_logs',
  'placement_actions', 'placement_cleanup_logs',
  'scale_unlock_state', 'scale_unlock_logs',
  'campaign_automation', 'automation_actions', 'automation_logs',
  'campaign_restart_flow', 'campaign_expansion_logs',
];

// COLD — config + slow-changing aggregate state. Pulled every 30 min.
const COLD_TABLES = [
  'sites', 'google_accounts', 'account_site_links',
  'site_funnel_config', 'site_automation_config', 'site_placement_config',
  'rules_config', 'scale_unlock_config',
  'placement_status', 'placement_status_history',
  'alerts', 'daily_financial_snapshots', 'exchange_rates',
];

module.exports = {
  // Generic — pulls only the tables specified (or all if omitted).
  syncTables,
  // Backwards-compat alias for the old migration-only sync used by cron.
  syncOnce: () => syncTables('lovable_migration_pull', [
    'campaign_migrations', 'migration_pending_ads', 'html5_bundle_library',
  ]),
  // Schedule entry points.
  syncHot: () => syncTables('lovable_hot_pull', HOT_TABLES),
  syncCold: () => syncTables('lovable_cold_pull', COLD_TABLES),
};
