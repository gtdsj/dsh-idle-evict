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

test('owned terminal activity protects an idle session until it becomes inactive', async (t) => {
  const h = useHarness(t);
  let active = true;
  const asked = [];
  h.setService('terminals', {
    hasOwnerActivity(agent) {
      asked.push(agent);
      return active;
    },
  });
  h.apply();
  const { agent, handle } = await h.spawn({ id: 's-terminal' });

  await advance(10_000);
  assert.equal(handle.disposeCalls, 0);
  assert.equal(h.registry.has('s-terminal'), true);
  assert.ok(asked.length >= 1);
  assert.ok(asked.every((value) => value === agent));

  active = false;
  await advance(1_000);
  assert.equal(handle.disposeCalls, 1);
});

test('a throwing or malformed terminal activity check is skipped and warnings are throttled', async (t) => {
  await t.test('throwing hasOwnerActivity', async (t2) => {
    const h = useHarness(t2);
    const failure = new Error('terminal service exploded');
    let mode = 'throw';
    h.setService('terminals', {
      hasOwnerActivity() {
        if (mode === 'throw') throw failure;
        return mode === 'invalid' ? 'yes' : false;
      },
    });
    h.apply();
    const { handle } = await h.spawn({ id: 's-terminal-error' });
    const warnings = (text) => h.messages('warn').filter((m) => m.includes(text));

    await advance(10_000);
    assert.equal(handle.disposeCalls, 0);
    assert.equal(warnings('terminal activity check failed').length, 1);
    assert.equal(
      h.logs.find((entry) => entry.level === 'warn' && String(entry.args[0]).includes('terminal activity check failed'))
        .args[1],
      failure,
    );

    await advance(1_000);
    assert.equal(handle.disposeCalls, 0);
    assert.equal(warnings('terminal activity check failed').length, 1);

    mode = 'ok';
    await advance(1_000);
    assert.equal(handle.disposeCalls, 1);
  });

  await t.test('non-boolean hasOwnerActivity result', async (t2) => {
    const h = useHarness(t2);
    let result = 'yes';
    h.setService('terminals', {
      hasOwnerActivity() {
        return result;
      },
    });
    h.apply();
    const { handle } = await h.spawn({ id: 's-terminal-invalid' });

    await advance(10_000);
    assert.equal(handle.disposeCalls, 0);
    assert.ok(h.messages('warn').some((m) => m.includes('terminals service returned an invalid activity result')));
    result = false;
    await advance(1_000);
    assert.equal(handle.disposeCalls, 1);
  });

  await t.test('repeated terminal service lookup failure', async (t2) => {
    const h = useHarness(t2);
    const originalGet = h.ctx.get.bind(h.ctx);
    let failing = true;
    h.ctx.get = (name) => {
      if (name === 'terminals' && failing) throw new Error('lookup unavailable');
      return originalGet(name);
    };
    h.apply();
    const { handle } = await h.spawn({ id: 's-terminal-lookup' });
    const lookupWarnings = () =>
      h.messages('warn').filter((m) => m.includes('terminal services could not be resolved'));

    await advance(10_000);
    assert.equal(handle.disposeCalls, 0);
    assert.equal(lookupWarnings().length, 1);
    await advance(1_000);
    assert.equal(lookupWarnings().length, 1);

    failing = false;
    await advance(1_000);
    assert.equal(handle.disposeCalls, 1);
  });
});

