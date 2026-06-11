// GoTrue-compatible /auth/v1 endpoints.

const express = require('express');
const bcrypt = require('bcryptjs');
const { pool } = require('./db');
const {
  signAccessToken, signRefreshToken, verifyToken, requireAuth, JWT_EXPIRES_IN,
} = require('./auth');

const router = express.Router();

function publicUser(row) {
  if (!row) return null;
  return {
    id: row.id, aud: 'authenticated', role: 'authenticated',
    email: row.email, phone: '',
    email_confirmed_at: row.email_confirmed_at,
    confirmed_at: row.email_confirmed_at,
    last_sign_in_at: row.last_sign_in_at,
    created_at: row.created_at, updated_at: row.updated_at,
    user_metadata: row.raw_user_meta_data || {},
    app_metadata: { provider: 'email', providers: ['email'], ...(row.raw_app_meta_data || {}) },
    identities: [],
  };
}

function sessionFor(userRow) {
  return {
    access_token: signAccessToken(userRow),
    token_type: 'bearer',
    expires_in: JWT_EXPIRES_IN,
    expires_at: Math.floor(Date.now() / 1000) + JWT_EXPIRES_IN,
    refresh_token: signRefreshToken(userRow),
    user: publicUser(userRow),
  };
}

router.post('/token', async (req, res, next) => {
  try {
    const grant = String(req.query.grant_type || 'password');
    if (grant === 'password') {
      const { email, password } = req.body || {};
      if (!email || !password) {
        return res.status(400).json({ error: 'invalid_request', error_description: 'email and password required' });
      }
      const r = await pool.query(
        `SELECT * FROM auth.users WHERE lower(email) = lower($1) LIMIT 1`, [email],
      );
      const user = r.rows[0];
      if (!user || !user.encrypted_password || !bcrypt.compareSync(password, user.encrypted_password)) {
        return res.status(400).json({ error: 'invalid_grant', error_description: 'Invalid login credentials' });
      }
      await pool.query(
        `UPDATE auth.users SET last_sign_in_at = now(), updated_at = now() WHERE id = $1`, [user.id],
      );
      user.last_sign_in_at = new Date();
      return res.json(sessionFor(user));
    }
    if (grant === 'refresh_token') {
      const { refresh_token } = req.body || {};
      if (!refresh_token) return res.status(400).json({ error: 'invalid_request' });
      let claims;
      try { claims = verifyToken(refresh_token); } catch { return res.status(401).json({ error: 'invalid_grant' }); }
      if (claims.type !== 'refresh') return res.status(401).json({ error: 'invalid_grant' });
      const r = await pool.query(`SELECT * FROM auth.users WHERE id = $1`, [claims.sub]);
      const user = r.rows[0];
      if (!user) return res.status(401).json({ error: 'invalid_grant' });
      return res.json(sessionFor(user));
    }
    return res.status(400).json({ error: 'unsupported_grant_type' });
  } catch (e) { next(e); }
});

router.post('/signup', async (req, res, next) => {
  try {
    const { email, password, data } = req.body || {};
    if (!email || !password) {
      return res.status(400).json({ error: 'invalid_request', error_description: 'email and password required' });
    }
    const existing = await pool.query(
      `SELECT id FROM auth.users WHERE lower(email) = lower($1) LIMIT 1`, [email],
    );
    if (existing.rowCount > 0) {
      return res.status(422).json({ error: 'user_already_exists', error_description: 'User already registered' });
    }
    const hash = bcrypt.hashSync(password, 10);
    const r = await pool.query(
      `INSERT INTO auth.users (email, encrypted_password, email_confirmed_at, raw_user_meta_data)
       VALUES ($1, $2, now(), $3) RETURNING *`,
      [email, hash, data ? JSON.stringify(data) : '{}'],
    );
    res.status(200).json(sessionFor(r.rows[0]));
  } catch (e) { next(e); }
});

router.post('/logout', requireAuth, (_req, res) => { res.status(204).end(); });

router.get('/user', requireAuth, async (req, res, next) => {
  try {
    const r = await pool.query(`SELECT * FROM auth.users WHERE id = $1`, [req.auth.sub]);
    if (r.rowCount === 0) return res.status(404).json({ error: 'user_not_found' });
    res.json(publicUser(r.rows[0]));
  } catch (e) { next(e); }
});

router.put('/user', requireAuth, async (req, res, next) => {
  try {
    const { email, password, data } = req.body || {};
    const sets = [], params = [];
    if (email) { params.push(email); sets.push(`email = $${params.length}`); }
    if (password) { params.push(bcrypt.hashSync(password, 10)); sets.push(`encrypted_password = $${params.length}`); }
    if (data) { params.push(JSON.stringify(data)); sets.push(`raw_user_meta_data = $${params.length}`); }
    if (sets.length === 0) {
      const r = await pool.query(`SELECT * FROM auth.users WHERE id = $1`, [req.auth.sub]);
      return res.json(publicUser(r.rows[0]));
    }
    sets.push(`updated_at = now()`);
    params.push(req.auth.sub);
    const r = await pool.query(
      `UPDATE auth.users SET ${sets.join(', ')} WHERE id = $${params.length} RETURNING *`, params,
    );
    res.json(publicUser(r.rows[0]));
  } catch (e) { next(e); }
});

module.exports = router;
