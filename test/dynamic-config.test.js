import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { Config } from '../lib/config.js';
import { createHarness, settle } from '../test-support/harness.js';

const WRITE = Object.getOwnPropertySymbols(Config({}).enabled).find((key) =>
  String(key).includes('volatile.write'),
);

function makeRefs(overrides = {}) {
  return Config({
    idleTimeoutMs: 10_000,
    sweepIntervalMs: 1_000,
    ...overrides,
  });
}

function useDynamicHarness(t, overrides = {}) {
  mock.timers.enable({ apis: ['setInterval', 'Date'], now: 100_000 });
  const refs = makeRefs(overrides);
  const h = createHarness({ config: refs });
  t.after(() => {
    h.cleanup();
    mock.timers.reset();
  });
  h.apply();
  return { h, refs };
}

/** Emulate the loader's in-place volatile write followed by its notification. */
function update(h, refs, changes) {
  for (const [key, value] of Object.entries(changes)) refs[key][WRITE](value);
  h.emit('loader/volatile-update', Object.keys(changes));
}

const evictions = (h, id) =>
  h.messages('info').filter((message) => message.includes(`evicted session ${id} `));
const wouldEvict = (h, id) =>
  h.messages('info').filter((message) => message.includes(`would evict session ${id} `));

test('live update can enable eviction without restarting the plugin', async (t) => {
  const { h, refs } = useDynamicHarness(t, { enabled: false });
  const { handle } = await h.spawn({ id: 'dynamic-enabled' });

  mock.timers.tick(15_000);
  await settle();
  assert.equal(handle.disposeCalls, 0);

  update(h, refs, { enabled: true });
  mock.timers.tick(1_000);
  await settle();
  assert.equal(handle.disposeCalls, 1);
  assert.equal(evictions(h, 'dynamic-enabled').length, 1);
});

test('live timeout update changes eligibility on the next sweep', async (t) => {
  const { h, refs } = useDynamicHarness(t, { idleTimeoutMs: 100_000 });
  const { handle } = await h.spawn({ id: 'dynamic-timeout' });

  mock.timers.tick(5_000);
  await settle();
  assert.equal(handle.disposeCalls, 0);

  update(h, refs, { idleTimeoutMs: 1_000 });
  mock.timers.tick(1_000);
  await settle();
  assert.equal(handle.disposeCalls, 1);
});

test('live exclude list update protects and later releases the same session', async (t) => {
  const { h, refs } = useDynamicHarness(t);
  const { handle } = await h.spawn({ id: 'dynamic-excluded' });

  update(h, refs, { excludeSessionIds: ['dynamic-excluded'] });
  mock.timers.tick(15_000);
  await settle();
  assert.equal(handle.disposeCalls, 0);

  update(h, refs, { excludeSessionIds: [] });
  mock.timers.tick(1_000);
  await settle();
  assert.equal(handle.disposeCalls, 1);
});

test('live sweep interval update recreates the timer and picks up the new cadence', async (t) => {
  const { h, refs } = useDynamicHarness(t, { sweepIntervalMs: 60_000 });
  const { handle } = await h.spawn({ id: 'dynamic-interval' });

  mock.timers.tick(10_000);
  await settle();
  assert.equal(handle.disposeCalls, 0);

  update(h, refs, { sweepIntervalMs: 1_000 });
  mock.timers.tick(1_000);
  await settle();
  assert.equal(handle.disposeCalls, 1);
});

test('live dry-run update switches from would-evict to an actual disposal', async (t) => {
  const { h, refs } = useDynamicHarness(t);
  const { handle } = await h.spawn({ id: 'dynamic-dry-run' });

  update(h, refs, { dryRun: true });
  mock.timers.tick(10_000);
  await settle();
  assert.equal(handle.disposeCalls, 0);
  assert.equal(wouldEvict(h, 'dynamic-dry-run').length, 1);

  mock.timers.tick(5_000);
  await settle();
  assert.equal(wouldEvict(h, 'dynamic-dry-run').length, 1);

  update(h, refs, { dryRun: false });
  mock.timers.tick(1_000);
  await settle();
  assert.equal(handle.disposeCalls, 1);
  assert.equal(evictions(h, 'dynamic-dry-run').length, 1);
});

test('live logEvictions update suppresses the final disposal log', async (t) => {
  const { h, refs } = useDynamicHarness(t);
  const { handle } = await h.spawn({ id: 'dynamic-log' });

  update(h, refs, { logEvictions: false });
  mock.timers.tick(10_000);
  await settle();
  assert.equal(handle.disposeCalls, 1);
  assert.equal(evictions(h, 'dynamic-log').length, 0);
});

test('a re-enabled dry-run session logs a fresh notice without being disposed', async (t) => {
  const { h, refs } = useDynamicHarness(t, { dryRun: true });
  const { handle } = await h.spawn({ id: 'dynamic-notice' });

  mock.timers.tick(10_000);
  await settle();
  assert.equal(wouldEvict(h, 'dynamic-notice').length, 1);
  assert.equal(handle.disposeCalls, 0);

  update(h, refs, { idleTimeoutMs: 9_000 });
  mock.timers.tick(1_000);
  await settle();
  assert.equal(wouldEvict(h, 'dynamic-notice').length, 2);
  assert.equal(handle.disposeCalls, 0);
});
