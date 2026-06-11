// google-ads-sync-creatives — pulls per-creative (ad_group_ad) metrics
// from Google Ads for the user's ENABLED campaigns and writes them to
// creative_metrics. Revenue is attributed proportionally to each ad's
// cost share within its (campaign, date) pair — daily_metrics gives the
// total revenue per campaign per day, we split it across ads by spend.
//
// Body:
//   lookback_days  — default 30, clamped [1..90]
//   site_id        — optional filter; restricts campaigns to those with
//                    gam_placement_revenue rows on that site
//
// Feeds the Criativos tab (CreativesTab.tsx in the dashboard).

const { pool } = require('../db');

const CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
const CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET;
const DEV_TOKEN = process.env.GOOGLE_DEVELOPER_TOKEN;

function ymd(d) { return d.toISOString().slice(0, 10); }
function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

async function getToken(refreshToken, cache) {
  if (cache.has(refreshToken)) return cache.get(refreshToken);
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: CLIENT_ID, client_secret: CLIENT_SECRET,
      refresh_token: refreshToken, grant_type: 'refresh_token',
    }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error(`refresh failed: ${JSON.stringify(j)}`);
  cache.set(refreshToken, j.access_token);
  return j.access_token;
}

async function handler(req, res, next) {
  try {
    if (!CLIENT_ID || !CLIENT_SECRET || !DEV_TOKEN) {
      return res.status(500).json({ error: 'Secrets OAuth/Ads não configurados' });
    }
    const userId = req.auth?.sub;
    if (!userId) return res.status(401).json({ error: 'Login obrigatório' });

    const body = req.body || {};
    const lookbackDays = Math.max(1, Math.min(90, Number(body.lookback_days ?? 30)));
    const siteId = typeof body.site_id === 'string' && body.site_id !== 'all' ? body.site_id : null;

    const today = new Date();
    const from = ymd(new Date(today.getTime() - lookbackDays * 86400_000));
    const to = ymd(new Date(today.getTime() - 86400_000));

    // Load ENABLED campaigns; optionally restrict to those that earned
    // GAM revenue attributed to the selected site in the period.
    const params = [userId];
    let where = `user_id = $1 AND status = 'enabled'`;
    if (siteId) {
      const r = await pool.query(
        `SELECT DISTINCT campaign_id FROM public.gam_placement_revenue
          WHERE user_id = $1 AND site_id = $2 AND date BETWEEN $3 AND $4
            AND campaign_id <> '__aggregate__'`,
        [userId, siteId, from, to],
      );
      const allowed = r.rows.map((x) => x.campaign_id);
      if (allowed.length === 0) {
        return res.json({ ok: true, processed: 0, msg: 'nenhuma campanha desse site no período' });
      }
      params.push(allowed);
      where += ` AND campaign_id = ANY($${params.length}::text[])`;
    }
    const campsRes = await pool.query(
      `SELECT campaign_id, name, google_account_id FROM public.campaigns WHERE ${where}`,
      params,
    );
    const camps = campsRes.rows;
    if (camps.length === 0) return res.json({ ok: true, processed: 0, msg: 'sem campanhas' });

    const byAccount = new Map();
    const campMeta = new Map();
    for (const c of camps) {
      if (!c.google_account_id) continue;
      campMeta.set(String(c.campaign_id), { name: c.name ?? '', google_account_id: c.google_account_id });
      const e = byAccount.get(c.google_account_id) ?? { ids: [] };
      e.ids.push(String(c.campaign_id));
      byAccount.set(c.google_account_id, e);
    }
    if (campMeta.size === 0) return res.json({ ok: true, processed: 0, msg: 'sem campanhas' });

    const accsRes = await pool.query(
      `SELECT id, customer_id, refresh_token, login_customer_id
         FROM public.google_accounts
        WHERE user_id = $1 AND id = ANY($2::uuid[])`,
      [userId, [...byAccount.keys()]],
    );
    const accMap = new Map(accsRes.rows.map((a) => [a.id, a]));

    // GAQL: pulls ad_group_ad rows with creative-level metadata + metrics.
    const all = [];
    const tokenCache = new Map();
    for (const [accountId, { ids }] of byAccount) {
      const acc = accMap.get(accountId);
      if (!acc?.refresh_token || !acc?.customer_id) continue;
      const token = await getToken(acc.refresh_token, tokenCache);
      const headers = {
        Authorization: `Bearer ${token}`,
        'developer-token': DEV_TOKEN,
        'Content-Type': 'application/json',
      };
      if (acc.login_customer_id) headers['login-customer-id'] = acc.login_customer_id;

      for (const batch of chunk(ids, 50)) {
        const idList = batch.map((id) => id.replace(/\D/g, '')).filter(Boolean).join(',');
        if (!idList) continue;
        const query = `
          SELECT campaign.id, ad_group.id, ad_group.name,
                 ad_group_ad.ad.id, ad_group_ad.ad.name, ad_group_ad.ad.type, ad_group_ad.status,
                 ad_group_ad.ad.responsive_display_ad.headlines,
                 ad_group_ad.ad.responsive_display_ad.long_headline,
                 ad_group_ad.ad.image_ad.name,
                 segments.date,
                 metrics.cost_micros, metrics.clicks, metrics.impressions, metrics.conversions
          FROM ad_group_ad
          WHERE segments.date BETWEEN '${from}' AND '${to}'
            AND campaign.id IN (${idList})
            AND ad_group_ad.status != 'REMOVED'`;
        let pageToken;
        do {
          const r = await fetch(
            `https://googleads.googleapis.com/v21/customers/${acc.customer_id}/googleAds:search`,
            { method: 'POST', headers, body: JSON.stringify({ query, pageToken }) },
          );
          const j = await r.json();
          if (!r.ok) {
            return res.status(400).json({ error: j?.error?.message ?? 'Erro Google Ads' });
          }
          for (const row of j.results ?? []) {
            const ad = row.adGroupAd?.ad ?? {};
            const headlines = Array.isArray(ad.responsiveDisplayAd?.headlines)
              ? ad.responsiveDisplayAd.headlines : [];
            const headlineText = headlines.map((h) => h?.text).filter(Boolean).slice(0, 3).join(' | ');
            const longHeadline = ad.responsiveDisplayAd?.longHeadline?.text;
            const imageName = ad.imageAd?.name;
            const adName = ad.name || headlineText || longHeadline || imageName || `Ad ${ad.id}`;
            all.push({
              campaign_id: String(row.campaign?.id ?? ''),
              ad_group_id: String(row.adGroup?.id ?? ''),
              ad_group_name: String(row.adGroup?.name ?? ''),
              ad_id: String(ad.id ?? ''),
              ad_name: String(adName ?? ''),
              ad_type: String(ad.type ?? ''),
              ad_status: String(row.adGroupAd?.status ?? ''),
              date: String(row.segments?.date ?? ''),
              cost: Number(row.metrics?.costMicros ?? 0) / 1_000_000,
              clicks: Number(row.metrics?.clicks ?? 0),
              impressions: Number(row.metrics?.impressions ?? 0),
              conversions: Number(row.metrics?.conversions ?? 0),
            });
          }
          pageToken = j.nextPageToken || undefined;
        } while (pageToken);
      }
    }

    // Pull per-(campaign,date) revenue from daily_metrics. We use this as
    // the numerator when prorating revenue across each campaign's ads by
    // cost share — daily_metrics is updated by gam-sync-revenue's
    // attribution step, so the prorating respects whatever the GAM said.
    const campIds = [...campMeta.keys()];
    const revByCampDate = new Map();
    for (const part of chunk(campIds, 200)) {
      const r = await pool.query(
        `SELECT campaign_id, date::text AS date, SUM(revenue) AS revenue
           FROM public.daily_metrics
          WHERE user_id = $1 AND campaign_id = ANY($2::text[])
            AND date BETWEEN $3 AND $4
          GROUP BY campaign_id, date`,
        [userId, part, from, to],
      );
      for (const row of r.rows) {
        revByCampDate.set(`${row.campaign_id}|${row.date}`, Number(row.revenue || 0));
      }
    }

    // Denominator for prorating: total ad-level cost per (campaign, date).
    const adCostByCampDate = new Map();
    for (const r of all) {
      const k = `${r.campaign_id}|${r.date}`;
      adCostByCampDate.set(k, (adCostByCampDate.get(k) ?? 0) + r.cost);
    }

    // Dedup by (campaign, ad_group, ad, date) — GAQL can sometimes return
    // duplicates when an ad changes state mid-day.
    const dedup = new Map();
    for (const r of all) {
      if (!r.ad_id || !r.campaign_id) continue;
      const k = `${r.campaign_id}|${r.date}`;
      const totalCost = adCostByCampDate.get(k) || 1;
      const revTotal = revByCampDate.get(k) ?? 0;
      const revShare = totalCost > 0 ? (r.cost / totalCost) * revTotal : 0;
      const meta = campMeta.get(r.campaign_id);
      const dk = `${r.campaign_id}|${r.ad_group_id}|${r.ad_id}|${r.date}`;
      const ex = dedup.get(dk);
      if (ex) {
        ex.cost += r.cost;
        ex.clicks += r.clicks;
        ex.impressions += r.impressions;
        ex.conversions += r.conversions;
        ex.revenue_usd += revShare;
      } else {
        dedup.set(dk, {
          user_id: userId,
          google_account_id: meta?.google_account_id ?? null,
          campaign_id: r.campaign_id,
          campaign_name: meta?.name ?? null,
          ad_group_id: r.ad_group_id,
          ad_group_name: r.ad_group_name,
          ad_id: r.ad_id,
          ad_name: r.ad_name,
          ad_type: r.ad_type,
          ad_status: r.ad_status,
          date: r.date,
          cost: r.cost,
          clicks: r.clicks,
          impressions: r.impressions,
          conversions: r.conversions,
          revenue_usd: revShare,
        });
      }
    }
    const inserts = [...dedup.values()];

    // Delete the window for the touched campaigns then re-insert. Mirrors
    // the original Deno behaviour.
    if (inserts.length > 0) {
      await pool.query(
        `DELETE FROM public.creative_metrics
          WHERE user_id = $1
            AND campaign_id = ANY($2::text[])
            AND date BETWEEN $3 AND $4`,
        [userId, campIds, from, to],
      );
      for (const row of inserts) {
        try {
          await pool.query(
            `INSERT INTO public.creative_metrics
               (user_id, google_account_id, campaign_id, campaign_name,
                ad_group_id, ad_group_name, ad_id, ad_name, ad_type, ad_status,
                date, cost, clicks, impressions, conversions, revenue_usd)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
            [
              row.user_id, row.google_account_id, row.campaign_id, row.campaign_name,
              row.ad_group_id, row.ad_group_name, row.ad_id, row.ad_name, row.ad_type, row.ad_status,
              row.date, row.cost, row.clicks, row.impressions, row.conversions, row.revenue_usd,
            ],
          );
        } catch (e) {
          console.error('[sync-creatives] insert err', row.ad_id, row.date, e.message);
        }
      }
    }

    res.json({ ok: true, period: { from, to }, rows: inserts.length, campaigns: campMeta.size });
  } catch (e) { next(e); }
}

module.exports = handler;
