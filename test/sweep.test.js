import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, settle, deferred } from '../test-support/harness.js';
import { apply } from '../lib/index.js';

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

test('only handles started while active are tracked; pre-existing agents are counted once', async (t) => {
  const h = useHarness(t, {
    initialAgents: [
      { id: 'old-top', status: 'idle' },
      { id: 'old-sub', status: 'idle', origin: 'subagent' },
      { id: 'old-excluded', status: 'idle' },
    ],
    config: { ...FAST, excludeSessionIds: ['old-excluded'] },
  });
  h.apply();

  assert.equal(h.effectCalls, 1);
  assert.equal(
    h.messages('info').filter((m) => m.includes('pre-existing agent(s) are not tracked until restarted')).length,
    1,
  );
  assert.ok(h.messages('info').some((m) => m.includes('1 pre-existing agent(s)')));

  mock.timers.tick(20_000);
  await settle();
  assert.equal(h.registry.has('old-top'), true);
  assert.equal(h.registry.has('old-sub'), true);
  assert.equal(h.registry.size, 3);
  assert.ok(h.messages('info').every((m) => !m.includes('evicted session')));
});

test('subagent sessions, excluded ids, and handles without an id are not tracked', async (t) => {
  const h = useHarness(t, {
    config: { ...FAST, excludeSessionIds: ['excluded'] },
  });
  h.apply();

  const sub = await h.spawn({ id: 'sub', origin: 'subagent' });
  const excluded = await h.spawn({ id: 'excluded' });
  h.queueStart({ agent: { status: 'idle' }, dispose: async () => assert.fail('must not dispose') });
  const noId = await h.start({ target: {} }, {});
  assert.equal(noId.agent.id, undefined);

  mock.timers.tick(20_000);
  await settle();
  assert.equal(sub.handle.disposeCalls, 0);
  assert.equal(excluded.handle.disposeCalls, 0);
  assert.equal(h.registry.has('sub'), true);
  assert.equal(h.registry.has('excluded'), true);
  assert.ok(h.messages('info').every((m) => !m.includes('evicted session')));
});

test('handler arguments, receiver, and resolved handle pass through the plugin wrapper', async (t) => {
  const h = useHarness(t);
  const original = h.raw.start;
  h.apply();
  const descriptor = { target: { name: 'factory' } };
  const request = { kind: 'resume', resumeSessionId: 's-receiver' };
  const { agent } = h.makeAgent({ id: 's-receiver' });
  h.registerAgent(agent);
  const handle = h.createHandle(agent);
  h.queueStart(handle);
  const result = await h.start(descriptor, request);
  assert.equal(result, handle);
  const call = h.startCalls().at(-1);
  assert.equal(call.receiver, h.ctx.agents);
  assert.equal(call.args[0], descriptor);
  assert.equal(call.args[1], request);
  assert.notEqual(h.raw.start, original);
});

test('start failures propagate unchanged and are never tracked', async (t) => {
  const h = useHarness(t);
  h.apply();

  const syncError = new Error('sync boom');
  h.queueStart(syncError);
  assert.throws(() => h.start({ target: {} }, {}), (error) => error === syncError);

  const asyncError = new Error('async boom');
  h.queueStart(() => Promise.reject(asyncError));
  await assert.rejects(h.start({ target: {} }, {}), (error) => error === asyncError);

  mock.timers.tick(20_000);
  await settle();
  assert.ok(h.messages('info').every((m) => !m.includes('evicted session')));
  assert.equal(h.messages('warn').length, 0);
});

