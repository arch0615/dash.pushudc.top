// After-migration verification: for each table, compare row count in
// our local PG (filtered by Julio's user_id) against the count returned
// by Lovable's REST API (via guest-login session). Flag mismatches.
require('dotenv').config();
const { Pool } = require('pg');

const SB_URL = 'https://pxlgkpuaaptbubsnvfkz.supabase.co';
const SB_ANON = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InB4bGdrcHVhYXB0YnVic252Zmt6Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3Nzc3Mzk0NjksImV4cCI6MjA5MzMxNTQ2OX0.tIykqWOZ9g0CChP60wcpq_q6c2jL9UkrMaTA02UTNww';

const TABLES = [
  'sites','google_accounts','account_site_links','rules_config','campaigns',
  'site_funnel_config','site_automation_config','site_placement_config',
  'daily_metrics','site_metrics_daily','creative_metrics','campaign_country_metrics',
  'ads_placements','gam_placement_revenue','gam_campaign_source_revenue','gam_url_revenue',
  'campaign_automation','campaign_funnel','campaign_funnel_logs',
  'placements','placement_status','placement_status_history','placement_actions','placement_cleanup_logs',
  'campaign_migrations','migration_pending_ads','campaign_restart_flow','campaign_expansion_logs',
  'html5_bundle_library','automation_actions','automation_logs','alerts',
];

async function login() {
  const r = await fetch(`${SB_URL}/functions/v1/guest-login`, {
    method: 'POST',
    headers: { apikey: SB_ANON, 'Content-Type': 'application/json' },
    body: '{}',
  });
  return (await r.json()).access_token;
}

async function countLovable(jwt, table) {
  const r = await fetch(`${SB_URL}/rest/v1/${table}?select=*&limit=1`, {
    method: 'HEAD',
    headers: { apikey: SB_ANON, Authorization: `Bearer ${jwt}`,
               'Range-Unit': 'items', Range: '0-0', Prefer: 'count=exact' },
  });
  const cr = r.headers.get('content-range') || '';
  const m = cr.match(/\/(\d+|\*)$/);
  return m ? (m[1] === '*' ? null : parseInt(m[1], 10)) : null;
}

(async () => {
  const jwt = await login();
  const pool = new Pool({ max: 5 });
  const u = await pool.query(`SELECT id FROM auth.users WHERE email LIKE 'julio%' LIMIT 1`);
  const uid = u.rows[0].id;

  console.log(`  ${'TABLE'.padEnd(32)}  ${'LOVABLE'.padStart(10)}  ${'LOCAL'.padStart(10)}  STATUS`);
  console.log(`  ${'-'.repeat(32)}  ${'-'.repeat(10)}  ${'-'.repeat(10)}  ------`);

  let totalLov = 0, totalLoc = 0;
  for (const t of TABLES) {
    const lov = await countLovable(jwt, t);
    let loc = 0;
    try {
      const r = await pool.query(`SELECT COUNT(*)::int AS n FROM public.${t} WHERE user_id = $1`, [uid]);
      loc = r.rows[0].n;
    } catch (e) {
      loc = -1;
    }
    const status = lov === null ? '?' : loc === lov ? '✓' : loc < lov ? `MISSING ${lov - loc}` : `EXTRA ${loc - lov}`;
    console.log(`  ${t.padEnd(32)}  ${String(lov ?? '?').padStart(10)}  ${String(loc).padStart(10)}  ${status}`);
    if (lov !== null) totalLov += lov;
    if (loc >= 0) totalLoc += loc;
  }
  console.log(`  ${'-'.repeat(32)}  ${'-'.repeat(10)}  ${'-'.repeat(10)}`);
  console.log(`  ${'TOTAL'.padEnd(32)}  ${String(totalLov).padStart(10)}  ${String(totalLoc).padStart(10)}`);
  await pool.end();
})().catch(e => { console.error(e); process.exit(1); });
