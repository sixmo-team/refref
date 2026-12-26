import assert from 'node:assert/strict';
import test from 'node:test';
import { webhookOriginAllowed, webhookTransportFromEnv } from '../packages/referral/src/webhook-origins.ts';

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

test('HTTP is confined to the explicitly enabled demo destination', () => {
  assert.throws(() => webhookTransportFromEnv(['http://acme:3003'], false), /WEBHOOK_ALLOWED_ORIGINS/);
  const demo = webhookTransportFromEnv(['http://acme:3003'], true);
  assert.ok(allowed('http://acme:3003/refref/webhook', demo));
  for (const other of ['http://acme', 'http://acme:3004', 'http://127.0.0.1:3003']) {
    assert.equal(allowed(other, demo), false);
    assert.throws(() => webhookTransportFromEnv([other], true), /WEBHOOK_ALLOWED_ORIGINS/);
  }
});
