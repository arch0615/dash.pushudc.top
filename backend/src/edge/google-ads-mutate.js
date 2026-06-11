// google-ads-mutate — write-side Google Ads API operations.
//
// Mirrors the legacy Deno function 1:1, with the Postgres adapter swapped
// in. Every action also writes a row to `automation_actions` so the
// dashboard can show "what was changed and when" for audit.
//
// Supported actions (body.action):
//   set_status         { campaign_id, status: ENABLED|PAUSED }
//   adjust_cpa         { campaign_id, delta_pct }      — % delta on each ad group's target_cpa
//   apply_utm          { campaign_id }                  — sets finalUrlSuffix with canonical UTM template
//   adjust_budget      { campaign_id, delta_pct }      — % delta on campaign budget
//   exclude_country    { campaign_id, country_criterion_id } — toggle negative location criterion
//   set_ad_status      { campaign_id, status, ads: [{ad_group_id, ad_id}] }
//   set_target_cpa     { campaign_id, target_cpa }      — absolute target CPA in account currency
//   set_budget_absolute{ campaign_id, budget }          — absolute budget in account currency
//
// Site/account ownership is verified before any API call:
//   - The campaign must be reachable from the user's google_accounts
//   - resolveCampaignSiteId looks up the campaign's owning site via past
//     GAM revenue (most precise) or the account↔site link (fallback);
//     mismatch with body.site_id or body.google_account_id blocks the call

const { pool } = require('../db');

const CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
const CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET;
const DEV_TOKEN = process.env.GOOGLE_DEVELOPER_TOKEN;
const API_BASE = 'https://googleads.googleapis.com/v21';

const ALLOWED_ACTIONS = new Set([
  'set_status', 'adjust_cpa', 'apply_utm', 'adjust_budget',
  'exclude_country', 'set_ad_status', 'set_target_cpa', 'set_budget_absolute',
]);

async function refreshAccessToken(refreshToken) {
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    }),
  });
  const j = await r.json();
  if (!r.ok || !j.access_token) throw new Error(`refresh failed: ${JSON.stringify(j)}`);
  return j.access_token;
}

async function resolveCampaignSiteId(userId, campaignId, accountId) {
  // Prefer the historical revenue attribution — if the campaign earned
  // revenue on one site we trust that's the right site. Falls back to the
  // 1:1 account↔site link when the campaign has no revenue yet.
  const revRes = await pool.query(
    `SELECT site_id, SUM(revenue_usd) AS rev
       FROM public.gam_placement_revenue
      WHERE user_id = $1 AND campaign_id = $2 AND site_id IS NOT NULL
      GROUP BY site_id`,
    [userId, campaignId],
  );
  if (revRes.rowCount === 1) return revRes.rows[0].site_id;
  if (revRes.rowCount > 1) {
    return revRes.rows.sort((a, b) => Number(b.rev) - Number(a.rev))[0].site_id;
  }
  // Fallback: account-site link (only safe when 1:1)
  if (accountId) {
    const linkRes = await pool.query(
      `SELECT DISTINCT site_id FROM public.account_site_links
        WHERE user_id = $1 AND google_account_id = $2`,
      [userId, accountId],
    );
    if (linkRes.rowCount === 1) return linkRes.rows[0].site_id;
  }
  return null;
}

async function logAction(userId, campaignId, action, status, payload, error) {
  try {
    await pool.query(
      `INSERT INTO public.automation_actions
         (user_id, campaign_id, action_type, payload, status, executed_at, error)
       VALUES ($1, $2, $3, $4, $5, now(), $6)`,
      [userId, campaignId, action, JSON.stringify(payload || {}), status, error || null],
    );
  } catch (e) {
    console.error('[mutate] failed to log action', e.message);
  }
}

function apiCall(token, accessToken, devToken, loginCustomerId, path, body) {
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    'developer-token': devToken,
    'Content-Type': 'application/json',
  };
  if (loginCustomerId) headers['login-customer-id'] = loginCustomerId;
  return fetch(`${API_BASE}/${path}`, {
    method: 'POST', headers, body: JSON.stringify(body),
  });
}

