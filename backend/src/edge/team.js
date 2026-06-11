// Team management — the admin user (the one who owns the GAM + Ads
// accounts) creates employee logins with site-scoped access. Employees
// authenticate normally with their own email/password but their JWT
// carries the parent admin's id so all data queries are scoped to the
// admin's tenant + the employee's allowed sites.
//
// Endpoints (mounted under /functions/v1/team/...):
//   GET    /team                    → list this admin's team members
//   POST   /team                    → create employee (email, password, display_name, site_ids[])
//   PATCH  /team/:member_id         → update display_name / site_ids
//   DELETE /team/:member_id         → remove employee
//   GET    /team/me                 → who am I (admin? employee? what sites can I see?)

const express = require('express');
const bcrypt = require('bcryptjs');
const { pool } = require('../db');
const { requireAuth } = require('../auth');

const router = express.Router();

async function isAdmin(userId) {
  // Admin = a user who is NOT registered as an employee of someone else.
  // Avoids needing a flag on auth.users.
  const r = await pool.query(
    `SELECT 1 FROM public.team_members WHERE employee_user_id = $1 LIMIT 1`,
    [userId],
  );
  return r.rowCount === 0;
}

async function adminIdFor(userId) {
  // Returns the admin's user_id this user belongs to. For an admin, it's
  // themselves. For an employee, it's the row that points to them.
  const r = await pool.query(
    `SELECT admin_user_id FROM public.team_members WHERE employee_user_id = $1 LIMIT 1`,
    [userId],
  );
  return r.rows[0]?.admin_user_id || userId;
}

async function allowedSiteIds(userId) {
  // Returns null for admins (= all sites of their tenant accessible) or
  // the array of site_ids for an employee.
  const isAdm = await isAdmin(userId);
  if (isAdm) return null;
  const r = await pool.query(
    `SELECT p.site_id::text AS site_id
       FROM public.team_site_permissions p
       JOIN public.team_members m ON m.id = p.team_member_id
      WHERE m.employee_user_id = $1`,
    [userId],
  );
  return r.rows.map((x) => x.site_id);
}

// GET /team/me — sidebar uses this to decide whether to show the Admin tab.
// IMPORTANT: attachAuth() swaps `sub` to the admin's id for employees so
// data queries scope correctly. Here we want to identify the ACTUAL caller,
// so we read `employee_sub` first (set only for employees) then fall back
// to `sub` (the admin's own id when they're the caller).
router.get('/me', requireAuth, async (req, res, next) => {
  try {
    const actualUserId = req.auth.employee_sub || req.auth.sub;
    const isAdm = !req.auth.is_employee;
    const adminId = req.auth.sub; // already the admin's id
    const sites = isAdm ? null : (req.auth.allowed_site_ids || []);
    res.json({
      user_id: actualUserId,
      email: req.auth.email,
      is_admin: isAdm,
      admin_user_id: adminId,
      allowed_site_ids: sites,
    });
  } catch (e) { next(e); }
});

// GET /team — list employees this admin owns
router.get('/', requireAuth, async (req, res, next) => {
  try {
    if (req.auth.is_employee) {
      return res.status(403).json({ error: 'Apenas administradores podem listar a equipe' });
    }
    const userId = req.auth.sub;
    const r = await pool.query(
      `SELECT m.id, m.display_name, m.created_at,
              u.email,
              ARRAY(
                SELECT s.site_id::text FROM public.team_site_permissions s
                 WHERE s.team_member_id = m.id
              ) AS site_ids
         FROM public.team_members m
         JOIN auth.users u ON u.id = m.employee_user_id
        WHERE m.admin_user_id = $1
        ORDER BY m.created_at DESC`,
      [userId],
    );
    res.json({ members: r.rows });
  } catch (e) { next(e); }
});

