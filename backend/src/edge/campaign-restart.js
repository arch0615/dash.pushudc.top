// Esteira manual "Reiniciar campanha". Port from
// supabase/functions/campaign-restart/index.ts.
//
// Actions:
//   preview  — last 7 days ROI + active flow (if any)
//   init     — register campaign_restart_flow, apply R$40/day budget +
//              Maximize Conversions (no CPA), pause default orchestration
//   tick     — daily cron: advance/pause each active flow
//   abort    — manually end the flow
//
// Phase params (matching original):
//   phase1 testing: 4 days, min ROI -30%
//   phase2 micro-scale: 2 days, +10% budget if phase1 passes
//   phase3 CPA-applied: applies avg CPA when phase2 ends with ROI ≥ 0
//   phase4 optimization: 3 days, requires ROI ≥ 0 AND delivery ≥ 70%

const { pool } = require('../db');

const NET_FACTOR = 0.935;
const INITIAL_BUDGET_BRL = 40;
const PHASE1_DAYS = 4;
const PHASE1_MIN_ROI = -30;
const PHASE2_DAYS = 2;
const PHASE2_BUDGET_PCT = 10;
const PHASE4_DAYS = 3;
const PHASE4_DELIVERY_MIN = 0.7;
const PHASE4_CPA_REDUCTION_PCT = -10;

function isoDate(d) { return d.toISOString().slice(0, 10); }
function round2(n) { return Math.round((Number(n) || 0) * 100) / 100; }

function googleAdsError(j) {
  const detail = j?.error?.details?.[0]?.errors?.[0];
  const code = detail?.errorCode ? JSON.stringify(detail.errorCode) : j?.error?.status;
  const msg = detail?.message || j?.error?.message || JSON.stringify(j);
  const field = detail?.location?.fieldPathElements?.map((p) => p.fieldName).filter(Boolean).join('.');
  return `${code ? code + ': ' : ''}${msg}${field ? ` (${field})` : ''}`.slice(0, 300);
}

async function loadGAdsContext(accountId) {
  const r = await pool.query(
    `SELECT customer_id, login_customer_id, refresh_token
       FROM public.google_accounts WHERE id = $1 LIMIT 1`,
    [accountId],
  );
  const acc = r.rows[0];
  if (!acc?.refresh_token || !acc?.customer_id) return { error: 'Conta sem refresh token' };
  const tokRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID,
      client_secret: process.env.GOOGLE_CLIENT_SECRET,
      refresh_token: acc.refresh_token,
      grant_type: 'refresh_token',
    }),
  });
  const tokJson = await tokRes.json();
  if (!tokRes.ok) return { error: `token: ${JSON.stringify(tokJson).slice(0, 200)}` };
  const headers = {
    Authorization: `Bearer ${tokJson.access_token}`,
    'developer-token': process.env.GOOGLE_ADS_DEVELOPER_TOKEN,
    'Content-Type': 'application/json',
  };
  if (acc.login_customer_id) headers['login-customer-id'] = acc.login_customer_id;
  return {
    customerId: acc.customer_id,
    apiBase: `https://googleads.googleapis.com/v21/customers/${acc.customer_id}`,
    headers,
  };
}

async function resolveCampaignSiteId(userId, campaignId) {
  const r = await pool.query(
    `SELECT site_id, SUM(revenue_usd) AS rev FROM public.gam_placement_revenue
      WHERE user_id = $1 AND campaign_id = $2 AND site_id IS NOT NULL
      GROUP BY site_id ORDER BY rev DESC LIMIT 1`,
    [userId, campaignId],
  );
  return r.rows[0]?.site_id || null;
}

async function invokeMutate(req, body) {
  const adsMutate = require('./google-ads-mutate');
  return new Promise((resolve) => {
    let result = null;
    const fakeReq = { auth: req.auth, body };
    const fakeRes = {
      json: (p) => { result = p; resolve(p?.error ? { error: p.error } : p); },
      status: () => fakeRes,
    };
    Promise.resolve(adsMutate(fakeReq, fakeRes)).catch((e) => resolve({ error: e.message }));
  });
}

