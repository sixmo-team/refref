import assert from 'node:assert/strict';
import test from 'node:test';
import { webhookOriginAllowed, webhookTransportFromEnv } from '../packages/referral/src/webhook-origins.ts';
import { privateWebhookRoutes } from './webhook-policy.mjs';

const origin = 'https://receiver.example.test:8443';
const allowed = (text, policy) => webhookOriginAllowed(new URL(text), policy);

test('no default recipient and no vendor fallback, including private mode', () => {
  for (const privateMode of [true, false]) {
    const policy = webhookTransportFromEnv([], privateMode);
    for (const url of [origin, 'https://api.refref.app', 'http://acme:3003/hook']) {
      assert.equal(allowed(url, policy), false);
    }
  }
});

test('exact origins only; no wildcard, credentials, hosts masquerading as paths or token in errors', () => {
  for (const value of ['*', '', 'https://*.example.test', origin + '?', origin + '#', origin + '/a/..',
    'https://alice:do-not-log@receiver.example.test', 'http://receiver.example.test',
    'https://a.test\\host', 'https://a.test:99999', 'https://a.test,https://b.test']) {
    assert.throws(() => webhookTransportFromEnv([value], true), { message: 'Invalid WEBHOOK_ALLOWED_ORIGINS' });
  }
  const policy = webhookTransportFromEnv([origin, 'https://Second.example.test:443/'], false);
  for (const rejected of ['https://receiver.example.test', 'https://receiver.example.test.attacker.test:8443',
    'https://username@receiver.example.test:8443', 'http://receiver.example.test:8443', origin + '/h#ignored']) {
    assert.equal(allowed(rejected, policy), false);
  }
  assert.ok(allowed(origin + '/queue?a=b', policy));
  assert.ok(allowed('https://second.example.test/hook', policy));
});

test('private operator destinations require canonical HTTPS origins and non-private pins, never vendor or local aliases', () => {
  const route = { origin, address: '192.0.2.24' };
  const second = { origin: 'https://other.example.test', address: '2001:db8::1' };
  assert.deepEqual(privateWebhookRoutes([route, second]), [
    { host: 'receiver.example.test', port: 8443, address: '192.0.2.24' },
    { host: 'other.example.test', port: 443, address: '2001:db8::1' },
  ]);
  for (const routes of [null, [], [route, route], [origin], [{ ...route, token: 'private' }]])
    assert.throws(() => privateWebhookRoutes(routes));
  for (const address of ['127.0.0.1', '10.0.0.2', '169.254.169.254', '100.64.0.1', 'bad', '::1', '::ffff:192.168.1.1',
    '64:ff9b::a00:1', 'fe80::1%eth0', '2001:db8::1%eth0', '::ffff:999.999.999.999'])
    assert.throws(() => privateWebhookRoutes([{ origin, address }]));
  for (const invalid of ['http://acme:3003', 'https://*.example.test', 'https://user@a.test', 'https://a.test/p',
    'https://a.test:0', 'https://a.test#', 'https://localhost', 'https://127.0.0.1', 'https://[::1]',
    'https://api.refref.app', 'https://refref.ai', 'https://us.i.posthog.com', 'https://api.refref.ai.', 'https://submit-form.com'])
    assert.throws(() => privateWebhookRoutes([{ ...route, origin: invalid }]));
});

test('HTTP is confined to the explicitly enabled demo destination', () => {
  assert.throws(() => webhookTransportFromEnv(['http://acme:3003'], false), /WEBHOOK_ALLOWED_ORIGINS/);
  const demo = webhookTransportFromEnv(['http://acme:3003'], true);
  assert.ok(allowed('http://acme:3003/refref/webhook', demo));
  for (const other of ['http://acme', 'http://acme:3004', 'http://127.0.0.1:3003']) {
    assert.equal(allowed(other, demo), false);
    assert.throws(() => webhookTransportFromEnv([other], true), /WEBHOOK_ALLOWED_ORIGINS/);
  }
});
