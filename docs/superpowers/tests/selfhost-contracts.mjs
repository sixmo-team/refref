// Without arguments, use the reviewed Git objects in this checkout.
// A Git-free runner can supply an approved directory with B/, F/ and U/.
import assert from 'node:assert/strict';
import { Console } from 'node:console';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { PassThrough } from 'node:stream';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { git } from '../../../scripts/integration-tree.mjs';

const input = process.argv[2];
const repo = new URL('../../../', import.meta.url);
const refs = {
  B: '81af934fec3b20990a4d9af7ed472d0d14d73a82',
  F: '3c7a0d0a451d11775af01e9c546d1c5fa4b31686',
  U: '3ea17bf7766e6e3a34aa70f9742c40ba4bc64827',
};
function source(path) {
  if (input) return readFile(resolve(input, path), 'utf8');
  return git(repo, 'cat-file', 'blob', `${refs[path[0]]}:${path.slice(2)}`).toString();
}
const load = async (path) => import(
  `data:text/javascript,${encodeURIComponent(stripTypeScriptTypes(await source(path)))}`
);

test('B: the merchant can use the landing script cookie with an explicit SDK mapping', async () => {
  const { COOKIE } = await load('B/packages/attribution-script/src/constants.ts');
  const { extractRefcodeFromContext } = await load('B/packages/refref-better-auth/src/utils/cookie.ts');
  const request = new Request('https://store.example.test/signup', {
    headers: { cookie: `other=123; ${COOKIE.CODE_KEY}=ab%322xyz; refref_handle=unrelated` },
  });
  // Historical control: B's plugin default used an underscore, the script wrote a hyphen.
  assert.equal(extractRefcodeFromContext({ request }), undefined);
  assert.equal(extractRefcodeFromContext({ request }, COOKIE.CODE_KEY), 'ab22xyz');
  assert.equal(extractRefcodeFromContext({ request }, 'other_tenant'), undefined);
});

for (const snapshot of ['B', 'F']) {
  test(`${snapshot}: draft without installation is not complete; saving installation changes the result`, async () => {
    const { getSetupProgress } = await load(`${snapshot}/apps/webapp/src/lib/program.ts`);
    const progress = (completed) => getSetupProgress({
      schemaVersion: 1,
      notification: { installation: { completed } },
    }).isComplete;
    assert.equal(progress(false), false);
    assert.equal(progress(true), true);
    // Characterize the fix, not a requirement to accept malformed data in a new build.
    assert.equal(progress('false'), snapshot === 'B');
  });
}

test('F: preserve an exact partner join but refuse ambiguous or off-site nested returns', async () => {
  const { getAuthReturnPath, validateAuthCallback } = await load('F/packages/auth/src/return.ts');
  const join = '/participant-portal/join/ref_42';
  const base = 'https://app.example.test';
  const nested = new URL('/auth/sign-in', base);
  nested.searchParams.set('redirectTo', join);
  validateAuthCallback(nested.href, base);
  assert.equal(getAuthReturnPath(nested.searchParams.get('redirectTo')), join);
  assert.equal(getAuthReturnPath(`${join}%2Fnext`), undefined);
  nested.searchParams.append('redirectTo', '/other');
  assert.throws(() => validateAuthCallback(nested.href, base), /Invalid authentication/);
  nested.searchParams.set('redirectTo', '//other.example.test/');
  assert.throws(() => validateAuthCallback(nested.href, base), /Invalid authentication/);
});

test('F: classic retains signed amounts and never pre-rounds an order to cents', async () => {
  const { legacyRewardMinor } = await load('F/packages/types/src/referral-money.ts');
  assert.equal(legacyRewardMinor(-1.005), -101);
  assert.equal(legacyRewardMinor(10, 0.049), 0);
  assert.equal(legacyRewardMinor(10, 0.05), 1);
});

test('F: percentage precision, minimum, and approved discount ceiling survive conversion', async () => {
  const { buyerDiscountMinor, percentOfMinor } = await load('F/packages/types/src/referral-money.ts');
  const terms = { kind: 'percent', percentDecimal: '12.5', minPurchaseAmountMinor: 100 };
  assert.equal(buyerDiscountMinor(terms, 99), 0);
  assert.equal(buyerDiscountMinor(terms, 100), 13);
  assert.equal(buyerDiscountMinor({ kind: 'fixed', amountMinor: 201, minPurchaseAmountMinor: null }, 200), 200);
  assert.equal(percentOfMinor(1_500_000, '0.0001'), 2);
  assert.equal(percentOfMinor(1, '49.999999'), 0);
  assert.equal(percentOfMinor(1, '50'), 1);
  assert.throws(() => percentOfMinor(1, '100.000001'), /percentage/);
  assert.throws(() => percentOfMinor(1, '0.0000001'), /decimal/);
});

