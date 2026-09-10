// google-ads-sync-placements: pulls detail_placement_view rows for a single
// campaign from Google Ads and upserts into `ads_placements`.
// Port of supabase/functions/google-ads-sync-placements/index.ts.
//
// Body:
//   {
//     campaign_id: string,           // required
//     date_preset?: TODAY|YESTERDAY|LAST_7_DAYS|LAST_14_DAYS|LAST_30_DAYS,
//     from?: "YYYY-MM-DD", to?: "YYYY-MM-DD"
//   }
//
// Returns:
//   { ok, inserted, campaign_id, pages } | { ok, kept_existing: true } | { error }
//
// Safety: if Google Ads returns zero rows we DO NOT wipe ads_placements —
// the API has known transient empty responses and zeroing would erase the
// UI mid-session. We keep the existing snapshot and signal kept_existing.

const { pool } = require('../db');

const CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
const CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET;
const DEV_TOKEN = process.env.GOOGLE_DEVELOPER_TOKEN;

const ALLOWED_PRESETS = new Set([
  'TODAY', 'YESTERDAY', 'LAST_7_DAYS', 'LAST_14_DAYS', 'LAST_30_DAYS',
]);

function buildDateClause(body) {
  const preset = body.date_preset && String(body.date_preset).toUpperCase();
  if (preset && ALLOWED_PRESETS.has(preset)) {
    return `segments.date DURING ${preset}`;
  }
  const from = body.from;
  const to = body.to;
  if (
    typeof from === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(from) &&
    typeof to === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(to)
  ) {
    return `segments.date BETWEEN '${from}' AND '${to}'`;
  }
  return 'segments.date DURING LAST_7_DAYS';
}

async function refreshAccessToken(refreshToken) {
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    }),
  });
  const j = await r.json();
  if (!r.ok || !j.access_token) {
    throw new Error(`refresh failed: ${JSON.stringify(j)}`);
  }
  return j.access_token;
}

async function gaqlPaged(customerId, accessToken, loginCustomerId, query) {
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    'developer-token': DEV_TOKEN,
    'Content-Type': 'application/json',
  };
  if (loginCustomerId) headers['login-customer-id'] = String(loginCustomerId);
  const out = [];
  let pageToken;
  let pages = 0;
  do {
    const body = pageToken ? { query, pageToken } : { query };
    const r = await fetch(
      `https://googleads.googleapis.com/v21/customers/${customerId}/googleAds:search`,
      { method: 'POST', headers, body: JSON.stringify(body) },
    );
    const j = await r.json();
    if (!r.ok) {
      const err = new Error(j?.error?.message || 'GAQL error');
      err.detail = j?.error;
      err.status = r.status;
      throw err;
    }
    out.push(...(j.results ?? []));
    pageToken = j.nextPageToken || undefined;
    pages += 1;
  } while (pageToken);
  return { rows: out, pages };
}

// Normaliza placement do Ads para domínio:
// "https://afrisearch.com/page" → "afrisearch.com"
// "mobileapp::1-com.foo.bar"   → "com.foo.bar"
function cleanPlacement(placement, targetUrl) {
  const candidate = (placement || targetUrl || '').trim();
  if (!candidate) return '';
  const appMatch = candidate.match(/mobileapp::\d+-(.+)$/i);
  if (appMatch) return appMatch[1].toLowerCase();
  const numericAppMatch = candidate.match(/^\d+-(.+)$/i);
  if (numericAppMatch) return numericAppMatch[1].toLowerCase();
  try {
    const u = new URL(candidate.startsWith('http') ? candidate : `https://${candidate}`);
    return u.hostname.replace(/^www\./, '').toLowerCase();
  } catch {
    return candidate.replace(/^www\./, '').toLowerCase();
  }
}