async function previewLast7Days(userId, campaignId) {
  const today = new Date();
  const yest = new Date(today); yest.setUTCDate(today.getUTCDate() - 1);
  const from = new Date(today); from.setUTCDate(today.getUTCDate() - 7);
  const r = await pool.query(
    `SELECT date, spend, profit, conversions, clicks
       FROM public.daily_metrics
      WHERE user_id = $1 AND campaign_id = $2 AND date >= $3 AND date <= $4
      ORDER BY date ASC`,
    [userId, campaignId, isoDate(from), isoDate(yest)],
  );
  const daily = r.rows.map((r) => {
    const spend = Number(r.spend) || 0;
    const profit = Number(r.profit) || 0;
    const grossRev = spend + profit;
    const netRev = grossRev * NET_FACTOR;
    const roi = spend > 0 ? ((netRev - spend) / spend) * 100 : 0;
    return {
      date: r.date,
      cost: round2(spend),
      revenue: round2(netRev),
      profit: round2(netRev - spend),
      roi: round2(roi),
      conversions: Number(r.conversions) || 0,
      clicks: Number(r.clicks) || 0,
    };
  });
  const totals = daily.reduce(
    (acc, d) => ({ cost: acc.cost + d.cost, revenue: acc.revenue + d.revenue, conversions: acc.conversions + d.conversions }),
    { cost: 0, revenue: 0, conversions: 0 },
  );
  const aggRoi = totals.cost > 0 ? ((totals.revenue - totals.cost) / totals.cost) * 100 : 0;

  const af = await pool.query(
    `SELECT id, stage, status, start_date FROM public.campaign_restart_flow
      WHERE user_id = $1 AND campaign_id = $2 AND status = 'active' LIMIT 1`,
    [userId, campaignId],
  );
  return { daily, totals: { ...totals, roi: round2(aggRoi) }, active_flow: af.rows[0] || null };
}

async function applyRestartBidding(ctx, campaignId, currentStrat) {
  const baseRN = `customers/${ctx.customerId}/campaigns/${campaignId}`;
  const errors = [];
  const mutate = async (label, update, mask) => {
    const r = await fetch(`${ctx.apiBase}/campaigns:mutate`, {
      method: 'POST', headers: ctx.headers,
      body: JSON.stringify({ operations: [{ update, updateMask: mask }] }),
    });
    const j = await r.json().catch(() => ({}));
    if (r.ok) return { ok: true, label, json: j };
    errors.push(`[${label}] ${googleAdsError(j)}`);
    return { ok: false, label, json: j };
  };

  const clickPayment = await mutate('set-payment-clicks', { resourceName: baseRN, paymentMode: 'CLICKS' }, 'payment_mode');
  if (clickPayment.ok) {
    const afterPayment = await mutate('maximize-after-payment-clicks', { resourceName: baseRN, maximizeConversions: {} }, 'maximize_conversions.target_cpa_micros');
    if (afterPayment.ok) return { ok: true, strategy: 'MAXIMIZE_CONVERSIONS', variant: afterPayment.label };
  }
  const direct = await mutate('direct-maximize-conversions-no-cpa', { resourceName: baseRN, maximizeConversions: {} }, 'maximize_conversions.target_cpa_micros');
  if (direct.ok) return { ok: true, strategy: 'MAXIMIZE_CONVERSIONS', variant: direct.label };

  const combo = await mutate('payment-clicks-plus-maximize', { resourceName: baseRN, paymentMode: 'CLICKS', maximizeConversions: {} }, 'payment_mode,maximize_conversions.target_cpa_micros');
  if (combo.ok) return { ok: true, strategy: 'MAXIMIZE_CONVERSIONS', variant: combo.label };

  const clearPortfolio = await mutate('clear-portfolio', { resourceName: baseRN }, 'bidding_strategy');
  if (clearPortfolio.ok) {
    const afterClear = await mutate('set-maximize-after-clear-no-cpa', { resourceName: baseRN, maximizeConversions: {} }, 'maximize_conversions.target_cpa_micros');
    if (afterClear.ok) return { ok: true, strategy: 'MAXIMIZE_CONVERSIONS', variant: afterClear.label };
  }
  return { error: `bidding switch (atual: ${currentStrat}): ${errors.join(' || ').slice(0, 1500)}` };
}

