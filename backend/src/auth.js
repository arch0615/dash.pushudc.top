const jwt = require('jsonwebtoken');
const { pool } = require('./db');

const JWT_SECRET = process.env.JWT_SECRET;
const JWT_ISSUER = process.env.JWT_ISSUER || 'dash.pushudc.top';
const JWT_AUDIENCE = process.env.JWT_AUDIENCE || 'authenticated';
const JWT_EXPIRES_IN = Number(process.env.JWT_EXPIRES_IN || 3600);

if (!JWT_SECRET) {
  throw new Error('JWT_SECRET is required (see backend-pg/.env)');
}

function signAccessToken(user) {
  return jwt.sign(
    {
      sub: user.id,
      email: user.email,
      role: 'authenticated',
      user_metadata: user.raw_user_meta_data || {},
      app_metadata: user.raw_app_meta_data || {},
    },
    JWT_SECRET,
    { issuer: JWT_ISSUER, audience: JWT_AUDIENCE, expiresIn: JWT_EXPIRES_IN },
  );
}

function signRefreshToken(user) {
  return jwt.sign({ sub: user.id, type: 'refresh' }, JWT_SECRET, {
    issuer: JWT_ISSUER, expiresIn: '30d',
  });
}

function verifyToken(token) {
  return jwt.verify(token, JWT_SECRET, { issuer: JWT_ISSUER });
}

// Cache (user_id → { is_employee, admin_user_id, allowed_site_ids[] })
// to avoid hitting the DB on every request. Invalidated on any team
// mutation (handled in src/edge/team.js via cache.clear()).
const teamCache = new Map();
const TEAM_CACHE_TTL_MS = 60_000;

async function loadTeamScope(userId) {
  const cached = teamCache.get(userId);
  if (cached && cached.expires > Date.now()) return cached.value;
  const r = await pool.query(
    `SELECT m.admin_user_id::text AS admin_user_id,
            ARRAY(
              SELECT s.site_id::text FROM public.team_site_permissions s
               WHERE s.team_member_id = m.id
            ) AS site_ids
       FROM public.team_members m
      WHERE m.employee_user_id = $1
      LIMIT 1`,
    [userId],
  );
  const value = r.rowCount === 0
    ? { is_employee: false, admin_user_id: userId, allowed_site_ids: null }
    : { is_employee: true, admin_user_id: r.rows[0].admin_user_id, allowed_site_ids: r.rows[0].site_ids };
  teamCache.set(userId, { value, expires: Date.now() + TEAM_CACHE_TTL_MS });
  return value;
}

function clearTeamCache(userId) {
  if (userId) teamCache.delete(userId); else teamCache.clear();
}

async function attachAuth(req, _res, next) {
  req.auth = null;
  const header = req.headers.authorization || '';
  const m = header.match(/^Bearer\s+(.+)$/i);
  if (!m) return next();
  let decoded;
  try { decoded = verifyToken(m[1]); } catch { return next(); }
  // Augment: if the caller is an employee, scope all data queries to
  // their admin's tenant by swapping `sub` to the admin's user_id.
  // Keep the original employee id on `employee_sub` so endpoints that
  // need to identify the actual caller (team.js, audit logs) can still
  // do so.
  try {
    const scope = await loadTeamScope(decoded.sub);
    req.auth = {
      ...decoded,
      sub: scope.admin_user_id,
      employee_sub: scope.is_employee ? decoded.sub : null,
      allowed_site_ids: scope.allowed_site_ids,
      is_employee: scope.is_employee,
    };
  } catch (e) {
    req.auth = decoded;
  }
  next();
}

function requireAuth(req, res, next) {
  if (!req.auth || !req.auth.sub) {
    return res.status(401).json({ code: 401, message: 'JWT expired or invalid' });
  }
  next();
}

module.exports = {
  signAccessToken, signRefreshToken, verifyToken,
  attachAuth, requireAuth, JWT_EXPIRES_IN,
  clearTeamCache,
};