async function handler(req, res) {
  try {
    const userId = req.auth?.sub;
    if (!userId) return res.status(401).json({ error: 'Login obrigatório' });

    const body = req.body || {};
    const campaignId = String(body.campaign_id ?? '').trim();
    if (!campaignId) return res.status(400).json({ error: 'campaign_id obrigatório' });
    const dateClause = buildDateClause(body);

    const campRes = await pool.query(
      `SELECT google_account_id, name
         FROM public.campaigns
        WHERE user_id = $1 AND campaign_id = $2
        LIMIT 1`,
      [userId, campaignId],
    );
    const camp = campRes.rows[0];
    if (!camp?.google_account_id) {
      return res.status(404).json({ error: 'Campanha não encontrada ou sem conta vinculada' });
    }

    const acctRes = await pool.query(
      `SELECT id, customer_id, login_customer_id, refresh_token
         FROM public.google_accounts
        WHERE id = $1
        LIMIT 1`,
      [camp.google_account_id],
    );
    const account = acctRes.rows[0];
    if (!account?.refresh_token) {
      return res.status(400).json({ error: 'Conta Ads sem refresh_token' });
    }

    const accessToken = await refreshAccessToken(account.refresh_token);

    const query = `
      SELECT
        detail_placement_view.placement,
        detail_placement_view.display_name,
        detail_placement_view.target_url,
        detail_placement_view.placement_type,
        detail_placement_view.group_placement_target_url,
        ad_group.id,
        ad_group.name,
        campaign.id,
        campaign.name,
        metrics.clicks,
        metrics.impressions,
        metrics.cost_micros,
        metrics.conversions,
        metrics.ctr,
        metrics.average_cpc,
        segments.date
      FROM detail_placement_view
      WHERE ${dateClause}
        AND campaign.id = ${campaignId}
    `;

    let gaql;
    try {
      gaql = await gaqlPaged(
        account.customer_id, accessToken, account.login_customer_id, query,
      );
    } catch (e) {
      console.error('[sync-placements] GAQL error', e?.detail ?? e?.message);
      return res.status(502).json({ error: e.message, detail: e.detail });
    }

    const rowsByKey = new Map();
    for (const r of gaql.rows) {
      const cost = Number(r.metrics?.costMicros ?? 0) / 1_000_000;
      const placement = String(
        r.detailPlacementView?.placement ?? r.detailPlacementView?.displayName ?? 'unknown',
      );
      const targetUrl = r.detailPlacementView?.targetUrl
        ?? r.detailPlacementView?.groupPlacementTargetUrl
        ?? null;
      const row = {
        user_id: userId,
        google_account_id: account.id,
        campaign_id: String(r.campaign?.id ?? campaignId),
        campaign_name: r.campaign?.name ?? camp.name,
        ad_group_id: r.adGroup?.id ? String(r.adGroup.id) : null,
        ad_group_name: r.adGroup?.name ?? null,
        placement,
        placement_clean: cleanPlacement(placement, targetUrl),
        display_name: r.detailPlacementView?.displayName ?? null,
        target_url: targetUrl,
        placement_type: r.detailPlacementView?.placementType ?? null,
        date: r.segments?.date,
        impressions: Number(r.metrics?.impressions ?? 0),
        clicks: Number(r.metrics?.clicks ?? 0),
        cost,
        conversions: Number(r.metrics?.conversions ?? 0),
        ctr: Number(r.metrics?.ctr ?? 0),
        avg_cpc: Number(r.metrics?.averageCpc ?? 0) / 1_000_000,
      };
      const key = `${row.user_id}|${row.google_account_id}|${row.campaign_id}|${row.ad_group_id ?? ''}|${row.placement}|${row.date}`;
      const existing = rowsByKey.get(key);
      if (existing) {
        existing.impressions += row.impressions;
        existing.clicks += row.clicks;
        existing.cost += row.cost;
        existing.conversions += row.conversions;
      } else {
        rowsByKey.set(key, row);
      }
    }
    const rows = [...rowsByKey.values()];

    // Empty result = keep snapshot. Same safety net as Lovable.
    if (rows.length === 0) {
      console.warn('[sync-placements] empty result; keeping existing snapshot', {
        campaignId, dateClause,
      });
      return res.json({
        ok: true, inserted: 0, kept_existing: true,
        campaign_id: campaignId, pages: gaql.pages,
      });
    }

    const CHUNK = 500;
    for (let i = 0; i < rows.length; i += CHUNK) {
      const slice = rows.slice(i, i + CHUNK);
      // Build a single multi-row upsert. Column list mirrors the Lovable
      // table's PK so onConflict resolution matches exactly.
      const cols = [
        'user_id','google_account_id','campaign_id','campaign_name',
        'ad_group_id','ad_group_name','placement','placement_clean',
        'display_name','target_url','placement_type','date',
        'impressions','clicks','cost','conversions','ctr','avg_cpc',
      ];
      const params = [];
      const valueRows = slice.map((r) => {
        const base = params.length;
        cols.forEach((c) => params.push(r[c]));
        return `(${cols.map((_, k) => `$${base + k + 1}`).join(',')})`;
      });
      const sql = `
        INSERT INTO public.ads_placements (${cols.map((c) => `"${c}"`).join(',')})
        VALUES ${valueRows.join(',')}
        ON CONFLICT (user_id, google_account_id, campaign_id, ad_group_id, placement, date)
        DO UPDATE SET
          campaign_name = EXCLUDED.campaign_name,
          ad_group_name = EXCLUDED.ad_group_name,
          placement_clean = EXCLUDED.placement_clean,
          display_name = EXCLUDED.display_name,
          target_url = EXCLUDED.target_url,
          placement_type = EXCLUDED.placement_type,
          impressions = EXCLUDED.impressions,
          clicks = EXCLUDED.clicks,
          cost = EXCLUDED.cost,
          conversions = EXCLUDED.conversions,
          ctr = EXCLUDED.ctr,
          avg_cpc = EXCLUDED.avg_cpc
      `;
      try {
        await pool.query(sql, params);
      } catch (e) {
        console.error('[sync-placements] upsert error', e.message);
        return res.status(500).json({
          error: e.message, inserted: 0, campaign_id: campaignId,
        });
      }
    }

    return res.json({
      ok: true, inserted: rows.length,
      campaign_id: campaignId, pages: gaql.pages,
    });
  } catch (e) {
    console.error('[sync-placements] uncaught', e);
    return res.status(500).json({ error: String(e?.message ?? e) });
  }
}

module.exports = handler;