async function applyInitialConfig(userId, accountId, campaignId, budgetBrl) {
  const ctx = await loadGAdsContext(accountId);
  if (ctx.error) return { error: ctx.error };

  const queryB = `SELECT campaign.id, campaign.payment_mode, campaign.bidding_strategy_type, campaign.maximize_conversions.target_cpa_micros, campaign.target_cpa.target_cpa_micros, campaign.campaign_budget, campaign_budget.id, campaign_budget.amount_micros, campaign_budget.type FROM campaign WHERE campaign.id = ${campaignId}`;
  const sRes = await fetch(`${ctx.apiBase}/googleAds:search`, { method: 'POST', headers: ctx.headers, body: JSON.stringify({ query: queryB }) });
  const sJson = await sRes.json();
  if (!sRes.ok) return { error: `budget search: ${JSON.stringify(sJson).slice(0, 200)}` };
  const row = (sJson.results || [])[0];
  const budgetId = row?.campaignBudget?.id;
  if (!budgetId) return { error: 'Campanha sem orçamento' };
  const currentStrat = row?.campaign?.biddingStrategyType || '';

  const nextMicros = Math.round(budgetBrl * 1_000_000);
  const bRes = await fetch(`${ctx.apiBase}/campaignBudgets:mutate`, {
    method: 'POST', headers: ctx.headers,
    body: JSON.stringify({
      operations: [{
        update: { resourceName: `customers/${ctx.customerId}/campaignBudgets/${budgetId}`, amountMicros: String(nextMicros) },
        updateMask: 'amount_micros',
      }],
    }),
  });
  const bJson = await bRes.json();
  if (!bRes.ok) return { error: `budget mutate: ${JSON.stringify(bJson).slice(0, 200)}` };
  await pool.query(
    `UPDATE public.campaigns SET budget_micros = $1 WHERE user_id = $2 AND campaign_id = $3`,
    [nextMicros, userId, campaignId],
  );

  const bidding = await applyRestartBidding(ctx, campaignId, currentStrat);
  if (bidding.error) {
    return { ok: true, budget_brl: budgetBrl, bidding: { ok: false, kept: currentStrat, warning: bidding.error } };
  }
  return { ok: true, budget_brl: budgetBrl, bidding };
}

async function applyTargetCpa(accountId, campaignId, cpaBrl) {
  const ctx = await loadGAdsContext(accountId);
  if (ctx.error) return { error: ctx.error };
  const targetMicros = Math.max(10_000, Math.round((cpaBrl * 1_000_000) / 10_000) * 10_000);
  const r = await fetch(`${ctx.apiBase}/campaigns:mutate`, {
    method: 'POST', headers: ctx.headers,
    body: JSON.stringify({
      operations: [{
        update: {
          resourceName: `customers/${ctx.customerId}/campaigns/${campaignId}`,
          maximizeConversions: { targetCpaMicros: String(targetMicros) },
        },
        updateMask: 'maximize_conversions.target_cpa_micros',
      }],
    }),
  });
  const j = await r.json();
  if (!r.ok) return { error: `cpa mutate: ${JSON.stringify(j).slice(0, 200)}` };
  return { ok: true, target_cpa_brl: targetMicros / 1_000_000 };
}