test('agent/status idle starts the idle clock only after the running period ends', async (t) => {
  const h = useHarness(t);
  h.apply();
  const { agent, handle } = await h.spawn({ id: 's-status', status: 'running' });

  mock.timers.tick(20_000);
  await settle();
  assert.equal(handle.disposeCalls, 0);

  agent.status = 'idle';
  h.emit('agent/status', { agent, status: 'idle' });
  mock.timers.tick(9_000);
  await settle();
  assert.equal(handle.disposeCalls, 0);
  mock.timers.tick(1_000);
  await settle();
  assert.equal(handle.disposeCalls, 1);
  assert.equal(h.registry.has('s-status'), false);
  assert.ok(h.messages('info').some((m) => m.includes('evicted session s-status')));
});

test('agent/status running resets an idle clock', async (t) => {
  const h = useHarness(t);
  h.apply();
  const { agent, handle } = await h.spawn({ id: 's-reset', status: 'idle' });

  mock.timers.tick(5_000);
  await settle();
  agent.status = 'running';
  h.emit('agent/status', { agent, status: 'running' });
  mock.timers.tick(15_000);
  await settle();
  assert.equal(handle.disposeCalls, 0);

  agent.status = 'idle';
  h.emit('agent/status', { agent, status: 'idle' });
  mock.timers.tick(9_000);
  await settle();
  assert.equal(handle.disposeCalls, 0);
  mock.timers.tick(1_000);
  await settle();
  assert.equal(handle.disposeCalls, 1);
});

test('session/event refreshes idleSince while idle and does not start a clock while running', async (t) => {
  const h = useHarness(t);
  h.apply();
  const idle = await h.spawn({ id: 's-idle-event', status: 'idle' });

  mock.timers.tick(9_000);
  await settle();
  h.emit('session/event', idle.agent.session, { type: 'background' });
  mock.timers.tick(9_000);
  await settle();
  assert.equal(idle.handle.disposeCalls, 0);
  mock.timers.tick(1_000);
  await settle();
  assert.equal(idle.handle.disposeCalls, 1);

  const running = await h.spawn({ id: 's-running-event', status: 'running' });
  h.emit('session/event', running.agent.session, { type: 'background' });
  mock.timers.tick(20_000);
  await settle();
  assert.equal(running.handle.disposeCalls, 0);

  running.agent.status = 'idle';
  h.emit('agent/status', { agent: running.agent, status: 'idle' });
  mock.timers.tick(9_000);
  await settle();
  assert.equal(running.handle.disposeCalls, 0);
  mock.timers.tick(1_000);
  await settle();
  assert.equal(running.handle.disposeCalls, 1);
});

test('inbox.hasPending (a getter) blocks eviction while true', async (t) => {
  const h = useHarness(t);
  h.apply();
  const spawned = await h.spawn({ id: 's-pending', hasPending: true });
  mock.timers.tick(20_000);
  await settle();
  assert.equal(spawned.handle.disposeCalls, 0);
  assert.equal(h.registry.has('s-pending'), true);
});

test('activity check receives the documented waterfall arguments and empty-array fallback', async (t) => {
  const h = useHarness(t);
  let nextValue;
  h.setActivity((input, next) => {
    nextValue = next();
    return nextValue;
  });
  h.apply();
  const { handle } = await h.spawn({ id: 's-activity' });
  mock.timers.tick(10_000);
  await settle();
  assert.equal(h.waterfallCalls.length, 1);
  assert.equal(h.waterfallCalls[0].name, 'workspace/session-activity');
  assert.deepEqual(h.waterfallCalls[0].input, { sessionId: 's-activity' });
  assert.deepEqual(await nextValue, []);
  assert.equal(handle.disposeCalls, 1);
});

