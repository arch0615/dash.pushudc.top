// Daily sync scheduler. Runs at 04:30 BRT (07:30 UTC) — same window the
// Lovable deployment uses, picked so the GAM Reporting API has already
// consolidated late-conversion revisions for the previous day.
//
// Pipeline per user:
//   1) google-ads-sync-campaigns  — last 3 days (catches Ads revisions too)
//   2) gam-sync-revenue           — last 3 days (catches GAM revisions)
//   3) generate-daily-snapshot    — yesterday, per site (closes the snapshot)
//
// We invoke the existing HTTP handlers via loopback rather than refactoring
// them, signing a per-user JWT with the same key the auth middleware reads.
// Loopback latency is irrelevant at daily cadence and keeps the cron path
// identical to manual button clicks (any fix on a handler hits both paths).

const cron = require('node-cron');
const { pool } = require('./db');
const { signAccessToken } = require('./auth');

const PORT = process.env.PORT || 4001;
const BASE = `http://127.0.0.1:${PORT}`;

function ymd(d) { return d.toISOString().slice(0, 10); }

function dateWindow(daysBack) {
  // [today-daysBack, today] inclusive. Server clock is UTC; the actual GAM
  // report uses date strings only, so timezone of the JS Date doesn't shift
  // the window — Google interprets the YYYY-MM-DD against the account's
  // own timezone setting.
  const now = new Date();
  const to = ymd(now);
  const from = ymd(new Date(now.getTime() - daysBack * 86400_000));
  return { from, to };
}

async function listUsersWithIntegrations() {
  // Anyone with a connected Google Ads account OR a GAM account — those are
  // the users the cron has something to sync for. Anonymous/guest users
  // (no integrations) are skipped so we don't waste API calls.
  const r = await pool.query(
    `SELECT DISTINCT u.id, u.email
       FROM auth.users u
       LEFT JOIN public.google_accounts ga ON ga.user_id = u.id AND ga.refresh_token IS NOT NULL
       LEFT JOIN public.gam_accounts gm ON gm.user_id = u.id
      WHERE ga.id IS NOT NULL OR gm.id IS NOT NULL`,
  );
  return r.rows;
}