async function initFlow(req, userId, campaignId) {
  const ex = await pool.query(
    `SELECT id, stage, status FROM public.campaign_restart_flow
      WHERE user_id = $1 AND campaign_id = $2 AND status = 'active' LIMIT 1`,
    [userId, campaignId],
  );
  const existing = ex.rows[0];

  const cRes = await pool.query(
    `SELECT id, campaign_id, name, google_account_id FROM public.campaigns
      WHERE user_id = $1 AND campaign_id = $2 LIMIT 1`,
    [userId, campaignId],
  );
  const camp = cRes.rows[0];
  if (!camp) return { error: 'Campanha não encontrada' };

  const siteId = await resolveCampaignSiteId(userId, campaignId);

  const apply = await applyInitialConfig(userId, camp.google_account_id, campaignId, INITIAL_BUDGET_BRL);
  if (apply.error) return { error: `Falha ao aplicar config inicial: ${apply.error}` };
  const initialNotes = apply?.bidding?.ok === false
    ? `Orçamento inicial R$ ${INITIAL_BUDGET_BRL}/dia; bidding mantido (${apply.bidding.kept || 'atual'}) — Google bloqueou troca: ${String(apply.bidding.warning || '').slice(0, 300)}`
    : apply?.bidding?.strategy === 'TARGET_CPA'
    ? `Orçamento inicial R$ ${INITIAL_BUDGET_BRL}/dia; Google manteve Target CPA por restrição da campanha`
    : `Orçamento inicial R$ ${INITIAL_BUDGET_BRL}/dia, Maximize Conversions (sem CPA)`;

  await pool.query(
    `INSERT INTO public.campaign_automation
       (user_id, campaign_id, google_account_id, site_id, lifecycle_status,
        last_action, last_action_date)
     VALUES ($1,$2,$3,$4,'paused','removed_for_restart', now())
     ON CONFLICT (user_id, site_id, google_account_id, campaign_id) DO UPDATE
       SET lifecycle_status = 'paused',
           last_action = 'removed_for_restart',
           last_action_date = now()`,
    [userId, campaignId, camp.google_account_id, siteId],
  );

  if (existing) {
    const upd = await pool.query(
      `UPDATE public.campaign_restart_flow
          SET current_budget = $1, last_action = 'init_reapply',
              last_action_at = now(), notes = $2
        WHERE id = $3
        RETURNING *`,
      [INITIAL_BUDGET_BRL, initialNotes, existing.id],
    );
    return { ok: true, flow: upd.rows[0], applied: apply, reapplied: true };
  }

  const ins = await pool.query(
    `INSERT INTO public.campaign_restart_flow
       (user_id, campaign_id, site_id, google_account_id, stage, status,
        start_date, initial_budget, current_budget, last_action, last_action_at, notes)
     VALUES ($1,$2,$3,$4,'restart_testing_day_0','active', now(), $5, $5, 'init', now(), $6)
     RETURNING *`,
    [userId, campaignId, siteId, camp.google_account_id, INITIAL_BUDGET_BRL, initialNotes],
  );
  return { ok: true, flow: ins.rows[0], applied: apply };
}

