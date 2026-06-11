// funnel-smart-run: "Funil Inteligente" — learning + scale state machine
// for newly-created Google Ads campaigns. Each campaign lives in
// campaign_funnel and moves through:
//   learning → cpa-learning → scaling → advanced-scaling → graduated
//   or → failed-learning / paused
//
// Bucket A: reads from Postgres; live actions go through google-ads-mutate
// (Bucket B — 501 until that lands). Dry-run produces decisions + logs.

const { pool } = require('../db');
const { signAccessToken } = require('../auth');

const SELF_BASE = process.env.SELF_BASE || 'http://127.0.0.1:4001';
const NET_FACTOR = 0.935;

const LEARNING_DAYS = 5;
const CPA_LEARNING_DAYS = 3;
const SCALE_COOLDOWN_DAYS = 2;
const ADV_SCALE_DAYS = 5;
const CPA_COOLDOWN_DAYS = 3;
const STABLE_DAYS = 7;

const FAIL_LEARNING_ROI = -30;
const SCALE_MIN_ROI = 15;
const ADV_SCALE_MIN_ROI = 25;
const SCALE_MIN_DELIVERY = 0.7;
const ADV_SCALE_MIN_DELIVERY = 0.9;
const PROTECT_LOW_DELIVERY = 0.2;
const PROTECT_BAD_ROI = -30;
const SCALE_PCT = 20;
const MIN_SPEND_BEFORE_ACTION = 500;
const CPA_UP_LOW_ROI_PCT = 10;
const CPA_UP_LOW_DELIVERY_PCT = 15;
const NEW_CAMPAIGN_LOOKBACK_DAYS = 2;

function addDays(d, n) { const x = new Date(d); x.setDate(x.getDate() + n); return x; }
function isoDays(n) { return new Date(Date.now() - n * 86_400_000).toISOString(); }
function isoDateDays(n) { return isoDays(n).slice(0, 10); }

