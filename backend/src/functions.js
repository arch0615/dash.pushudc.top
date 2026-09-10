// /functions/v1/:name — Edge Functions.
//
// Bucket A (re-ported, Postgres-only):
//   guest-login            — provisions a fresh demo user
//   scale-unlock-run       — "Destravar Escala" scoring engine
//   funnel-smart-run       — "Funil Inteligente" state machine
//   automation-run         — main rules engine
//   geo-expansion (preview) — "Países" tab winners list
//
// Bucket B (still 501 — need Google Ads OAuth tokens re-established):
//   google-ads-list-accounts, google-ads-sync-campaigns,
//   google-ads-sync-countries, google-ads-mutate, google-ads-apply-utm-bulk,
//   google-ads-oauth-callback, gam-sync-revenue, generate-daily-snapshot,
//   site-auto-onboard, migration-execute, geo-expansion (apply)

const express = require('express');
const bcrypt = require('bcryptjs');
const { pool } = require('./db');
const {
  signAccessToken, signRefreshToken, requireAuth, JWT_EXPIRES_IN,
} = require('./auth');

const scaleUnlockRun = require('./edge/scale-unlock-run');
const funnelSmartRun = require('./edge/funnel-smart-run');
const automationRun = require('./edge/automation-run');
const geoExpansion = require('./edge/geo-expansion');
const gamSyncRevenue = require('./edge/gam-sync-revenue');
const generateDailySnapshot = require('./edge/generate-daily-snapshot');
const oauthCallback = require('./edge/google-ads-oauth-callback');
const oauthStatus = require('./edge/google-ads-oauth-status');
const oauthStart = require('./edge/google-ads-oauth-start');
const listAccounts = require('./edge/google-ads-list-accounts');
const syncCampaigns = require('./edge/google-ads-sync-campaigns');
const syncCountries = require('./edge/google-ads-sync-countries');
const adsMutate = require('./edge/google-ads-mutate');
const applyUtmBulk = require('./edge/google-ads-apply-utm-bulk');
const syncCreatives = require('./edge/google-ads-sync-creatives');
const placementsEvaluate = require('./edge/placements-evaluate');
const placementsCleanup = require('./edge/placements-cleanup');
const placementsUndo = require('./edge/placements-undo');
const migrationListEligible = require('./edge/migration-list-eligible');
const siteSummary = require('./edge/site-summary');
const migrationUploadHtml5 = require('./edge/migration-upload-html5');
const automationRevert = require('./edge/automation-revert');
const siteAutoOnboard = require('./edge/site-auto-onboard');
const campaignRestart = require('./edge/campaign-restart');
const migrationExecute = require('./edge/migration-execute');
const googleAdsSyncPlacements = require('./edge/google-ads-sync-placements');
const { syncOnce: syncLovableMigration, syncHot: syncLovableHot, syncCold: syncLovableCold } = require('./sync-lovable');

const router = express.Router();

router.post('/guest-login', async (_req, res, next) => {
  try {
    const email = `guest_${Date.now()}_${Math.random().toString(36).slice(2, 8)}@guest.local`;
    const password = Math.random().toString(36).slice(2);
    const hash = bcrypt.hashSync(password, 10);
    const r = await pool.query(
      `INSERT INTO auth.users (email, encrypted_password, email_confirmed_at, raw_user_meta_data)
       VALUES ($1, $2, now(), $3) RETURNING *`,
      [email, hash, JSON.stringify({ guest: true })],
    );
    const user = r.rows[0];
    res.json({
      access_token: signAccessToken(user),
      refresh_token: signRefreshToken(user),
      token_type: 'bearer',
      expires_in: JWT_EXPIRES_IN,
      user: { id: user.id, email: user.email, role: 'authenticated' },
    });
  } catch (e) { next(e); }
});

router.post('/scale-unlock-run', requireAuth, scaleUnlockRun);
router.post('/funnel-smart-run', requireAuth, funnelSmartRun);
router.post('/automation-run', requireAuth, automationRun);
router.post('/geo-expansion', requireAuth, geoExpansion);
router.post('/gam-sync-revenue', requireAuth, gamSyncRevenue);
router.post('/generate-daily-snapshot', requireAuth, generateDailySnapshot);
// oauth-callback / status / start are public — Settings page consults them
// without a session (status badges + the Connect button URL builder).
router.post('/google-ads-oauth-callback', oauthCallback);
router.post('/google-ads-oauth-status', oauthStatus);
router.get('/google-ads-oauth-status', oauthStatus);
router.post('/google-ads-oauth-start', oauthStart);
router.get('/google-ads-oauth-start', oauthStart);
router.post('/google-ads-list-accounts', requireAuth, listAccounts);
router.post('/google-ads-sync-campaigns', requireAuth, syncCampaigns);
router.post('/google-ads-sync-countries', requireAuth, syncCountries);
router.post('/google-ads-mutate', requireAuth, adsMutate);
router.post('/google-ads-apply-utm-bulk', requireAuth, applyUtmBulk);
router.post('/google-ads-sync-creatives', requireAuth, syncCreatives);
router.post('/google-ads-sync-placements', requireAuth, googleAdsSyncPlacements);
router.post('/placements-evaluate', requireAuth, placementsEvaluate);
router.post('/placements-cleanup', requireAuth, placementsCleanup);
router.post('/placements-undo', requireAuth, placementsUndo);
router.get('/migration-list-eligible', requireAuth, migrationListEligible);
router.post('/migration-list-eligible', requireAuth, migrationListEligible);
router.get('/site-summary', siteSummary); // public endpoint per Lovable spec
router.post('/site-summary', siteSummary);
router.post('/migration-upload-html5', requireAuth, migrationUploadHtml5);
router.post('/automation-revert', requireAuth, automationRevert);
router.post('/site-auto-onboard', requireAuth, siteAutoOnboard);
router.post('/campaign-restart', requireAuth, campaignRestart);
router.post('/migration-execute', requireAuth, migrationExecute);

// Pull the latest rows from Lovable's Supabase on demand. The cron runs
// HOT every 2 min, COLD every 30 min; these endpoints let any tab's
// "Atualizar" button trigger an immediate refresh without waiting.
//
// /sync-lovable-migration — backwards-compat alias for migration-only sync
// /sync-lovable-hot       — user actions: funnel, automation, placements,
//                            scale unlock, migration  (~15 tables)
// /sync-lovable-cold      — config + slow state: sites, accounts, rules,
//                            placement_status (huge but rare delta)
router.post('/sync-lovable-migration', requireAuth, async (_req, res, next) => {
  try { res.json(await syncLovableMigration()); }
  catch (e) { next(e); }
});
router.post('/sync-lovable-hot', requireAuth, async (_req, res, next) => {
  try { res.json(await syncLovableHot()); }
  catch (e) { next(e); }
});
router.post('/sync-lovable-cold', requireAuth, async (_req, res, next) => {
  try { res.json(await syncLovableCold()); }
  catch (e) { next(e); }
});

// Bucket B — remaining stubs (heavy ports deferred).
const BUCKET_B = new Set([
  // All major functions ported. Empty stub list — any unrecognised function
  // name now falls through to the 404 below instead of the 501 stub.
]);

router.post('/:name', requireAuth, (req, res) => {
  const { name } = req.params;
  if (BUCKET_B.has(name)) {
    return res.status(501).json({
      error: 'not_implemented',
      function: name,
      message: `"${name}" requer reconexão OAuth do Google Ads (Bucket B). Re-port em andamento.`,
    });
  }
  res.status(404).json({ error: 'function_not_found', name });
});

module.exports = router;
