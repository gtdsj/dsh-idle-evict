import { apply } from '../lib/index.js';

export const ORIGINAL_SYMBOL = Symbol.for('cordis.original');

/**
 * Small fake DSH host used by the unit tests. It mimics the parts of the
 * Cordis traceable registry and plugin context that dsh-idle-evict touches.
 */
export function createHarness(options = {}) {
  const registry = new Map();
  const listeners = new Map();
  const logs = [];
  const starts = [];
  const startQueue = [];
  const waterfallCalls = [];
  const defaultSessions = {
    async flush() {
      return true;
    },
  };
  const defaultPersistence = {
    identity: Symbol('sessionPersistence'),
    async stat(id) {
      const agent = registry.get(id);
      const session = agent?.session;
      if (!session) return undefined;
      return {
        header: { ...session.header },
        revision: 'test-revision',
        eventCount: session.seq,
      };
    },
  };
  const services = new Map([
    ['sessions', defaultSessions],
    ['sessionPersistence', defaultPersistence],
    ...Object.entries(options.services ?? {}),
  ]);
  let sequence = 0;
  let activityImpl = options.activity ?? (() => []);
  let activityError = options.activityError ?? null;
  let effectCleanup = null;
  let effectCalls = 0;

  function makeAgent(opts = {}) {
    const header = {
      version: 1,
      id: opts.id,
      createdAt: opts.createdAt ?? 1_760_000_000_000,
      origin: opts.origin ?? 'user',
      cwd: Object.prototype.hasOwnProperty.call(opts, 'cwd') ? opts.cwd : '/workspace',
    };
    const pending = { value: Boolean(opts.hasPending) };
    const agent = {
      id: opts.id,
      status: opts.status ?? 'idle',
      phase: Object.prototype.hasOwnProperty.call(opts, 'phase') ? opts.phase : { kind: 'idle' },
      session: { id: opts.id, header, seq: opts.seq ?? 0 },
      inbox: {},
    };
    Object.defineProperty(agent.inbox, 'hasPending', {
      enumerable: true,
      configurable: true,
      get: () => pending.value,
    });
    return { agent, pending };
  }

  class FakeRegistry {
    constructor() {
      this.ctx = { owner: 'raw-registry' };
    }

    start() {
      const args = [...arguments];
      starts.push({ receiver: this, args });
      if (startQueue.length === 0) {
        throw new Error('FakeRegistry.start called without a queued result');
      }
      const next = startQueue.shift();
      if (next instanceof Error) throw next;
      if (typeof next === 'function') return next.apply(this, args);
      return next;
    }
  }

  const raw = new FakeRegistry();
  if (options.ownStart) raw.start = FakeRegistry.prototype.start;

  for (const initial of options.initialAgents ?? []) {
    const { agent } = makeAgent(initial);
    registry.set(agent.id, agent);
  }

  function createHandle(agent, opts = {}) {
    const handle = {
      agent,
      disposeCalls: 0,
      async dispose() {
        handle.disposeCalls += 1;
        if (opts.disposeImpl) return opts.disposeImpl(handle);
        if (registry.get(agent.id) === agent) registry.delete(agent.id);
        emit('agent/disposed', { agent });
      },
    };
    return handle;
  }

  function emit(event, ...args) {
    for (const listener of [...(listeners.get(event) ?? [])]) listener(...args);
  }

  function registerAgent(agent) {
    registry.set(agent.id, agent);
    return agent;
  }

  function queueStart(result) {
    startQueue.push(result);
  }

  async function spawn(opts = {}) {
    const id = opts.id ?? `session-${++sequence}`;
    const { agent, pending } = makeAgent({ ...opts, id });
    registerAgent(agent);
    const handle = createHandle(agent, opts);
    queueStart(handle);
    const returned = await proxy.start({ target: { fake: true } }, { kind: 'create', sessionId: id });
    return {
      id,
      agent,
      handle,
      pending,
      returned,
    };
  }

  const proxy = new Proxy(raw, {
    get(target, prop, receiver) {
      if (prop === ORIGINAL_SYMBOL) return target;
      if (prop === 'get') return (id) => registry.get(id);
      if (prop === 'list') return () => [...registry.values()];
      return Reflect.get(target, prop, receiver);
    },
  });

  const ctx = {
    agents: proxy,
    get(name) {
      if (options.getError) throw options.getError;
      return services.get(name);
    },
    logger: {
      info: (...args) => logs.push({ level: 'info', args }),
      warn: (...args) => logs.push({ level: 'warn', args }),
    },
    on(event, listener) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(listener);
      return () => listeners.get(event)?.delete(listener);
    },
    waterfall(name, input, next) {
      waterfallCalls.push({ name, input });
      if (activityError) throw activityError;
      return activityImpl(input, next);
    },
    effect(callback) {
      effectCalls += 1;
      effectCleanup = callback();
      return () => effectCleanup?.();
    },
  };

  const baseConfig = options.config ?? {};

  return {
    ctx,
    raw,
    registry,
    starts,
    logs,
    listeners,
    waterfallCalls,
    get effectCalls() {
      return effectCalls;
    },
    get effectCleanup() {
      return effectCleanup;
    },
    makeAgent,
    createHandle,
    registerAgent,
    queueStart,
    emit,
    spawn,
    start(...args) {
      return proxy.start(...args);
    },
    apply(config = {}) {
      apply(ctx, { ...baseConfig, ...config });
      return ctx;
    },
    cleanup() {
      if (typeof effectCleanup === 'function') effectCleanup();
    },
    setActivity(impl) {
      activityImpl = impl;
      activityError = null;
    },
    setActivityError(error) {
      activityError = error;
    },
    setService(name, service) {
      if (service === undefined) services.delete(name);
      else services.set(name, service);
    },
    services,
    messages(level) {
      return logs
        .filter((entry) => !level || entry.level === level)
        .map((entry) => String(entry.args[0]));
    },
    startCalls() {
      return starts;
    },
  };
}

export async function settle() {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
}

export function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