test('non-empty, non-array, and throwing activity checks never evict', async (t) => {
  const cases = [
    { name: 'non-empty', setup: (h) => h.setActivity(() => [{ kind: 'job' }]) },
    { name: 'non-array', setup: (h) => h.setActivity(() => ({ kind: 'job' })) },
    {
      name: 'throwing',
      setup: (h) => h.setActivityError(new Error('activity provider exploded')),
    },
  ];

  for (const scenario of cases) {
    await t.test(scenario.name, async (t2) => {
      const h = useHarness(t2);
      scenario.setup(h);
      h.apply();
      const { handle } = await h.spawn({ id: `s-${scenario.name}` });
      mock.timers.tick(10_000);
      await settle();
      assert.equal(handle.disposeCalls, 0);
      assert.equal(h.registry.has(`s-${scenario.name}`), true);
      if (scenario.name === 'throwing') {
        assert.ok(
          h.messages('warn').some((m) => m.includes('activity check failed') && m.includes(`s-${scenario.name}`)),
        );
      }
    });
  }
});

test('a registry entry replaced by something else is forgotten without eviction', async (t) => {
  const h = useHarness(t);
  h.apply();
  const { agent, handle } = await h.spawn({ id: 's-replaced' });
  const replacement = h.makeAgent({ id: 's-replaced' }).agent;
  h.registry.set('s-replaced', replacement);
  mock.timers.tick(10_000);
  await settle();
  assert.equal(handle.disposeCalls, 0);
  assert.equal(h.registry.get('s-replaced'), replacement);
  assert.equal(h.waterfallCalls.length, 0);
  assert.equal(agent, agent);
});

test('a session that becomes active during the activity await is not evicted', async (t) => {
  const h = useHarness(t);
  const gate = deferred();
  h.setActivity(() => gate.promise);
  h.apply();
  const { agent, handle } = await h.spawn({ id: 's-race' });

  mock.timers.tick(10_000);
  await settle();
  assert.equal(h.waterfallCalls.length, 1);
  agent.status = 'running';
  h.emit('agent/status', { agent, status: 'running' });
  gate.resolve([]);
  await settle();
  assert.equal(handle.disposeCalls, 0);
  assert.equal(h.registry.has('s-race'), true);
});

test('a session event during the activity await restarts the idle clock before eviction', async (t) => {
  const h = useHarness(t);
  const gate = deferred();
  h.setActivity(() => gate.promise);
  h.apply();
  const { agent, handle } = await h.spawn({ id: 's-race-refresh' });

  mock.timers.tick(10_000);
  await settle();
  h.emit('session/event', agent.session, { type: 'background' });
  gate.resolve([]);
  await settle();
  assert.equal(handle.disposeCalls, 0);
});

test('a session registered as active during the await blocks eviction even if status stays idle', async (t) => {
  const h = useHarness(t);
  const gate = deferred();
  h.setActivity(() => gate.promise);
  h.apply();
  const { agent, handle, pending } = await h.spawn({ id: 's-race-pending' });
  mock.timers.tick(10_000);
  await settle();
  pending.value = true;
  gate.resolve([]);
  await settle();
  assert.equal(handle.disposeCalls, 0);
  assert.equal(agent.inbox.hasPending, true);
});

test('an eligible idle session is disposed exactly once and the entry is removed', async (t) => {
  const h = useHarness(t);
  h.apply();
  const { handle } = await h.spawn({ id: 's-evict' });
  mock.timers.tick(9_999);
  await settle();
  assert.equal(handle.disposeCalls, 0);
  mock.timers.tick(1);
  await settle();
  assert.equal(handle.disposeCalls, 1);
  assert.equal(h.registry.has('s-evict'), false);
  assert.ok(h.messages('info').some((m) => m.includes('evicted session s-evict (idle 10s)')));
  mock.timers.tick(10_000);
  await settle();
  assert.equal(handle.disposeCalls, 1);
});

test('a failed dispose is logged once, forgets the entry, and is not retried', async (t) => {
  const h = useHarness(t);
  h.apply();
  const failure = new Error('dispose exploded');
  const { handle } = await h.spawn({
    id: 's-dispose-error',
    disposeImpl: async () => {
      throw failure;
    },
  });
  mock.timers.tick(10_000);
  await settle();
  assert.equal(handle.disposeCalls, 1);
  assert.ok(h.messages('warn').some((m) => m.includes('failed to evict session s-dispose-error')));
  mock.timers.tick(10_000);
  await settle();
  assert.equal(handle.disposeCalls, 1);
});

