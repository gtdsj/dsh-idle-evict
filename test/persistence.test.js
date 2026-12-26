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

function countableSnapshot(agent) {
  const header = { ...agent.session.header };
  return {
    header,
    revision: 'test-revision',
    eventCount: agent.session.seq,
  };
}

function installObservablePersistence(h, snapshot = countableSnapshot) {
  const original = h.services.get('sessionPersistence');
  const counts = { flush: 0, stat: 0 };
  h.setService('sessions', {
    async flush() {
      counts.flush += 1;
      return true;
    },
  });
  h.setService('sessionPersistence', {
    identity: original.identity,
    async stat(id) {
      counts.stat += 1;
      return snapshot(h.registry.get(id));
    },
  });
  return { counts, original };
}

function attachJsonlWriter(h, agent, options = {}) {
  const persistence = h.services.get('sessionPersistence');
  const handle = {
    id: options.id ?? agent.session.id,
    header: options.header ?? agent.session.header,
    access: options.access ?? 'write',
    closing: options.closing,
    state: options.state ?? {
      materialized: options.materialized ?? true,
      cursor: options.cursor ?? agent.session.seq,
    },
    storage: options.storage ?? { identity: persistence.identity },
  };
  if (!options.omitTracker) {
    if (!persistence.tracker) persistence.tracker = { writers: new Map() };
    persistence.tracker.writers.set(agent.session.id, options.writer ?? handle);
  }
  if (!options.omitData) agent.session.data = { handle: options.dataHandle ?? handle };
  return handle;
}

test('sessions are not tracked without a usable persistence backend or session store', async (t) => {
  await t.test('missing persistence backend', async (t2) => {
    const h = useHarness(t2);
    h.setService('sessionPersistence', undefined);
    h.apply();
    const { handle } = await h.spawn({ id: 's-no-backend' });

    await advance(20_000);
    assert.equal(handle.disposeCalls, 0);
    assert.equal(h.registry.has('s-no-backend'), true);
    assert.ok(h.messages('warn').some((m) => m.includes('new sessions will not be tracked for eviction')));
  });

  await t.test('missing sessions.flush', async (t2) => {
    const h = useHarness(t2);
    h.setService('sessions', {});
    h.apply();
    const { handle } = await h.spawn({ id: 's-no-flush' });

    await advance(20_000);
    assert.equal(handle.disposeCalls, 0);
    assert.ok(h.messages('warn').some((m) => m.includes('new sessions will not be tracked for eviction')));
  });

  await t.test('service lookup throws', async (t2) => {
    const h = useHarness(t2);
    const originalGet = h.ctx.get.bind(h.ctx);
    h.ctx.get = (name) => {
      if (name === 'sessions') throw new Error('service locator exploded');
      return originalGet(name);
    };
    h.apply();
    const { handle } = await h.spawn({ id: 's-lookup-error' });

    await advance(20_000);
    assert.equal(handle.disposeCalls, 0);
    const warning = h.logs.find(
      (entry) => entry.level === 'warn' && String(entry.args[0]).includes('session store unavailable'),
    );
    assert.ok(warning);
    assert.equal(warning.args[1].message, 'service locator exploded');
  });

  await t.test('backend restored before a later session starts', async (t2) => {
    const h = useHarness(t2);
    const original = h.services.get('sessionPersistence');
    h.setService('sessionPersistence', undefined);
    h.apply();
    const first = await h.spawn({ id: 's-untracked' });
    await advance(10_000);
    assert.equal(first.handle.disposeCalls, 0);

    h.setService('sessionPersistence', original);
    const second = await h.spawn({ id: 's-tracked-later' });
    await advance(10_000);
    assert.equal(first.handle.disposeCalls, 0);
    assert.equal(second.handle.disposeCalls, 1);
    assert.ok(h.messages('info').some((m) => m.includes('evicted session s-tracked-later')));
  });
});

test('a replaced persistence backend invalidates an in-flight tracked session until restored', async (t) => {
  const h = useHarness(t);
  const original = h.services.get('sessionPersistence');
  h.apply();
  const { handle } = await h.spawn({ id: 's-backend-swap' });

  await advance(5_000);
  h.setService('sessionPersistence', {
    identity: Symbol('replacement'),
    stat: (id) => original.stat(id),
  });
  await advance(5_000);
  assert.equal(handle.disposeCalls, 0);
  assert.equal(h.registry.has('s-backend-swap'), true);
  assert.ok(h.messages('warn').some((m) => m.includes('session persistence backend changed')));

  h.setService('sessionPersistence', original);
  await advance(1_000);
  assert.equal(handle.disposeCalls, 1);
});

