import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sourceClock } from '../packages/referral/src/transfer/source-time.ts';

const record = (at, type = 'timestamp') => ({ values: { at }, columns: { at: { type } } });
test('map a proven local clock without losing any of the six digits or reinterpreting a zoned timestamp', () => {
  const utc = sourceClock('Asia/Kathmandu');
  assert.equal(utc(record('2025-01-01 02:00:00.010001'), 'at'), '2024-12-31T20:15:00.010001Z');
  assert.equal(utc(record('2025-03-30 02:00:00.1+00', 'timestamp with time zone'), 'at'), '2025-03-30T02:00:00.100000Z');
  for (const bad of [null, '2025-02-29 12:00:00', '2025-01-01 11:00:00.1234567', 'infinity', '2025-01-01 00:00:00+00'])
    assert.throws(() => utc(record(bad), 'at'), /source timestamp/);
  assert.throws(() => utc(record('2025-03-30 02:00:00', 'timestamp with time zone'), 'at'), /source timestamp/);
});
test('a gap, repeated local hour and 30-minute fold require an explicit owner decision, never a guess', () => {
  const ny = sourceClock('America/New_York');
  assert.throws(() => ny(record('2025-03-09 02:50:00'), 'at'), /source timestamp/);
  assert.throws(() => ny(record('2025-11-02 01:10:00'), 'at'), /source timestamp/);
  assert.equal(ny(record('2025-11-02 02:00:00.999999'), 'at'), '2025-11-02T07:00:00.999999Z');
  const lordHowe = sourceClock('Australia/Lord_Howe');
  assert.throws(() => lordHowe(record('2025-04-06 01:45:00'), 'at'), /source timestamp/);
});
