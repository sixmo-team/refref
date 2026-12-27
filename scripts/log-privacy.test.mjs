import assert from 'node:assert/strict';
import test from 'node:test';
import { logCause, loggerOptions, serializeRequest } from '../packages/utils/src/logger.ts';

test('debug keeps an actionable error category, not a nested exception, input or SQL', () => {
  const cause = Object.assign(new Error('private@example.test'), {
    code: '23505', parameters: ['secret-3'], detail: 'duplicate private email',
    name: 'PostgresError',
  });
  const failure = Object.assign(new RangeError('secret-1', { cause }), {
    code: 'canary_code', statusCode: 409, retryable: false, token: 'secret-2',
    toJSON() { throw new Error('never call a serializer on an untrusted object'); },
  });
  for (const level of ['debug', 'info', 'trace']) {
    const {serializers} = loggerOptions(level);
    for (const key of ['err', 'cause', 'error']) {
      assert.deepEqual(serializers[key](failure), {
        type: 'RangeError', status: 409, retryable: false,
        cause: { type: 'PostgresError', code: '23505' },
      });
    }
  }
  assert.deepEqual(logCause(new TypeError('invalid input', { cause: failure })).cause.cause, {type: 'PostgresError', code:'23505'});
});

test('a second worker/Pino pass retains only approved diagnostic values', () => {
  const raw = {name: 'ZodError', issues: [{input: 'private'}, {path: 'secret'}], cause: 'sensitive'};
  const safe = {type: 'ZodError', issueCount: 2, cause: {type: 'string'}};
  const {serializers} = loggerOptions('debug');
  for (const serialize of [serializers.err, serializers.error, serializers.cause]) {
    assert.deepEqual(serialize(logCause(raw)), safe);
    assert.deepEqual(serialize({...safe, issueCount: 'secret', token: 'not logged'}),
      {type: 'ZodError', cause: {type: 'string'}});
    assert.deepEqual(serialize({type:'ZodError', issueCount: -1}), {type:'ZodError'});
  }
});
test('invalid startup, cyclic, oversized and unreadable values cannot serialize credentials', () => {
  let error;
  try { new URL('postgres://account:do-not-log@db:99999/refref'); } catch (e) { error = e; }
  assert.deepEqual(logCause(error), {type:'TypeError',code:'ERR_INVALID_URL'});
  const cycle = Object.assign(new Error('x'.repeat(100000)), {name:'attacker-name', code:'whsec_probe'});
  cycle.cause = cycle;
  const record = JSON.stringify(logCause(cycle));
  assert.ok(record.length < 180);
  assert.doesNotMatch(record, /attacker|whsec|xxx/);
  assert.deepEqual(logCause(new Proxy({}, {get() { throw Error('token'); }})), {type:'unreadable'});
});

test('only the registered template is observable; no raw path, host, IP, cookie or bearer', () => {
  const req = {method:'GET', url:'/invite/private-path?token=secret', ip:'10.0.0.1',
    headers:{cookie:'secret', authorization:'Bearer secret'}, host:'untrusted.example'};
  assert.deepEqual(serializeRequest(req), {method:'GET'});
  assert.deepEqual(serializeRequest({...req, routeOptions: {url:'/invite/:id'}}), {method:'GET', route:'/invite/:id'});
});
