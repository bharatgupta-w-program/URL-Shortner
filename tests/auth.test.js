const test = require('node:test');
const assert = require('node:assert');
const auth = require('../src/auth');

test('hashPassword and verifyPassword validate right password and reject wrong one', async () => {
  const hash = await auth.hashPassword('correct-horse-battery');
  assert.ok(hash.startsWith('scrypt:'));
  assert.strictEqual(await auth.verifyPassword('correct-horse-battery', hash), true);
  assert.strictEqual(await auth.verifyPassword('wrong-password', hash), false);
});

test('signToken and verifyToken round-trip and reject tampered or expired tokens', () => {
  const tok = auth.signToken({ id: 42, name: 'Maya', email: 'maya@example.com' }, 300);
  const parsed = auth.verifyToken(tok);
  assert.deepStrictEqual(parsed, { id: '42', name: 'Maya', email: 'maya@example.com' });

  // Tampered payload
  const parts = tok.split('.');
  parts[1] = Buffer.from(JSON.stringify({ sub: '1', exp: 9999999999 })).toString('base64url');
  assert.strictEqual(auth.verifyToken(parts.join('.')), null);

  // Expired token
  const expired = auth.signToken({ id: 42, name: 'Maya', email: 'maya@example.com' }, -5);
  assert.strictEqual(auth.verifyToken(expired), null);
});
