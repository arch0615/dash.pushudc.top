// google-ads-sync-countries — pulls per-country metrics from the
// geographic_view report for the user's ENABLED campaigns and upserts into
// campaign_country_metrics. Revenue stays at 0 in this table; the
// CountriesTab / geo-expansion / geo-cleanup compute attributed revenue
// downstream from daily_metrics × site share × country share.
//
// Body:
//   lookback_days   — default 30, clamped [1..90]
//   from / to       — explicit YYYY-MM-DD overrides
//   site_id         — restrict to a single site's linked accounts
//   account_ids[]   — restrict to specific google_accounts.id values
//   campaign_ids[]  — restrict to specific campaign_id strings

const { pool } = require('../db');
const { COUNTRY_BY_ID } = require('./countries');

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

async function resolveGeoTargets(ids, accounts, tokenCache, resolved) {
  const cleanIds = [...new Set(ids.map((id) => String(id).replace(/\D/g, '')).filter(Boolean))];
  if (cleanIds.length === 0) return;
  const q = `
    SELECT geo_target_constant.id, geo_target_constant.name,
           geo_target_constant.country_code, geo_target_constant.target_type
    FROM geo_target_constant
    WHERE geo_target_constant.resource_name IN (${cleanIds.map((id) => `'geoTargetConstants/${id}'`).join(',')})`;
  for (const acc of accounts) {
    if (!acc?.refresh_token || !acc?.customer_id) continue;
    try {
      const token = await getToken(acc.refresh_token, tokenCache);
      const headers = {
        Authorization: `Bearer ${token}`,
        'developer-token': DEV_TOKEN,
        'Content-Type': 'application/json',
      };
      if (acc.login_customer_id) headers['login-customer-id'] = acc.login_customer_id;
      const rr = await fetch(
        `https://googleads.googleapis.com/v21/customers/${acc.customer_id}/googleAds:search`,
        { method: 'POST', headers, body: JSON.stringify({ query: q }) },
      );
      const jj = await rr.json();
      if (!rr.ok) continue;
      for (const row of jj.results ?? []) {
        const gid = String(row.geoTargetConstant?.id ?? '');
        const name = String(row.geoTargetConstant?.name ?? '');
        const code = String(row.geoTargetConstant?.countryCode ?? 'ZZ');
        if (gid && name) resolved.set(gid, { code, name });
      }
      if (cleanIds.every((id) => resolved.has(id))) return;
    } catch (_) { /* try next account */ }
  }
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
    const requestedAccountIds = Array.isArray(body.account_ids)
      ? [...new Set(body.account_ids.map((id) => String(id)).filter(Boolean))]
      : [];
    const requestedCampaignIds = Array.isArray(body.campaign_ids)
      ? [...new Set(body.campaign_ids.map((id) => String(id)).filter(Boolean))]
      : [];

    const today = new Date();
    const fallbackTo = ymd(new Date(today.getTime() - 86400_000));
    const fallbackFrom = ymd(new Date(today.getTime() - lookbackDays * 86400_000));
    const from = typeof body.from === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.from) ? body.from : fallbackFrom;
    const to = typeof body.to === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.to) ? body.to : fallbackTo;

    // Resolve allowed accounts: site_id restricts via account_site_links.
    let allowedAccountIds = null;
    if (siteId) {
      const linksRes = await pool.query(
        `SELECT DISTINCT google_account_id FROM public.account_site_links
          WHERE user_id = $1 AND site_id = $2`,
        [userId, siteId],
      );
      allowedAccountIds = linksRes.rows.map((r) => r.google_account_id).filter(Boolean);
      if (allowedAccountIds.length === 0) {
        return res.json({ ok: true, processed: 0, msg: 'Nenhuma conta Ads vinculada ao site', period: { from, to } });
      }
    }
    if (requestedAccountIds.length > 0) {
      allowedAccountIds = allowedAccountIds
        ? allowedAccountIds.filter((id) => requestedAccountIds.includes(id))
        : requestedAccountIds;
      if (allowedAccountIds.length === 0) {
        return res.json({ ok: true, processed: 0, msg: 'Nenhuma conta da dashboard pertence ao site', period: { from, to } });
      }
    }

    // Pull enabled campaigns scoped to the resolved accounts.
    const params = [userId];
    let where = `user_id = $1 AND status = 'enabled'`;
    if (allowedAccountIds) {
      params.push(allowedAccountIds);
      where += ` AND google_account_id = ANY($${params.length}::uuid[])`;
    }
    if (requestedCampaignIds.length > 0) {
      params.push(requestedCampaignIds);
      where += ` AND campaign_id = ANY($${params.length}::text[])`;
    }
    const campsRes = await pool.query(
      `SELECT campaign_id, name, google_account_id FROM public.campaigns WHERE ${where}`,
      params,
    );
    const camps = campsRes.rows;
    if (camps.length === 0) {
      return res.json({ ok: true, processed: 0, msg: 'sem campanhas', period: { from, to } });
    }

    // Bucket campaigns by account and load each account's credentials.
    const byAccount = new Map();
    const campMeta = new Map();
    for (const c of camps) {
      if (!c.google_account_id) continue;
      campMeta.set(String(c.campaign_id), { name: c.name, google_account_id: c.google_account_id });
      const e = byAccount.get(c.google_account_id) ?? { ids: [] };
      e.ids.push(String(c.campaign_id));
      byAccount.set(c.google_account_id, e);
    }
    if (campMeta.size === 0) return res.json({ ok: true, processed: 0, msg: 'sem campanhas', period: { from, to } });

    const accsRes = await pool.query(
      `SELECT id, customer_id, refresh_token, login_customer_id
         FROM public.google_accounts
        WHERE user_id = $1 AND id = ANY($2::uuid[])`,
      [userId, [...byAccount.keys()]],
    );
    const accMap = new Map(accsRes.rows.map((a) => [a.id, a]));

    // Run geographic_view report per account, batching campaign IDs.
    const tokenCache = new Map();
    const all = [];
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
          SELECT campaign.id, segments.date,
                 geographic_view.country_criterion_id,
                 metrics.cost_micros, metrics.clicks, metrics.impressions, metrics.conversions
          FROM geographic_view
          WHERE segments.date BETWEEN '${from}' AND '${to}'
            AND campaign.id IN (${idList})
            AND metrics.cost_micros > 0`;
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
            const countryId = String(
              row.geographicView?.countryCriterionId
              ?? (row.geographicView?.resourceName?.split('~').pop() ?? ''),
            );
            all.push({
              campaign_id: String(row.campaign?.id ?? ''),
              date: String(row.segments?.date ?? ''),
              country_id: countryId,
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

    // Resolve unknown country IDs via geo_target_constant.
    const unknownIds = new Set();
    for (const r of all) {
      if (r.country_id && !COUNTRY_BY_ID[r.country_id]) unknownIds.add(r.country_id);
    }
    const resolved = new Map();
    if (unknownIds.size > 0) {
      await resolveGeoTargets([...unknownIds], [...accMap.values()], tokenCache, resolved);
    }

    // Dedup by (campaign, date, country_code).
    const dedup = new Map();
    for (const r of all) {
      const country = COUNTRY_BY_ID[r.country_id]
        ?? resolved.get(r.country_id)
        ?? { code: 'ZZ', name: `ID ${r.country_id || '?'}` };
      const meta = campMeta.get(r.campaign_id);
      const dk = `${r.campaign_id}|${r.date}|${country.code}`;
      const existing = dedup.get(dk);
      if (existing) {
        existing.cost += r.cost;
        existing.clicks += r.clicks;
        existing.impressions += r.impressions;
        existing.conversions += r.conversions;
      } else {
        dedup.set(dk, {
          user_id: userId,
          google_account_id: meta?.google_account_id ?? null,
          campaign_id: r.campaign_id,
          date: r.date,
          country_code: country.code,
          country_name: country.name,
          country_criterion_id: r.country_id,
          cost: r.cost,
          clicks: r.clicks,
          impressions: r.impressions,
          conversions: r.conversions,
          revenue_usd: 0,
        });
      }
    }
    const inserts = [...dedup.values()];

    // Delete the (user, date range, campaign set) window before inserting so
    // old country rows don't linger after a campaign stops running in some
    // geos. Mirrors the original Deno behaviour.
    await pool.query(
      `DELETE FROM public.campaign_country_metrics
        WHERE user_id = $1
          AND date BETWEEN $2 AND $3
          AND campaign_id = ANY($4::text[])`,
      [userId, from, to, [...campMeta.keys()]],
    );
    for (const row of inserts) {
      try {
        await pool.query(
          `INSERT INTO public.campaign_country_metrics
             (user_id, google_account_id, campaign_id, date, country_code,
              country_name, country_criterion_id, cost, clicks, impressions,
              conversions, revenue_usd)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
          [
            row.user_id, row.google_account_id, row.campaign_id, row.date,
            row.country_code, row.country_name, row.country_criterion_id,
            row.cost, row.clicks, row.impressions, row.conversions, row.revenue_usd,
          ],
        );
      } catch (e) {
        console.error('[sync-countries] insert err', row.campaign_id, row.date, row.country_code, e.message);
      }
    }

    res.json({ ok: true, period: { from, to }, rows: inserts.length, campaigns: campMeta.size });
  } catch (e) { next(e); }
}

module.exports = handler;