test('a backend replacement during stat is detected before the waterfall', async (t) => {
  const h = useHarness(t);
  const original = h.services.get('sessionPersistence');
  let replaced = false;
  h.setService('sessionPersistence', {
    identity: original.identity,
    async stat(id) {
      const snapshot = await original.stat(id);
      if (!replaced) {
        replaced = true;
        h.setService('sessionPersistence', {
          identity: Symbol('replacement-during-stat'),
          stat: (target) => original.stat(target),
        });
      }
      return snapshot;
    },
  });
  h.apply();
  const { handle } = await h.spawn({ id: 's-backend-mid-stat' });

  await advance(10_000);
  assert.equal(replaced, true);
  assert.equal(handle.disposeCalls, 0);
  assert.ok(h.messages('warn').some((m) => m.includes('session persistence backend changed')));
});

test('flush failures or a non-confirming flush never reach stat or eviction', async (t) => {
  await t.test('flush returns false', async (t2) => {
    const h = useHarness(t2);
    let statCalls = 0;
    h.setService('sessions', {
      async flush() {
        return false;
      },
    });
    h.setService('sessionPersistence', {
      identity: Symbol('test'),
      async stat() {
        statCalls += 1;
        return undefined;
      },
    });
    h.apply();
    const { handle } = await h.spawn({ id: 's-flush-false' });

    await advance(10_000);
    assert.equal(statCalls, 0);
    assert.equal(handle.disposeCalls, 0);
    assert.ok(h.messages('warn').some((m) => m.includes('session flush did not persist')));
  });

  await t.test('flush throws', async (t2) => {
    const h = useHarness(t2);
    const failure = new Error('disk unavailable');
    let statCalls = 0;
    h.setService('sessions', {
      async flush() {
        throw failure;
      },
    });
    h.setService('sessionPersistence', {
      identity: Symbol('test'),
      async stat() {
        statCalls += 1;
        return undefined;
      },
    });
    h.apply();
    const { handle } = await h.spawn({ id: 's-flush-throws' });

    await advance(10_000);
    assert.equal(statCalls, 0);
    assert.equal(handle.disposeCalls, 0);
    const warning = h.logs.find(
      (entry) => entry.level === 'warn' && String(entry.args[0]).includes('session flush failed'),
    );
    assert.ok(warning);
    assert.equal(warning.args[1], failure);
  });
});

