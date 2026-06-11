// Per-country performance engine. Reads campaign_country_metrics +
// daily_metrics + gam_placement_revenue, returns per-(campaign, country)
// cells with cost_brl + revenue_brl_net derived from site_factor × share.

const { pool } = require('../db');

function chunk200(arr) {
  const out = [];
  for (let i = 0; i < arr.length; i += 200) out.push(arr.slice(i, i + 200));
  return out;
}

async function computeCountryPerformance(p) {
  const { userId, siteId, accountIds, campaignIds, from, to, netFactor } = p;
  const warnings = [];

  let allowedAccountIds = accountIds ? [...accountIds] : null;
  if (siteId) {
    const linksRes = await pool.query(
      `SELECT google_account_id FROM public.account_site_links
        WHERE user_id = $1 AND site_id = $2`, [userId, siteId],
    );
    const siteAccs = [...new Set(linksRes.rows.map((l) => String(l.google_account_id)))];
    allowedAccountIds = allowedAccountIds
      ? allowedAccountIds.filter((id) => siteAccs.includes(id)) : siteAccs;
  }

  let resolvedCampaignIds = campaignIds ? [...new Set(campaignIds.map(String))] : null;
  if (!resolvedCampaignIds) {
    const conds = ['user_id = $1'];
    const params = [userId];
    if (allowedAccountIds) {
      params.push(allowedAccountIds);
      conds.push(`google_account_id = ANY($${params.length}::uuid[])`);
    }
    const r = await pool.query(
      `SELECT campaign_id FROM public.campaigns WHERE ${conds.join(' AND ')} LIMIT 10000`, params,
    );
    resolvedCampaignIds = [...new Set(r.rows.map((c) => String(c.campaign_id)).filter(Boolean))];
  }

  const empty = () => ({
    cells: new Map(), campaignTotals: new Map(), warnings,
    meta: {
      period: { from, to }, site_id: siteId, account_ids: allowedAccountIds,
      campaign_count: 0, rows_country_metrics: 0, rows_daily_metrics: 0, rows_gam_revenue: 0,
    },
  });
  if (!resolvedCampaignIds.length) return empty();

  const countryRows = [];
  for (const ck of chunk200(resolvedCampaignIds)) {
    const conds = ['user_id = $1', 'campaign_id = ANY($2::text[])', 'date >= $3', 'date <= $4'];
    const params = [userId, ck, from, to];
    if (allowedAccountIds) {
      params.push(allowedAccountIds);
      conds.push(`google_account_id = ANY($${params.length}::uuid[])`);
    }
    const r = await pool.query(
      `SELECT campaign_id, date, country_code, country_name, country_criterion_id,
              google_account_id, cost, clicks, impressions, conversions
         FROM public.campaign_country_metrics WHERE ${conds.join(' AND ')}`,
      params,
    );
    countryRows.push(...r.rows);
  }

  const dailyRows = [];
  for (const ck of chunk200(resolvedCampaignIds)) {
    const conds = ['user_id = $1', 'campaign_id = ANY($2::text[])', 'date >= $3', 'date <= $4'];
    const params = [userId, ck, from, to];
    if (allowedAccountIds) {
      params.push(allowedAccountIds);
      conds.push(`google_account_id = ANY($${params.length}::uuid[])`);
    }
    const r = await pool.query(
      `SELECT campaign_id, date, spend, revenue, profit
         FROM public.daily_metrics WHERE ${conds.join(' AND ')}`, params,
    );
    dailyRows.push(...r.rows);
  }

  const gamRows = [];
  for (const ck of chunk200(resolvedCampaignIds)) {
    const r = await pool.query(
      `SELECT campaign_id, date, site_id, revenue_usd
         FROM public.gam_placement_revenue
        WHERE user_id = $1 AND campaign_id = ANY($2::text[])
          AND campaign_id <> '__aggregate__' AND date >= $3 AND date <= $4`,
      [userId, ck, from, to],
    );
    gamRows.push(...r.rows);
  }

  const dailyByCD = new Map();
  for (const r of dailyRows) {
    const k = `${r.campaign_id}|${r.date}`;
    const acc = dailyByCD.get(k) || { spend: 0, revenue: 0, profit: 0, grossRevenueBrl: 0 };
    acc.spend += Number(r.spend) || 0;
    acc.revenue += Number(r.revenue) || 0;
    acc.profit += Number(r.profit) || 0;
    acc.grossRevenueBrl += (Number(r.profit) || 0) + (Number(r.spend) || 0);
    dailyByCD.set(k, acc);
  }

  const gamTotalByCD = new Map();
  const gamSiteByCD = new Map();
  const campaignsInGam = new Set();
  const gamSitesByCampaign = new Map();
  for (const r of gamRows) {
    if (!r.site_id) continue;
    const cid = String(r.campaign_id);
    campaignsInGam.add(cid);
    const sites = gamSitesByCampaign.get(cid) || new Set();
    sites.add(String(r.site_id));
    gamSitesByCampaign.set(cid, sites);
    const k = `${r.campaign_id}|${r.date}`;
    const v = Number(r.revenue_usd) || 0;
    gamTotalByCD.set(k, (gamTotalByCD.get(k) || 0) + v);
    if (siteId && String(r.site_id) === siteId) {
      gamSiteByCD.set(k, (gamSiteByCD.get(k) || 0) + v);
    }
  }
  const gamTotalByCampaign = new Map();
  const gamSiteByCampaign = new Map();
  for (const [k, total] of gamTotalByCD) {
    const [cid] = k.split('|');
    gamTotalByCampaign.set(cid, (gamTotalByCampaign.get(cid) || 0) + total);
  }
  for (const [k, site] of gamSiteByCD) {
    const [cid] = k.split('|');
    gamSiteByCampaign.set(cid, (gamSiteByCampaign.get(cid) || 0) + site);
  }

  const siteFactor = (cid, date) => {
    if (!siteId) return 1;
    if (!campaignsInGam.has(cid)) return 1;
    if ((gamSitesByCampaign.get(cid)?.size || 0) <= 1) return 1;
    const periodTotal = gamTotalByCampaign.get(cid) || 0;
    if (periodTotal > 0) {
      const periodSite = gamSiteByCampaign.get(cid) || 0;
      return Math.min(1, Math.max(0, periodSite / periodTotal));
    }
    const k = `${cid}|${date}`;
    const total = gamTotalByCD.get(k) || 0;
    if (total <= 0) return 0;
    const site = gamSiteByCD.get(k) || 0;
    return Math.min(1, Math.max(0, site / total));
  };

  const totalsByCD = new Map();
  for (const r of countryRows) {
    const k = `${r.campaign_id}|${r.date}`;
    const acc = totalsByCD.get(k) || { impr: 0, clicks: 0, conv: 0, cost: 0 };
    acc.impr += Number(r.impressions) || 0;
    acc.clicks += Number(r.clicks) || 0;
    acc.conv += Number(r.conversions) || 0;
    acc.cost += Number(r.cost) || 0;
    totalsByCD.set(k, acc);
  }

  const cells = new Map();
  const cellAccum = new Map();
  for (const r of countryRows) {
    const k = `${r.campaign_id}|${r.country_code}`;
    let cell = cells.get(k);
    if (!cell) {
      cell = {
        campaign_id: r.campaign_id, google_account_id: r.google_account_id,
        country_code: r.country_code, country_name: r.country_name || r.country_code,
        country_criterion_id: r.country_criterion_id,
        cost_brl: 0, revenue_brl: 0, revenue_gross_usd: 0,
        clicks: 0, impressions: 0, conversions: 0,
        share_method: 'none', share_pct: 0, site_factor_avg: 0,
      };
      cells.set(k, cell);
      cellAccum.set(k, { shareSum: 0, shareCount: 0, sfWeight: 0, sfTotal: 0 });
    }
    const acc = cellAccum.get(k);
    const cost = Number(r.cost) || 0;
    const clicks = Number(r.clicks) || 0;
    const impr = Number(r.impressions) || 0;
    const conv = Number(r.conversions) || 0;
    cell.cost_brl += cost;
    cell.clicks += clicks;
    cell.impressions += impr;
    cell.conversions += conv;
    if (!cell.country_criterion_id && r.country_criterion_id) cell.country_criterion_id = r.country_criterion_id;
    if (!cell.google_account_id && r.google_account_id) cell.google_account_id = r.google_account_id;

    const cd = `${r.campaign_id}|${r.date}`;
    const totals = totalsByCD.get(cd);
    const daily = dailyByCD.get(cd);
    if (!totals || !daily || daily.grossRevenueBrl <= 0) continue;

    let share = 0, method = 'none';
    if (totals.impr > 0) { share = impr / totals.impr; method = 'impressions'; }
    else if (totals.clicks > 0) { share = clicks / totals.clicks; method = 'clicks'; }
    else if (totals.conv > 0) { share = conv / totals.conv; method = 'conversions'; }
    else if (totals.cost > 0) { share = cost / totals.cost; method = 'cost'; }
    if (share <= 0) continue;

    const sf = siteFactor(r.campaign_id, r.date);
    if (sf <= 0) continue;

    cell.revenue_gross_usd += daily.revenue * sf * share;
    cell.revenue_brl += daily.grossRevenueBrl * sf * share * netFactor;
    if (cell.share_method === 'none') cell.share_method = method;
    acc.shareSum += share; acc.shareCount += 1;
    acc.sfTotal += sf * share; acc.sfWeight += share;
  }
  for (const [k, cell] of cells) {
    const acc = cellAccum.get(k);
    cell.share_pct = acc.shareCount > 0 ? (acc.shareSum / acc.shareCount) * 100 : 0;
    cell.site_factor_avg = acc.sfWeight > 0 ? acc.sfTotal / acc.sfWeight : (siteId ? 0 : 1);
  }

  const campaignTotals = new Map();
  for (const cell of cells.values()) {
    let t = campaignTotals.get(cell.campaign_id);
    if (!t) {
      t = {
        campaign_id: cell.campaign_id,
        cost_brl: 0, revenue_brl_net: 0, countries: new Set(),
        daily_cost_brl: 0, daily_revenue_usd: 0,
        site_revenue_usd: 0, site_revenue_brl_gross: 0,
      };
      campaignTotals.set(cell.campaign_id, t);
    }
    t.cost_brl += cell.cost_brl;
    t.revenue_brl_net += cell.revenue_brl;
    if (cell.country_code) t.countries.add(cell.country_code);
  }
  for (const [k, v] of dailyByCD) {
    const [cid, date] = k.split('|');
    const t = campaignTotals.get(cid);
    if (!t) continue;
    t.daily_cost_brl += v.spend;
    t.daily_revenue_usd += v.revenue;
    const sf = siteFactor(cid, date);
    t.site_revenue_usd += v.revenue * sf;
    t.site_revenue_brl_gross += v.grossRevenueBrl * sf;
  }
  for (const t of campaignTotals.values()) {
    if (t.daily_cost_brl > 0 && Math.abs(t.cost_brl - t.daily_cost_brl) / t.daily_cost_brl > 0.10) {
      warnings.push(`campaign ${t.campaign_id}: country cost (R$${t.cost_brl.toFixed(2)}) differs from daily_metrics (R$${t.daily_cost_brl.toFixed(2)}) by more than 10%`);
    }
  }
  return {
    cells, campaignTotals, warnings,
    meta: {
      period: { from, to }, site_id: siteId, account_ids: allowedAccountIds,
      campaign_count: resolvedCampaignIds.length,
      rows_country_metrics: countryRows.length,
      rows_daily_metrics: dailyRows.length,
      rows_gam_revenue: gamRows.length,
    },
  };
}

module.exports = { computeCountryPerformance };