async function callEdge(path, user, body) {
  const token = signAccessToken(user);
  const res = await fetch(`${BASE}/functions/v1/${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { raw: text.slice(0, 400) }; }
  return { ok: res.ok, status: res.status, json };
}

async function runIntraday() {
  // Light pass — only today's data, no snapshot regen. Runs every 20 min
  // (matches the "Auto-sincronização ativa (~20 min)" badge in the
  // dashboard header). Tomorrow's morning 04:30 BRT run handles the
  // 3-day backfill + snapshot closure.
  const startedAt = new Date().toISOString();
  console.log(`[cron] intraday sync starting at ${startedAt}`);
  const users = await listUsersWithIntegrations();
  const today = ymd(new Date());
  const window1 = { from: today, to: today };

  for (const user of users) {
    const tag = `[cron-intraday][${user.email}]`;
    try {
      const a = await callEdge('google-ads-sync-campaigns', user, window1);
      const metricRows = a.json?.summary?.reduce?.((s, x) => s + (x.total_metric_rows || 0), 0) ?? '?';
      console.log(`${tag} ads_today → ${a.status} rows=${metricRows}`);
    } catch (e) {
      console.error(`${tag} ads_today failed`, e.message);
    }
    try {
      const b = await callEdge('gam-sync-revenue', user, window1);
      console.log(`${tag} gam_today → ${b.status} attribution=${b.json?.attribution_rows_total} dm=${b.json?.daily_metrics_updated}`);
    } catch (e) {
      console.error(`${tag} gam_today failed`, e.message);
    }
  }
  console.log(`[cron] intraday sync finished at ${new Date().toISOString()}`);
}

async function runDaily() {
  const startedAt = new Date().toISOString();
  console.log(`[cron] daily sync starting at ${startedAt}`);
  const users = await listUsersWithIntegrations();
  console.log(`[cron] ${users.length} user(s) with integrations`);
  const window3 = dateWindow(3);

  for (const user of users) {
    const tag = `[cron][${user.email}]`;
    try {
      console.log(`${tag} 1/3 sync-campaigns ${window3.from}..${window3.to}`);
      const a = await callEdge('google-ads-sync-campaigns', user, window3);
      console.log(`${tag}   → ${a.status} metric_rows=${a.json?.summary?.reduce?.((s, x) => s + (x.total_metric_rows || 0), 0) ?? '?'}`);
    } catch (e) {
      console.error(`${tag} sync-campaigns failed`, e.message);
    }

    try {
      console.log(`${tag} 2/3 gam-sync-revenue ${window3.from}..${window3.to}`);
      const b = await callEdge('gam-sync-revenue', user, window3);
      console.log(`${tag}   → ${b.status} attribution=${b.json?.attribution_rows_total} dm_updated=${b.json?.daily_metrics_updated}`);
    } catch (e) {
      console.error(`${tag} gam-sync-revenue failed`, e.message);
    }

    try {
      // Close yesterday's snapshot for every site the user owns.
      const yest = ymd(new Date(Date.now() - 86400_000));
      const sitesRes = await pool.query(
        `SELECT id FROM public.sites WHERE user_id = $1`,
        [user.id],
      );
      console.log(`${tag} 3/4 generate-daily-snapshot ${yest} × ${sitesRes.rowCount} site(s)`);
      for (const s of sitesRes.rows) {
        const c = await callEdge('generate-daily-snapshot', user, { date: yest, site_id: s.id, force: true });
        if (!c.ok) console.warn(`${tag}   site ${s.id} → ${c.status} ${JSON.stringify(c.json).slice(0, 200)}`);
      }
    } catch (e) {
      console.error(`${tag} snapshot failed`, e.message);
    }

    // Sync creatives (per ad_group_ad) — feeds the Criativos tab. Pulled
    // separately because it's heavier (one row per ad per day) and only
    // needs daily refresh, not intraday.
    try {
      console.log(`${tag} 4/5 sync-creatives last 7 days`);
      const d = await callEdge('google-ads-sync-creatives', user, { lookback_days: 7 });
      console.log(`${tag}   → ${d.status} rows=${d.json?.rows} campaigns=${d.json?.campaigns}`);
    } catch (e) {
      console.error(`${tag} sync-creatives failed`, e.message);
    }

    // Sync per-country metrics — feeds the Países tab.
    try {
      console.log(`${tag} 5/5 sync-countries last 3 days`);
      const e = await callEdge('google-ads-sync-countries', user, window3);
      console.log(`${tag}   → ${e.status} rows=${e.json?.rows_inserted}`);
    } catch (err) {
      console.error(`${tag} sync-countries failed`, err.message);
    }
  }
  console.log(`[cron] daily sync finished at ${new Date().toISOString()}`);
}

// Guard so a sync that runs longer than 20 min can't stack on top of itself.
let intradayRunning = false;

async function needsCatchup() {
  // Returns true when YESTERDAY (in UTC, close enough for this purpose) has
  // no daily_metrics rows for ANY user — meaning the 04:30 BRT daily run
  // didn't fire while the backend was online. Common after deploys that
  // restart the process past 07:30 UTC. We don't want to silently leave a
  // day blank just because PM2 restarted at the wrong moment.
  const yesterday = ymd(new Date(Date.now() - 86400_000));
  const r = await pool.query(
    `SELECT 1 FROM public.daily_metrics WHERE date = $1 LIMIT 1`,
    [yesterday],
  );
  return r.rowCount === 0;
}

function startCron() {
  // INDEPENDENT MODE (re-enabled 2026-06-12 per user directive: "this dash
  // must operate independently based on established logic rather than
  // relying on Lovable"). Lovable's upstream tables (especially
  // gam_url_revenue) went stale on 2026-05-25 — their automation stopped
  // writing new rows, so users on our dashboard saw empty Retenção/Push
  // panels for 18 days. We can't fix Lovable from here. The fix is to
  // pull GAM + Google Ads data ourselves on a schedule.
  //
  // - Daily at 04:30 BRT: full 3-day backfill + creatives + snapshots
  // - Every 20 min: today-only refresh for sub-half-hour latency
  //
  // The lovable HOT/COLD pulls below ALSO run, but only for user-action
  // tables (campaign_funnel, automation_logs, etc.) — primary metrics
  // tables (daily_metrics, gam_*, creative_metrics) are removed from
  // HOT_TABLES so our fresh data isn't overwritten by Lovable's stale
  // copies. See HOT_TABLES in sync-lovable.js.
  cron.schedule('30 7 * * *', () => {
    runDaily().catch((e) => console.error('[cron] daily uncaught', e));
  }, { timezone: 'UTC' });
  cron.schedule('*/20 * * * *', async () => {
    if (intradayRunning) return;
    intradayRunning = true;
    try { await runIntraday(); }
    catch (e) { console.error('[cron] intraday uncaught', e); }
    finally { intradayRunning = false; }
  });

  // Pull rows from Lovable's Supabase — the SINGLE source of truth in
  // display-parity mode. Two cadences:
  //
  //   HOT  (every 2 min)  — Dashboard KPIs (daily_metrics, gam_*,
  //                          creative/ads_placements/country metrics) +
  //                          user actions + fast engine state
  //   COLD (every 30 min) — config + slow-changing aggregate state: sites,
  //                          google_accounts, placement_status,
  //                          placement_status_history, alerts, snapshots
  const { syncHot: syncLovableHot, syncCold: syncLovableCold } = require('./sync-lovable');
  let lovableHotRunning = false, lovableColdRunning = false;
  cron.schedule('*/2 * * * *', async () => {
    if (lovableHotRunning) return;
    lovableHotRunning = true;
    try { await syncLovableHot(); }
    catch (e) { console.error('[cron] lovable HOT sync uncaught', e); }
    finally { lovableHotRunning = false; }
  });
  cron.schedule('*/30 * * * *', async () => {
    if (lovableColdRunning) return;
    lovableColdRunning = true;
    try { await syncLovableCold(); }
    catch (e) { console.error('[cron] lovable COLD sync uncaught', e); }
    finally { lovableColdRunning = false; }
  });

  console.log('[cron] scheduled: daily 04:30 BRT (full 3-day backfill) + intraday every 20 min + lovable HOT every 2 min + lovable COLD every 30 min');

  // Startup catchup — if the backend was offline at 04:30 BRT, run a daily
  // pass now. Delayed 30s so the HTTP server is fully accepting loopback
  // requests before we hit /functions/v1/... endpoints internally.
  setTimeout(async () => {
    try {
      if (await needsCatchup()) {
        console.log('[cron] catchup — yesterday is missing in daily_metrics, running daily now');
        await runDaily();
      } else {
        console.log('[cron] catchup not needed — yesterday already synced');
      }
    } catch (e) {
      console.error('[cron] catchup failed', e);
    }
  }, 30_000);
}

module.exports = { startCron, runDaily, runIntraday };
