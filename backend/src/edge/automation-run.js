// automation-run: rules engine. For each (site, google_account) enabled in
// site_automation_config: loads rules_config, aggregates daily_metrics over
// a window, classifies each campaign as testing/learning/standby/scaling/
// bad/paused, decides action (none|pause|scale|cpa_up|cpa_down) honouring
// cooldowns + trust period + circuit breaker, applies via google-ads-mutate.
//
// Bucket A: live actions hit google-ads-mutate which is Bucket B (501 until
// then). Dry-run produces decisions + logs against Postgres only.

const { pool } = require('../db');
const { signAccessToken } = require('../auth');

const SELF_BASE = process.env.SELF_BASE || 'http://127.0.0.1:4001';

const NET_FACTOR = 0.935;
const DEFAULT_STOPLOSS_ROI = -20;
const DEFAULT_ANALYSIS_DAYS = 15;
const MAX_ANALYSIS_WINDOW = 30;
const TRUST_PERIOD_DAYS = 14;
const AUTO_PAUSE_REVIEW_HOURS = 48;
const AUTO_PAUSE_MAX_RESUMES = 1;
const DEFAULT_MAX_PAUSES_PER_RUN = 3;
const HIGH_DELIVERY = 0.8;
const SCALING_FLOOR = 15;
const SCALING_GRACE_DAYS = 3;
const SECOND_CHANCE_DAYS = 3;

function isoDate(d) { return d.toISOString().slice(0, 10); }
function round2(n) { return Math.round((Number(n) || 0) * 100) / 100; }
function normalizeStopLossRoi(v) {
  const raw = Number(v);
  if (!Number.isFinite(raw) || raw >= 0) return DEFAULT_STOPLOSS_ROI;
  return raw;
}
function resolveAnalysisDays(cfg) {
  const v = Number(cfg?.auto_analysis_days);
  if (!Number.isFinite(v) || v <= 0) return DEFAULT_ANALYSIS_DAYS;
  return Math.max(2, Math.min(MAX_ANALYSIS_WINDOW, Math.round(v)));
}
function evaluateTrustPeriod(enabledAt) {
  if (!enabledAt) return { inPeriod: true, enabledAt: null, daysRemaining: TRUST_PERIOD_DAYS, reason: 'trust_period' };
  const enabledMs = new Date(enabledAt).getTime();
  if (!Number.isFinite(enabledMs)) return { inPeriod: true, enabledAt, daysRemaining: TRUST_PERIOD_DAYS, reason: 'trust_period' };
  const ageDays = (Date.now() - enabledMs) / 86_400_000;
  const inPeriod = ageDays < TRUST_PERIOD_DAYS;
  return {
    inPeriod, enabledAt,
    daysRemaining: inPeriod ? Math.max(0, Math.ceil(TRUST_PERIOD_DAYS - ageDays)) : 0,
    reason: inPeriod ? 'trust_period' : null,
  };
}
function makeRunBreaker(maxPauses) {
  return { pausesApplied: 0, maxPauses: Math.max(1, Math.floor(maxPauses)), tripped: false, trippedAt: null };
}
function resolveMaxPauses(cfg) {
  const v = Number(cfg?.auto_max_pauses_per_run);
  if (!Number.isFinite(v) || v <= 0) return DEFAULT_MAX_PAUSES_PER_RUN;
  return Math.max(1, Math.min(50, Math.round(v)));
}

