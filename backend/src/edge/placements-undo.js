// Desfaz negativações de placements aplicadas em campanhas via Google Ads.
// Body: { items: [{ campaign_id, google_account_id, placement }] }
//
// For each (account, campaign), queries the existing negative campaignCriterion
// rows via Google Ads SEARCH, finds matches by URL host, removes them,
// then cleans the local placement_actions blacklist + resets placement_status
// to 'test'. Port from supabase/functions/placements-undo/index.ts.

const { pool } = require('../db');

const tokenCache = new Map();
async function refreshAccessToken(refreshToken) {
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

async function handler(req, res) {
  try {
    const userId = req.auth.sub;
    const body = req.body || {};
    const items = Array.isArray(body.items) ? body.items : [];
    if (items.length === 0) return res.status(400).json({ error: 'items vazio' });

    const devToken = process.env.GOOGLE_ADS_DEVELOPER_TOKEN;
    const accIds = [...new Set(items.map((i) => i.google_account_id).filter(Boolean))];
    const accsRes = await pool.query(
      `SELECT id, customer_id, login_customer_id, refresh_token
         FROM public.google_accounts WHERE user_id = $1 AND id = ANY($2::uuid[])`,
      [userId, accIds],
    );
    const accMap = new Map(accsRes.rows.map((a) => [a.id, a]));

    // Group by (account, campaign); normalise placements to bare host.
    const groups = new Map();
    for (const it of items) {
      const acc = accMap.get(it.google_account_id);
      if (!acc?.refresh_token) continue;
      const k = `${it.google_account_id}|${it.campaign_id}`;
      const g = groups.get(k) || { acc, campaign_id: it.campaign_id, placements: [] };
      const p = String(it.placement).toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0];
      if (!g.placements.includes(p)) g.placements.push(p);
      groups.set(k, g);
    }

    const out = [];
    let removed = 0, failed = 0;

    for (const g of groups.values()) {
      try {
        const accessToken = await refreshAccessToken(g.acc.refresh_token);
        const headers = {
          Authorization: `Bearer ${accessToken}`,
          'developer-token': devToken,
          'Content-Type': 'application/json',
        };
        if (g.acc.login_customer_id) headers['login-customer-id'] = g.acc.login_customer_id;

        const query = `SELECT campaign_criterion.resource_name, campaign_criterion.placement.url, campaign_criterion.mobile_application.app_id, campaign_criterion.type, campaign_criterion.negative FROM campaign_criterion WHERE campaign.id = ${g.campaign_id} AND campaign_criterion.negative = TRUE AND campaign_criterion.type IN ('PLACEMENT','MOBILE_APPLICATION')`;
        const sr = await fetch(
          `https://googleads.googleapis.com/v21/customers/${g.acc.customer_id}/googleAds:search`,
          { method: 'POST', headers, body: JSON.stringify({ query }) },
        );
        const sj = await sr.json();
        if (!sr.ok) {
          out.push({ campaign_id: g.campaign_id, error: sj?.error?.message || JSON.stringify(sj) });
          failed += g.placements.length;
          continue;
        }
        const results = sj?.results || [];
        const operations = [];
        for (const p of g.placements) {
          for (const r of results) {
            const c = r?.campaignCriterion;
            if (!c?.resourceName) continue;
            const url = String(c?.placement?.url || '').toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0];
            const appId = String(c?.mobileApplication?.appId || '').toLowerCase();
            if (url === p || appId.endsWith(p)) operations.push({ remove: c.resourceName });
          }
        }
        if (operations.length === 0) {
          out.push({ campaign_id: g.campaign_id, removed: 0, note: 'no_negative_found' });
        } else {
          const mr = await fetch(
            `https://googleads.googleapis.com/v21/customers/${g.acc.customer_id}/campaignCriteria:mutate`,
            { method: 'POST', headers, body: JSON.stringify({ operations, partialFailure: true }) },
          );
          const mj = await mr.json();
          if (!mr.ok) {
            out.push({ campaign_id: g.campaign_id, error: mj?.error?.message || JSON.stringify(mj) });
            failed += g.placements.length;
            continue;
          }
          removed += operations.length;
          out.push({ campaign_id: g.campaign_id, removed: operations.length });
        }

        // Local cleanup
        await pool.query(
          `DELETE FROM public.placement_actions
            WHERE user_id = $1 AND campaign_id = $2 AND action = 'blacklist'
              AND placement = ANY($3::text[])`,
          [userId, g.campaign_id, g.placements],
        );
        await pool.query(
          `UPDATE public.placement_status
              SET status = 'test', phase = 'phase1_test', reason = 'manual undo', blocked_at = NULL
            WHERE user_id = $1 AND campaign_id = $2 AND placement = ANY($3::text[])`,
          [userId, g.campaign_id, g.placements],
        );
      } catch (e) {
        failed += g.placements.length;
        out.push({ campaign_id: g.campaign_id, error: e.message });
      }
    }

    res.json({ ok: true, removed, failed, details: out });
  } catch (e) {
    console.error('[placements-undo]', e);
    res.status(500).json({ error: String(e?.message || e) });
  }
}

module.exports = handler;
