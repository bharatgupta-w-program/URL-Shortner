const crypto = require('node:crypto');

const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'; // base62
const DEFAULT_LENGTH = 7; // 62^7 ≈ 3.5 trillion

// Paths that must never be claimed as slugs (they collide with real routes).
const RESERVED = new Set([
  'links', 'api', 'health', 'admin', 'login', 'logout', 'signup', 'register',
  'auth', 'static', 'assets', 'favicon.ico', 'robots.txt', 'stats',
]);

const CUSTOM_RE = /^[A-Za-z0-9_-]{3,32}$/;

// crypto.randomInt is uniform (no modulo bias), unlike Math.random() % 62.
function randomSlug(length = DEFAULT_LENGTH) {
  let out = '';
  for (let i = 0; i < length; i++) out += ALPHABET[crypto.randomInt(ALPHABET.length)];
  return out;
}

function isValidSlugFormat(slug) {
  return typeof slug === 'string' && CUSTOM_RE.test(slug);
}

function isReserved(slug) {
  return RESERVED.has(slug.toLowerCase());
}

module.exports = { randomSlug, isValidSlugFormat, isReserved, ALPHABET, DEFAULT_LENGTH };