test('terminalController retained, pending, and agent-pending terminals all protect the owner', async (t) => {
  await t.test('non-empty list including a reserved terminal', async (t2) => {
    const h = useHarness(t2);
    let retained = [{ id: 'shell-1' }];
    const asked = [];
    h.setService('terminalController', {
      owners: new Map(),
      list(sessionId) {
        asked.push(sessionId);
        return retained;
      },
    });
    h.apply();
    const { handle } = await h.spawn({ id: 's-controller-list' });

    await advance(10_000);
    assert.equal(handle.disposeCalls, 0);
    assert.ok(asked.length >= 1);
    assert.ok(asked.every((id) => id === 's-controller-list'));

    retained = [];
    await advance(1_000);
    assert.equal(handle.disposeCalls, 1);
  });

  await t.test('not-yet-listed user and agent allocations', async (t2) => {
    const h = useHarness(t2);
    const owners = new Map();
    h.setService('terminalController', {
      owners,
      list: () => [],
    });
    h.apply();
    const { agent, handle } = await h.spawn({ id: 's-controller-pending' });
    const owner = { pending: new Map(), agentPending: new Set() };
    owners.set(agent.id, owner);

    owner.pending.set('user-shell', {});
    await advance(10_000);
    assert.equal(handle.disposeCalls, 0);

    owner.pending.clear();
    owner.agentPending.add('agent-shell');
    await advance(1_000);
    assert.equal(handle.disposeCalls, 0);

    owner.agentPending.clear();
    await advance(1_000);
    assert.equal(handle.disposeCalls, 1);
  });

  await t.test('missing private pending state blocks conservatively and warns once', async (t2) => {
    const h = useHarness(t2);
    const controller = { list: () => [] };
    h.setService('terminalController', controller);
    h.apply();
    const { handle } = await h.spawn({ id: 's-controller-shape' });
    const shapeWarnings = () =>
      h.messages('warn').filter((m) => m.includes('terminalController pending allocations cannot be inspected'));

    await advance(10_000);
    assert.equal(handle.disposeCalls, 0);
    assert.equal(shapeWarnings().length, 1);
    await advance(1_000);
    assert.equal(shapeWarnings().length, 1);

    controller.owners = new Map();
    await advance(1_000);
    assert.equal(handle.disposeCalls, 1);
  });

  await t.test('invalid list result blocks conservatively', async (t2) => {
    const h = useHarness(t2);
    let listed = {};
    h.setService('terminalController', {
      owners: new Map(),
      list() {
        return listed;
      },
    });
    h.apply();
    const { handle } = await h.spawn({ id: 's-controller-invalid' });

    await advance(10_000);
    assert.equal(handle.disposeCalls, 0);
    assert.ok(h.messages('warn').some((m) => m.includes('terminalController returned an invalid list')));
    listed = [];
    await advance(1_000);
    assert.equal(handle.disposeCalls, 1);
  });
});

test('running subagents protect the root until capacityOf reports zero', async (t) => {
  await t.test('running children', async (t2) => {
    const h = useHarness(t2);
    let capacity = { running: 1, limit: 4 };
    const asked = [];
    h.setService('subagents', {
      capacityOf(agent) {
        asked.push(agent);
        return capacity;
      },
    });
    h.apply();
    const { agent, handle } = await h.spawn({ id: 's-subagent-parent' });

    await advance(10_000);
    assert.equal(handle.disposeCalls, 0);
    assert.ok(asked.length >= 1);
    assert.ok(asked.every((value) => value === agent));

    capacity = { running: 0, limit: 4 };
    await advance(1_000);
    assert.equal(handle.disposeCalls, 1);
  });

  await t.test('throwing capacity check warns once and recovers', async (t2) => {
    const h = useHarness(t2);
    let failing = true;
    h.setService('subagents', {
      capacityOf() {
        if (failing) throw new Error('subagent manager exploded');
        return { running: 0, limit: 2 };
      },
    });
    h.apply();
    const { handle } = await h.spawn({ id: 's-subagent-error' });
    const errors = () =>
      h.messages('warn').filter((m) => m.includes('subagent capacity check failed'));

    await advance(10_000);
    assert.equal(handle.disposeCalls, 0);
    assert.equal(errors().length, 1);
    await advance(1_000);
    assert.equal(errors().length, 1);

    failing = false;
    await advance(1_000);
    assert.equal(handle.disposeCalls, 1);
  });

  await t.test('malformed capacity result', async (t2) => {
    const h = useHarness(t2);
    let capacity = { running: Number.NaN, limit: 2 };
    h.setService('subagents', {
      capacityOf() {
        return capacity;
      },
    });
    h.apply();
    const { handle } = await h.spawn({ id: 's-subagent-invalid' });

    await advance(10_000);
    assert.equal(handle.disposeCalls, 0);
    assert.ok(h.messages('warn').some((m) => m.includes('subagents service returned an invalid capacity result')));
    capacity = { running: 0, limit: 2 };
    await advance(1_000);
    assert.equal(handle.disposeCalls, 1);
  });
});

