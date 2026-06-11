// geo-expansion: identify per-country winners (preview) and duplicate the
// campaign in Google Ads (apply — Bucket B). Preview is Postgres-only.

const { pool } = require('../db');
const { computeCountryPerformance } = require('../shared/country-performance');
const { getRevSharePct } = require('../shared/revshare');

function round(n) { return Math.round((Number(n) || 0) * 100) / 100; }
function chunkArr(arr, n) {
  const out = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}

async function handler(req, res, next) {
  try {
    const body = req.body || {};
    const mode = body.mode || 'preview';
    const minRoi = Number(body.min_roi_pct ?? 25);
    const minCampaignCost = Math.max(0, Number(body.min_campaign_cost_brl ?? 500));
    const minCountryCost = Math.max(0, Number(body.min_country_cost_brl ?? 100));
    const minCountries = Math.max(1, Number(body.min_countries ?? 3));
    const lookbackDays = Math.max(1, Number(body.lookback_days ?? 7));
    const fxUsdBrl = Number(body.fx_usd_brl ?? 5);
    const siteId = typeof body.site_id === 'string' && body.site_id && body.site_id !== 'all' ? body.site_id : null;
    const requestedAccountIds = Array.isArray(body.account_ids)
      ? [...new Set(body.account_ids.map(String).filter(Boolean))] : [];
    const requestedCampaignIds = Array.isArray(body.campaign_ids)
      ? [...new Set(body.campaign_ids.map(String).filter(Boolean))] : [];

    const userId = req.auth.sub;
    const revSharePct = (await getRevSharePct(userId)) / 100;
    const netFactor = 1 - revSharePct;

    if (mode === 'apply') {
      const item = body.item || {};
      if (!item.campaign_id || !item.country_criterion_id || !item.google_account_id) {
        return res.status(400).json({
          error: 'item inválido (campaign_id, google_account_id, country_criterion_id obrigatórios)',
        });
      }
      return res.status(501).json({
        error: 'not_implemented',
        function: 'geo-expansion/apply',
        message: 'A duplicação automática (apply) está em re-port (Bucket B). Use Duplicar campanha pela UI do Google Ads manualmente por enquanto.',
        item: { campaign_id: item.campaign_id, country_code: item.country_code, country_criterion_id: item.country_criterion_id },
      });
    }

    const today = new Date();
    const toDate = new Date(today.getTime() - 86_400_000);
    const fromDate = new Date(today.getTime() - lookbackDays * 86_400_000);
    const iso = (d) => d.toISOString().slice(0, 10);
    const from = iso(fromDate);
    const to = iso(toDate);

    const result = await computeCountryPerformance({
      userId, siteId,
      accountIds: requestedAccountIds.length > 0 ? requestedAccountIds : null,
      campaignIds: requestedCampaignIds.length > 0 ? requestedCampaignIds : null,
      from, to, fxUsdBrl, netFactor,
    });

    if (result.cells.size === 0) {
      return res.json({
        ok: true, items: [],
        stats: { period: { from, to }, info: 'Sem dados na janela selecionada', meta: result.meta },
      });
    }

    const foundCampaignIds = [...result.campaignTotals.keys()];
    const campMap = new Map();
    for (const chunk of chunkArr(foundCampaignIds, 200)) {
      const r = await pool.query(
        `SELECT campaign_id, name, status, google_account_id, budget_micros
           FROM public.campaigns
          WHERE user_id = $1 AND campaign_id = ANY($2::text[])`,
        [userId, chunk],
      );
      for (const c of r.rows) {
        if (!c.google_account_id) continue;
        campMap.set(String(c.campaign_id), {
          name: c.name, google_account_id: String(c.google_account_id),
          budget_micros: c.budget_micros ? Number(c.budget_micros) : null,
          status: String(c.status || 'enabled'),
        });
      }
    }

    const testingIds = new Set();
    for (const chunk of chunkArr(foundCampaignIds, 200)) {
      const r = await pool.query(
        `SELECT campaign_id, lifecycle_status FROM public.campaign_automation
          WHERE user_id = $1 AND campaign_id = ANY($2::text[])`,
        [userId, chunk],
      );
      for (const row of r.rows) {
        if (String(row.lifecycle_status || '').toLowerCase() === 'testing') testingIds.add(String(row.campaign_id));
      }
    }

    const funnelLockedIds = new Set();
    for (const chunk of chunkArr(foundCampaignIds, 200)) {
      const r = await pool.query(
        `SELECT campaign_id FROM public.campaign_funnel
          WHERE user_id = $1 AND campaign_id = ANY($2::text[])
            AND funnel_status NOT IN ('graduated','failed-learning')`,
        [userId, chunk],
      );
      for (const row of r.rows) funnelLockedIds.add(String(row.campaign_id));
    }

    const alreadyExpanded = new Set();
    const expandedRes = await pool.query(
      siteId
        ? `SELECT original_campaign_id, country_code FROM public.campaign_expansion_logs
            WHERE user_id = $1 AND action = 'created' AND site_id = $2`
        : `SELECT original_campaign_id, country_code FROM public.campaign_expansion_logs
            WHERE user_id = $1 AND action = 'created' AND site_id IS NULL`,
      siteId ? [userId, siteId] : [userId],
    );
    for (const row of expandedRes.rows) {
      alreadyExpanded.add(`${row.original_campaign_id}|${row.country_code}`);
    }

    const winners = [];
    const rejected = [];
    const rejectionCounts = {};
    const addReject = (reason) => { rejectionCounts[reason] = (rejectionCounts[reason] || 0) + 1; };

    for (const cell of result.cells.values()) {
      const meta = campMap.get(cell.campaign_id);
      if (!meta || meta.status !== 'enabled') continue;
      const camp = result.campaignTotals.get(cell.campaign_id);
      const profit = cell.revenue_brl - cell.cost_brl;
      const roi = cell.cost_brl > 0 ? (profit / cell.cost_brl) * 100 : 0;
      const candidate = {
        campaign_id: cell.campaign_id, campaign_name: meta.name,
        google_account_id: meta.google_account_id,
        country_code: cell.country_code, country_name: cell.country_name,
        country_criterion_id: cell.country_criterion_id,
        cost_brl: round(cell.cost_brl), revenue_brl: round(cell.revenue_brl),
        roi_pct: round(roi),
        campaign_cost_brl: round(camp.cost_brl),
        countries_in_campaign: camp.countries.size,
        budget_micros: meta.budget_micros,
      };
      const reasons = [];
      if (testingIds.has(cell.campaign_id)) reasons.push('campanha em testing');
      if (funnelLockedIds.has(cell.campaign_id)) reasons.push('campanha no Funil Inteligente');
      if (camp.countries.size < minCountries) reasons.push(`mín. países ${camp.countries.size}/${minCountries}`);
      if (camp.cost_brl < minCampaignCost) reasons.push(`custo campanha ${round(camp.cost_brl)} < ${minCampaignCost}`);
      if (cell.cost_brl < minCountryCost) reasons.push(`custo país ${round(cell.cost_brl)} < ${minCountryCost}`);
      if (alreadyExpanded.has(`${cell.campaign_id}|${cell.country_code}`)) reasons.push('já expandida');
      if (!cell.country_criterion_id) reasons.push('sem critério de país');
      if (roi < minRoi) reasons.push(`ROI ${round(roi)} < ${minRoi}`);
      if (reasons.length === 0) winners.push(candidate);
      else {
        for (const r of reasons) addReject(r);
        rejected.push({ ...candidate, reject_reasons: reasons });
      }
    }
    winners.sort((a, b) => b.roi_pct - a.roi_pct);
    rejected.sort((a, b) => b.roi_pct - a.roi_pct);

    res.json({
      ok: true, items: winners,
      stats: {
        period: { from, to }, total: winners.length,
        filters: {
          min_roi_pct: minRoi, min_campaign_cost_brl: minCampaignCost,
          min_country_cost_brl: minCountryCost, min_countries: minCountries,
          lookback_days: lookbackDays,
        },
        candidates_total: winners.length + rejected.length,
        rejection_counts: rejectionCounts,
        top_candidates: rejected.slice(0, 10),
        engine_meta: result.meta, warnings: result.warnings,
      },
    });
  } catch (e) { next(e); }
}

module.exports = handler;
