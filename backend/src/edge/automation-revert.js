// Reverte ações de automação executadas (Google Ads + banco). Port from
// supabase/functions/automation-revert/index.ts.
//
// Reads automation_actions executed within a window:
//   adjust_budget       → restores amountMicros to "from"
//   adjust_cpa          → restores per-ad_group targetCpaMicros to "from"
//   negative_placement  → removes the negative campaign_criterion entries
// Also cleans up placement_actions, automation_logs, placement_cleanup_logs,
// and resets campaign_automation lifecycle for touched campaigns.
//
// Body: { site_ids?, hours?, dry_run? }  defaults: hours=6, dry_run=false

const { pool } = require('../db');

const tokenCache = new Map();
async function getToken(refreshToken) {
  if (tokenCache.has(refreshToken)) return tokenCache.get(refreshToken);
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID,
      client_secret: process.env.GOOGLE_CLIENT_SECRET,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error(`refresh failed: ${JSON.stringify(j)}`);
  tokenCache.set(refreshToken, j.access_token);
  return j.access_token;
}

function hostOf(u) {
  try {
    const s = u.startsWith('http') ? u : `https://${u}`;
    return new URL(s).hostname.replace(/^www\./, '').toLowerCase();
  } catch { return String(u).replace(/^https?:\/\//, '').replace(/^www\./, '').toLowerCase(); }
}

async function handler(req, res) {
  try {
    const userId = req.auth.sub;
    const body = req.body || {};
    const hours = Math.max(1, Math.min(72, Number(body.hours || 6)));
    const dryRun = Boolean(body.dry_run);
    const siteIds = Array.isArray(body.site_ids) && body.site_ids.length ? body.site_ids.map(String) : null;
    const since = new Date(Date.now() - hours * 3600_000).toISOString();

    const actsRes = await pool.query(
      `SELECT id, action_type, campaign_id, payload, created_at, status
         FROM public.automation_actions
        WHERE user_id = $1 AND status = 'executed' AND created_at >= $2
          AND action_type = ANY($3::text[])
        ORDER BY created_at DESC`,
      [userId, since, ['adjust_budget', 'adjust_cpa', 'negative_placement']],
    );
    const actions = actsRes.rows;

    const allCampIds = [...new Set(actions.map((a) => String(a.campaign_id)))];
    const campRes = allCampIds.length > 0 ? await pool.query(
      `SELECT campaign_id, google_account_id FROM public.campaigns
        WHERE user_id = $1 AND campaign_id = ANY($2::text[])`,
      [userId, allCampIds],
    ) : { rows: [] };
    const campToAccount = new Map();
    for (const c of campRes.rows) if (c.google_account_id) campToAccount.set(String(c.campaign_id), String(c.google_account_id));

    const linksRes = await pool.query(
      `SELECT google_account_id, site_id FROM public.account_site_links WHERE user_id = $1`,
      [userId],
    );
    const accountToSites = new Map();
    for (const l of linksRes.rows) {
      const k = String(l.google_account_id);
      const arr = accountToSites.get(k) || [];
      arr.push(String(l.site_id));
      accountToSites.set(k, arr);
    }

    // Enrich payload with resolved site_id / google_account_id
    for (const a of actions) {
      a.payload = a.payload || {};
      if (!a.payload.google_account_id) {
        const gaid = campToAccount.get(String(a.campaign_id));
        if (gaid) a.payload.google_account_id = gaid;
      }
      if (!a.payload.site_id && a.payload.google_account_id) {
        const sites = accountToSites.get(String(a.payload.google_account_id)) || [];
        if (sites.length === 1) a.payload.site_id = sites[0];
      }
    }

    const filtered = actions.filter((a) => {
      if (!siteIds) return true;
      const sid = a?.payload?.site_id ? String(a.payload.site_id) : null;
      return sid && siteIds.includes(sid);
    });

    const accountIds = [...new Set(filtered.map((a) => a?.payload?.google_account_id ? String(a.payload.google_account_id) : null).filter(Boolean))];
    const accsRes = accountIds.length > 0 ? await pool.query(
      `SELECT id, customer_id, refresh_token, login_customer_id
         FROM public.google_accounts WHERE id = ANY($1::uuid[])`,
      [accountIds],
    ) : { rows: [] };
    const accMap = new Map(accsRes.rows.map((a) => [a.id, a]));

    const devToken = process.env.GOOGLE_ADS_DEVELOPER_TOKEN;
    const summary = [];
    let reverted = 0, failed = 0, skipped = 0;

    for (const act of filtered) {
      const p = act.payload || {};
      const acc = accMap.get(String(p.google_account_id));
      if (!acc?.refresh_token) { skipped++; summary.push({ id: act.id, status: 'skip_no_account' }); continue; }

      try {
        const accessToken = await getToken(acc.refresh_token);
        const headers = {
          Authorization: `Bearer ${accessToken}`,
          'developer-token': devToken,
          'Content-Type': 'application/json',
        };
        if (acc.login_customer_id) headers['login-customer-id'] = acc.login_customer_id;
        const apiBase = `https://googleads.googleapis.com/v21/customers/${acc.customer_id}`;

        if (act.action_type === 'adjust_budget') {
          const budgetId = p.budget_id;
          const fromMicros = Number(p.from);
          if (!budgetId || !Number.isFinite(fromMicros) || fromMicros <= 0) { skipped++; summary.push({ id: act.id, status: 'skip_bad_payload' }); continue; }
          if (dryRun) { summary.push({ id: act.id, status: 'would_revert', action: 'adjust_budget', to: fromMicros }); continue; }
          const r = await fetch(`${apiBase}/campaignBudgets:mutate`, {
            method: 'POST', headers,
            body: JSON.stringify({ operations: [{
              update: { resourceName: `customers/${acc.customer_id}/campaignBudgets/${budgetId}`, amountMicros: String(fromMicros) },
              updateMask: 'amount_micros',
            }] }),
          });
          const j = await r.json();
          if (!r.ok) { failed++; summary.push({ id: act.id, status: 'fail', error: j?.error?.message || JSON.stringify(j) }); continue; }
          await pool.query(
            `UPDATE public.campaigns SET budget_micros = $1
              WHERE user_id = $2 AND campaign_id = $3`,
            [fromMicros, userId, act.campaign_id],
          );
          reverted++;
          summary.push({ id: act.id, status: 'reverted', action: 'adjust_budget', campaign_id: act.campaign_id, to: fromMicros });
        }
        else if (act.action_type === 'adjust_cpa') {
          const ops = (p.ad_groups || []).map((g) => ({
            update: {
              resourceName: `customers/${acc.customer_id}/adGroups/${g.ad_group_id}`,
              targetCpaMicros: String(Math.max(10000, Math.round(Number(g.from) / 10000) * 10000)),
            },
            updateMask: 'target_cpa_micros',
          }));
          if (!ops.length) { skipped++; summary.push({ id: act.id, status: 'skip_no_groups' }); continue; }
          if (dryRun) { summary.push({ id: act.id, status: 'would_revert', action: 'adjust_cpa', groups: ops.length }); continue; }
          const r = await fetch(`${apiBase}/adGroups:mutate`, {
            method: 'POST', headers, body: JSON.stringify({ operations: ops }),
          });
          const j = await r.json();
          if (!r.ok) { failed++; summary.push({ id: act.id, status: 'fail', error: j?.error?.message || JSON.stringify(j) }); continue; }
          reverted++;
          summary.push({ id: act.id, status: 'reverted', action: 'adjust_cpa', campaign_id: act.campaign_id, groups: ops.length });
        }
        else if (act.action_type === 'negative_placement') {
          const placements = Array.isArray(p.placements) ? p.placements : [];
          const okList = Array.isArray(p.ok) ? p.ok : placements.map((x) => x.placement);
          if (!okList.length) { skipped++; summary.push({ id: act.id, status: 'skip_no_placements' }); continue; }

          const query = `SELECT campaign_criterion.resource_name, campaign_criterion.placement.url, campaign_criterion.mobile_application.app_id FROM campaign_criterion WHERE campaign_criterion.campaign = 'customers/${acc.customer_id}/campaigns/${act.campaign_id}' AND campaign_criterion.negative = TRUE`;
          const sRes = await fetch(`${apiBase}/googleAds:search`, {
            method: 'POST', headers, body: JSON.stringify({ query }),
          });
          const sJson = await sRes.json();
          if (!sRes.ok) { failed++; summary.push({ id: act.id, status: 'fail_search', error: JSON.stringify(sJson?.error || sJson).slice(0, 500) }); continue; }
          const rows = sJson.results || [];

          const wantedHosts = new Set();
          const wantedAppIds = new Set();
          for (const pl of placements) {
            if (pl.type === 'MOBILE_APPLICATION' && pl.app_id) wantedAppIds.add(String(pl.app_id));
            else wantedHosts.add(hostOf(String(pl.placement)));
          }
          for (const o of okList) wantedHosts.add(hostOf(String(o)));

          const removeOps = [];
          const matched = [];
          for (const row of rows) {
            const cc = row.campaignCriterion || {};
            const rn = cc.resourceName;
            if (!rn) continue;
            if (cc.placement?.url && wantedHosts.has(hostOf(String(cc.placement.url)))) {
              removeOps.push({ remove: rn });
              matched.push(cc.placement.url);
            } else if (cc.mobileApplication?.appId && wantedAppIds.has(String(cc.mobileApplication.appId))) {
              removeOps.push({ remove: rn });
              matched.push(cc.mobileApplication.appId);
            }
          }
          if (!removeOps.length) { skipped++; summary.push({ id: act.id, status: 'skip_already_clean', campaign_id: act.campaign_id }); continue; }
          if (dryRun) { summary.push({ id: act.id, status: 'would_revert', action: 'negative_placement', remove: removeOps.length, matched }); continue; }

          const r = await fetch(`${apiBase}/campaignCriteria:mutate`, {
            method: 'POST', headers,
            body: JSON.stringify({ operations: removeOps, partialFailure: true }),
          });
          const j = await r.json();
          if (!r.ok) { failed++; summary.push({ id: act.id, status: 'fail', error: j?.error?.message || JSON.stringify(j) }); continue; }

          const hosts = [...wantedHosts];
          if (hosts.length) {
            await pool.query(
              `DELETE FROM public.placement_actions
                WHERE user_id = $1 AND campaign_id = $2 AND action = 'blacklist'
                  AND placement = ANY($3::text[])`,
              [userId, act.campaign_id, hosts],
            );
          }
          reverted++;
          summary.push({ id: act.id, status: 'reverted', action: 'negative_placement', campaign_id: act.campaign_id, removed: removeOps.length });
        }

        if (!dryRun) {
          await pool.query(
            `UPDATE public.automation_actions
                SET status = 'reverted', error = $1 WHERE id = $2`,
            [`reverted at ${new Date().toISOString()}`, act.id],
          );
        }
      } catch (e) {
        failed++;
        summary.push({ id: act.id, status: 'fail', error: e.message });
      }
    }

    // Cleanup logs + lifecycle reset
    const cleanup = { automation_logs: 0, placement_cleanup_logs: 0, lifecycle_resets: 0 };
    if (!dryRun) {
      const sitesFilter = siteIds && siteIds.length ? siteIds : null;
      const alParams = [userId, since];
      let alWhere = 'user_id = $1 AND created_at >= $2';
      if (sitesFilter) { alParams.push(sitesFilter); alWhere += ` AND site_id = ANY($${alParams.length}::uuid[])`; }
      const al = await pool.query(`DELETE FROM public.automation_logs WHERE ${alWhere} RETURNING 1`, alParams);
      cleanup.automation_logs = al.rowCount;

      const pcParams = [userId, since];
      let pcWhere = 'user_id = $1 AND executed_at >= $2';
      if (sitesFilter) { pcParams.push(sitesFilter); pcWhere += ` AND site_id = ANY($${pcParams.length}::uuid[])`; }
      const pc = await pool.query(`DELETE FROM public.placement_cleanup_logs WHERE ${pcWhere} RETURNING 1`, pcParams);
      cleanup.placement_cleanup_logs = pc.rowCount;

      const touchedCampaigns = [...new Set(filtered.map((a) => String(a.campaign_id)))];
      if (touchedCampaigns.length) {
        const ca = await pool.query(
          `UPDATE public.campaign_automation
              SET lifecycle_status = 'testing',
                  last_action = NULL, last_action_date = NULL,
                  last_scale_date = NULL,
                  last_cpa_action = NULL, last_cpa_action_date = NULL,
                  last_evaluated_at = now()
            WHERE user_id = $1 AND campaign_id = ANY($2::text[])
            RETURNING 1`,
          [userId, touchedCampaigns],
        );
        cleanup.lifecycle_resets = ca.rowCount;
      }
    }

    res.json({
      ok: true, dry_run: dryRun, window_hours: hours, site_ids: siteIds,
      total_actions: filtered.length, reverted, failed, skipped, cleanup,
      details: summary,
    });
  } catch (e) {
    console.error('[automation-revert]', e);
    res.status(500).json({ error: String(e?.message || e) });
  }
}

module.exports = handler;