test('running or stopping jobs owned by the session protect it; foreign jobs do not', async (t) => {
  const h = useHarness(t);
  const asked = [];
  let jobs = [
    { id: 'job-other', owner: 'someone-else', status: 'running' },
    { id: 'job-own', owner: 's-jobs', status: 'running' },
  ];
  h.setService('jobs', {
    list(sessionId) {
      asked.push(sessionId);
      return jobs;
    },
  });
  h.apply();
  const { handle } = await h.spawn({ id: 's-jobs' });

  await advance(10_000);
  assert.equal(handle.disposeCalls, 0);
  assert.ok(asked.length >= 1);
  assert.ok(asked.every((id) => id === 's-jobs'));

  jobs = [{ id: 'job-own', owner: 's-jobs', status: 'stopping' }];
  await advance(1_000);
  assert.equal(handle.disposeCalls, 0);

  jobs = [
    { id: 'job-other', owner: 'someone-else', status: 'running' },
    { id: 'job-own', owner: 's-jobs', status: 'completed' },
  ];
  await advance(1_000);
  assert.equal(handle.disposeCalls, 1);
});

test('throwing or malformed job list is conservatively skipped and warnings are throttled', async (t) => {
  const h = useHarness(t);
  let mode = 'throw';
  h.setService('jobs', {
    list() {
      if (mode === 'throw') throw new Error('job registry exploded');
      if (mode === 'invalid') return { jobs: [] };
      return [];
    },
  });
  h.apply();
  const { handle } = await h.spawn({ id: 's-jobs-error' });
  const errors = () => h.messages('warn').filter((m) => m.includes('jobs activity check failed'));

  await advance(10_000);
  assert.equal(handle.disposeCalls, 0);
  assert.equal(errors().length, 1);
  await advance(1_000);
  assert.equal(errors().length, 1);

  mode = 'invalid';
  await advance(1_000);
  assert.equal(handle.disposeCalls, 0);

  mode = 'ok';
  await advance(1_000);
  assert.equal(handle.disposeCalls, 1);
});

test('a schedule change invalidates an in-flight empty waterfall without resetting the idle clock', async (t) => {
  const h = useHarness(t);
  const gate = deferred();
  h.setActivity(() => gate.promise);
  h.apply();
  const { handle } = await h.spawn({ id: 's-schedule-change' });

  await advance(10_000);
  assert.equal(h.waterfallCalls.length, 1);
  h.emit('schedule/changed');
  gate.resolve([]);
  await settle();
  assert.equal(handle.disposeCalls, 0);
  assert.equal(h.registry.has('s-schedule-change'), true);

  h.setActivity(() => [{ kind: 'schedule' }]);
  await advance(1_000);
  assert.equal(handle.disposeCalls, 0);
  assert.equal(h.registry.has('s-schedule-change'), true);

  h.setActivity(() => []);
  await advance(1_000);
  assert.equal(handle.disposeCalls, 1);
});

test('an event during the activity await invalidates the old answer even after the clock exceeds the threshold', async (t) => {
  const h = useHarness(t);
  const gate = deferred();
  h.setActivity(() => gate.promise);
  h.apply();
  const { agent, handle } = await h.spawn({ id: 's-stale-after-tick' });

  await advance(10_000);
  assert.equal(h.waterfallCalls.length, 1);
  h.emit('session/event', agent.session, { type: 'background' });
  await advance(10_000);
  assert.equal(h.waterfallCalls.length, 1);
  assert.equal(handle.disposeCalls, 0);

  gate.resolve([]);
  await settle();
  assert.equal(handle.disposeCalls, 0);
  assert.equal(h.registry.has('s-stale-after-tick'), true);

  h.setActivity(() => []);
  await advance(1_000);
  assert.equal(handle.disposeCalls, 1);
});

