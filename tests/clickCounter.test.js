const test = require('node:test');
const assert = require('node:assert');
const { parseReferrer, parseCountry, parseUserAgent } = require('../src/clickCounter');
const { redis } = require('../src/redis');

// Close the background Redis socket after unit tests finish so node --test exits immediately.
test.after(() => redis.disconnect());

test('parseReferrer extracts normalized hostname and strips query strings', () => {
  assert.strictEqual(parseReferrer('https://www.Google.com/search?q=secret'), 'google.com');
  assert.strictEqual(parseReferrer('https://news.ycombinator.com/item?id=1'), 'news.ycombinator.com');
  assert.strictEqual(parseReferrer(''), '(direct)');
  assert.strictEqual(parseReferrer(null), '(direct)');
  assert.strictEqual(parseReferrer('not a valid url'), '(invalid)');
});

test('parseCountry reads proxy geo headers and rejects junk', () => {
  const fakeReq = (headers) => ({ get: (k) => headers[k.toLowerCase()] });
  assert.strictEqual(parseCountry(fakeReq({ 'cf-ipcountry': 'in' })), 'IN');
  assert.strictEqual(parseCountry(fakeReq({ 'x-country': 'US' })), 'US');
  assert.strictEqual(parseCountry(fakeReq({ 'cf-ipcountry': 'XX' })), '(unknown)');
  assert.strictEqual(parseCountry(fakeReq({ 'x-country': 'india' })), '(unknown)');
  assert.strictEqual(parseCountry(fakeReq({})), '(unknown)');
});

test('parseUserAgent buckets browsers accurately (Edge before Chrome before Safari)', () => {
  assert.strictEqual(
    parseUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0'),
    'Edge'
  );
  assert.strictEqual(
    parseUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36'),
    'Chrome'
  );
  assert.strictEqual(
    parseUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 Version/17.0 Safari/605.1.15'),
    'Safari'
  );
  assert.strictEqual(parseUserAgent('Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0'), 'Firefox');
  assert.strictEqual(parseUserAgent('Googlebot/2.1 (+http://www.google.com/bot.html)'), 'Bot');
  assert.strictEqual(parseUserAgent('curl/8.7.1'), 'CLI');
  assert.strictEqual(parseUserAgent(''), '(none)');
});