test('durable metadata must exactly match the live session and cover its event count', async (t) => {
  const scenarios = [
    {
      name: 'matching eventCount',
      evict: true,
    },
    {
      name: 'matching nonzero eventCount',
      evict: true,
      spawnOptions: { seq: 3 },
      expectedCounts: { flush: 1, stat: 1 },
    },
    {
      name: 'materialized current JSONL without eventCount',
      evict: true,
      attachWriter: true,
      snapshot: (agent) => ({
        header: { ...agent.session.header },
        revision: 'test-revision',
        formatStatus: 'current',
        location: { kind: 'jsonl', path: '/sessions/test.jsonl.zstd' },
        sizeBytes: 64,
      }),
    },
    {
      name: 'missing snapshot',
      snapshot: () => undefined,
    },
    {
      name: 'mismatched header id',
      snapshot: (agent) => {
        const base = countableSnapshot(agent);
        return { ...base, header: { ...base.header, id: 'other-session' } };
      },
    },
    {
      name: 'missing cwd',
      snapshot: (agent) => {
        const base = countableSnapshot(agent);
        const { cwd, ...header } = base.header;
        return { ...base, header };
      },
    },
    {
      name: 'different cwd',
      snapshot: (agent) => {
        const base = countableSnapshot(agent);
        return { ...base, header: { ...base.header, cwd: '/other' } };
      },
    },
    {
      name: 'different createdAt',
      snapshot: (agent) => {
        const base = countableSnapshot(agent);
        return { ...base, header: { ...base.header, createdAt: base.header.createdAt + 1 } };
      },
    },
    {
      name: 'different header version',
      snapshot: (agent) => {
        const base = countableSnapshot(agent);
        return { ...base, header: { ...base.header, version: 2 } };
      },
    },
    {
      name: 'different session origin',
      snapshot: (agent) => {
        const base = countableSnapshot(agent);
        return { ...base, header: { ...base.header, origin: 'subagent' } };
      },
    },
    {
      name: 'lagging eventCount',
      snapshot: (agent) => {
        const base = countableSnapshot(agent);
        return { ...base, eventCount: base.eventCount + 1 };
      },
    },
    {
      name: 'non-integer eventCount',
      snapshot: (agent) => {
        const base = countableSnapshot(agent);
        return { ...base, eventCount: base.eventCount + 0.5 };
      },
    },
    {
      name: 'unsafe live sequence number',
      spawnOptions: { seq: Number.MAX_SAFE_INTEGER + 1 },
    },
    {
      name: 'negative live sequence number',
      spawnOptions: { seq: -1 },
    },
    {
      name: 'unmaterialized JSONL snapshot without location',
      snapshot: (agent) => ({
        header: { ...agent.session.header },
        revision: 'test-revision',
      }),
    },
    {
      name: 'legacy JSONL format',
      snapshot: (agent) => ({
        header: { ...agent.session.header },
        revision: 'test-revision',
        formatStatus: 'legacy',
        location: { kind: 'jsonl', path: '/sessions/test.jsonl.zstd' },
        sizeBytes: 64,
      }),
    },
    {
      name: 'JSONL with zero bytes',
      snapshot: (agent) => ({
        header: { ...agent.session.header },
        revision: 'test-revision',
        formatStatus: 'current',
        location: { kind: 'jsonl', path: '/sessions/test.jsonl.zstd' },
        sizeBytes: 0,
      }),
    },
    {
      name: 'JSONL without sizeBytes',
      snapshot: (agent) => ({
        header: { ...agent.session.header },
        revision: 'test-revision',
        formatStatus: 'current',
        location: { kind: 'jsonl', path: '/sessions/test.jsonl.zstd' },
      }),
    },
  ];

  for (const [index, scenario] of scenarios.entries()) {
    await t.test(scenario.name, async (t2) => {
      const h = useHarness(t2);
      const snapshot = scenario.snapshot ?? countableSnapshot;
      const { counts } = installObservablePersistence(h, snapshot);
      h.apply();
      const { agent, handle } = await h.spawn({
        id: `s-durable-${index}`,
        ...(scenario.spawnOptions ?? {}),
      });
      if (scenario.attachWriter) attachJsonlWriter(h, agent);

      await advance(10_000);
      const expected = scenario.evict ?? false;
      assert.equal(handle.disposeCalls, expected ? 1 : 0);
      if (expected) {
        const expectedCounts = scenario.expectedCounts ?? { flush: 1, stat: 1 };
        assert.deepEqual(counts, expectedCounts);
        assert.equal(h.messages('warn').length, 0);
      } else {
        assert.equal(h.registry.has(`s-durable-${index}`), true);
        assert.ok(
          h.messages('warn').some((m) => m.includes('cannot be confirmed resumable')),
          'an unconfirmed session should log its durability skip',
        );
      }
    });
  }
});

test('dryRun neither flushes nor logs would-evict for an unmaterialized snapshot', async (t) => {
  const h = useHarness(t, { config: { ...FAST, dryRun: true } });
  let materialized = false;
  const { counts } = installObservablePersistence(h, (agent) => {
    if (!materialized) {
      return {
        header: { ...agent.session.header },
        revision: 'test-revision',
      };
    }
    return {
      header: { ...agent.session.header },
      revision: 'test-revision',
      formatStatus: 'current',
      location: { kind: 'jsonl', path: '/sessions/test.jsonl.zstd' },
      sizeBytes: 64,
    };
  });
  h.apply();
  const { agent, handle } = await h.spawn({ id: 's-dry-readonly' });
  const wouldEvict = () => h.messages('info').filter((m) => m.includes('would evict session s-dry-readonly'));

  await advance(10_000);
  assert.equal(counts.flush, 0);
  assert.ok(counts.stat >= 1);
  assert.equal(wouldEvict().length, 0);
  assert.equal(
    h.messages('warn').filter((m) => m.includes('cannot be confirmed resumable')).length,
    1,
  );

  await advance(1_000);
  assert.equal(counts.flush, 0);
  assert.equal(
    h.messages('warn').filter((m) => m.includes('cannot be confirmed resumable')).length,
    1,
  );

  materialized = true;
  attachJsonlWriter(h, agent);
  await advance(1_000);
  assert.equal(counts.flush, 0);
  assert.ok(counts.stat >= 2);
  assert.equal(wouldEvict().length, 1);
  assert.equal(handle.disposeCalls, 0);
  assert.equal(h.registry.has('s-dry-readonly'), true);

  await advance(1_000);
  assert.equal(wouldEvict().length, 1);
  assert.equal(counts.flush, 0);
});