test('U: the webhook address guard rejects local destinations without any actual connection', async () => {
  const { isPrivateAddress } = await load('U/packages/referral/src/private-address.ts');
  for (const address of ['127.0.0.1', '::1', '10.0.0.1', '192.168.1.1', 'fe80::1', 'invalid']) {
    assert.equal(isPrivateAddress(address), true, address);
  }
  // An isolated documentation subnet is used only in the P02 test namespace.
  assert.equal(isPrivateAddress('192.0.2.10'), false);
});

test('U: share links use the operator host; deep links cannot leave approved origins', async () => {
  const { allowedDestination, shareUrl, vanityLinkUrl } = await load('U/packages/types/src/links.ts');
  const origin = 'https://links.example.test:8443/';
  assert.equal(shareUrl(origin, 'ax237dfj29'), 'https://links.example.test:8443/ax237dfj29');
  assert.equal(vanityLinkUrl(origin, 'r', 'alex'), 'https://links.example.test:8443/r/alex');
  assert.equal(shareUrl(origin, 'ax/2?'), 'https://links.example.test:8443/ax%2F2%3F');
  const allowed = ['https://shop.example.test/welcome'];
  const target = 'https://shop.example.test/order?coupon=a%2Bb#pay';
  assert.equal(allowedDestination(target, allowed), target);
  for (const bad of [
    'https://refref.ai/', 'https://shop.example.test:9000/', 'http://shop.example.test/',
    '//shop.example.test/', 'https://user@shop.example.test/', target + 'x'.repeat(2048),
  ]) {
    assert.equal(allowedDestination(bad, allowed), null);
  }
});

test('U: a nested invitation survives the auth app callback, including query, Unicode and fragment', async () => {
  const { authAppReturnPath, callbackRedirectTo } = await load('U/packages/types/src/auth-callback.ts');
  const join = 'https://app.example.test/participant-portal/join/42?from=письмо&next=a%2Bb#rules';
  const callback = new URL(authAppReturnPath(join), 'https://auth.example.test');
  assert.equal(callback.origin, 'https://auth.example.test');
  assert.equal(callbackRedirectTo(callback.searchParams.get('redirectTo')), join);
  assert.equal(callbackRedirectTo('not/a/callback'), undefined);
});

test('U historical regression: a late unrelated payment can hide a known conversion', async () => {
  // The full module imports React. Run the untouched pure exports of 3ea17bf, not a copy of the formula.
  const lines = (await source('U/apps/webapp/src/lib/referral-rows.ts')).split('\n');
  const functions = [...lines.slice(19, 51), ...lines.slice(193, 198)].join('\n');
  const { purchasesCoveredFrom, referralStage, paidShare } = await import(
    `data:text/javascript,${encodeURIComponent(stripTypeScriptTypes(functions))}`
  );
  const signup = new Date('2026-01-02');
  const first = { buyer: 'client', paidAt: new Date('2026-01-03') };
  const newer = Array.from({ length: 99 }, () => ({ buyer: 'other', paidAt: new Date('2026-01-04') }));
  const late = { buyer: 'other', paidAt: new Date('2026-01-01') };
  // listPurchases orders by createdAt, not paidAt. Receive the oldest payment last.
  const history = [late, ...newer, first];
  const stage = (rows) => referralStage(signup, rows.filter(p => p.buyer === 'client').length, purchasesCoveredFrom(rows));
  assert.equal(stage(history), 'Purchased');
  const visible = stage(history.slice(0, 100));
  assert.equal(visible, 'Signed up');
  assert.deepEqual(paidShare([{ stage: visible }]), { paid: 0, known: 1 });
});

test('U historical exposure: the default log sender writes the action link, not a delivery receipt', async () => {
  const { logEmailSender } = await load('U/packages/auth/src/mail.ts');
  const stream = new PassThrough();
  const link = 'https://auth.example.test/verify?token=synthetic-local-canary';
  await logEmailSender(new Console(stream))('verify', {
    to: 'reader@example.test', subject: 'Verification', html: '<p>Verify</p>', link,
  });
  const logged = stream.read().toString();
  assert.match(logged, /Email not sent/);
  assert.ok(logged.includes(link));
});

test('U: invitation subject keeps translated names but not control characters', async () => {
  const { mailName } = await load('U/packages/auth/src/mail.ts');
  assert.equal(mailName('  Чай\r\n\tи  кофе '), 'Чай и кофе');
});