// Classify decision tree — 8 branches.
function classify(agg, cfg, prev, dailyBudget) {
  const prevLifecycle = prev?.lifecycle_status || 'testing';
  const windowDays = resolveAnalysisDays(cfg);
  const sortedAll = [...agg.daily].sort((a, b) => a.date.localeCompare(b.date));
  const sliced = sortedAll.slice(-windowDays);
  const todayIso = new Date().toISOString().slice(0, 10);
  const todayDaily = sortedAll.find((d) => d.date === todayIso) || null;
  const days = new Set(sliced.map((d) => d.date)).size;
  const cost = sliced.reduce((s, d) => s + (Number(d.spend) || 0), 0);
  const grossRevBrl = sliced.reduce((s, d) => s + ((Number(d.spend) || 0) + (Number(d.profit) || 0)), 0);
  const netRev = grossRevBrl * NET_FACTOR;
  const roi = cost > 0 ? ((netRev - cost) / cost) * 100 : 0;
  const todayCost = todayDaily ? Number(todayDaily.spend) || 0 : 0;
  const todayGrossRev = todayDaily ? (Number(todayDaily.spend) || 0) + (Number(todayDaily.profit) || 0) : 0;
  const todayRoi = todayCost > 0 ? ((todayGrossRev * NET_FACTOR - todayCost) / todayCost) * 100 : null;

  const stopLossRoi = normalizeStopLossRoi(cfg.auto_stoploss_min_roi);
  const stopLossDays = Math.max(1, Number(cfg.auto_stoploss_days) || 7);
  const stopLossMinCost = Math.max(0, Number(cfg.auto_stoploss_min_cost) || 0);

  const mid = Math.floor(sliced.length / 2);
  const avg = (arr) => arr.length ? arr.reduce((s, x) => s + x.roi, 0) / arr.length : 0;
  const diff = avg(sliced.slice(mid)) - avg(sliced.slice(0, mid));
  const trend = Math.abs(diff) < 5 ? 'flat' : diff > 0 ? 'up' : 'down';

  const avgDailySpend = days > 0 ? cost / days : 0;
  const delivery = dailyBudget > 0 ? avgDailySpend / dailyBudget : null;
  const deliveryPct = delivery == null ? '?' : `${Math.round(delivery * 100)}%`;
  const isSaturated = delivery != null && delivery >= HIGH_DELIVERY;
  const noBudgetData = delivery == null;

  if (days < Math.min(2, windowDays) || cost < stopLossMinCost) {
    return {
      lifecycle: prevLifecycle, action: 'none',
      reason: `Dados insuficientes (lifecycle=${prevLifecycle}, janela=${windowDays}d, dias=${days}, custo acumulado=${round2(cost)} < min ${stopLossMinCost}) — mantendo status anterior`,
      roi, trend, delivery, avgDailySpend, window_days: windowDays, roi_today: todayRoi,
    };
  }

  const inCooldown = prev?.cooldown_until && new Date(prev.cooldown_until) > new Date();
  const cpaUpPct = Number(cfg.auto_cpa_up_pct) || 10;
  const cpaDownPct = Number(cfg.auto_cpa_down_pct) || 10;
  const lastCpa = prev?.last_cpa_action_date ? new Date(prev.last_cpa_action_date) : null;
  const daysSinceCpa = lastCpa ? Math.floor((Date.now() - lastCpa.getTime()) / 86_400_000) : 999;
  const cpaCooldownOk = daysSinceCpa >= Number(cfg.auto_cpa_review_days || 3);

  const todayProtect = todayRoi != null && todayRoi > 0;
  const prevSecondChance = prev?.second_chance_started_at ? new Date(prev.second_chance_started_at) : null;
  const daysInSecondChance = prevSecondChance ? Math.floor((Date.now() - prevSecondChance.getTime()) / 86_400_000) : 0;

  if (roi <= stopLossRoi && days >= stopLossDays && trend !== 'up') {
    if (prevSecondChance) {
      if (daysInSecondChance < SECOND_CHANCE_DAYS) {
        return {
          lifecycle: 'learning', action: 'none',
          reason: `Segunda chance (${daysInSecondChance + 1}/${SECOND_CHANCE_DAYS}d): ROI ${round2(roi)}% · hoje ${todayRoi == null ? '?' : round2(todayRoi) + '%'} · observando antes de pausar`,
          roi, trend, delivery, avgDailySpend, roi_today: todayRoi,
          second_chance_started_at: prevSecondChance.toISOString(),
        };
      }
      const last3 = sliced.slice(-3);
      const cost3 = last3.reduce((s, d) => s + (Number(d.spend) || 0), 0);
      const gross3 = last3.reduce((s, d) => s + ((Number(d.spend) || 0) + (Number(d.profit) || 0)), 0);
      const roi3 = cost3 > 0 ? ((gross3 * NET_FACTOR - cost3) / cost3) * 100 : 0;
      if (roi3 >= 0 || todayProtect) {
        return {
          lifecycle: 'learning', action: 'none',
          reason: `Segunda chance bem-sucedida: ROI3d=${round2(roi3)}% · hoje ${todayRoi == null ? '?' : round2(todayRoi) + '%'} → mantendo (sai do stop-loss)`,
          roi, trend, delivery, avgDailySpend, roi_today: todayRoi, second_chance_started_at: null,
        };
      }
      return {
        lifecycle: 'bad', action: 'pause',
        reason: `Segunda chance falhou (${daysInSecondChance}d): ROI3d=${round2(roi3)}% · ROI=${round2(roi)}% · hoje ${todayRoi == null ? '?' : round2(todayRoi) + '%'} → pausar`,
        roi, trend, delivery, avgDailySpend, roi_today: todayRoi, second_chance_started_at: null, days_evaluated: days,
      };
    }
    if (todayProtect) {
      return {
        lifecycle: 'learning', action: 'none',
        reason: `Segunda chance iniciada: ROI ${round2(roi)}% negativo, mas hoje +${round2(todayRoi)}% → observando 3d`,
        roi, trend, delivery, avgDailySpend, roi_today: todayRoi,
        second_chance_started_at: new Date().toISOString(),
      };
    }
    return {
      lifecycle: 'bad', action: 'pause',
      reason: `ROI ${round2(roi)}% (${days}d) <= ${stopLossRoi}% · hoje ${todayRoi == null ? '?' : round2(todayRoi) + '%'} · trend ${trend} · delivery ${deliveryPct} → pausar`,
      roi, trend, delivery, avgDailySpend, roi_today: todayRoi, days_evaluated: days,
    };
  }

  const prevSubDays = Number(prev?.sub_threshold_days || 0);
  if (prevLifecycle === 'scaling' && roi < Number(cfg.auto_scale_min_roi)) {
    if (roi >= SCALING_FLOOR) {
      return { lifecycle: 'scaling', action: 'none', reason: `ROI ${round2(roi)}% (≥${SCALING_FLOOR}%) — mantendo Escalando (oscilação dentro da janela)`, roi, trend, delivery, avgDailySpend, roi_today: todayRoi, sub_threshold_days: 0 };
    }
    const next = prevSubDays + 1;
    if (next < SCALING_GRACE_DAYS) {
      return { lifecycle: 'scaling', action: 'none', reason: `ROI ${round2(roi)}% <${SCALING_FLOOR}% (${next}/${SCALING_GRACE_DAYS}d) — observando antes de rebaixar`, roi, trend, delivery, avgDailySpend, roi_today: todayRoi, sub_threshold_days: next };
    }
  }

  if (roi >= Number(cfg.auto_scale_min_roi)) {
    if (inCooldown) return { lifecycle: 'scaling', action: 'none', reason: `ROI ${round2(roi)}% (delivery ${deliveryPct}) em cooldown até ${prev.cooldown_until}`, roi, trend, delivery, avgDailySpend };
    if (noBudgetData) return { lifecycle: 'scaling', action: 'none', reason: `ROI ${round2(roi)}% mas orçamento não sincronizado — sem ação`, roi, trend, delivery, avgDailySpend };
    if (isSaturated) return { lifecycle: 'scaling', action: 'scale', reason: `ROI ${round2(roi)}% e delivery ${deliveryPct} → +${cfg.auto_scale_budget_pct}% no orçamento`, roi, trend, delivery, avgDailySpend, delivery_driven: true };
    if (!cpaCooldownOk) return { lifecycle: 'scaling', action: 'none', reason: `ROI ${round2(roi)}% mas delivery ${deliveryPct} <80% — aguardando review CPA (${daysSinceCpa}/${cfg.auto_cpa_review_days}d)`, roi, trend, delivery, avgDailySpend };
    return { lifecycle: 'scaling', action: 'cpa_up', reason: `ROI ${round2(roi)}% mas delivery ${deliveryPct} <80% → +${cpaUpPct}% no CPA`, roi, trend, delivery, avgDailySpend, delivery_driven: true };
  }

  if (roi >= 10 && roi < Number(cfg.auto_scale_min_roi)) {
    if (noBudgetData) return { lifecycle: 'learning', action: 'none', reason: `ROI ${round2(roi)}% — orçamento não sincronizado, observando`, roi, trend, delivery, avgDailySpend };
    if (isSaturated) {
      if (inCooldown) return { lifecycle: 'learning', action: 'none', reason: `ROI ${round2(roi)}% delivery ${deliveryPct} em cooldown`, roi, trend, delivery, avgDailySpend };
      const lightPct = Math.max(5, Math.round((Number(cfg.auto_scale_budget_pct) || 20) / 2));
      return { lifecycle: 'learning', action: 'scale', reason: `ROI ${round2(roi)}% delivery ${deliveryPct} → leve scale +${lightPct}%`, roi, trend, delivery, avgDailySpend, delivery_driven: true, _lightScalePct: lightPct };
    }
    return { lifecycle: 'learning', action: 'none', reason: `ROI ${round2(roi)}% delivery ${deliveryPct} <80% — observando (ROI insuficiente)`, roi, trend, delivery, avgDailySpend };
  }

  if (roi > 0 && roi < 10) {
    const enteredAt = prev?.entered_standby_at ? new Date(prev.entered_standby_at) : null;
    const daysIn = enteredAt ? Math.floor((Date.now() - enteredAt.getTime()) / 86_400_000) : 0;
    if (noBudgetData) return { lifecycle: 'standby', action: 'none', reason: `ROI ${round2(roi)}% (standby ${daysIn}d) — orçamento não sincronizado`, roi, trend, delivery, avgDailySpend };
    if (isSaturated) {
      if (!cpaCooldownOk) return { lifecycle: 'standby', action: 'none', reason: `ROI ${round2(roi)}% delivery ${deliveryPct} — aguardando review CPA`, roi, trend, delivery, avgDailySpend };
      return { lifecycle: 'standby', action: 'cpa_down', reason: `ROI ${round2(roi)}% delivery ${deliveryPct} → -${cpaDownPct}% CPA (melhorar qualidade)`, roi, trend, delivery, avgDailySpend, delivery_driven: true };
    }
    return { lifecycle: 'standby', action: 'none', reason: `ROI ${round2(roi)}% delivery ${deliveryPct} (standby ${daysIn}d) — observando`, roi, trend, delivery, avgDailySpend };
  }

  if (roi >= -10 && roi <= 0) {
    if (noBudgetData) return { lifecycle: 'learning', action: 'none', reason: `ROI ${round2(roi)}% — orçamento não sincronizado, observando`, roi, trend, delivery, avgDailySpend };
    if (isSaturated) {
      if (!cpaCooldownOk) return { lifecycle: 'learning', action: 'none', reason: `ROI ${round2(roi)}% delivery ${deliveryPct} — aguardando review CPA`, roi, trend, delivery, avgDailySpend };
      return { lifecycle: 'learning', action: 'cpa_down', reason: `ROI ${round2(roi)}% delivery ${deliveryPct} → -${cpaDownPct}% CPA (cortar prejuízo)`, roi, trend, delivery, avgDailySpend, delivery_driven: true };
    }
    return { lifecycle: 'learning', action: 'none', reason: `ROI ${round2(roi)}% delivery ${deliveryPct} — observando`, roi, trend, delivery, avgDailySpend };
  }

  return { lifecycle: 'learning', action: 'none', reason: `ROI ${round2(roi)}% delivery ${deliveryPct} — observando`, roi, trend, delivery, avgDailySpend };
}