test('agent/disposed removes an externally disposed entry and prevents a second dispose', async (t) => {
  const h = useHarness(t);
  h.apply();
  const { handle } = await h.spawn({ id: 's-external' });
  await handle.dispose();
  assert.equal(handle.disposeCalls, 1);
  mock.timers.tick(20_000);
  await settle();
  assert.equal(handle.disposeCalls, 1);
});

test('concurrent sweeps cannot dispose the same handle twice', async (t) => {
  const h = useHarness(t);
  const gate = deferred();
  let calls = 0;
  h.apply();
  const { handle } = await h.spawn({
    id: 's-concurrent',
    disposeImpl: async () => {
      calls += 1;
      await gate.promise;
      h.registry.delete('s-concurrent');
      h.emit('agent/disposed', { agent: handle.agent });
    },
  });
  mock.timers.tick(10_000);
  await settle();
  assert.equal(calls, 1);
  mock.timers.tick(1_000);
  await settle();
  assert.equal(calls, 1);
  gate.resolve();
  await settle();
  assert.equal(handle.disposeCalls, 1);
  mock.timers.tick(10_000);
  await settle();
  assert.equal(calls, 1);
});

test('dryRun never disposes and logs would evict once per idle cycle', async (t) => {
  const h = useHarness(t, { config: { ...FAST, dryRun: true } });
  h.apply();
  const { agent, handle } = await h.spawn({ id: 's-dry' });
  mock.timers.tick(10_000);
  await settle();
  assert.equal(handle.disposeCalls, 0);
  assert.equal(h.registry.has('s-dry'), true);
  const would = () => h.messages('info').filter((m) => m.includes('would evict session s-dry'));
  assert.equal(would().length, 1);
  assert.match(would()[0], /\(idle 10s\)/);

  mock.timers.tick(5_000);
  await settle();
  assert.equal(would().length, 1);
  assert.equal(handle.disposeCalls, 0);

  agent.status = 'running';
  h.emit('agent/status', { agent, status: 'running' });
  agent.status = 'idle';
  h.emit('agent/status', { agent, status: 'idle' });
  mock.timers.tick(10_000);
  await settle();
  assert.equal(would().length, 2);
  assert.equal(handle.disposeCalls, 0);
});

test('an active armed goal protects an idle session until it is disarmed or completed', async (t) => {
  const h = useHarness(t);
  let goal = { id: 'g1', revision: 1, phase: 'active', activation: 'armed' };
  const asked = [];
  h.setService('goals', {
    get(agent) {
      asked.push(agent);
      return goal;
    },
  });
  h.apply();
  const { agent, handle } = await h.spawn({ id: 's-goal' });

  mock.timers.tick(10_000);
  await settle();
  assert.equal(handle.disposeCalls, 0);
  assert.equal(h.registry.has('s-goal'), true);
  assert.ok(asked.length >= 1);
  assert.ok(asked.every((value) => value === agent));
  assert.ok(h.messages('info').every((m) => !m.includes('would evict session s-goal')));

  // Still armed and active: repeated sweeps keep skipping it.
  const before = asked.length;
  mock.timers.tick(5_000);
  await settle();
  assert.equal(handle.disposeCalls, 0);
  assert.ok(asked.length > before);

  goal = { ...goal, revision: 2, phase: 'active', activation: 'disarmed' };
  mock.timers.tick(1_000);
  await settle();
  assert.equal(handle.disposeCalls, 1);
  assert.equal(h.registry.has('s-goal'), false);
  assert.ok(h.messages('info').some((m) => m.includes('evicted session s-goal')));
});

