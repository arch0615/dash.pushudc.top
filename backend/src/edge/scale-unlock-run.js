// scale-unlock-run: "Destravar Escala" — scores active Google Ads campaigns
// stuck on low delivery despite healthy ROI/CTR/conversions, and progressively
// reduces budget / relaxes CPA / scales up. State in scale_unlock_state, every
// action logged to scale_unlock_logs. Locks out other engines via
// scale_unlock_locked_until during observation windows.
//
// Bucket A function: reads daily_metrics + scale_unlock_config from Postgres.
// In dry_run mode no external API call is made. In live mode it self-calls
// /functions/v1/google-ads-mutate which is in Bucket B and currently 501s —
// so live mode is effectively disabled until Bucket B lands.

const { pool } = require('../db');
const { signAccessToken } = require('../auth');

const SELF_BASE = process.env.SELF_BASE || 'http://127.0.0.1:4001';

async function callMutate(token, payload) {
  const r = await fetch(`${SELF_BASE}/functions/v1/google-ads-mutate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(payload),
  });
  const text = await r.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = { _raw: text }; }
  if (!r.ok || parsed?.error) {
    throw new Error(`mutate ${r.status}: ${parsed?.error || text.slice(0, 200)}`);
  }
  return parsed;
}

function round2(n) { return Math.round(n * 100) / 100; }

function computeScore({ roi, deliveryRate, ctr, conversions, spend, cfg }) {
  let s = 0;
  if (roi >= cfg.min_roi_pct) s += Math.min(30, 30 * ((roi - cfg.min_roi_pct) / 30 + 1));
  if (deliveryRate < cfg.max_delivery_rate) s += 30 * (1 - deliveryRate / cfg.max_delivery_rate);
  if (ctr >= cfg.min_ctr_pct) s += 15;
  if (conversions >= cfg.min_conversions) s += 15;
  if (spend >= cfg.min_spend_brl) s += 10;
  return Math.round(Math.max(0, Math.min(100, s)));
}

function computeConfidence({ roi, deliveryRate, ctr, days }) {
  let c = 0;
  if (days >= 5) c += 30; else c += 6 * days;
  if (roi > 0) c += 25;
  if (ctr >= 1) c += 20;
  if (deliveryRate > 0.1) c += 25;
  return Math.round(Math.max(0, Math.min(100, c)));
}

function decideAction({ agg, state, cfg, dailyBudget, deliveryRate, roi, ctr, targetCpa }) {
  const startedAt = state?.started_at ? new Date(state.started_at).getTime() : Date.now();
  const elapsedDays = (Date.now() - startedAt) / 86_400_000;

  if (state && elapsedDays >= cfg.fail_after_days && roi < cfg.fail_max_roi) {
    return {
      action: 'mark_failed',
      reason: `Sem destravar em ${elapsedDays.toFixed(1)}d (ROI ${roi.toFixed(1)}%)`,
      nextStatus: 'unlock_failed',
    };
  }

  if (deliveryRate >= cfg.scale_min_delivery && roi >= cfg.scale_min_roi_pct) {
    return {
      action: 'increase_budget',
      reason: `Escala: delivery ${(deliveryRate * 100).toFixed(0)}% + ROI ${roi.toFixed(1)}%`,
      nextStatus: 'scaling',
      newBudget: round2(dailyBudget * (1 + cfg.scale_pct / 100)),
    };
  }

  const isCandidate =
    deliveryRate < cfg.max_delivery_rate &&
    roi >= cfg.min_roi_pct &&
    ctr >= cfg.min_ctr_pct &&
    agg.conversions >= cfg.min_conversions &&
    agg.spend >= cfg.min_spend_brl;
  if (!isCandidate) {
    return { action: 'noop', reason: 'Não atende critérios de travamento', nextStatus: state?.status || 'idle' };
  }

  const lastAction = state?.last_action;
  if (lastAction === 'reduce_budget' && targetCpa && targetCpa > 0) {
    return {
      action: 'relax_cpa',
      reason: `Após reduzir budget, delivery ${(deliveryRate * 100).toFixed(0)}% — relaxa CPA +${cfg.relax_cpa_pct}%`,
      nextStatus: 'cpa_relaxed',
      newCpa: round2(targetCpa * (1 + cfg.relax_cpa_pct / 100)),
    };
  }

  const newBudget = Math.max(10, round2(dailyBudget * (cfg.reduce_budget_pct / 100)));
  if (Math.abs(newBudget - dailyBudget) < 1) {
    return { action: 'noop', reason: 'Mudança de budget muito pequena', nextStatus: state?.status || 'idle' };
  }
  return {
    action: 'reduce_budget',
    reason: `Travada: delivery ${(deliveryRate * 100).toFixed(0)}% / ROI ${roi.toFixed(1)}% — reduz budget para ${cfg.reduce_budget_pct}% do atual`,
    nextStatus: 'budget_reduced',
    newBudget,
  };
}

async function applyAction(token, campaignId, decision) {
  if (['mark_failed', 'mark_succeeded', 'noop'].includes(decision.action)) return;
  if (decision.action === 'reduce_budget' || decision.action === 'increase_budget') {
    await callMutate(token, {
      action: 'set_budget_absolute', campaign_id: campaignId, budget_brl: decision.newBudget,
    });
  } else if (decision.action === 'relax_cpa') {
    await callMutate(token, {
      action: 'set_target_cpa', campaign_id: campaignId, target_cpa_brl: decision.newCpa,
    });
  }
}

async function loadOrCreateConfig(userId) {
  let r = await pool.query(`SELECT * FROM public.scale_unlock_config WHERE user_id = $1`, [userId]);
  if (r.rowCount > 0) return r.rows[0];
  r = await pool.query(
    `INSERT INTO public.scale_unlock_config (user_id) VALUES ($1) RETURNING *`, [userId],
  );
  return r.rows[0];
}

async function upsertState(state) {
  const cols = Object.keys(state);
  const params = cols.map((k) => state[k]);
  const phs = cols.map((_, i) => `$${i + 1}`);
  const updates = cols
    .filter((c) => c !== 'user_id' && c !== 'campaign_id')
    .map((c) => `${c} = EXCLUDED.${c}`)
    .join(', ');
  await pool.query(
    `INSERT INTO public.scale_unlock_state (${cols.join(',')})
     VALUES (${phs.join(',')})
     ON CONFLICT (user_id, campaign_id) DO UPDATE SET ${updates}`,
    params,
  );
}

async function runForUser(userId, cfg, dryRun, token, siteIds) {
  const lookback = Math.max(2, Math.min(14, cfg.lookback_days));
  const sinceISO = new Date(Date.now() - lookback * 86_400_000).toISOString().slice(0, 10);

  let allowedAccountIds = null;
  if (Array.isArray(siteIds) && siteIds.length > 0) {
    const linksRes = await pool.query(
      `SELECT google_account_id FROM public.account_site_links
        WHERE user_id = $1 AND site_id = ANY($2::uuid[])`,
      [userId, siteIds],
    );
    allowedAccountIds = [...new Set(linksRes.rows.map((l) => l.google_account_id))];
    if (allowedAccountIds.length === 0) {
      return { campaigns_evaluated: 0, actions: 0, sites: siteIds.length, accounts: 0 };
    }
  }

  const campConds = ['user_id = $1', `status IN ('enabled','active')`, 'budget_micros IS NOT NULL'];
  const campParams = [userId];
  if (allowedAccountIds) {
    campParams.push(allowedAccountIds);
    campConds.push(`google_account_id = ANY($${campParams.length}::uuid[])`);
  }
  const campRes = await pool.query(
    `SELECT campaign_id, name, status, google_account_id, budget_micros, target_cpa_micros
       FROM public.campaigns WHERE ${campConds.join(' AND ')}`,
    campParams,
  );
  if (campRes.rowCount === 0) return { campaigns_evaluated: 0, actions: 0 };

  const campaignIds = campRes.rows.map((c) => String(c.campaign_id));
  const metricsRes = await pool.query(
    `SELECT campaign_id, google_account_id, date, spend, clicks, impressions, conversions, revenue, profit
       FROM public.daily_metrics
      WHERE user_id = $1 AND campaign_id = ANY($2::text[]) AND date >= $3`,
    [userId, campaignIds, sinceISO],
  );

  const aggMap = new Map();
  const dayMap = new Map();
  for (const m of metricsRes.rows) {
    const cid = String(m.campaign_id);
    let a = aggMap.get(cid);
    if (!a) {
      a = { campaign_id: cid, google_account_id: m.google_account_id ?? null,
        spend: 0, revenue: 0, profit: 0, clicks: 0, impressions: 0, conversions: 0, days: 0 };
      aggMap.set(cid, a);
    }
    a.spend += Number(m.spend) || 0;
    a.revenue += Number(m.revenue) || 0;
    a.profit += Number(m.profit) || 0;
    a.clicks += Number(m.clicks) || 0;
    a.impressions += Number(m.impressions) || 0;
    a.conversions += Number(m.conversions) || 0;
    if (!dayMap.has(cid)) dayMap.set(cid, new Set());
    dayMap.get(cid).add(String(m.date));
  }
  for (const [cid, a] of aggMap.entries()) a.days = dayMap.get(cid)?.size || 0;

  const stateRes = await pool.query(`SELECT * FROM public.scale_unlock_state WHERE user_id = $1`, [userId]);
  const stateByCamp = new Map(stateRes.rows.map((s) => [String(s.campaign_id), s]));

  const linksRes = await pool.query(
    `SELECT google_account_id, site_id FROM public.account_site_links WHERE user_id = $1`,
    [userId],
  );
  const siteByAccount = new Map();
  for (const l of linksRes.rows) {
    const k = String(l.google_account_id);
    if (!siteByAccount.has(k)) siteByAccount.set(k, String(l.site_id));
  }

  let evaluated = 0;
  let actions = 0;
  const nowMs = Date.now();

  for (const camp of campRes.rows) {
    evaluated++;
    const cid = String(camp.campaign_id);
    const accountId = camp.google_account_id || null;
    const siteId = accountId ? (siteByAccount.get(accountId) || null) : null;
    const agg = aggMap.get(cid);
    const state = stateByCamp.get(cid);

    if (!agg || agg.days < 2 || agg.spend <= 0) continue;
    if (state?.observe_until && new Date(state.observe_until).getTime() > nowMs) continue;
    if (state?.cooldown_until && new Date(state.cooldown_until).getTime() > nowMs) continue;
    if (state?.status === 'unlock_failed') continue;

    const dailyBudget = Number(camp.budget_micros) / 1_000_000;
    const targetCpa = camp.target_cpa_micros ? Number(camp.target_cpa_micros) / 1_000_000 : null;
    const expectedSpend = dailyBudget * agg.days;
    const deliveryRate = expectedSpend > 0 ? agg.spend / expectedSpend : 0;
    const roi = agg.spend > 0 ? (agg.profit / agg.spend) * 100 : 0;
    const ctr = agg.impressions > 0 ? (agg.clicks / agg.impressions) * 100 : 0;

    const score = computeScore({ roi, deliveryRate, ctr, conversions: agg.conversions, spend: agg.spend, cfg });
    const confidence = computeConfidence({ roi, deliveryRate, ctr, days: agg.days });
    const decision = decideAction({ agg, state, cfg, dailyBudget, deliveryRate, roi, ctr, targetCpa });

    const baseState = {
      user_id: userId, campaign_id: cid, campaign_name: camp.name || null,
      google_account_id: accountId, site_id: siteId,
      unlock_score: score, unlock_confidence: confidence,
      last_roi_pct: roi, last_delivery_rate: deliveryRate, last_ctr_pct: ctr,
      current_budget: dailyBudget, current_cpa: targetCpa,
      base_budget: state?.base_budget ?? dailyBudget,
      base_cpa: state?.base_cpa ?? targetCpa,
      updated_at: new Date().toISOString(),
    };

    if (!decision || decision.action === 'noop') {
      if (!state) {
        baseState.status = score >= 60 ? 'candidate' : 'idle';
        baseState.started_at = new Date().toISOString();
      }
      await upsertState(baseState);
      continue;
    }

    let executedOk = false;
    let errorMsg = null;
    if (!dryRun) {
      try { await applyAction(token, cid, decision); executedOk = true; }
      catch (e) { errorMsg = e.message; }
    } else { executedOk = true; }

    await pool.query(
      `INSERT INTO public.scale_unlock_logs
         (user_id, campaign_id, campaign_name, google_account_id, site_id, action, reason,
          status, error, old_budget, new_budget, old_cpa, new_cpa, roi_before,
          delivery_before, unlock_score, unlock_confidence, payload)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
      [
        userId, cid, camp.name, accountId, siteId, decision.action, decision.reason,
        dryRun ? 'dry_run' : (executedOk ? 'executed' : 'failed'), errorMsg,
        dailyBudget, decision.newBudget ?? null, targetCpa, decision.newCpa ?? null,
        roi, deliveryRate, score, confidence, JSON.stringify({ decision, agg }),
      ],
    );

    if (executedOk) actions++;

    const observeUntil = new Date(nowMs + cfg.observation_hours * 3_600_000).toISOString();
    const cooldownUntil = new Date(nowMs + cfg.cooldown_hours * 3_600_000).toISOString();
    Object.assign(baseState, {
      status: decision.nextStatus,
      last_action: decision.action,
      last_action_at: new Date().toISOString(),
      observe_until: observeUntil,
      cooldown_until: cooldownUntil,
      attempts: (state?.attempts || 0) + 1,
      current_budget: decision.newBudget ?? dailyBudget,
      current_cpa: decision.newCpa ?? targetCpa,
      started_at: state?.started_at || new Date().toISOString(),
    });
    if (decision.nextStatus === 'unlock_failed') {
      baseState.failed_at = new Date().toISOString();
      baseState.failed_reason = decision.reason;
    }
    if (decision.nextStatus === 'unlock_succeeded') baseState.succeeded_at = new Date().toISOString();
    await upsertState(baseState);

    await pool.query(
      `UPDATE public.campaign_automation SET scale_unlock_locked_until = $1
        WHERE user_id = $2 AND campaign_id = $3`,
      [observeUntil, userId, cid],
    );
    await pool.query(
      `UPDATE public.campaign_funnel SET scale_unlock_locked_until = $1
        WHERE user_id = $2 AND campaign_id = $3`,
      [observeUntil, userId, cid],
    );
  }

  return { campaigns_evaluated: evaluated, actions };
}

async function handler(req, res, next) {
  try {
    const body = req.body || {};
    const dryRunOverride = typeof body.dry_run === 'boolean' ? body.dry_run : undefined;
    const siteIds = Array.isArray(body.site_ids) ? body.site_ids.map(String) : null;
    const userId = req.auth.sub;

    const cfg = await loadOrCreateConfig(userId);
    if (!cfg.enabled) return res.json({ ok: true, skipped: 'engine_disabled' });
    const dryRun = dryRunOverride ?? cfg.dry_run;

    const userRow = await pool.query(`SELECT id, email FROM auth.users WHERE id = $1`, [userId]);
    const token = signAccessToken(userRow.rows[0]);

    const result = await runForUser(userId, cfg, dryRun, token, siteIds);
    await pool.query(`UPDATE public.scale_unlock_config SET last_run_at = now() WHERE user_id = $1`, [userId]);
    res.json({ ok: true, dry_run: dryRun, ...result });
  } catch (e) { next(e); }
}

module.exports = handler;