async function callMutate(token, payload) {
  const r = await fetch(`${SELF_BASE}/functions/v1/google-ads-mutate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(payload),
  });
  const text = await r.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = { _raw: text }; }
  if (!r.ok || parsed?.error) throw new Error(`mutate ${r.status}: ${parsed?.error || text.slice(0, 200)}`);
  return parsed;
}

async function applyMutation(token, campaignId, decision, cfg, breaker) {
  if (decision.action === 'pause') {
    if (breaker.tripped || breaker.pausesApplied >= breaker.maxPauses) {
      breaker.tripped = true;
      breaker.trippedAt = breaker.trippedAt || new Date().toISOString();
      const err = new Error(`circuit_breaker_tripped: pauses=${breaker.pausesApplied} max=${breaker.maxPauses}`);
      err.name = 'CircuitBreakerTrippedError';
      throw err;
    }
  }
  const body = { campaign_id: campaignId };
  if (decision.action === 'pause') { body.action = 'set_status'; body.status = 'PAUSED'; }
  else if (decision.action === 'resume') { body.action = 'set_status'; body.status = 'ENABLED'; }
  else if (decision.action === 'scale') { body.action = 'adjust_budget'; body.delta_pct = Number(decision._lightScalePct) || Number(cfg.auto_scale_budget_pct) || 20; }
  else if (decision.action === 'cpa_up') { body.action = 'adjust_cpa'; body.delta_pct = Number(decision._lightCpaPct) || Number(cfg.auto_cpa_up_pct) || 10; }
  else if (decision.action === 'cpa_down') { body.action = 'adjust_cpa'; body.delta_pct = -(Number(cfg.auto_cpa_down_pct) || 10); }
  else return;
  await callMutate(token, body);
  if (decision.action === 'pause') breaker.pausesApplied++;
}

async function processPendingReviews(userId, siteId, accountId, dryRun, token) {
  const r = await pool.query(
    `SELECT id, campaign_id, auto_paused_at, auto_paused_reason, auto_pause_snapshot, auto_pause_resume_count
       FROM public.campaign_automation
      WHERE user_id = $1 AND site_id = $2 AND google_account_id = $3
        AND auto_pause_state = 'pending_review' AND auto_pause_review_at <= now()`,
    [userId, siteId, accountId],
  );
  let resumed = 0, exhausted = 0, failed = 0;
  for (const row of r.rows) {
    const resumeCount = Number(row.auto_pause_resume_count || 0);
    if (resumeCount >= AUTO_PAUSE_MAX_RESUMES) {
      await pool.query(`UPDATE public.campaign_automation SET auto_pause_state = 'exhausted_auto' WHERE id = $1`, [row.id]);
      await logEvent(userId, siteId, accountId, row.campaign_id, 'auto_pause_exhausted',
        `Campanha já foi auto-retomada ${resumeCount}x. Limite atingido — necessária intervenção humana.`,
        'skipped', { resume_count: resumeCount, paused_at: row.auto_paused_at, paused_reason: row.auto_paused_reason });
      exhausted++;
      continue;
    }
    if (dryRun) {
      await logEvent(userId, siteId, accountId, row.campaign_id, 'auto_resume',
        `Após ${AUTO_PAUSE_REVIEW_HOURS}h de pausa, retomaria a campanha pra nova avaliação.`,
        'dry_run', { paused_at: row.auto_paused_at, paused_reason: row.auto_paused_reason, snapshot: row.auto_pause_snapshot });
      continue;
    }
    try {
      await callMutate(token, { action: 'set_status', status: 'ENABLED', campaign_id: row.campaign_id });
      await pool.query(
        `UPDATE public.campaign_automation SET auto_pause_state = 'auto_resumed', auto_pause_resumed_at = now(),
                auto_pause_resume_count = $2 WHERE id = $1`,
        [row.id, resumeCount + 1],
      );
      await logEvent(userId, siteId, accountId, row.campaign_id, 'auto_resume',
        `Após ${AUTO_PAUSE_REVIEW_HOURS}h, campanha retomada automaticamente.`,
        'executed', { paused_at: row.auto_paused_at, paused_reason: row.auto_paused_reason, resume_count: resumeCount + 1 });
      resumed++;
    } catch (e) {
      await logEvent(userId, siteId, accountId, row.campaign_id, 'auto_resume',
        `Erro ao auto-retomar: ${e.message}`, 'failed', null, e.message);
      failed++;
    }
  }
  return { resumed, exhausted, failed, total: r.rowCount };
}

async function logEvent(userId, siteId, accountId, campaignId, action, reason, decision, payload, error) {
  await pool.query(
    `INSERT INTO public.automation_logs
       (user_id, site_id, google_account_id, campaign_id, action, reason, decision, payload, error)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [userId, siteId, accountId, campaignId, action, reason, decision || null,
      payload ? JSON.stringify(payload) : null, error || null],
  );
}

