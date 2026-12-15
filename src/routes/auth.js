// Authentication endpoints: Sign up, Sign in, Demo login, Current user, and Sign out.
const express = require('express');
const pool = require('../db');
const auth = require('../auth');
const { createRateLimiter } = require('../rateLimiter');

const router = express.Router();

// Protect login/signup against brute-force password guessing (20 attempts / 60 s per IP).
const authLimiter = createRateLimiter({
  scope: 'auth',
  limit: parseInt(process.env.RL_AUTH_LIMIT, 10) || 20,
  windowSec: 60,
  keyFn: (req) => req.ip,
});

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

// POST /api/auth/signup  { name, email, password }
router.post('/signup', authLimiter, async (req, res, next) => {
  try {
    const { name, email, password } = req.body || {};
    const cleanName = typeof name === 'string' ? name.trim() : '';
    const cleanEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';

    if (!cleanName || cleanName.length > 60) {
      return res.status(400).json({ error: 'name is required (max 60 chars)' });
    }
    if (!cleanEmail || cleanEmail.length > 120 || !EMAIL_RE.test(cleanEmail)) {
      return res.status(400).json({ error: 'valid email is required' });
    }
    if (typeof password !== 'string' || password.length < 6 || password.length > 128) {
      return res.status(400).json({ error: 'password must be 6 to 128 characters' });
    }

    const passwordHash = await auth.hashPassword(password);
    try {
      const { rows } = await pool.query(
        `INSERT INTO users (name, email, password_hash)
         VALUES ($1, $2, $3)
         RETURNING id, name, email, created_at`,
        [cleanName, cleanEmail, passwordHash]
      );
      const user = rows[0];
      const token = auth.signToken(user);
      auth.setSessionCookie(res, token);
      return res.status(201).json({ user });
    } catch (e) {
      if (e.code === '23505') {
        return res.status(409).json({ error: 'an account with this email already exists' });
      }
      throw e;
    }
  } catch (e) { next(e); }
});

// POST /api/auth/login  { email, password }
router.post('/login', authLimiter, async (req, res, next) => {
  try {
    const { email, password } = req.body || {};
    const cleanEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
    if (!cleanEmail || typeof password !== 'string' || !password) {
      return res.status(400).json({ error: 'email and password are required' });
    }

    const { rows } = await pool.query(
      'SELECT id, name, email, password_hash, created_at FROM users WHERE email = $1',
      [cleanEmail]
    );
    const row = rows[0];
    if (!row || !(await auth.verifyPassword(password, row.password_hash))) {
      return res.status(401).json({ error: 'invalid email or password' });
    }

    const user = { id: row.id, name: row.name, email: row.email, created_at: row.created_at };
    const token = auth.signToken(user);
    auth.setSessionCookie(res, token);
    res.json({ user });
  } catch (e) { next(e); }
});

// POST /api/auth/demo  (1-click demo login tied to user id 1 when available so seeded links appear)
router.post('/demo', authLimiter, async (req, res, next) => {
  try {
    const demoEmail = 'demo@dusk.app';
    let { rows } = await pool.query(
      'SELECT id, name, email, created_at FROM users WHERE email = $1',
      [demoEmail]
    );
    if (!rows[0]) {
      const hash = await auth.hashPassword('dusk-demo-pass');
      // Claim id = 1 if free so seeded benchmark links (user_id = 1) belong to Demo Explorer.
      const idOneTaken = (await pool.query('SELECT 1 FROM users WHERE id = 1')).rowCount > 0;
      if (!idOneTaken) {
        ({ rows } = await pool.query(
          `INSERT INTO users (id, name, email, password_hash)
           VALUES (1, 'Demo Explorer', $1, $2)
           ON CONFLICT (email) DO UPDATE SET name = EXCLUDED.name
           RETURNING id, name, email, created_at`,
          [demoEmail, hash]
        ));
        await pool.query(`SELECT setval(pg_get_serial_sequence('users', 'id'), GREATEST((SELECT MAX(id) FROM users), 1))`);
      } else {
        ({ rows } = await pool.query(
          `INSERT INTO users (name, email, password_hash)
           VALUES ('Demo Explorer', $1, $2)
           ON CONFLICT (email) DO UPDATE SET name = EXCLUDED.name
           RETURNING id, name, email, created_at`,
          [demoEmail, hash]
        ));
      }
    }
    const user = rows[0];
    const token = auth.signToken(user);
    auth.setSessionCookie(res, token);
    res.json({ user });
  } catch (e) { next(e); }
});

// POST /api/auth/logout
router.post('/logout', (req, res) => {
  auth.clearSessionCookie(res);
  res.json({ ok: true });
});

// GET /api/auth/me  (returns the currently authenticated user)
router.get('/me', auth, async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      'SELECT id, name, email, created_at FROM users WHERE id = $1',
      [req.userId]
    );
    if (rows[0]) return res.json({ user: rows[0] });
    // Fallback when running under ALLOW_DEV_HEADER_AUTH=1 in bench scripts
    res.json({ user: req.user });
  } catch (e) { next(e); }
});

module.exports = router;