async function tickFlow(req, f, today) {
  const start = new Date(f.start_date);
  const daysSinceStart = Math.floor((today.getTime() - start.getTime()) / 86400_000);
  const yest = new Date(today); yest.setUTCDate(today.getUTCDate() - 1);

  const dailyRes = await pool.query(
    `SELECT date, spend, profit, conversions FROM public.daily_metrics
      WHERE user_id = $1 AND campaign_id = $2 AND date >= $3 AND date <= $4
      ORDER BY date ASC`,
    [f.user_id, f.campaign_id, isoDate(start), isoDate(yest)],
  );
  const daily = dailyRes.rows.map((r) => {
    const spend = Number(r.spend) || 0;
    const profit = Number(r.profit) || 0;
    const netRev = (spend + profit) * NET_FACTOR;
    return { date: r.date, spend, netRev, conversions: Number(r.conversions) || 0 };
  });
  const sumSpend = daily.reduce((s, d) => s + d.spend, 0);
  const sumRev = daily.reduce((s, d) => s + d.netRev, 0);
  const sumConv = daily.reduce((s, d) => s + d.conversions, 0);
  const totalRoi = sumSpend > 0 ? ((sumRev - sumSpend) / sumSpend) * 100 : 0;

  const dailyBudget = Number(f.current_budget) || Number(f.initial_budget) || INITIAL_BUDGET_BRL;
  const recentDays = daily.slice(-Math.max(2, PHASE2_DAYS));
  const avgRecentSpend = recentDays.length > 0 ? recentDays.reduce((s, d) => s + d.spend, 0) / recentDays.length : 0;
  const delivery = dailyBudget > 0 ? avgRecentSpend / dailyBudget : null;

  let stage = f.stage;
  let action = 'none';
  let reason = '';

  if (stage === 'restart_testing_day_0' || stage === 'restart_phase1_testing') {
    stage = 'restart_phase1_testing';
    if (daysSinceStart >= PHASE1_DAYS) {
      if (totalRoi >= PHASE1_MIN_ROI) {
        action = 'advance_phase2';
        reason = `ROI ${round2(totalRoi)}% ≥ ${PHASE1_MIN_ROI}% → +${PHASE2_BUDGET_PCT}% (fase 2)`;
      } else {
        action = 'fail_pause';
        reason = `Falha na recuperação: ROI ${round2(totalRoi)}% < ${PHASE1_MIN_ROI}% após ${PHASE1_DAYS}d`;
      }
    } else {
      reason = `Fase 1 — testando (${daysSinceStart}/${PHASE1_DAYS}d), ROI ${round2(totalRoi)}%`;
    }
  } else if (stage === 'restart_phase2_micro_scale') {
    const p2 = f.phase2_started_at ? new Date(f.phase2_started_at) : start;
    const daysInP2 = Math.floor((today.getTime() - p2.getTime()) / 86400_000);
    if (daysInP2 >= PHASE2_DAYS) {
      if (totalRoi >= 0) {
        action = 'advance_phase3';
        reason = `ROI total ${round2(totalRoi)}% ≥ 0 após ${daysSinceStart}d → aplicar CPA médio (fase 3)`;
      } else {
        action = 'fail_pause';
        reason = `Falha pós micro-escala: ROI ${round2(totalRoi)}% < 0`;
      }
    } else {
      reason = `Fase 2 — micro escala (${daysInP2}/${PHASE2_DAYS}d), ROI ${round2(totalRoi)}%`;
    }
  } else if (stage === 'restart_phase3_cpa_applied' || stage === 'restart_phase4_optimization') {
    stage = 'restart_phase4_optimization';
    const p4 = f.phase4_started_at ? new Date(f.phase4_started_at) : (f.phase3_started_at ? new Date(f.phase3_started_at) : start);
    const daysInP4 = Math.floor((today.getTime() - p4.getTime()) / 86400_000);
    if (daysInP4 >= PHASE4_DAYS) {
      const okDelivery = delivery == null ? false : delivery >= PHASE4_DELIVERY_MIN;
      if (totalRoi >= 0 && okDelivery) {
        action = 'finalize_recovered';
        reason = `ROI ${round2(totalRoi)}% ≥ 0 e delivery ${Math.round((delivery || 0) * 100)}% → reduzir CPA ${PHASE4_CPA_REDUCTION_PCT}% e marcar como RECUPERADA`;
      } else {
        action = 'fail_pause';
        reason = `Falha fase 4: ROI ${round2(totalRoi)}% delivery ${delivery == null ? '?' : Math.round(delivery * 100) + '%'}`;
      }
    } else {
      reason = `Fase 4 — otimização (${daysInP4}/${PHASE4_DAYS}d), ROI ${round2(totalRoi)}%`;
    }
  }

  let executed = false;
  const upd = {
    roi: round2(totalRoi),
    delivery_ratio: delivery == null ? null : round2(delivery),
    stage,
    last_action: action,
    last_action_at: new Date().toISOString(),
  };

  if (action === 'advance_phase2') {
    const r = await invokeMutate(req, {
      action: 'adjust_budget', campaign_id: f.campaign_id,
      google_account_id: f.google_account_id, delta_pct: PHASE2_BUDGET_PCT,
    });
    if (r.error) {
      reason = `Falha ao escalar +${PHASE2_BUDGET_PCT}%: ${r.error}`;
    } else {
      upd.stage = 'restart_phase2_micro_scale';
      upd.phase2_started_at = new Date().toISOString();
      upd.current_budget = r.budget_to || upd.current_budget;
      executed = true;
    }
  } else if (action === 'advance_phase3') {
    const avgCpa = sumConv > 0 ? sumSpend / sumConv : null;
    if (!avgCpa || avgCpa <= 0) {
      reason = `Não foi possível calcular CPA (conversões=${sumConv}) — pausando fluxo`;
      action = 'fail_pause';
    } else {
      const r = await applyTargetCpa(f.google_account_id, f.campaign_id, avgCpa);
      if (r.error) {
        reason = `Falha ao aplicar CPA ${avgCpa.toFixed(2)}: ${r.error}`;
      } else {
        upd.stage = 'restart_phase4_optimization';
        upd.phase3_started_at = new Date().toISOString();
        upd.phase4_started_at = new Date().toISOString();
        upd.avg_cpa = round2(avgCpa);
        upd.applied_cpa = round2(avgCpa);
        executed = true;
      }
    }
  } else if (action === 'finalize_recovered') {
    const newCpa = (Number(f.applied_cpa) || 0) * (1 + PHASE4_CPA_REDUCTION_PCT / 100);
    if (newCpa > 0) {
      await applyTargetCpa(f.google_account_id, f.campaign_id, newCpa);
      upd.applied_cpa = round2(newCpa);
    }
    upd.status = 'recovered';
    upd.stage = 'restart_recovered';
    upd.finished_at = new Date().toISOString();
    executed = true;
  }

  if (action === 'fail_pause') {
    await invokeMutate(req, {
      action: 'set_status', campaign_id: f.campaign_id,
      google_account_id: f.google_account_id, status: 'PAUSED',
    });
    upd.status = 'failed';
    upd.stage = 'restart_failed';
    upd.finished_at = new Date().toISOString();
    executed = true;
  }

  upd.notes = reason;

  // Build UPDATE statement dynamically
  const cols = Object.keys(upd);
  const values = cols.map((c) => upd[c]);
  const setClause = cols.map((c, i) => `${c} = $${i + 1}`).join(', ');
  await pool.query(
    `UPDATE public.campaign_restart_flow SET ${setClause} WHERE id = $${cols.length + 1}`,
    [...values, f.id],
  );

  await pool.query(
    `INSERT INTO public.automation_logs
       (user_id, site_id, google_account_id, campaign_id, action, decision,
        reason, roi, cost, revenue, lifecycle_from, lifecycle_to, payload)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [
      f.user_id, f.site_id, f.google_account_id, f.campaign_id,
      `restart_${action}`, executed ? 'executed' : 'skipped', reason,
      round2(totalRoi), round2(sumSpend), round2(sumRev),
      f.stage, upd.stage || f.stage,
      JSON.stringify({ restart_flow_id: f.id, days_since_start: daysSinceStart, delivery, conversions: sumConv }),
    ],
  );

  return { stage_to: upd.stage || f.stage, action, executed, roi: round2(totalRoi), reason };
}

async function tickAll(req) {
  const today = new Date();
  const flowsRes = await pool.query(
    `SELECT * FROM public.campaign_restart_flow WHERE status = 'active'`,
  );
  const flows = flowsRes.rows;
  const results = [];
  for (const f of flows) {
    try {
      const r = await tickFlow(req, f, today);
      results.push({ campaign_id: f.campaign_id, stage_from: f.stage, ...r });
    } catch (e) {
      results.push({ campaign_id: f.campaign_id, error: e.message });
    }
  }
  return { count: flows.length, results };
}

async function handler(req, res) {
  try {
    const body = req.body || {};
    const action = String(body.action || '');
    const userId = req.auth?.sub;

    if (action === 'tick') {
      const result = await tickAll(req);
      return res.json({ ok: true, ...result });
    }

    if (!userId) return res.status(401).json({ error: 'Login obrigatório' });

    if (action === 'preview') {
      const campaignId = String(body.campaign_id || '');
      if (!campaignId) return res.status(400).json({ error: 'campaign_id obrigatório' });
      return res.json(await previewLast7Days(userId, campaignId));
    }

    if (action === 'init') {
      const campaignId = String(body.campaign_id || '');
      if (!campaignId) return res.status(400).json({ error: 'campaign_id obrigatório' });
      return res.json(await initFlow(req, userId, campaignId));
    }

    if (action === 'abort') {
      const campaignId = String(body.campaign_id || '');
      const note = String(body.note || 'Cancelado manualmente');
      await pool.query(
        `UPDATE public.campaign_restart_flow
            SET status = 'paused', finished_at = now(), notes = $1, last_action = 'abort'
          WHERE user_id = $2 AND campaign_id = $3 AND status = 'active'`,
        [note, userId, campaignId],
      );
      return res.json({ ok: true });
    }

    res.status(400).json({ error: 'action inválida (preview | init | tick | abort)' });
  } catch (e) {
    console.error('[campaign-restart]', e);
    res.status(500).json({ error: String(e?.message || e) });
  }
}

module.exports = handler;
