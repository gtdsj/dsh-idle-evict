import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, settle, deferred } from '../test-support/harness.js';

const FAST = {
  idleTimeoutMs: 10_000,
  sweepIntervalMs: 1_000,
};

function useHarness(t, options = {}) {
  mock.timers.enable({ apis: ['setInterval', 'Date'], now: 100_000 });
  const harness = createHarness({
    config: FAST,
    ...options,
  });
  t.after(() => {
    harness.cleanup();
    mock.timers.reset();
  });
  return harness;
}

async function advance(ms) {
  mock.timers.tick(ms);
  await settle();
}

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) return;
    await settle();
  }
  assert.fail('condition was not reached');
}

test('a missing or non-idle loop phase is never treated as dormant', async (t) => {
  await t.test('missing phase', async (t2) => {
    const h = useHarness(t2);
    h.apply();
    const { agent, handle } = await h.spawn({ id: 's-no-phase', phase: undefined });

    await advance(20_000);
    assert.equal(handle.disposeCalls, 0);
    assert.equal(h.registry.has('s-no-phase'), true);

    agent.phase = { kind: 'idle' };
    h.emit('agent/status', { agent, status: 'idle' });
    await advance(10_000);
    assert.equal(handle.disposeCalls, 1);
  });

  await t.test('maintenance phase while status is idle', async (t2) => {
    const h = useHarness(t2);
    h.apply();
    const { agent, handle } = await h.spawn({
      id: 's-maintenance',
      phase: { kind: 'maintenance' },
    });

    await advance(20_000);
    assert.equal(handle.disposeCalls, 0);
    assert.equal(h.registry.has('s-maintenance'), true);

    agent.phase = { kind: 'idle' };
    h.emit('agent/status', { agent, status: 'idle' });
    await advance(10_000);
    assert.equal(handle.disposeCalls, 1);
  });
});

test('unrecognized goal projections skip conservatively, warn once, and recover', async (t) => {
  const cases = [
    { name: 'missing activation', goal: { phase: 'active' } },
    { name: 'unknown phase', goal: { phase: 'future', activation: 'disarmed' } },
    { name: 'unknown activation', goal: { phase: 'complete', activation: 'maybe' } },
  ];
  for (const [index, item] of cases.entries()) {
    await t.test(item.name, async (t2) => {
      const h = useHarness(t2);
      let goal = item.goal;
      h.setService('goals', { get: () => goal });
      h.apply();
      const id = `s-goal-shape-${index}`;
      const { handle } = await h.spawn({ id });
      const warnings = () => h.messages('warn').filter((m) => m.includes('unsupported state'));

      await advance(10_000);
      assert.equal(handle.disposeCalls, 0);
      assert.equal(h.registry.has(id), true);
      assert.equal(warnings().length, 1);

      await advance(1_000);
      assert.equal(handle.disposeCalls, 0);
      assert.equal(warnings().length, 1);

      goal = undefined;
      await advance(1_000);
      assert.equal(handle.disposeCalls, 1);
    });
  }
});

test('same-id tracking survives missed or late disposal notifications', async (t) => {
  await t.test('missed old disposal followed by a new registration and late old notice', async (t2) => {
    const h = useHarness(t2);
    h.apply();
    const first = await h.spawn({ id: 's-reused' });

    // The old instance vanishes without emitting agent/disposed.
    h.registry.delete('s-reused');
    const replacement = h.makeAgent({ id: 's-reused' }).agent;
    h.registerAgent(replacement);
    const replacementHandle = h.createHandle(replacement);
    h.queueStart(replacementHandle);
    assert.equal(await h.start({ target: {} }, { kind: 'resume', resumeSessionId: 's-reused' }), replacementHandle);

    // A delayed notice for the old instance must not remove the new entry.
    h.emit('agent/disposed', { agent: first.agent });
    await advance(10_000);
    assert.equal(replacementHandle.disposeCalls, 1);
    assert.equal(first.handle.disposeCalls, 0);
    assert.equal(h.registry.has('s-reused'), false);
  });

  await t.test('normal disposal followed by a new registration', async (t2) => {
    const h = useHarness(t2);
    h.apply();
    const first = await h.spawn({ id: 's-normal-reuse' });
    await first.handle.dispose();
    const second = await h.spawn({ id: 's-normal-reuse' });

    await advance(10_000);
    assert.equal(first.handle.disposeCalls, 1);
    assert.equal(second.handle.disposeCalls, 1);
    assert.equal(h.registry.has('s-normal-reuse'), false);
  });

  await t.test('a new handle does not displace a tracked instance still in the registry', async (t2) => {
    const h = useHarness(t2);
    h.apply();
    const first = await h.spawn({ id: 's-still-old' });
    const notRegistered = h.makeAgent({ id: 's-still-old' }).agent;
    const otherHandle = h.createHandle(notRegistered);
    h.queueStart(otherHandle);
    await h.start({ target: {} }, {});

    await advance(10_000);
    assert.equal(first.handle.disposeCalls, 1);
    assert.equal(otherHandle.disposeCalls, 0);
    assert.equal(h.registry.has('s-still-old'), false);
  });
});