async function logSkip(userId, siteId, accountId, agg, meta, code, reason) {
  await logEvent(userId, siteId, accountId, agg.campaign_id, 'skip',
    `[${code}] ${reason}`, 'skipped', { campaign_name: meta?.name || null, code });
}

async function resolveCampaignSiteId(userId, _campaignId, accountId) {
  const r = await pool.query(
    `SELECT DISTINCT site_id FROM public.account_site_links
      WHERE user_id = $1 AND google_account_id = $2`,
    [userId, accountId],
  );
  if (r.rowCount === 1) return r.rows[0].site_id;
  return null;
}

async function upsertState(state) {
  const cols = Object.keys(state);
  const params = cols.map((k) => state[k]);
  const phs = cols.map((_, i) => `$${i + 1}`);
  const updates = cols
    .filter((c) => !['user_id', 'campaign_id', 'site_id', 'google_account_id'].includes(c))
    .map((c) => `${c} = EXCLUDED.${c}`)
    .join(', ');
  await pool.query(
    `INSERT INTO public.campaign_automation (${cols.join(',')}) VALUES (${phs.join(',')})
     ON CONFLICT (user_id, site_id, google_account_id, campaign_id) DO UPDATE SET ${updates}`,
    params,
  );
}

async function runForSiteAccount(cfg, siteCfg, token) {
  const { user_id: userId, site_id: siteId, google_account_id: accountId } = siteCfg;
  const userDryRun = cfg.automation_dry_run !== false;
  const trust = evaluateTrustPeriod(siteCfg.automation_enabled_at);
  const dryRun = userDryRun || trust.inPeriod;
  const dryRunReason = userDryRun ? 'user_config' : (trust.inPeriod ? 'trust_period' : null);
  const breaker = makeRunBreaker(resolveMaxPauses(cfg));

  if (trust.inPeriod) {
    await logEvent(userId, siteId, accountId, null, 'trust_period',
      `Período de observação ativo: faltam ${trust.daysRemaining} dia(s) para operar em modo live.`,
      'dry_run_forced',
      { trust_period_days: TRUST_PERIOD_DAYS, automation_enabled_at: trust.enabledAt,
        days_remaining: trust.daysRemaining, user_dry_run_setting: userDryRun });
  }

  const reviewResult = await processPendingReviews(userId, siteId, accountId, dryRun, token);
  const windowDays = resolveAnalysisDays(cfg);
  const today = new Date();
  const from = new Date(today); from.setUTCDate(today.getUTCDate() - Math.max(0, windowDays - 1));
  const fromIso = isoDate(from);
  const toIso = isoDate(today);

  const linkRes = await pool.query(
    `SELECT id FROM public.account_site_links
      WHERE user_id = $1 AND site_id = $2 AND google_account_id = $3 LIMIT 1`,
    [userId, siteId, accountId],
  );
  if (linkRes.rowCount === 0) {
    return { window: { from: fromIso, to: toIso }, dry_run: dryRun, dry_run_reason: dryRunReason,
      trust_period: { in_period: trust.inPeriod, days_remaining: trust.daysRemaining },
      review: reviewResult, skipped: 'site_account_not_linked' };
  }

  const metricsRes = await pool.query(
    `SELECT campaign_id, google_account_id, date, spend, profit, clicks, conversions, impressions, revenue
       FROM public.daily_metrics
      WHERE user_id = $1 AND google_account_id = $2 AND date >= $3 AND date <= $4
      LIMIT 50000`,
    [userId, accountId, fromIso, toIso],
  );

  const byCamp = new Map();
  for (const r of metricsRes.rows) {
    const cid = String(r.campaign_id);
    let agg = byCamp.get(cid);
    if (!agg) {
      agg = { campaign_id: cid, google_account_id: accountId,
        spend: 0, grossRevBrl: 0, days: new Set(), daily: [], skippedUnsyncedDays: 0 };
      byCamp.set(cid, agg);
    }
    const spend = Number(r.spend) || 0;
    const profit = Number(r.profit) || 0;
    const revenue = Number(r.revenue) || 0;
    if (spend > 0 && revenue <= 0 && Math.abs(profit + spend) < 0.01) {
      agg.skippedUnsyncedDays++;
      continue;
    }
    agg.spend += spend;
    agg.grossRevBrl += spend + profit;
    agg.days.add(String(r.date));
    const netRev = (spend + profit) * NET_FACTOR;
    const roi = spend > 0 ? ((netRev - spend) / spend) * 100 : 0;
    agg.daily.push({ date: String(r.date), spend, profit, roi });
  }

  const stateRes = await pool.query(
    `SELECT * FROM public.campaign_automation
      WHERE user_id = $1 AND google_account_id = $2 AND site_id = $3`,
    [userId, accountId, siteId],
  );
  const stateByCamp = new Map(stateRes.rows.map((s) => [String(s.campaign_id), s]));

  const restartRes = await pool.query(
    `SELECT campaign_id FROM public.campaign_restart_flow WHERE user_id = $1 AND status = 'active'`, [userId],
  );
  const restartLocked = new Set(restartRes.rows.map((r) => String(r.campaign_id)));

  const funnelRes = await pool.query(
    `SELECT campaign_id FROM public.campaign_funnel
      WHERE user_id = $1 AND funnel_status NOT IN ('graduated','failed-learning')`, [userId],
  );
  const funnelLocked = new Set(funnelRes.rows.map((r) => String(r.campaign_id)));

  const campMetaRes = await pool.query(
    `SELECT campaign_id, name, status, google_account_id, budget_micros
       FROM public.campaigns WHERE user_id = $1 AND google_account_id = $2`,
    [userId, accountId],
  );
  const campMeta = new Map(campMetaRes.rows.map((c) => [String(c.campaign_id), c]));

  let decisions = 0, executed = 0, skipped_inactive = 0, skipped_site_mismatch = 0,
    skipped_ambiguous = 0, skipped_restart = 0, skipped_funnel = 0, skipped_scale_unlock = 0,
    skipped_awaiting_approval = 0, failed_circuit_breaker = 0;

  for (const agg of byCamp.values()) {
    const meta = campMeta.get(agg.campaign_id);
    const status = String(meta?.status || '').toLowerCase();
    if (!meta || (status !== 'enabled' && status !== 'active')) { skipped_inactive++; continue; }
    if (restartLocked.has(agg.campaign_id)) { skipped_restart++; continue; }
    if (funnelLocked.has(agg.campaign_id)) { skipped_funnel++; continue; }

    const prevState = stateByCamp.get(agg.campaign_id);
    if (prevState?.scale_unlock_locked_until && new Date(prevState.scale_unlock_locked_until).getTime() > Date.now()) {
      skipped_scale_unlock++;
      continue;
    }

    // Campaign is already queued and waiting for human approval — don't
    // re-classify until the operator approves or rejects the pending pause.
    if (prevState?.auto_pause_state === 'awaiting_approval') {
      skipped_awaiting_approval++;
      continue;
    }

    const resolvedSiteId = await resolveCampaignSiteId(userId, agg.campaign_id, accountId);
    if (!resolvedSiteId) {
      skipped_ambiguous++;
      await logSkip(userId, siteId, accountId, agg, meta, 'site_unresolved',
        'Campanha sem site confirmado; automação bloqueada por segurança.');
      continue;
    }
    if (resolvedSiteId !== siteId) {
      skipped_site_mismatch++;
      await logSkip(userId, siteId, accountId, agg, meta, 'site_mismatch',
        `Campanha pertence ao site ${resolvedSiteId}, não ao site selecionado ${siteId}.`);
      continue;
    }

    const dailyBudget = meta.budget_micros ? Number(meta.budget_micros) / 1_000_000 : 0;
    const decision = classify(agg, cfg, prevState, dailyBudget);
    decisions++;

    let executedOk = false, errorMsg = null, circuitTripped = false, approvalQueued = false;
    if (decision.action !== 'none') {
      if (dryRun) {
        executedOk = true;
      } else if (decision.action === 'pause') {
        // Queue for human approval — do NOT call google-ads-mutate yet.
        // The campaign stays running until the operator clicks "Pausar"
        // in the PauseApprovalModal on the frontend.
        approvalQueued = true;
        executedOk = true;
      } else {
        try { await applyMutation(token, agg.campaign_id, decision, cfg, breaker); executedOk = true; }
        catch (e) {
          if (e.name === 'CircuitBreakerTrippedError') { circuitTripped = true; failed_circuit_breaker++; }
          errorMsg = e.message;
        }
      }
      if (executedOk) executed++;
    }

    const decisionStatus = decision.action === 'none' ? 'no_action'
      : dryRun ? 'dry_run'
      : approvalQueued ? 'queued_for_approval'
      : executedOk ? 'executed'
      : circuitTripped ? 'failed_circuit_breaker' : 'failed';
    await logEvent(userId, siteId, accountId, agg.campaign_id, decision.action, decision.reason,
      decisionStatus,
      { lifecycle: decision.lifecycle, roi: decision.roi, trend: decision.trend,
        delivery: decision.delivery, avg_daily_spend: decision.avgDailySpend,
        roi_today: decision.roi_today, dry_run_reason: dryRunReason,
        delivery_driven: decision.delivery_driven },
      errorMsg);

    let cooldownUntil = prevState?.cooldown_until || null;
    if (executedOk && decision.action === 'scale') {
      cooldownUntil = new Date(Date.now() + (Number(cfg.auto_scale_interval_days) || 3) * 86_400_000).toISOString();
    }
    let lastCpaActionDate = prevState?.last_cpa_action_date || null;
    if (executedOk && (decision.action === 'cpa_up' || decision.action === 'cpa_down')) {
      lastCpaActionDate = new Date().toISOString();
    }
    let autoPauseFields = {};
    if (approvalQueued) {
      // Write the pause recommendation; frontend PauseApprovalModal will show it.
      // auto_paused_at is intentionally left null — the campaign isn't paused yet.
      autoPauseFields = {
        auto_pause_state: 'awaiting_approval',
        auto_paused_reason: decision.reason,
        auto_pause_snapshot: JSON.stringify({
          roi: decision.roi, trend: decision.trend, delivery: decision.delivery,
          roi_today: decision.roi_today, days_evaluated: decision.days_evaluated ?? null,
        }),
      };
    }
    const enteredStandbyAt = decision.lifecycle === 'standby' && prevState?.lifecycle_status !== 'standby'
      ? new Date().toISOString() : (prevState?.entered_standby_at || null);

    const stateUpsert = {
      user_id: userId, campaign_id: agg.campaign_id,
      google_account_id: accountId, site_id: siteId,
      lifecycle_status: decision.lifecycle,
      last_action: decision.action,
      last_action_date: decision.action !== 'none' ? new Date().toISOString() : (prevState?.last_action_date || null),
      last_evaluated_at: new Date().toISOString(),
      cooldown_until: cooldownUntil,
      last_cpa_action_date: lastCpaActionDate,
      sub_threshold_days: decision.sub_threshold_days ?? prevState?.sub_threshold_days ?? 0,
      second_chance_started_at: decision.second_chance_started_at !== undefined
        ? decision.second_chance_started_at : (prevState?.second_chance_started_at || null),
      entered_standby_at: enteredStandbyAt,
      last_roi: decision.roi,
      roi_today: decision.roi_today ?? null,
      roi_trend: decision.trend,
      delivery_ratio: decision.delivery,
      daily_budget: dailyBudget || null,
      updated_at: new Date().toISOString(),
      ...autoPauseFields,
    };
    await upsertState(stateUpsert);
  }

  return {
    window: { from: fromIso, to: toIso },
    dry_run: dryRun, dry_run_reason: dryRunReason,
    trust_period: { in_period: trust.inPeriod, days_remaining: trust.daysRemaining },
    review: reviewResult,
    breaker: { pauses_applied: breaker.pausesApplied, max: breaker.maxPauses, tripped: breaker.tripped },
    decisions, executed,
    skipped_inactive, skipped_site_mismatch, skipped_ambiguous,
    skipped_restart, skipped_funnel, skipped_scale_unlock,
    skipped_awaiting_approval, failed_circuit_breaker,
  };
}