test('non-drivable goal states (disarmed, paused, blocked, complete) do not block eviction', async (t) => {
  const cases = [
    { phase: 'active', activation: 'disarmed' },
    { phase: 'paused', activation: 'disarmed' },
    { phase: 'paused', activation: 'armed' },
    { phase: 'blocked', activation: 'disarmed' },
    { phase: 'complete', activation: 'disarmed' },
    { phase: 'complete', activation: 'armed' },
  ];
  for (const [index, goal] of cases.entries()) {
    await t.test(`${goal.phase}/${goal.activation}`, async (t2) => {
      const h = useHarness(t2);
      h.setService('goals', { get: () => goal });
      h.apply();
      const { handle } = await h.spawn({ id: `s-${index}` });
      mock.timers.tick(10_000);
      await settle();
      assert.equal(handle.disposeCalls, 1);
    });
  }
});

test('an active goal armed during the activity await blocks eviction after recheck', async (t) => {
  const h = useHarness(t);
  let goal;
  let goalCalls = 0;
  const gate = deferred();
  h.setService('goals', {
    get() {
      goalCalls += 1;
      return goal;
    },
  });
  h.setActivity(() => gate.promise);
  h.apply();
  const { handle } = await h.spawn({ id: 's-goal-race' });

  mock.timers.tick(10_000);
  await settle();
  assert.equal(h.waterfallCalls.length, 1);
  assert.equal(goalCalls, 1);
  goal = { phase: 'active', activation: 'armed' };
  gate.resolve([]);
  await settle();
  assert.equal(goalCalls, 2);
  assert.equal(handle.disposeCalls, 0);
  assert.equal(h.registry.has('s-goal-race'), true);
});

test('an active goal completed during the activity await no longer blocks eviction', async (t) => {
  const h = useHarness(t);
  let goal = { phase: 'active', activation: 'disarmed' };
  const gate = deferred();
  h.setService('goals', { get: () => goal });
  h.setActivity(() => gate.promise);
  h.apply();
  const { handle } = await h.spawn({ id: 's-goal-complete-race' });

  mock.timers.tick(10_000);
  await settle();
  goal = { phase: 'complete', activation: 'disarmed' };
  gate.resolve([]);
  await settle();
  assert.equal(handle.disposeCalls, 1);
});

test('a throwing goals.get skips conservatively, warns once, retries, and recovers', async (t) => {
  const h = useHarness(t);
  let failing = true;
  let goalCalls = 0;
  let warning;
  h.setService('goals', {
    get() {
      goalCalls += 1;
      if (failing) throw new Error('goal projection corrupt');
      return undefined;
    },
  });
  h.apply();
  const { handle } = await h.spawn({ id: 's-goal-error' });
  const goalWarnings = () => h.messages('warn').filter((m) => m.includes('goal check failed for s-goal-error; skip'));

  mock.timers.tick(10_000);
  await settle();
  assert.equal(handle.disposeCalls, 0);
  assert.ok(goalCalls >= 1);
  assert.equal(goalWarnings().length, 1);
  warning = h.logs.find((entry) => entry.level === 'warn' && String(entry.args[0]).includes('goal check failed'));
  assert.equal(warning.args[1].message, 'goal projection corrupt');

  // The next sweep retries the read but does not repeat the warning.
  const before = goalCalls;
  mock.timers.tick(1_000);
  await settle();
  assert.equal(handle.disposeCalls, 0);
  assert.ok(goalCalls > before);
  assert.equal(goalWarnings().length, 1);

  failing = false;
  mock.timers.tick(1_000);
  await settle();
  assert.equal(handle.disposeCalls, 1);
});

