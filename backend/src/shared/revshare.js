const { pool } = require('../db');

const DEFAULT_REV_SHARE_PCT = 6.5;

async function getRevSharePct(userId) {
  try {
    const r = await pool.query(
      `SELECT revenue_share_pct FROM public.rules_config WHERE user_id = $1 LIMIT 1`, [userId],
    );
    const v = Number(r.rows[0]?.revenue_share_pct);
    if (Number.isFinite(v) && v >= 0 && v < 100) return v;
  } catch {}
  return DEFAULT_REV_SHARE_PCT;
}

async function getNetFactor(userId) {
  return 1 - (await getRevSharePct(userId)) / 100;
}

module.exports = { getRevSharePct, getNetFactor, DEFAULT_REV_SHARE_PCT };