async function handler(req, res, next) {
  try {
    const body = req.body || {};
    const force = !!body.force;
    const selectedSiteId = typeof body.site_id === 'string' && body.site_id !== 'all' ? body.site_id : null;
    const selectedAccountIds = Array.isArray(body.google_account_ids)
      ? body.google_account_ids.map(String).filter(Boolean) : [];

    if (force && !selectedSiteId) {
      return res.status(400).json({ error: 'Selecione um site antes de rodar a automação.' });
    }

    const userId = req.auth.sub;
    const rulesRes = await pool.query(
      `SELECT * FROM public.rules_config WHERE user_id = $1 LIMIT 1`, [userId],
    );
    if (rulesRes.rowCount === 0) {
      return res.json({ ok: true, runs: [], note: 'rules_config not found for user' });
    }
    const rulesCfg = rulesRes.rows[0];

    const conds = ['user_id = $1'];
    const params = [userId];
    if (selectedSiteId) { params.push(selectedSiteId); conds.push(`site_id = $${params.length}`); }
    if (selectedAccountIds.length > 0) {
      params.push(selectedAccountIds);
      conds.push(`google_account_id = ANY($${params.length}::uuid[])`);
    }
    if (!force) conds.push('automation_enabled = true');

    const siteCfgRes = await pool.query(
      `SELECT * FROM public.site_automation_config WHERE ${conds.join(' AND ')}`, params,
    );

    const userRow = await pool.query(`SELECT id, email FROM auth.users WHERE id = $1`, [userId]);
    if (userRow.rowCount === 0) return res.status(404).json({ error: 'user not found' });
    const token = signAccessToken(userRow.rows[0]);

    const summary = [];
    for (const siteCfg of siteCfgRes.rows) {
      const cfg = { ...rulesCfg, automation_dry_run: siteCfg.automation_dry_run };
      try {
        const result = await runForSiteAccount(cfg, siteCfg, token);
        summary.push({ user_id: userId, site_id: siteCfg.site_id,
          google_account_id: siteCfg.google_account_id, ...result });
      } catch (e) {
        summary.push({ user_id: userId, site_id: siteCfg.site_id,
          google_account_id: siteCfg.google_account_id, error: e.message });
      }
      await pool.query(`UPDATE public.site_automation_config SET last_run_at = now() WHERE id = $1`, [siteCfg.id]);
    }
    res.json({ ok: true, runs: summary });
  } catch (e) { next(e); }
}

module.exports = handler;
