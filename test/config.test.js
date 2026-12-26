import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG, CONFIG_LIMITS, normalizeConfig } from '../lib/config.js';

test('DEFAULT_CONFIG matches the documented defaults', () => {
  assert.deepEqual(DEFAULT_CONFIG, {
    enabled: true,
    idleTimeoutMs: 1_800_000,
    sweepIntervalMs: 60_000,
    excludeSessionIds: [],
    dryRun: false,
    logEvictions: true,
  });
  assert.equal(Object.isFrozen(DEFAULT_CONFIG), true);
});

test('missing or null config yields fresh default values', () => {
  const warnings = [];
  const a = normalizeConfig(undefined, (m) => warnings.push(m));
  const b = normalizeConfig(null, (m) => warnings.push(m));
  assert.deepEqual(a, { ...DEFAULT_CONFIG, excludeSessionIds: [] });
  assert.deepEqual(b, a);
  assert.equal(warnings.length, 0);
  a.excludeSessionIds.push('x');
  assert.deepEqual(b.excludeSessionIds, []);
});

test('non-object and array configs warn and fall back to defaults', () => {
  for (const value of ['bad', 42, true, []]) {
    const warnings = [];
    const config = normalizeConfig(value, (m) => warnings.push(m));
    assert.deepEqual(config, { ...DEFAULT_CONFIG, excludeSessionIds: [] });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /config must be an object/);
  }
});

test('valid values are kept, including the inclusive boundaries', () => {
  const warnings = [];
  const config = normalizeConfig(
    {
      enabled: false,
      idleTimeoutMs: CONFIG_LIMITS.idleTimeoutMsMin,
      sweepIntervalMs: CONFIG_LIMITS.sweepIntervalMsMin,
      excludeSessionIds: ['a', 'b', 'a'],
      dryRun: true,
      logEvictions: false,
      unknownKey: 'ignored',
    },
    (m) => warnings.push(m),
  );
  assert.deepEqual(config, {
    enabled: false,
    idleTimeoutMs: 1_000,
    sweepIntervalMs: 1_000,
    excludeSessionIds: ['a', 'b'],
    dryRun: true,
    logEvictions: false,
  });
  assert.equal(warnings.length, 0);
});

test('sweepIntervalMs accepts its inclusive upper bound', () => {
  const warnings = [];
  const config = normalizeConfig(
    { sweepIntervalMs: CONFIG_LIMITS.sweepIntervalMsMax },
    (m) => warnings.push(m),
  );
  assert.equal(config.sweepIntervalMs, 3_600_000);
  assert.equal(warnings.length, 0);
});

test('invalid numeric values warn and fall back to defaults', () => {
  const invalidValues = [999, 0, -1, NaN, Infinity, '1000', null, {}];
  for (const value of invalidValues) {
    const idleWarnings = [];
    const idle = normalizeConfig({ idleTimeoutMs: value }, (m) => idleWarnings.push(m));
    assert.equal(idle.idleTimeoutMs, DEFAULT_CONFIG.idleTimeoutMs);
    assert.equal(idleWarnings.length, 1);
    assert.match(idleWarnings[0], /idleTimeoutMs/);

    for (const sweepValue of [
      value,
      value === 999 ? 999 : 3_600_001,
    ]) {
      const sweepWarnings = [];
      const sweep = normalizeConfig({ sweepIntervalMs: sweepValue }, (m) => sweepWarnings.push(m));
      if (sweepValue === 3_600_001 || !(Number.isFinite(sweepValue) && sweepValue >= 1000 && sweepValue <= 3600000)) {
        assert.equal(sweep.sweepIntervalMs, DEFAULT_CONFIG.sweepIntervalMs);
        assert.equal(sweepWarnings.length, 1);
        assert.match(sweepWarnings[0], /sweepIntervalMs/);
      }
    }
  }
});

test('invalid boolean values warn and use defaults', () => {
  const warnings = [];
  const config = normalizeConfig(
    { enabled: 'no', dryRun: 1, logEvictions: null },
    (m) => warnings.push(m),
  );
  assert.equal(config.enabled, true);
  assert.equal(config.dryRun, false);
  assert.equal(config.logEvictions, true);
  assert.equal(warnings.length, 3);
  assert.match(warnings[0], /enabled/);
  assert.match(warnings[1], /dryRun/);
  assert.match(warnings[2], /logEvictions/);
});

test('excludeSessionIds validation drops bad entries and warns once', () => {
  const notArrayWarnings = [];
  const notArray = normalizeConfig(
    { excludeSessionIds: 'a' },
    (m) => notArrayWarnings.push(m),
  );
  assert.deepEqual(notArray.excludeSessionIds, []);
  assert.equal(notArrayWarnings.length, 1);

  const warnings = [];
  const config = normalizeConfig(
    { excludeSessionIds: ['ok', 7, '', null, 'ok', 'also-ok', false] },
    (m) => warnings.push(m),
  );
  assert.deepEqual(config.excludeSessionIds, ['ok', 'also-ok']);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /dropped 4/);
});

test('a throwing warning sink does not break normalization', () => {
  const config = normalizeConfig(
    { idleTimeoutMs: 0 },
    () => {
      throw new Error('logger exploded');
    },
  );
  assert.equal(config.idleTimeoutMs, DEFAULT_CONFIG.idleTimeoutMs);
});