// POST /team — create a new employee user owned by this admin
router.post('/', requireAuth, async (req, res, next) => {
  const client = await pool.connect();
  try {
    if (req.auth.is_employee) {
      return res.status(403).json({ error: 'Apenas administradores podem criar funcionários' });
    }
    const userId = req.auth.sub;
    const body = req.body || {};
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');
    const displayName = body.display_name ? String(body.display_name).trim() : null;
    const siteIds = Array.isArray(body.site_ids) ? body.site_ids.filter((x) => typeof x === 'string') : [];

    if (!email || !email.includes('@')) return res.status(400).json({ error: 'email inválido' });
    if (password.length < 6) return res.status(400).json({ error: 'senha precisa ter ao menos 6 caracteres' });
    if (siteIds.length === 0) return res.status(400).json({ error: 'selecione ao menos 1 site' });

    await client.query('BEGIN');

    // Ensure all site_ids belong to this admin (prevent cross-tenant grants).
    const verify = await client.query(
      `SELECT count(*)::int AS n FROM public.sites
        WHERE user_id = $1 AND id = ANY($2::uuid[])`,
      [userId, siteIds],
    );
    if (verify.rows[0].n !== siteIds.length) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Algum site não pertence a você' });
    }

    // Check email isn't already taken.
    const existing = await client.query(`SELECT id FROM auth.users WHERE email = $1`, [email]);
    if (existing.rowCount > 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Email já está em uso' });
    }

    const hash = bcrypt.hashSync(password, 10);
    const userRes = await client.query(
      `INSERT INTO auth.users (email, encrypted_password, email_confirmed_at, raw_user_meta_data)
       VALUES ($1, $2, now(), $3)
       RETURNING id`,
      [email, hash, JSON.stringify({ display_name: displayName, employee_of: userId })],
    );
    const employeeId = userRes.rows[0].id;

    const memberRes = await client.query(
      `INSERT INTO public.team_members (admin_user_id, employee_user_id, display_name)
       VALUES ($1, $2, $3) RETURNING id`,
      [userId, employeeId, displayName],
    );
    const memberId = memberRes.rows[0].id;

    for (const siteId of siteIds) {
      await client.query(
        `INSERT INTO public.team_site_permissions (team_member_id, site_id)
         VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [memberId, siteId],
      );
    }
    await client.query('COMMIT');
    res.status(201).json({
      ok: true,
      member: { id: memberId, employee_user_id: employeeId, email, display_name: displayName, site_ids: siteIds },
    });
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch { /* ignore */ }
    next(e);
  } finally {
    client.release();
  }
});

// PATCH /team/:member_id — update display_name and/or site permissions
router.patch('/:memberId', requireAuth, async (req, res, next) => {
  const client = await pool.connect();
  try {
    if (req.auth.is_employee) {
      return res.status(403).json({ error: 'Apenas administradores' });
    }
    const userId = req.auth.sub;
    const memberId = req.params.memberId;
    const body = req.body || {};

    // Verify ownership
    const own = await client.query(
      `SELECT 1 FROM public.team_members WHERE id = $1 AND admin_user_id = $2`,
      [memberId, userId],
    );
    if (own.rowCount === 0) return res.status(404).json({ error: 'Funcionário não encontrado' });

    await client.query('BEGIN');
    if (typeof body.display_name === 'string') {
      await client.query(
        `UPDATE public.team_members SET display_name = $1 WHERE id = $2`,
        [body.display_name.trim() || null, memberId],
      );
    }
    if (Array.isArray(body.site_ids)) {
      const siteIds = body.site_ids.filter((x) => typeof x === 'string');
      const verify = await client.query(
        `SELECT count(*)::int AS n FROM public.sites WHERE user_id = $1 AND id = ANY($2::uuid[])`,
        [userId, siteIds],
      );
      if (verify.rows[0].n !== siteIds.length) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Algum site não pertence a você' });
      }
      await client.query(`DELETE FROM public.team_site_permissions WHERE team_member_id = $1`, [memberId]);
      for (const siteId of siteIds) {
        await client.query(
          `INSERT INTO public.team_site_permissions (team_member_id, site_id) VALUES ($1, $2)`,
          [memberId, siteId],
        );
      }
    }
    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch { /* ignore */ }
    next(e);
  } finally {
    client.release();
  }
});

// DELETE /team/:member_id — remove employee + their login
router.delete('/:memberId', requireAuth, async (req, res, next) => {
  const client = await pool.connect();
  try {
    if (req.auth.is_employee) {
      return res.status(403).json({ error: 'Apenas administradores' });
    }
    const userId = req.auth.sub;
    const memberId = req.params.memberId;
    const own = await client.query(
      `SELECT employee_user_id FROM public.team_members
        WHERE id = $1 AND admin_user_id = $2`,
      [memberId, userId],
    );
    if (own.rowCount === 0) return res.status(404).json({ error: 'Funcionário não encontrado' });
    const employeeId = own.rows[0].employee_user_id;

    await client.query('BEGIN');
    // Cascades will drop team_site_permissions; we also need to delete the
    // auth.users row so the employee can't log in anymore.
    await client.query(`DELETE FROM public.team_members WHERE id = $1`, [memberId]);
    await client.query(`DELETE FROM auth.users WHERE id = $1`, [employeeId]);
    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch { /* ignore */ }
    next(e);
  } finally {
    client.release();
  }
});

module.exports = { router, isAdmin, adminIdFor, allowedSiteIds };