test('an uncounted JSONL snapshot is accepted only with a confirmed live write handle', async (t) => {
  const jsonlSnapshot = (agent) => ({
    header: { ...agent.session.header },
    revision: 'test-revision',
    formatStatus: 'current',
    location: { kind: 'jsonl', path: '/sessions/test.jsonl.zstd' },
    sizeBytes: 64,
  });
  const scenarios = [
    { name: 'matching handle at seq 0', evict: true },
    { name: 'matching handle at nonzero seq', evict: true, seq: 5 },
    { name: 'missing live handle', omitData: true, reason: 'has no live persistence writer' },
    { name: 'missing backend writer map', omitTracker: true, reason: 'not bound to this session' },
    {
      name: 'backend routes events to a different handle',
      writerOverride: true,
      reason: 'not bound to this session',
    },
    { name: 'read-only handle', access: 'read', reason: 'not writable' },
    { name: 'closing handle', closing: Promise.resolve(), reason: 'is closing' },
    { name: 'wrong handle id', id: 'another-session', reason: 'identity does not match' },
    { name: 'wrong handle header id', header: { id: 'another-session' }, reason: 'identity does not match' },
    {
      name: 'handle belongs to a different backend',
      storage: { identity: Symbol('other-backend') },
      reason: 'backend does not match',
    },
    { name: 'unmaterialized handle', materialized: false, reason: 'has not materialized' },
    { name: 'missing writer state', state: {}, reason: 'has not materialized' },
    { name: 'writer cursor behind the live log', cursor: 2, seq: 3, reason: 'has not persisted every event' },
    { name: 'writer cursor ahead of the live log', cursor: 4, seq: 3, reason: 'has not persisted every event' },
    { name: 'writer cursor is not an integer', cursor: 3.5, seq: 3, reason: 'has not persisted every event' },
  ];

  for (const [index, scenario] of scenarios.entries()) {
    await t.test(scenario.name, async (t2) => {
      const h = useHarness(t2);
      let published = false;
      const snapshot = (agent) => {
        if (!published) return undefined;
        return jsonlSnapshot(agent);
      };
      const { counts } = installObservablePersistence(h, snapshot);
      h.apply();
      const { agent, handle } = await h.spawn({ id: `s-jsonl-${index}`, seq: scenario.seq ?? 0 });
      const options = { ...scenario };
      if (scenario.writerOverride) {
        attachJsonlWriter(h, agent);
        const persistence = h.services.get('sessionPersistence');
        persistence.tracker.writers.set(agent.session.id, { ...agent.session.data.handle });
      } else {
        delete options.seq;
        attachJsonlWriter(h, agent, options);
      }
      published = true;

      await advance(10_000);
      if (scenario.evict) {
        assert.equal(handle.disposeCalls, 1);
        assert.deepEqual(counts, { flush: 1, stat: 1 });
        assert.equal(h.messages('warn').length, 0);
      } else {
        assert.equal(handle.disposeCalls, 0);
        assert.equal(h.registry.has(`s-jsonl-${index}`), true);
        assert.ok(
          h.messages('warn').some((m) => m.includes('cannot be confirmed resumable') && m.includes(scenario.reason)),
          `expected a durability warning containing: ${scenario.reason}`,
        );
        await advance(1_000);
        assert.equal(handle.disposeCalls, 0);
        assert.equal(
          h.messages('warn').filter((m) => m.includes('cannot be confirmed resumable')).length,
          1,
          'the same candidate should warn only once about its uncounted JSONL snapshot',
        );
      }
    });
  }
});

test('a JSONL writer that starts closing during the activity waterfall blocks disposal', async (t) => {
  const h = useHarness(t);
  let published = false;
  const snapshot = (agent) => {
    if (!published) return undefined;
    return {
      header: { ...agent.session.header },
      revision: 'test-revision',
      formatStatus: 'current',
      location: { kind: 'jsonl', path: '/sessions/test.jsonl.zstd' },
      sizeBytes: 64,
    };
  };
  const { counts } = installObservablePersistence(h, snapshot);
  h.apply();
  const { agent, handle } = await h.spawn({ id: 's-jsonl-closing-late', seq: 3 });
  const writer = attachJsonlWriter(h, agent);
  published = true;

  const enteredWaterfall = deferred();
  const releaseWaterfall = deferred();
  h.setActivity(() => {
    enteredWaterfall.resolve();
    return releaseWaterfall.promise;
  });

  await advance(10_000);
  await enteredWaterfall.promise;
  writer.closing = Promise.resolve();
  releaseWaterfall.resolve([]);
  await settle();
  await settle();

  assert.equal(handle.disposeCalls, 0);
  assert.equal(h.registry.has('s-jsonl-closing-late'), true);
  assert.ok(
    h.messages('warn').some((m) => m.includes('cannot be confirmed resumable') && m.includes('is closing')),
  );
  assert.deepEqual(counts, { flush: 1, stat: 1 });

  writer.closing = undefined;
  h.setActivity(() => Promise.resolve([]));
  await advance(1_000);
  assert.equal(handle.disposeCalls, 1);
  assert.equal(h.registry.has('s-jsonl-closing-late'), false);
});