test('a throwing candidate getter does not stop later candidates in the same sweep', async (t) => {
  const h = useHarness(t);
  h.apply();
  const bad = await h.spawn({ id: 's-bad-getter' });
  const good = await h.spawn({ id: 's-good-candidate' });
  Object.defineProperty(bad.agent.inbox, 'hasPending', {
    configurable: true,
    get() {
      throw new Error('inbox getter exploded');
    },
  });

  await advance(10_000);
  assert.equal(bad.handle.disposeCalls, 0);
  assert.equal(h.registry.has('s-bad-getter'), true);
  assert.equal(good.handle.disposeCalls, 1);
  assert.equal(h.registry.has('s-good-candidate'), false);
  const failure = h.logs.find(
    (entry) => entry.level === 'warn' && String(entry.args[0]).includes('idle check failed for s-bad-getter; skip'),
  );
  assert.ok(failure);
  assert.equal(failure.args[1].message, 'inbox getter exploded');
});

test('a permanently pending waterfall delays only its own candidate', async (t) => {
  const h = useHarness(t);
  const slowGate = deferred();
  h.setActivity((input) => (input.sessionId === 's-slow-query' ? slowGate.promise : []));
  h.apply();
  const slow = await h.spawn({ id: 's-slow-query' });
  const fast = await h.spawn({ id: 's-fast-query' });

  await advance(10_000);
  assert.equal(fast.handle.disposeCalls, 1);
  assert.equal(slow.handle.disposeCalls, 0);
  const slowQueries = () =>
    h.waterfallCalls.filter((call) => call.input.sessionId === 's-slow-query').length;
  assert.equal(slowQueries(), 1);

  await advance(10_000);
  assert.equal(slowQueries(), 1);
  assert.equal(slow.handle.disposeCalls, 0);

  slowGate.resolve([]);
  await settle();
  assert.equal(slow.handle.disposeCalls, 1);
});

test('missing or non-boolean inbox state blocks eviction until hasPending is exactly false', async (t) => {
  const h = useHarness(t);
  h.apply();
  const { agent, handle } = await h.spawn({ id: 's-inbox-missing' });

  delete agent.inbox;
  await advance(10_000);
  assert.equal(handle.disposeCalls, 0);
  assert.equal(h.registry.has('s-inbox-missing'), true);

  agent.inbox = { hasPending: undefined };
  await advance(1_000);
  assert.equal(handle.disposeCalls, 0);

  agent.inbox = { hasPending: false };
  await advance(1_000);
  assert.equal(handle.disposeCalls, 1);
});

test('an asynchronous goals.get result is treated as unknown without acting on its answer', async (t) => {
  await t.test('resolved promise', async (t2) => {
    const h = useHarness(t2);
    let asyncMode = true;
    h.setService('goals', {
      get() {
        return asyncMode ? Promise.resolve(undefined) : undefined;
      },
    });
    h.apply();
    const { handle } = await h.spawn({ id: 's-goal-promise' });
    const warnings = () => h.messages('warn').filter((m) => m.includes('goal check returned an asynchronous result'));

    await advance(10_000);
    assert.equal(handle.disposeCalls, 0);
    assert.equal(warnings().length, 1);
    await advance(1_000);
    assert.equal(handle.disposeCalls, 0);
    assert.equal(warnings().length, 1);

    asyncMode = false;
    await advance(1_000);
    assert.equal(handle.disposeCalls, 1);
  });

  await t.test('rejected promise is contained', async (t2) => {
    const h = useHarness(t2);
    let asyncMode = true;
    h.setService('goals', {
      get() {
        return asyncMode ? Promise.reject(new Error('async goals failure')) : undefined;
      },
    });
    h.apply();
    const { handle } = await h.spawn({ id: 's-goal-rejection' });

    await advance(10_000);
    assert.equal(handle.disposeCalls, 0);
    assert.ok(h.messages('warn').some((m) => m.includes('goal check returned an asynchronous result')));
    asyncMode = false;
    await advance(1_000);
    assert.equal(handle.disposeCalls, 1);
  });
});
