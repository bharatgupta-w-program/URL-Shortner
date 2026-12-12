const test = require('node:test');
const assert = require('node:assert');
const { validateTargetUrl, ValidationError } = require('../src/urlValidator');

const rejects = (u, opts) => assert.rejects(validateTargetUrl(u, opts), ValidationError);

test('blocks non-http schemes', async () => {
  for (const u of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html,hi', 'file:///etc/passwd', 'ftp://x.com'])
    await rejects(u);
});
test('blocks private/loopback/metadata IP literals', async () => {
  for (const u of ['http://127.0.0.1', 'http://10.0.0.5', 'http://192.168.1.1', 'http://172.16.0.1',
                   'http://169.254.169.254/latest/meta-data', 'http://[::1]/', 'http://[fd00::1]/',
                   'http://[::ffff:127.0.0.1]/', 'http://0x7f.1/', 'http://2130706433/', 'http://localhost:3000'])
    await rejects(u);
});
test('blocks credentials, junk, too long', async () => {
  await rejects('https://user:pw@example.com');
  await rejects('not a url');
  await rejects('');
  await rejects('https://example.com/' + 'a'.repeat(3000));
});
test('blocks self-loop', async () => {
  await rejects('https://sho.rt/abc', { selfHost: 'sho.rt' });
});
test('allows public IP literal', async () => {
  assert.strictEqual(await validateTargetUrl('https://8.8.8.8/x'), 'https://8.8.8.8/x');
});