test('goal warning state resets after a successful read', async (t) => {
  const h = useHarness(t, { config: { ...FAST, dryRun: true } });
  let failing = true;
  h.setService('goals', {
    get() {
      if (failing) throw new Error('temporary failure');
      return undefined;
    },
  });
  h.apply();
  await h.spawn({ id: 's-goal-warn-reset' });
  const goalWarnings = () => h.messages('warn').filter((m) => m.includes('goal check failed for s-goal-warn-reset; skip'));
  const would = () => h.messages('info').filter((m) => m.includes('would evict session s-goal-warn-reset'));

  mock.timers.tick(10_000);
  await settle();
  assert.equal(goalWarnings().length, 1);
  failing = false;
  mock.timers.tick(1_000);
  await settle();
  assert.equal(would().length, 1);
  failing = true;
  mock.timers.tick(1_000);
  await settle();
  assert.equal(goalWarnings().length, 2);
});

test('a throwing ctx.get or malformed goals service is treated as protected', async (t) => {
  await t.test('ctx.get throws', async (t2) => {
    const h = useHarness(t2);
    const originalGet = h.ctx.get.bind(h.ctx);
    h.ctx.get = (name) => {
      if (name === 'goals') throw new Error('service locator exploded');
      return originalGet(name);
    };
    h.apply();
    const { handle } = await h.spawn({ id: 's-get-error' });
    mock.timers.tick(10_000);
    await settle();
    assert.equal(handle.disposeCalls, 0);
    assert.equal(h.messages('warn').filter((m) => m.includes('could not resolve goals service for s-get-error; skip')).length, 1);
    mock.timers.tick(1_000);
    await settle();
    assert.equal(handle.disposeCalls, 0);
    assert.equal(h.messages('warn').length, 1);
  });

  await t.test('goals.get is missing', async (t2) => {
    const h = useHarness(t2);
    h.setService('goals', {});
    h.apply();
    const { handle } = await h.spawn({ id: 's-goals-malformed' });
    mock.timers.tick(10_000);
    await settle();
    assert.equal(handle.disposeCalls, 0);
    assert.equal(h.messages('warn').filter((m) => m.includes('goals service has no get() for s-goals-malformed; skip')).length, 1);
    mock.timers.tick(1_000);
    await settle();
    assert.equal(handle.disposeCalls, 0);
    assert.equal(h.messages('warn').length, 1);
  });
});

test('dryRun does not log a would-evict candidate while an active goal is armed', async (t) => {
  const h = useHarness(t, { config: { ...FAST, dryRun: true } });
  let goal = { phase: 'active', activation: 'armed' };
  h.setService('goals', { get: () => goal });
  h.apply();
  const { handle } = await h.spawn({ id: 's-goal-dry' });
  const would = () => h.messages('info').filter((m) => m.includes('would evict session s-goal-dry'));
  mock.timers.tick(10_000);
  await settle();
  assert.equal(would().length, 0);
  goal = { phase: 'active', activation: 'disarmed' };
  mock.timers.tick(1_000);
  await settle();
  assert.equal(would().length, 1);
  assert.equal(handle.disposeCalls, 0);
});

test('logEvictions false suppresses would-evict and evicted info logs, not warnings', async (t) => {
  const h = useHarness(t, { config: { ...FAST, dryRun: true, logEvictions: false } });
  h.apply();
  await h.spawn({ id: 's-quiet' });
  mock.timers.tick(10_000);
  await settle();
  assert.ok(h.messages('info').every((m) => !m.includes('would evict')));
  assert.equal(h.messages('warn').length, 0);
});

test('stop restores a prototype start, clears the timer, and never disposes live agents', async (t) => {
  const h = useHarness(t);
  const original = h.raw.start;
  h.apply();
  const { handle } = await h.spawn({ id: 's-stop' });
  assert.equal(Object.prototype.hasOwnProperty.call(h.raw, 'start'), true);
  h.cleanup();
  assert.equal(Object.prototype.hasOwnProperty.call(h.raw, 'start'), false);
  assert.equal(h.raw.start, original);
  assert.equal(handle.disposeCalls, 0);
  assert.equal(h.registry.has('s-stop'), true);

  mock.timers.tick(20_000);
  await settle();
  assert.equal(handle.disposeCalls, 0);
  assert.doesNotThrow(() => h.effectCleanup());
});

