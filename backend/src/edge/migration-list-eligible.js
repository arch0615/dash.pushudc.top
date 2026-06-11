// Lista campanhas DISPLAY dos últimos N dias com métricas agregadas
// para a tab Migração. Port from supabase/functions/migration-list-eligible.

const { pool } = require('../db');

async function handler(req, res) {
  try {
    const userId = req.auth.sub;
    const q = req.query || {};
    const googleAccountId = q.google_account_id || null;
    const days = Math.min(parseInt(q.days || '15'), 60);
    const since = new Date(Date.now() - days * 86400 * 1000).toISOString().slice(0, 10);

    const campsParams = [userId];
    let campsWhere = `user_id = $1 AND channel_type = 'DISPLAY'`;
    if (googleAccountId) {
      campsParams.push(googleAccountId);
      campsWhere += ` AND google_account_id = $${campsParams.length}`;
    }
    const campsRes = await pool.query(
      `SELECT campaign_id, name, channel_type, google_account_id, status
         FROM public.campaigns WHERE ${campsWhere}`,
      campsParams,
    );
    const campIds = campsRes.rows.map((c) => c.campaign_id);
    if (campIds.length === 0) return res.json({ items: [] });

    // Aggregate metrics
    const mRes = await pool.query(
      `SELECT campaign_id, spend, revenue, profit, conversions, date
         FROM public.daily_metrics
        WHERE user_id = $1 AND date >= $2 AND campaign_id = ANY($3::text[])`,
      [userId, since, campIds],
    );
    const agg = new Map();
    for (const m of mRes.rows) {
      const k = String(m.campaign_id);
      const a = agg.get(k) || { spend: 0, revenue: 0, profit: 0, conv: 0, days: new Set(), daily: [] };
      a.spend += Number(m.spend) || 0;
      a.revenue += Number(m.revenue) || 0;
      a.profit += Number(m.profit) || 0;
      a.conv += Number(m.conversions) || 0;
      a.days.add(String(m.date));
      const dailyRoi = (Number(m.spend) || 0) > 0 ? ((Number(m.profit) || 0) / Number(m.spend)) * 100 : 0;
      a.daily.push(dailyRoi);
      agg.set(k, a);
    }

    // Top countries per campaign
    const cRes = await pool.query(
      `SELECT campaign_id, country_code, country_name, cost
         FROM public.campaign_country_metrics
        WHERE user_id = $1 AND date >= $2 AND campaign_id = ANY($3::text[])`,
      [userId, since, campIds],
    );
    const byCampCountry = new Map();
    for (const c of cRes.rows) {
      const k = String(c.campaign_id);
      const arr = byCampCountry.get(k) || [];
      const existing = arr.find((x) => x.code === c.country_code);
      if (existing) existing.cost += Number(c.cost) || 0;
      else arr.push({ code: String(c.country_code), name: String(c.country_name || c.country_code), cost: Number(c.cost) || 0 });
      byCampCountry.set(k, arr);
    }

    // Migrated set
    const migRes = await pool.query(
      `SELECT source_campaign_id, status FROM public.campaign_migrations
        WHERE user_id = $1 AND source_campaign_id = ANY($2::text[])`,
      [userId, campIds],
    );
    const migratedSet = new Set(migRes.rows.filter((m) => m.status === 'success').map((m) => String(m.source_campaign_id)));

    const items = campsRes.rows.map((c) => {
      const a = agg.get(String(c.campaign_id));
      const spend = a?.spend || 0;
      const revenue = a?.revenue || 0;
      const profit = a?.profit || 0;
      const roi = spend > 0 ? (profit / spend) * 100 : 0;
      const daily = a?.daily || [];
      const mean = daily.length ? daily.reduce((s, v) => s + v, 0) / daily.length : 0;
      const variance = daily.length ? daily.reduce((s, v) => s + Math.pow(v - mean, 2), 0) / daily.length : 0;
      const std = Math.sqrt(variance);
      const stability = Math.max(0, 100 - std);
      const top = (byCampCountry.get(String(c.campaign_id)) || [])
        .sort((x, y) => y.cost - x.cost).slice(0, 3);
      return {
        campaign_id: c.campaign_id, name: c.name, channel_type: c.channel_type,
        google_account_id: c.google_account_id, google_ads_status: c.status,
        spend, revenue, profit, roi_pct: roi,
        conversions: a?.conv || 0,
        days_active: a?.days.size || 0,
        stability_score: stability,
        top_countries: top,
        already_migrated: migratedSet.has(String(c.campaign_id)),
      };
    });

    res.json({ items, days });
  } catch (e) {
    console.error('[migration-list-eligible]', e);
    res.status(500).json({ error: String(e?.message || e) });
  }
}

module.exports = handler;