async function handler(req, res, next) {
  try {
    if (!CLIENT_ID || !CLIENT_SECRET || !DEV_TOKEN) {
      return res.status(500).json({ error: 'Secrets OAuth/Ads não configurados' });
    }
    const userId = req.auth?.sub;
    if (!userId) return res.status(401).json({ error: 'Login obrigatório' });

    const body = req.body || {};
    const action = String(body.action || '');
    const campaignId = String(body.campaign_id || '');
    const newStatus = String(body.status || '').toUpperCase();
    const deltaPct = Number(body.delta_pct ?? 0);
    const requestedSiteId = typeof body.site_id === 'string' ? body.site_id : null;
    const requestedAccountId = typeof body.google_account_id === 'string' ? body.google_account_id : null;

    if (!campaignId) return res.status(400).json({ error: 'campaign_id obrigatório' });
    if (!ALLOWED_ACTIONS.has(action)) return res.status(400).json({ error: 'action inválida' });

    // Resolve campaign + account + ownership
    const campRes = await pool.query(
      `SELECT id, campaign_id, name, status, google_account_id
         FROM public.campaigns
        WHERE user_id = $1 AND campaign_id = $2`,
      [userId, campaignId],
    );
    const camp = campRes.rows[0];
    if (!camp) return res.status(404).json({ error: 'Campanha não encontrada' });
    if (!camp.google_account_id) return res.status(400).json({ error: 'Campanha sem conta Ads vinculada' });
    if (requestedAccountId && requestedAccountId !== camp.google_account_id) {
      return res.status(403).json({ error: 'Bloqueado: campanha não pertence à conta selecionada' });
    }

    const resolvedSiteId = await resolveCampaignSiteId(userId, campaignId, camp.google_account_id);
    if (!resolvedSiteId) {
      return res.status(400).json({ error: 'Bloqueado: campanha sem site confirmado' });
    }
    if (requestedSiteId && requestedSiteId !== resolvedSiteId) {
      return res.status(403).json({ error: 'Bloqueado: campanha não pertence ao site selecionado' });
    }

    const accRes = await pool.query(
      `SELECT customer_id, refresh_token, login_customer_id
         FROM public.google_accounts WHERE id = $1`,
      [camp.google_account_id],
    );
    const acc = accRes.rows[0];
    if (!acc?.refresh_token) return res.status(400).json({ error: 'Conta Ads sem refresh token' });

    const accessToken = await refreshAccessToken(acc.refresh_token);
    const apiBase = `customers/${acc.customer_id}`;
    const call = (path, body) => apiCall(null, accessToken, DEV_TOKEN, acc.login_customer_id, path, body);
    const log = (status, payload, err) =>
      logAction(userId, camp.campaign_id, action, status, {
        ...payload, site_id: resolvedSiteId, google_account_id: camp.google_account_id,
      }, err);

    // ── set_status ──────────────────────────────────────────────────────
    if (action === 'set_status') {
      if (!['ENABLED', 'PAUSED'].includes(newStatus)) {
        return res.status(400).json({ error: 'status deve ser ENABLED ou PAUSED' });
      }
      const mutateBody = {
        operations: [{
          update: {
            resourceName: `${apiBase}/campaigns/${camp.campaign_id}`,
            status: newStatus,
          },
          updateMask: 'status',
        }],
      };
      const r = await call(`${apiBase}/campaigns:mutate`, mutateBody);
      const j = await r.json();
      if (!r.ok) {
        await log('failed', mutateBody, JSON.stringify(j));
        return res.status(400).json({ error: j?.error?.message ?? JSON.stringify(j) });
      }
      await pool.query(
        `UPDATE public.campaigns SET status = $1 WHERE id = $2`,
        [newStatus.toLowerCase(), camp.id],
      );
      await log('executed', mutateBody);
      return res.json({ ok: true, action, new_status: newStatus });
    }

    // ── adjust_cpa ──────────────────────────────────────────────────────
    if (action === 'adjust_cpa') {
      if (!Number.isFinite(deltaPct) || deltaPct === 0) {
        return res.status(400).json({ error: 'delta_pct inválido' });
      }
      const query = `
        SELECT ad_group.id, ad_group.name, ad_group.target_cpa_micros, ad_group.status
        FROM ad_group
        WHERE ad_group.campaign = '${apiBase}/campaigns/${camp.campaign_id}'
          AND ad_group.status != 'REMOVED'`;
      const sR = await call(`${apiBase}/googleAds:search`, { query });
      const sJ = await sR.json();
      if (!sR.ok) {
        await log('failed', { query }, JSON.stringify(sJ));
        return res.status(400).json({ error: sJ?.error?.message ?? JSON.stringify(sJ) });
      }
      const rows = sJ.results ?? [];
      const ops = rows
        .filter((row) => row.adGroup?.targetCpaMicros && Number(row.adGroup.targetCpaMicros) > 0)
        .map((row) => {
          const current = Number(row.adGroup.targetCpaMicros);
          // Google Ads requires multiples of 10_000 (0.01 of the account
          // currency). Round and clamp to that grid.
          const next = Math.max(10000, Math.round(current * (1 + deltaPct / 100) / 10000) * 10000);
          return {
            update: {
              resourceName: `${apiBase}/adGroups/${row.adGroup.id}`,
              targetCpaMicros: String(next),
            },
            updateMask: 'target_cpa_micros',
            _meta: { ad_group_id: row.adGroup.id, name: row.adGroup.name, from: current, to: next },
          };
        });
      if (ops.length === 0) {
        await log('skipped', { reason: 'Nenhum ad_group com target_cpa configurado' });
        return res.status(400).json({
          error: 'Nenhum ad group desta campanha tem target CPA configurado. Defina uma estratégia de lance com Target CPA primeiro.',
        });
      }
      const mutateBody = { operations: ops.map(({ _meta, ...o }) => o) };
      const meta = ops.map((o) => o._meta);
      const r = await call(`${apiBase}/adGroups:mutate`, mutateBody);
      const j = await r.json();
      if (!r.ok) {
        await log('failed', { meta, body: mutateBody }, JSON.stringify(j));
        return res.status(400).json({ error: j?.error?.message ?? JSON.stringify(j) });
      }
      await log('executed', { delta_pct: deltaPct, ad_groups: meta });
      return res.json({ ok: true, action, delta_pct: deltaPct, ad_groups_updated: meta.length, details: meta });
    }

    // ── apply_utm ───────────────────────────────────────────────────────
    if (action === 'apply_utm') {
      const suffix = [
        'utm_source=google',
        'utm_campaign={campaignid}',
        'utm_adgroup={adgroupid}',
        'utm_content={creative}',
        'utm_placement={campaignid}_{placement}',
      ].join('&');
      const mutateBody = {
        operations: [{
          update: {
            resourceName: `${apiBase}/campaigns/${camp.campaign_id}`,
            finalUrlSuffix: suffix,
          },
          updateMask: 'final_url_suffix',
        }],
      };
      const r = await call(`${apiBase}/campaigns:mutate`, mutateBody);
      const j = await r.json();
      if (!r.ok) {
        await log('failed', mutateBody, JSON.stringify(j));
        return res.status(400).json({ error: j?.error?.message ?? JSON.stringify(j) });
      }
      await log('executed', { suffix });
      return res.json({ ok: true, action, suffix });
    }

    // ── adjust_budget / set_budget_absolute ────────────────────────────
    if (action === 'adjust_budget' || action === 'set_budget_absolute') {
      const isAbsolute = action === 'set_budget_absolute';
      const newBudget = Number(body.budget ?? 0);
      if (!isAbsolute && (!Number.isFinite(deltaPct) || deltaPct === 0)) {
        return res.status(400).json({ error: 'delta_pct inválido' });
      }
      if (isAbsolute && (!Number.isFinite(newBudget) || newBudget <= 0)) {
        return res.status(400).json({ error: 'budget inválido' });
      }
      const query = `
        SELECT campaign.id, campaign.campaign_budget, campaign_budget.id, campaign_budget.amount_micros
        FROM campaign
        WHERE campaign.id = ${camp.campaign_id}`;
      const sR = await call(`${apiBase}/googleAds:search`, { query });
      const sJ = await sR.json();
      if (!sR.ok) {
        await log('failed', { query }, JSON.stringify(sJ));
        return res.status(400).json({ error: sJ?.error?.message ?? JSON.stringify(sJ) });
      }
      const row = sJ.results?.[0];
      const budgetId = row?.campaignBudget?.id;
      const currentMicros = Number(row?.campaignBudget?.amountMicros ?? 0);
      if (!budgetId || (currentMicros <= 0 && !isAbsolute)) {
        await log('skipped', { reason: 'Sem budget vinculado' });
        return res.status(400).json({ error: 'Campanha sem orçamento configurado' });
      }
      const nextMicros = isAbsolute
        ? Math.max(10000, Math.round((newBudget * 1_000_000) / 10000) * 10000)
        : Math.max(10000, Math.round(currentMicros * (1 + deltaPct / 100)));
      const mutateBody = {
        operations: [{
          update: {
            resourceName: `${apiBase}/campaignBudgets/${budgetId}`,
            amountMicros: String(nextMicros),
          },
          updateMask: 'amount_micros',
        }],
      };
      const r = await call(`${apiBase}/campaignBudgets:mutate`, mutateBody);
      const j = await r.json();
      if (!r.ok) {
        await log('failed', { meta: { budgetId, currentMicros, nextMicros }, body: mutateBody }, JSON.stringify(j));
        return res.status(400).json({ error: j?.error?.message ?? JSON.stringify(j) });
      }
      await pool.query(
        `UPDATE public.campaigns SET budget_micros = $1 WHERE id = $2`,
        [nextMicros, camp.id],
      );
      await log('executed', isAbsolute
        ? { budget_id: budgetId, to: nextMicros }
        : { delta_pct: deltaPct, budget_id: budgetId, from: currentMicros, to: nextMicros });
      return res.json({
        ok: true, action,
        ...(isAbsolute ? { budget: newBudget } : {
          delta_pct: deltaPct,
          budget_from: currentMicros / 1_000_000,
          budget_to: nextMicros / 1_000_000,
        }),
      });
    }

    // ── exclude_country ─────────────────────────────────────────────────
    if (action === 'exclude_country') {
      const countryCriterionId = String(body.country_criterion_id || '').replace(/\D/g, '');
      if (!countryCriterionId) return res.status(400).json({ error: 'country_criterion_id obrigatório' });
      const geoRN = `geoTargetConstants/${countryCriterionId}`;
      const campaignRN = `${apiBase}/campaigns/${camp.campaign_id}`;
      // Look up any existing criterion (positive or negative) for this geo.
      // If found we remove it (toggles the negative off, or unblocks a
      // positive); otherwise create a negative.
      const searchBody = {
        query: `SELECT campaign_criterion.resource_name, campaign_criterion.negative, campaign_criterion.location.geo_target_constant
                FROM campaign_criterion
                WHERE campaign.id = ${camp.campaign_id}
                  AND campaign_criterion.type = 'LOCATION'
                  AND campaign_criterion.location.geo_target_constant = '${geoRN}'`,
      };
      const sr = await call(`${apiBase}/googleAds:search`, searchBody);
      const sj = await sr.json();
      const existing = sj?.results?.[0]?.campaignCriterion;

      let mutateBody, mode;
      if (existing?.resourceName) {
        mode = 'remove';
        mutateBody = { operations: [{ remove: existing.resourceName }] };
      } else {
        mode = 'create_negative';
        mutateBody = {
          operations: [{
            create: {
              campaign: campaignRN,
              negative: true,
              location: { geoTargetConstant: geoRN },
            },
          }],
        };
      }
      const r = await call(`${apiBase}/campaignCriteria:mutate`, mutateBody);
      const j = await r.json();
      if (!r.ok) {
        await log('failed', { meta: { mode }, body: mutateBody }, JSON.stringify(j));
        const detail = j?.error?.details?.[0]?.errors?.[0]?.message
          ?? j?.error?.details?.[0]?.errors?.[0]?.errorCode
          ?? j?.error?.message ?? JSON.stringify(j);
        return res.status(400).json({ error: String(detail) });
      }
      await log('executed', { country_criterion_id: countryCriterionId, mode });
      return res.json({ ok: true, action, country_criterion_id: countryCriterionId, mode });
    }

    // ── set_ad_status ───────────────────────────────────────────────────
    if (action === 'set_ad_status') {
      if (!['ENABLED', 'PAUSED'].includes(newStatus)) {
        return res.status(400).json({ error: 'status deve ser ENABLED ou PAUSED' });
      }
      const ads = Array.isArray(body.ads) ? body.ads : [];
      const cleaned = ads
        .map((a) => ({
          ad_group_id: String(a?.ad_group_id ?? '').replace(/\D/g, ''),
          ad_id: String(a?.ad_id ?? '').replace(/\D/g, ''),
        }))
        .filter((a) => a.ad_group_id && a.ad_id);
      if (cleaned.length === 0) return res.status(400).json({ error: 'ads obrigatório' });
      const operations = cleaned.map((a) => ({
        update: {
          resourceName: `${apiBase}/adGroupAds/${a.ad_group_id}~${a.ad_id}`,
          status: newStatus,
        },
        updateMask: 'status',
      }));
      const r = await call(`${apiBase}/adGroupAds:mutate`, { operations });
      const j = await r.json();
      if (!r.ok) {
        await log('failed', { ads: cleaned, status: newStatus }, JSON.stringify(j));
        const detail = j?.error?.details?.[0]?.errors?.[0]?.message
          ?? j?.error?.message ?? JSON.stringify(j);
        return res.status(400).json({ error: String(detail) });
      }
      for (const a of cleaned) {
        await pool.query(
          `UPDATE public.creative_metrics SET ad_status = $1
            WHERE user_id = $2 AND campaign_id = $3 AND ad_group_id = $4 AND ad_id = $5`,
          [newStatus, userId, camp.campaign_id, a.ad_group_id, a.ad_id],
        );
      }
      await log('executed', { ads: cleaned, status: newStatus });
      return res.json({ ok: true, action, status: newStatus, count: cleaned.length });
    }

    // ── set_target_cpa ──────────────────────────────────────────────────
    if (action === 'set_target_cpa') {
      const targetCpa = Number(body.target_cpa ?? 0);
      if (!Number.isFinite(targetCpa) || targetCpa <= 0) {
        return res.status(400).json({ error: 'target_cpa inválido' });
      }
      const targetMicros = Math.max(10000, Math.round((targetCpa * 1_000_000) / 10000) * 10000);
      const mutateBody = {
        operations: [{
          update: {
            resourceName: `${apiBase}/campaigns/${camp.campaign_id}`,
            targetCpa: { targetCpaMicros: String(targetMicros) },
          },
          updateMask: 'target_cpa.target_cpa_micros',
        }],
      };
      const r = await call(`${apiBase}/campaigns:mutate`, mutateBody);
      const j = await r.json();
      if (!r.ok) {
        await log('failed', mutateBody, JSON.stringify(j));
        return res.status(400).json({ error: j?.error?.message ?? JSON.stringify(j) });
      }
      await log('executed', { target_cpa: targetCpa, target_micros: targetMicros });
      return res.json({ ok: true, action, target_cpa: targetCpa });
    }

    return res.status(400).json({ error: 'unreachable' });
  } catch (e) { next(e); }
}

module.exports = handler;