test('stop restores a pre-existing own start property', async (t) => {
  const h = useHarness(t, { ownStart: true });
  const original = h.raw.start;
  h.apply();
  const { handle } = await h.spawn({ id: 's-own-stop' });
  assert.notEqual(h.raw.start, original);
  h.cleanup();
  assert.equal(Object.prototype.hasOwnProperty.call(h.raw, 'start'), true);
  assert.equal(h.raw.start, original);
  assert.equal(handle.disposeCalls, 0);
});

test('a start still in flight when stop runs is not tracked', async (t) => {
  const h = useHarness(t);
  h.apply();
  const gate = deferred();
  const { agent } = h.makeAgent({ id: 's-inflight' });
  const handle = h.createHandle(agent);
  h.queueStart(gate.promise);
  const pending = h.start({ target: {} }, {});
  h.cleanup();
  gate.resolve(handle);
  assert.equal(await pending, handle);
  h.registerAgent(agent);
  mock.timers.tick(20_000);
  await settle();
  assert.equal(handle.disposeCalls, 0);
});

test('enabled:false installs and keeps tracking, but sweeps do not evict', async (t) => {
  const h = useHarness(t);
  const original = h.raw.start;
  h.apply({ enabled: false });
  // The plugin stays installed so the settings form can enable it later
  // without restarting. Hooking and listeners are therefore expected even
  // while eviction is switched off.
  assert.equal(h.effectCalls, 1);
  assert.notEqual(h.raw.start, original);
  assert.equal(h.listeners.has('loader/volatile-update'), true);

  const { handle } = await h.spawn({ id: 's-disabled' });
  mock.timers.tick(20_000);
  await settle();
  assert.equal(handle.disposeCalls, 0);
  assert.equal(h.registry.has('s-disabled'), true);
  assert.ok(h.messages('info').every((m) => !m.includes('evicted session s-disabled')));
  assert.ok(h.messages('info').every((m) => !m.includes('would evict session s-disabled')));
});

test('capability detection failure warns, returns, and leaves the registry untouched', async (t) => {
  mock.timers.enable({ apis: ['setInterval', 'Date'], now: 100_000 });
  t.after(() => mock.timers.reset());

  await t.test('missing start', () => {
    const logs = [];
    let effectCalls = 0;
    const ctx = {
      agents: {
        get() {},
        list() {
          return [];
        },
        [Symbol.for('cordis.original')]: { get() {}, list() {} },
      },
      logger: {
        info: (...a) => logs.push(['info', ...a]),
        warn: (...a) => logs.push(['warn', ...a]),
      },
      on() {},
      waterfall() {},
      effect() {
        effectCalls += 1;
      },
    };
    assert.doesNotThrow(() => apply(ctx, { enabled: true }));
    assert.equal(effectCalls, 0);
    assert.ok(logs.some(([, m]) => String(m).includes('unsupported DSH agent registry') && String(m).includes('ctx.agents.start')));
  });

  await t.test('missing waterfall', () => {
    const original = function start() {
      return Promise.resolve({});
    };
    const raw = Object.create({ start: original });
    const logs = [];
    let effectCalls = 0;
    const ctx = {
      agents: {
        [Symbol.for('cordis.original')]: raw,
        get() {},
        list() {
          return [];
        },
      },
      logger: {
        info: (...a) => logs.push(['info', ...a]),
        warn: (...a) => logs.push(['warn', ...a]),
      },
      on() {},
      effect() {
        effectCalls += 1;
      },
    };
    assert.doesNotThrow(() => apply(ctx, { enabled: true }));
    assert.equal(effectCalls, 0);
    assert.equal(Object.prototype.hasOwnProperty.call(raw, 'start'), false);
    assert.equal(raw.start, original);
    assert.ok(logs.some(([, m]) => String(m).includes('ctx.waterfall')));
  });
});
