// Real session authentication: scrypt password hashing + HMAC-SHA256 signed HttpOnly cookies.
// Also accepts Authorization: Bearer <token>.
// Note: X-User-Id stub header is REJECTED unless ALLOW_DEV_HEADER_AUTH=1 (used only by bench/* scripts).
const crypto = require('node:crypto');
const { promisify } = require('node:util');

const scryptAsync = promisify(crypto.scrypt);

const SECRET = process.env.AUTH_SECRET || 'dusk-dev-secret-replace-in-production';
const COOKIE_NAME = 'dusk_session';
const SESSION_TTL_SEC = 7 * 24 * 60 * 60; // 7 days

const b64url = (buf) => Buffer.from(buf).toString('base64url');

async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = await scryptAsync(password, salt, 64);
  return `scrypt:${salt}:${derived.toString('hex')}`;
}

async function verifyPassword(password, stored) {
  if (typeof stored !== 'string' || !stored.startsWith('scrypt:')) return false;
  const [, salt, hashHex] = stored.split(':');
  if (!salt || !hashHex) return false;
  const expected = Buffer.from(hashHex, 'hex');
  const actual = await scryptAsync(password, salt, expected.length);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

function signToken({ id, name, email }, ttlSec = SESSION_TTL_SEC) {
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({
    sub: String(id),
    name: String(name || ''),
    email: String(email || ''),
    exp: Math.floor(Date.now() / 1000) + ttlSec,
  }));
  const sig = crypto.createHmac('sha256', SECRET).update(`${header}.${payload}`).digest('base64url');
  return `${header}.${payload}.${sig}`;
}

function verifyToken(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, payload, sig] = parts;
  const expectedSig = crypto.createHmac('sha256', SECRET).update(`${header}.${payload}`).digest();
  let actualSig;
  try { actualSig = Buffer.from(sig, 'base64url'); } catch { return null; }
  if (expectedSig.length !== actualSig.length || !crypto.timingSafeEqual(expectedSig, actualSig)) {
    return null;
  }
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!data || !/^\d{1,18}$/.test(String(data.sub || ''))) return null;
    if (typeof data.exp !== 'number' || data.exp <= Math.floor(Date.now() / 1000)) return null;
    return { id: String(data.sub), name: data.name || 'User', email: data.email || '' };
  } catch {
    return null;
  }
}

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function setSessionCookie(res, token) {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  res.setHeader(
    'Set-Cookie',
    `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL_SEC}${secure}`
  );
}

function clearSessionCookie(res) {
  res.setHeader(
    'Set-Cookie',
    `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`
  );
}

function getSessionUser(req) {
  const authHdr = req.get('authorization') || '';
  if (authHdr.toLowerCase().startsWith('bearer ')) {
    const u = verifyToken(authHdr.slice(7).trim());
    if (u) return u;
  }
  const cookies = parseCookies(req.get('cookie'));
  if (cookies[COOKIE_NAME]) {
    const u = verifyToken(cookies[COOKIE_NAME]);
    if (u) return u;
  }
  // Opt-in test hook used ONLY by bench/cache-check.js and bench/abuse-and-clicks-check.js.
  if (process.env.ALLOW_DEV_HEADER_AUTH === '1') {
    const devId = req.get('x-user-id');
    if (devId && /^\d{1,18}$/.test(devId)) {
      return { id: devId, name: `Test User ${devId}`, email: '' };
    }
  }
  return null;
}

// JSON API auth guard (returns 401 JSON when not authenticated).
function auth(req, res, next) {
  const user = getSessionUser(req);
  if (!user) {
    return res.status(401).json({ error: 'authentication required' });
  }
  req.userId = user.id;
  req.user = user;
  next();
}

// HTML page auth guard (redirects unauthenticated browsers straight to /login).
function requirePageAuth(req, res, next) {
  const user = getSessionUser(req);
  if (!user) {
    const nextUrl = req.originalUrl && req.originalUrl !== '/' ? `?next=${encodeURIComponent(req.originalUrl)}` : '';
    return res.redirect(302, `/login${nextUrl}`);
  }
  req.userId = user.id;
  req.user = user;
  next();
}

auth.requirePageAuth = requirePageAuth;
auth.getSessionUser = getSessionUser;
auth.hashPassword = hashPassword;
auth.verifyPassword = verifyPassword;
auth.signToken = signToken;
auth.verifyToken = verifyToken;
auth.setSessionCookie = setSessionCookie;
auth.clearSessionCookie = clearSessionCookie;
auth.COOKIE_NAME = COOKIE_NAME;

module.exports = auth;
