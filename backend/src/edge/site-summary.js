// Public endpoint: GET /site-summary?site=<slug|name|domain>
// Returns [{ site, cost, revenue }] aggregating up to YESTERDAY
// (America/Sao_Paulo). Port from supabase/functions/site-summary.
// - cost: spend from daily_metrics (Google Ads, BRL)
// - revenue: gam_placement_revenue.revenue_usd (USD raw, no revshare)

const { pool } = require('../db');

function normalize(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]/g, '');
}

function yesterdayISO() {
  const now = new Date(Date.now() - 3 * 3600_000); // America/Sao_Paulo
  now.setUTCDate(now.getUTCDate() - 1);
  return now.toISOString().slice(0, 10);
}

function round2(n) { return Math.round(n * 100) / 100; }

async function handler(req, res) {
  try {
    const siteParam = String(req.query?.site || '').trim();

    const sRes = await pool.query(`SELECT id, name, domain, user_id FROM public.sites`);
    let filtered = sRes.rows;
    if (siteParam) {
      const target = normalize(siteParam);
      filtered = filtered.filter((s) =>
        normalize(s.name).includes(target) ||
        normalize(s.domain).includes(target)
      );
      if (filtered.length === 0) return res.json([]);
    }
    const to = yesterdayISO();
    const siteIds = filtered.map((s) => s.id);

    // Links site → google_account_id
    const linksRes = siteIds.length > 0
      ? await pool.query(
        `SELECT site_id, google_account_id FROM public.account_site_links
          WHERE site_id = ANY($1::uuid[])`,
        [siteIds],
      )
      : { rows: [] };
    const accToSites = new Map();
    for (const l of linksRes.rows) {
      const arr = accToSites.get(l.google_account_id) || [];
      arr.push(l.site_id);
      accToSites.set(l.google_account_id, arr);
    }

    // 1) Cost from daily_metrics per google_account_id
    const accIds = [...accToSites.keys()];
    const costBySite = new Map();
    if (accIds.length > 0) {
      const r = await pool.query(
        `SELECT google_account_id, SUM(spend) AS total
           FROM public.daily_metrics
          WHERE google_account_id = ANY($1::uuid[]) AND date <= $2
          GROUP BY google_account_id`,
        [accIds, to],
      );
      for (const row of r.rows) {
        const total = Number(row.total) || 0;
        const sIds = accToSites.get(row.google_account_id) || [];
        if (sIds.length === 0) continue;
        const share = total / sIds.length;
        for (const sid of sIds) costBySite.set(sid, (costBySite.get(sid) || 0) + share);
      }
    }

    // 2) Revenue from gam_placement_revenue per site_id
    const revBySite = new Map();
    if (siteIds.length > 0) {
      const r = await pool.query(
        `SELECT site_id, SUM(revenue_usd) AS total
           FROM public.gam_placement_revenue
          WHERE site_id = ANY($1::uuid[]) AND date <= $2
          GROUP BY site_id`,
        [siteIds, to],
      );
      for (const row of r.rows) revBySite.set(row.site_id, Number(row.total) || 0);
    }

    const result = filtered.map((s) => ({
      site: s.name,
      domain: s.domain,
      cost: round2(costBySite.get(s.id) || 0),
      revenue: round2(revBySite.get(s.id) || 0),
    }));
    res.json(result);
  } catch (e) {
    console.error('[site-summary]', e);
    res.status(500).json({ error: String(e?.message || e) });
  }
}

module.exports = handler;