async function callMutate(token, action, body) {
  const translated = { ...body, action };
  if (action === 'set_target_cpa' && body.target_cpa !== undefined) {
    translated.target_cpa_brl = body.target_cpa;
    delete translated.target_cpa;
  }
  if (action === 'set_budget_absolute' && body.budget !== undefined) {
    translated.budget_brl = body.budget;
    delete translated.budget;
  }
  const r = await fetch(`${SELF_BASE}/functions/v1/google-ads-mutate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(translated),
  });
  const text = await r.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = { _raw: text }; }
  if (!r.ok || parsed?.error) return { error: parsed?.error || `mutate ${r.status}: ${text.slice(0, 200)}` };
  return parsed;
}

async function logFunnelAction(row, params) {
  await pool.query(
    `INSERT INTO public.campaign_funnel_logs
       (user_id, funnel_id, campaign_id, campaign_name, site_id, google_account_id,
        status_from, status_to, action, reason, roi_pct, delivery_rate, avg_cpa,
        budget_before, budget_after, cpa_before, cpa_after, dry_run, payload, error)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)`,
    [
      row.user_id, row.id || null, row.campaign_id, row.campaign_name,
      row.site_id, row.google_account_id,
      params.status_from ?? row.funnel_status, params.status_to ?? row.funnel_status,
      params.action, params.reason ?? null,
      params.roi_pct ?? null, params.delivery_rate ?? null, params.avg_cpa ?? null,
      params.budget_before ?? row.current_budget ?? null, params.budget_after ?? null,
      params.cpa_before ?? row.applied_target_cpa ?? null, params.cpa_after ?? null,
      params.dry_run ?? true,
      params.payload ? JSON.stringify(params.payload) : null,
      params.error ?? null,
    ],
  );
}

async function persistFunnel(id, updates) {
  const cols = Object.keys(updates);
  if (cols.length === 0) return;
  const sets = cols.map((c, i) => `${c} = $${i + 1}`).join(', ');
  const params = cols.map((c) => updates[c]);
  params.push(id);
  await pool.query(`UPDATE public.campaign_funnel SET ${sets} WHERE id = $${params.length}`, params);
}

async function maybeAdjustCpa(row, roiPct, deliveryRate, avgCpa, dryRun, token, updates, status) {
  const now = new Date();
  const cpaCdUntil = row.cooldown_cpa_until ? new Date(row.cooldown_cpa_until) : null;
  if (cpaCdUntil && cpaCdUntil > now) return false;

  let deltaPct = 0, reason = '';
  if (deliveryRate < 0.4) {
    deltaPct = CPA_UP_LOW_DELIVERY_PCT;
    reason = `Delivery baixo (${(deliveryRate * 100).toFixed(0)}%) → +${deltaPct}% no CPA`;
  } else if (roiPct < 0 && deliveryRate >= 0.6) {
    deltaPct = CPA_UP_LOW_ROI_PCT;
    reason = `ROI caindo com delivery forte → +${deltaPct}% no CPA`;
  } else if (roiPct > 50 && deliveryRate > 0.8) {
    deltaPct = -5;
    reason = `ROI alto e delivery forte → ${deltaPct}% no CPA (forçar eficiência)`;
  } else { return false; }

  let error = null, executed = false;
  if (!dryRun) {
    try {
      const r = await callMutate(token, 'adjust_cpa', { campaign_id: row.campaign_id, delta_pct: deltaPct });
      if (r?.error) error = r.error; else executed = true;
    } catch (e) { error = e.message; }
  }
  await logFunnelAction(row, {
    action: deltaPct > 0 ? 'cpa_up' : 'cpa_down',
    reason, status_from: status, status_to: status,
    roi_pct: roiPct, delivery_rate: deliveryRate, avg_cpa: avgCpa,
    dry_run: dryRun, error, payload: { delta_pct: deltaPct, executed },
  });
  if (executed) {
    Object.assign(updates, {
      last_cpa_change_at: now.toISOString(),
      cooldown_cpa_until: addDays(now, CPA_COOLDOWN_DAYS).toISOString(),
    });
  }
  return executed || dryRun;
}

async function evaluateFunnelRow(row, dryRun, token, defaultBudget) {
  const userId = row.user_id;
  const campaignId = row.campaign_id;

  const since = isoDateDays(30);
  const mRes = await pool.query(
    `SELECT date, spend, revenue, profit, conversions, clicks, impressions
       FROM public.daily_metrics
      WHERE user_id = $1 AND campaign_id = $2 AND date >= $3
      ORDER BY date ASC`,
    [userId, campaignId, since],
  );
  const days = mRes.rows.map((m) => ({
    date: m.date,
    spend: Number(m.spend) || 0,
    netRev: ((Number(m.profit) || 0) + (Number(m.spend) || 0)) * NET_FACTOR,
    conversions: Number(m.conversions) || 0,
  }));

  const totalSpend = days.reduce((s, d) => s + d.spend, 0);
  const totalNetRev = days.reduce((s, d) => s + d.netRev, 0);
  const totalConv = days.reduce((s, d) => s + d.conversions, 0);
  const roiPct = totalSpend > 0 ? ((totalNetRev - totalSpend) / totalSpend) * 100 : 0;
  const avgCpa = totalConv > 0 ? totalSpend / totalConv : 0;

  const budget = Number(row.current_budget) || defaultBudget;
  const expectedSpend = budget * Math.max(1, days.length);
  const deliveryRate = expectedSpend > 0 ? Math.min(2, totalSpend / expectedSpend) : 0;

  const status = String(row.funnel_status);
  const now = new Date();
  const learningStart = new Date(row.learning_started_at);
  const daysSinceLearn = Math.floor((now.getTime() - learningStart.getTime()) / 86_400_000);

  const updates = {
    last_evaluated_at: now.toISOString(),
    last_roi_pct: roiPct,
    last_delivery_rate: deliveryRate,
  };

  const apply = async (action, params, reason, statusTo, extras = {}) => {
    let error = null, executed = false;
    if (!dryRun) {
      try {
        const r = await callMutate(token, action, { campaign_id: campaignId, ...params });
        if (r?.error) error = r.error; else executed = true;
      } catch (e) { error = e.message; }
    }
    await logFunnelAction(row, {
      action, reason, status_from: status, status_to: statusTo ?? status,
      roi_pct: roiPct, delivery_rate: deliveryRate, avg_cpa: avgCpa,
      dry_run: dryRun, error, payload: { params, executed, ...extras },
    });
    // In dry-run mode the campaign isn't actually mutated on Google Ads,
    // but we still advance funnel_status so the dashboard shows the engine's
    // intended decision. Without this, dry-run runs leave every campaign
    // stuck in "learning" forever — fine for a real automation, but the
    // Funil tab loses its main purpose (visualizing lifecycle stages).
    if (executed || dryRun) {
      if (statusTo) updates.funnel_status = statusTo;
      Object.assign(updates, extras);
    }
    return executed || dryRun;
  };

  let acted = false;

  const learningSpendGateOk = status !== 'learning' || totalSpend >= MIN_SPEND_BEFORE_ACTION;
  if ((status !== 'learning' || daysSinceLearn >= 3) && learningSpendGateOk) {
    const last3 = days.slice(-3);
    const last3Spend = last3.reduce((s, d) => s + d.spend, 0);
    const last3Net = last3.reduce((s, d) => s + d.netRev, 0);
    const last3Roi = last3Spend > 0 ? ((last3Net - last3Spend) / last3Spend) * 100 : 0;
    const protectionTrigger =
      (last3.length >= 3 && last3Roi < PROTECT_BAD_ROI) ||
      deliveryRate < PROTECT_LOW_DELIVERY ||
      (totalSpend > budget * 3 && totalConv === 0);
    if (protectionTrigger) {
      acted = await apply('set_status', { status: 'PAUSED' },
        `Proteção: ROI3d=${last3Roi.toFixed(1)}% | delivery=${(deliveryRate * 100).toFixed(0)}% | conv=${totalConv}`,
        'paused', { paused_at: now.toISOString() });
      await persistFunnel(row.id, updates);
      return acted;
    }
  }

  if (status === 'learning') {
    const EARLY_GATE = 200, PANIC_ROI = -60, RECOVER_ROI = -30;
    if (totalSpend >= EARLY_GATE && !row.last_cpa_change_at) {
      if (roiPct < PANIC_ROI) {
        acted = await apply('set_status', { status: 'PAUSED' },
          `Pânico learning: ROI ${roiPct.toFixed(1)}% < ${PANIC_ROI}% com R$${totalSpend.toFixed(2)} gastos`,
          'paused', { paused_at: now.toISOString() });
        await persistFunnel(row.id, updates);
        return acted;
      }
      if (roiPct < RECOVER_ROI && avgCpa > 0) {
        acted = await apply('set_target_cpa', { target_cpa: Number(avgCpa.toFixed(2)) },
          `Recuperação learning: ROI ${roiPct.toFixed(1)}% — aplicando Target CPA = R$${avgCpa.toFixed(2)} (média ${days.length}d)`,
          'cpa-learning', {
            cpa_learning_started_at: now.toISOString(),
            applied_target_cpa: avgCpa, avg_cpa_5d: avgCpa,
            last_cpa_change_at: now.toISOString(),
            cooldown_cpa_until: addDays(now, CPA_COOLDOWN_DAYS).toISOString(),
          });
        await persistFunnel(row.id, updates);
        return acted;
      }
    }

    if (totalSpend < MIN_SPEND_BEFORE_ACTION) {
      updates.next_action_hint = `Aguardando gasto mínimo (R$${totalSpend.toFixed(2)}/R$${MIN_SPEND_BEFORE_ACTION}) — ${daysSinceLearn}d em aprendizado`;
      await persistFunnel(row.id, updates);
      return false;
    }
    if (daysSinceLearn < LEARNING_DAYS) {
      updates.next_action_hint = `Aguardando aprendizado (${daysSinceLearn}/${LEARNING_DAYS}d)`;
      await persistFunnel(row.id, updates);
      return false;
    }
    if (roiPct < FAIL_LEARNING_ROI) {
      acted = await apply('set_status', { status: 'PAUSED' },
        `Falhou no aprendizado: ROI ${roiPct.toFixed(1)}% < ${FAIL_LEARNING_ROI}%`,
        'failed-learning', { paused_at: now.toISOString() });
    } else {
      const last5 = days.slice(-LEARNING_DAYS);
      const conv5 = last5.reduce((s, d) => s + d.conversions, 0);
      const spend5 = last5.reduce((s, d) => s + d.spend, 0);
      const cpa5 = conv5 > 0 ? spend5 / conv5 : avgCpa;
      if (cpa5 <= 0) {
        updates.next_action_hint = 'Sem conversões para calcular CPA — mantendo observação';
        await persistFunnel(row.id, updates);
        return false;
      }
      acted = await apply('set_target_cpa', { target_cpa: Number(cpa5.toFixed(2)) },
        `Migrando para Target CPA = R$${cpa5.toFixed(2)} (média 5d)`,
        'cpa-learning', {
          cpa_learning_started_at: now.toISOString(),
          applied_target_cpa: cpa5, avg_cpa_5d: cpa5,
          last_cpa_change_at: now.toISOString(),
          cooldown_cpa_until: addDays(now, CPA_COOLDOWN_DAYS).toISOString(),
        });
    }
    await persistFunnel(row.id, updates);
    return acted;
  }

  if (status === 'cpa-learning') {
    const cpaStart = new Date(row.cpa_learning_started_at || row.learning_started_at);
    const daysIn = Math.floor((now.getTime() - cpaStart.getTime()) / 86_400_000);
    if (daysIn < CPA_LEARNING_DAYS) {
      updates.next_action_hint = `Observando Target CPA (${daysIn}/${CPA_LEARNING_DAYS}d)`;
      await persistFunnel(row.id, updates);
      return false;
    }
    if (roiPct >= SCALE_MIN_ROI && deliveryRate >= SCALE_MIN_DELIVERY) {
      updates.scaling_started_at = now.toISOString();
      updates.funnel_status = 'scaling';
      updates.next_action_hint = 'Pronto para escalar';
      await logFunnelAction(row, {
        action: 'promote',
        reason: `Promovido para scaling (ROI=${roiPct.toFixed(1)}%, delivery=${(deliveryRate * 100).toFixed(0)}%)`,
        status_from: status, status_to: 'scaling',
        roi_pct: roiPct, delivery_rate: deliveryRate, avg_cpa: avgCpa, dry_run: true,
      });
    } else {
      acted = await maybeAdjustCpa(row, roiPct, deliveryRate, avgCpa, dryRun, token, updates, status);
    }
    await persistFunnel(row.id, updates);
    return acted;
  }

  if (status === 'scaling' || status === 'advanced-scaling') {
    const last7 = days.slice(-STABLE_DAYS);
    const spend7 = last7.reduce((s, d) => s + d.spend, 0);
    const net7 = last7.reduce((s, d) => s + d.netRev, 0);
    const roi7 = spend7 > 0 ? ((net7 - spend7) / spend7) * 100 : 0;
    if (last7.length >= STABLE_DAYS && roi7 > 0 && deliveryRate >= SCALE_MIN_DELIVERY) {
      updates.funnel_status = 'graduated';
      updates.graduated_at = now.toISOString();
      updates.stable_started_at = now.toISOString();
      updates.next_action_hint = 'Graduada — entregue à automação principal';
      await logFunnelAction(row, {
        action: 'graduate',
        reason: `Estável: ROI7d=${roi7.toFixed(1)}%, delivery=${(deliveryRate * 100).toFixed(0)}%`,
        status_from: status, status_to: 'graduated',
        roi_pct: roi7, delivery_rate: deliveryRate, avg_cpa: avgCpa, dry_run: true,
      });
      await pool.query(
        `INSERT INTO public.campaign_automation
           (user_id, campaign_id, site_id, google_account_id, lifecycle_status, last_evaluated_at)
         VALUES ($1, $2, $3, $4, 'scaling', $5)
         ON CONFLICT (user_id, site_id, google_account_id, campaign_id)
         DO UPDATE SET lifecycle_status = 'scaling', last_evaluated_at = EXCLUDED.last_evaluated_at`,
        [userId, campaignId, row.site_id, row.google_account_id, now.toISOString()],
      );
      await persistFunnel(row.id, updates);
      return true;
    }

    const cooldownUntil = row.cooldown_scale_until ? new Date(row.cooldown_scale_until) : null;
    const inCooldown = cooldownUntil && cooldownUntil > now;

    const last5 = days.slice(-ADV_SCALE_DAYS);
    const spend5 = last5.reduce((s, d) => s + d.spend, 0);
    const net5 = last5.reduce((s, d) => s + d.netRev, 0);
    const roi5 = spend5 > 0 ? ((net5 - spend5) / spend5) * 100 : 0;
    const advanced = last5.length >= ADV_SCALE_DAYS && roi5 >= ADV_SCALE_MIN_ROI && deliveryRate >= ADV_SCALE_MIN_DELIVERY;

    if (advanced && !inCooldown) {
      const newBudget = budget * 1.20;
      acted = await apply('set_budget_absolute', { budget: Number(newBudget.toFixed(2)) },
        `Advanced scaling: ROI5d=${roi5.toFixed(1)}%, delivery=${(deliveryRate * 100).toFixed(0)}% — +${SCALE_PCT}% budget`,
        'advanced-scaling', {
          current_budget: newBudget,
          last_scale_at: now.toISOString(),
          cooldown_scale_until: addDays(now, SCALE_COOLDOWN_DAYS).toISOString(),
          advanced_scaling_started_at: row.advanced_scaling_started_at || now.toISOString(),
        });
    } else if (!inCooldown && roiPct >= SCALE_MIN_ROI && deliveryRate >= SCALE_MIN_DELIVERY) {
      const newBudget = budget * 1.20;
      acted = await apply('set_budget_absolute', { budget: Number(newBudget.toFixed(2)) },
        `Scaling +${SCALE_PCT}%: ROI=${roiPct.toFixed(1)}%, delivery=${(deliveryRate * 100).toFixed(0)}%`,
        'scaling', {
          current_budget: newBudget,
          last_scale_at: now.toISOString(),
          cooldown_scale_until: addDays(now, SCALE_COOLDOWN_DAYS).toISOString(),
        });
    } else {
      acted = await maybeAdjustCpa(row, roiPct, deliveryRate, avgCpa, dryRun, token, updates, status);
      if (!acted) {
        updates.next_action_hint = inCooldown
          ? `Cooldown de escala até ${cooldownUntil.toISOString().slice(0, 10)}`
          : `Aguardando ROI≥${SCALE_MIN_ROI}% e delivery≥${SCALE_MIN_DELIVERY * 100}%`;
      }
    }
    await persistFunnel(row.id, updates);
    return acted;
  }

  await persistFunnel(row.id, updates);
  return false;
}

async function onboardNewCampaigns(cfg, enrollAll) {
  const { user_id, site_id, google_account_id, initial_budget } = cfg;
  const existingRes = await pool.query(
    `SELECT campaign_id FROM public.campaign_funnel WHERE user_id = $1`, [user_id],
  );
  const inFunnel = new Set(existingRes.rows.map((r) => r.campaign_id));
  const candidates = new Map();

  const since = isoDays(NEW_CAMPAIGN_LOOKBACK_DAYS);
  const sinceRecent = isoDays(3);
  const params = [user_id, google_account_id];
  let where = `user_id = $1 AND google_account_id = $2 AND status = 'enabled' AND target_cpa_micros IS NULL`;
  if (!enrollAll) { params.push(since); where += ` AND created_at >= $${params.length}`; }
  const newCampsRes = await pool.query(
    `SELECT campaign_id, name, created_at FROM public.campaigns WHERE ${where}`, params,
  );

  const campIds = newCampsRes.rows.map((c) => c.campaign_id);
  const withActiveAds = new Set();
  if (campIds.length > 0) {
    const adsSince = isoDateDays(14);
    const adsRes = await pool.query(
      `SELECT DISTINCT campaign_id FROM public.creative_metrics
        WHERE user_id = $1 AND ad_status = 'ENABLED' AND date >= $2
          AND campaign_id = ANY($3::text[])`,
      [user_id, adsSince, campIds],
    );
    for (const a of adsRes.rows) withActiveAds.add(a.campaign_id);
  }

  for (const c of newCampsRes.rows) {
    if (inFunnel.has(c.campaign_id)) continue;
    if (!withActiveAds.has(c.campaign_id)) continue;
    const isWinner = /winner/i.test(c.name || '');
    const isRecent = c.created_at && new Date(c.created_at).toISOString() >= sinceRecent;
    // Auto mode (cron / scheduled run) only enrolls fresh campaigns or
    // explicit winners — too risky to grab everything unattended. Manual
    // bulk via the "Ativar todas criadas" button overrides that: the user
    // is asking for a one-shot enrollment of every eligible campaign,
    // age irrelevant. Safety filters above (status=enabled, no target_cpa,
    // has an enabled ad in the last 14d) still apply.
    if (!enrollAll && !isWinner && !isRecent) continue;
    candidates.set(c.campaign_id, {
      name: c.name,
      source: enrollAll ? 'manual_bulk' : (isWinner ? 'winner' : 'auto'),
    });
  }

  const winnersRes = await pool.query(
    `SELECT new_campaign_id, new_campaign_name
       FROM public.campaign_expansion_logs
      WHERE user_id = $1 AND site_id = $2 AND google_account_id = $3
        AND status = 'executed' AND new_campaign_id IS NOT NULL
        AND created_at >= $4`,
    [user_id, site_id, google_account_id, since],
  );
  for (const w of winnersRes.rows) {
    if (!inFunnel.has(w.new_campaign_id)) {
      candidates.set(w.new_campaign_id, {
        name: w.new_campaign_name || w.new_campaign_id, source: 'geo_winner',
      });
    }
  }

  const restartsRes = await pool.query(
    `SELECT campaign_id, start_date FROM public.campaign_restart_flow
      WHERE user_id = $1 AND site_id = $2 AND google_account_id = $3
        AND status = 'active' AND start_date >= $4`,
    [user_id, site_id, google_account_id, since],
  );
  for (const r of restartsRes.rows) {
    if (!inFunnel.has(r.campaign_id)) {
      const cur = newCampsRes.rows.find((c) => c.campaign_id === r.campaign_id);
      candidates.set(r.campaign_id, { name: cur?.name || r.campaign_id, source: 'restart' });
    }
  }

  if (candidates.size === 0) return 0;

  const needName = [...candidates.entries()].filter(([id, v]) => !v.name || v.name === id).map(([id]) => id);
  if (needName.length > 0) {
    const namedRes = await pool.query(
      `SELECT campaign_id, name FROM public.campaigns WHERE user_id = $1 AND campaign_id = ANY($2::text[])`,
      [user_id, needName],
    );
    for (const n of namedRes.rows) {
      const cur = candidates.get(n.campaign_id);
      if (cur && n.name) candidates.set(n.campaign_id, { ...cur, name: n.name });
    }
  }

  let inserted = 0;
  for (const [campaign_id, v] of candidates.entries()) {
    const row = {
      user_id, site_id, google_account_id, campaign_id, campaign_name: v.name,
      funnel_status: 'learning', entry_source: v.source,
      initial_budget, current_budget: initial_budget,
      learning_started_at: new Date().toISOString(),
    };
    const insertRes = await pool.query(
      `INSERT INTO public.campaign_funnel
         (user_id, site_id, google_account_id, campaign_id, campaign_name,
          funnel_status, entry_source, initial_budget, current_budget, learning_started_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (user_id, campaign_id) DO NOTHING
       RETURNING id`,
      [row.user_id, row.site_id, row.google_account_id, row.campaign_id, row.campaign_name,
        row.funnel_status, row.entry_source, row.initial_budget, row.current_budget, row.learning_started_at],
    );
    if (insertRes.rowCount > 0) {
      row.id = insertRes.rows[0].id;
      await logFunnelAction(row, {
        action: 'enter_funnel',
        reason: `Entrou no Funil Inteligente via ${v.source}`,
        status_to: 'learning', dry_run: true,
      });
      inserted++;
    }
  }
  return inserted;
}

async function runForSite(cfg, token, enrollAll, onboardOnly) {
  const { user_id, site_id, google_account_id, funnel_dry_run, initial_budget } = cfg;
  const dryRun = funnel_dry_run;
  const onboarded = await onboardNewCampaigns(cfg, enrollAll);
  if (onboardOnly) return { onboarded, evaluated: 0, actions: 0, errors: 0, dry_run: dryRun };

  const funnelRes = await pool.query(
    `SELECT * FROM public.campaign_funnel
      WHERE user_id = $1 AND site_id = $2 AND google_account_id = $3
        AND funnel_status NOT IN ('graduated','failed-learning')`,
    [user_id, site_id, google_account_id],
  );

  let evaluated = 0, actions = 0, errors = 0;
  for (const row of funnelRes.rows) {
    if (row.scale_unlock_locked_until && new Date(row.scale_unlock_locked_until).getTime() > Date.now()) continue;
    try {
      const acted = await evaluateFunnelRow(row, dryRun, token, initial_budget);
      evaluated++;
      if (acted) actions++;
    } catch (e) {
      errors++;
      await logFunnelAction(row, { action: 'error', reason: e.message, dry_run: dryRun, error: e.message });
    }
  }
  await pool.query(
    `UPDATE public.site_funnel_config SET last_run_at = now()
      WHERE user_id = $1 AND site_id = $2 AND google_account_id = $3`,
    [user_id, site_id, google_account_id],
  );
  return { onboarded, evaluated, actions, errors, dry_run: dryRun };
}

async function buildMissingConfigs(userId, selectedSiteId, selectedAccountIds) {
  if (!selectedSiteId) {
    const params = [userId];
    let where = 'user_id = $1';
    if (selectedAccountIds.length > 0) {
      params.push(selectedAccountIds);
      where += ` AND google_account_id = ANY($${params.length}::uuid[])`;
    }
    const linksRes = await pool.query(
      `SELECT DISTINCT site_id, google_account_id FROM public.account_site_links WHERE ${where}`, params,
    );
    return linksRes.rows.map((l) => ({
      user_id: userId, site_id: l.site_id, google_account_id: l.google_account_id,
      funnel_enabled: true, funnel_dry_run: true, initial_budget: 30,
    }));
  }
  let accountIds = selectedAccountIds;
  if (accountIds.length === 0) {
    const linksRes = await pool.query(
      `SELECT DISTINCT google_account_id FROM public.account_site_links WHERE user_id = $1 AND site_id = $2`,
      [userId, selectedSiteId],
    );
    accountIds = linksRes.rows.map((l) => l.google_account_id);
  }
  return accountIds.map((google_account_id) => ({
    user_id: userId, site_id: selectedSiteId, google_account_id,
    funnel_enabled: true, funnel_dry_run: true, initial_budget: 30,
  }));
}

async function handler(req, res, next) {
  try {
    const body = req.body || {};
    const force = !!body.force;
    const enrollAll = !!body.enroll_all_created || !!body.enroll_all;
    const onboardOnly = !!body.onboard_only;
    const selectedSiteId = typeof body.site_id === 'string' && body.site_id !== 'all' ? body.site_id : null;
    const selectedAccountIds = Array.isArray(body.google_account_ids)
      ? body.google_account_ids.map(String).filter(Boolean) : [];
    const userId = req.auth.sub;

    const params = [userId];
    let where = 'user_id = $1';
    if (selectedSiteId) { params.push(selectedSiteId); where += ` AND site_id = $${params.length}`; }
    if (selectedAccountIds.length > 0) {
      params.push(selectedAccountIds);
      where += ` AND google_account_id = ANY($${params.length}::uuid[])`;
    }
    if (!force) where += ` AND funnel_enabled = true`;

    let configsRes = await pool.query(`SELECT * FROM public.site_funnel_config WHERE ${where}`, params);
    let configs = configsRes.rows;

    if (enrollAll && force && configs.length === 0) {
      const built = await buildMissingConfigs(userId, selectedSiteId, selectedAccountIds);
      for (const c of built) {
        await pool.query(
          `INSERT INTO public.site_funnel_config
             (user_id, site_id, google_account_id, funnel_enabled, funnel_dry_run, initial_budget)
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (user_id, site_id, google_account_id) DO UPDATE
             SET funnel_enabled = EXCLUDED.funnel_enabled`,
          [c.user_id, c.site_id, c.google_account_id, c.funnel_enabled, c.funnel_dry_run, c.initial_budget],
        );
      }
      configsRes = await pool.query(`SELECT * FROM public.site_funnel_config WHERE ${where}`, params);
      configs = configsRes.rows;
    }

    const userRow = await pool.query(`SELECT id, email FROM auth.users WHERE id = $1`, [userId]);
    const token = userRow.rowCount > 0 ? signAccessToken(userRow.rows[0]) : null;

    const summary = [];
    for (const cfg of configs) {
      try {
        const result = await runForSite(cfg, token, enrollAll, onboardOnly);
        summary.push({ site_id: cfg.site_id, google_account_id: cfg.google_account_id, ...result });
      } catch (e) {
        summary.push({ site_id: cfg.site_id, google_account_id: cfg.google_account_id, error: e.message });
      }
    }
    res.json({ ok: true, processed: summary.length, summary });
  } catch (e) { next(e); }
}

module.exports = handler;
