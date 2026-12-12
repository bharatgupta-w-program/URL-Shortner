const test = require('node:test');
const assert = require('node:assert');
const { randomSlug, isValidSlugFormat, isReserved } = require('../src/slug');

test('randomSlug is 7 base62 chars', () => {
  for (let i = 0; i < 1000; i++) assert.match(randomSlug(), /^[0-9A-Za-z]{7}$/);
});
test('randomSlug has no collisions in 50k draws', () => {
  const s = new Set(); for (let i = 0; i < 50000; i++) s.add(randomSlug());
  assert.strictEqual(s.size, 50000);
});
test('custom slug format', () => {
  assert.ok(isValidSlugFormat('my-link_1'));
  for (const bad of ['ab', 'a'.repeat(33), 'has space', 'a/b', '', null]) assert.ok(!isValidSlugFormat(bad));
});
test('reserved slugs, case-insensitive', () => {
  assert.ok(isReserved('links')); assert.ok(isReserved('API')); assert.ok(!isReserved('hello'));
});