test('a stale tracked entry is forgotten before activity guards inspect it', async (t) => {
  const h = useHarness(t);
  let capacityCalls = 0;
  h.setService('subagents', {
    capacityOf() {
      capacityCalls += 1;
      throw new Error('a non-live agent must not reach this guard');
    },
  });
  h.apply();
  const { handle } = await h.spawn({ id: 's-stale-before-guard' });
  h.registry.delete('s-stale-before-guard');

  await advance(10_000);
  await advance(10_000);
  assert.equal(capacityCalls, 0);
  assert.equal(handle.disposeCalls, 0);
  assert.equal(h.messages('warn').length, 0);
});

test('hostile context getters and partial installation errors are contained at the plugin boundary', async (t) => {
  await t.test('throwing logger getter falls back to the console and still installs', async (t2) => {
    const h = useHarness(t2);
    Object.defineProperty(h.ctx, 'logger', {
      configurable: true,
      get() {
        throw new Error('logger getter exploded');
      },
    });
    const originalInfo = console.info;
    const originalWarn = console.warn;
    const consoleMessages = [];
    console.info = (...args) => consoleMessages.push(args);
    console.warn = (...args) => consoleMessages.push(args);
    t2.after(() => {
      console.info = originalInfo;
      console.warn = originalWarn;
    });

    assert.doesNotThrow(() => h.apply());
    const { handle } = await h.spawn({ id: 's-logger-getter' });
    await advance(10_000);
    assert.equal(handle.disposeCalls, 1);
    assert.ok(consoleMessages.some((args) => String(args[0]).includes('tracking enabled')));
    assert.ok(consoleMessages.some((args) => String(args[0]).includes('evicted session s-logger-getter')));
  });

  for (const property of ['agents', 'waterfall']) {
    await t.test(`throwing ${property} getter`, async (t2) => {
      const h = useHarness(t2);
      Object.defineProperty(h.ctx, property, {
        configurable: true,
        get() {
          throw new Error(`${property} getter exploded`);
        },
      });
      assert.doesNotThrow(() => h.apply());
      assert.equal(h.effectCalls, 0);
      assert.ok(h.messages('warn').some((m) => m.includes('failed to install; plugin disabled')));
    });
  }

  await t.test('an effect failure restores the registry and removes listeners', async (t2) => {
    const h = useHarness(t2);
    const originalStart = h.raw.start;
    h.ctx.effect = () => {
      throw new Error('effect registration exploded');
    };
    assert.doesNotThrow(() => h.apply());
    assert.equal(h.raw.start, originalStart);
    assert.equal(Object.prototype.hasOwnProperty.call(h.raw, 'start'), false);
    assert.ok([...h.listeners.values()].every((set) => set.size === 0));
    assert.equal(h.effectCalls, 0);
    assert.ok(h.messages('warn').some((m) => m.includes('failed to install; plugin disabled')));
  });
});

test('at most four checks run at once; one permanently pending check leaves the other slots working', async (t) => {
  const h = useHarness(t);
  const gates = new Map();
  const started = [];
  let inFlight = 0;
  let maxInFlight = 0;
  h.setService('sessions', {
    async flush(session) {
      started.push(session.id);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const gate = deferred();
      gates.set(session.id, gate);
      try {
        return await gate.promise;
      } finally {
        inFlight -= 1;
      }
    },
  });
  h.apply();
  const spawned = [];
  for (let i = 0; i < 7; i += 1) {
    spawned.push(await h.spawn({ id: `s-batch-${i}` }));
  }

  await advance(10_000);
  assert.equal(maxInFlight, 4);
  assert.deepEqual(started, ['s-batch-0', 's-batch-1', 's-batch-2', 's-batch-3']);

  // Leave s-batch-0's durability check pending forever. Finishing the other
  // three initial slots must still let the remaining queued sessions run.
  for (let i = 1; i <= 3; i += 1) {
    const id = `s-batch-${i}`;
    assert.ok(gates.has(id));
    gates.get(id).resolve(true);
    await waitFor(() => spawned[i].handle.disposeCalls === 1);
  }
  for (let i = 4; i <= 6; i += 1) {
    const id = `s-batch-${i}`;
    await waitFor(() => gates.has(id));
    gates.get(id).resolve(true);
    await waitFor(() => spawned[i].handle.disposeCalls === 1);
  }

  assert.equal(maxInFlight, 4);
  assert.equal(spawned[0].handle.disposeCalls, 0);
  assert.equal(h.registry.has('s-batch-0'), true);
  assert.deepEqual(started, ['s-batch-0', 's-batch-1', 's-batch-2', 's-batch-3', 's-batch-4', 's-batch-5', 's-batch-6']);
  assert.equal(h.messages('warn').length, 0);
});
