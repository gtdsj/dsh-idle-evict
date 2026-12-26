/**
 * dsh-idle-evict: dispose idle top-level DSH agents via their own
 * AgentHandle.dispose() lifecycle, releasing their session state while
 * leaving persisted session history intact.
 */

import { normalizeConfig, readConfigSnapshot } from './config.js';
import { unwrapRegistry, wrapRegistryStart } from './registry.js';

export const name = 'idle-evict';
export const inject = ['agents'];
export { Config } from './config.js';

const PREFIX = 'idle-evict: ';
const MAX_CONCURRENT_CHECKS = 4;
const GOAL_PHASES = new Set(['active', 'paused', 'blocked', 'complete']);
const GOAL_ACTIVATIONS = new Set(['armed', 'disarmed']);

function safeLog(ctx, level, args) {
  let logger;
  try {
    logger = ctx?.logger;
  } catch {
    logger = undefined;
  }
  try {
    if (logger && typeof logger[level] === 'function') {
      logger[level](...args);
      return;
    }
  } catch {
    // Fall through to the console below.
  }
  try {
    if (typeof console !== 'undefined' && typeof console[level] === 'function') {
      console[level](...args);
    }
  } catch {
    // Logging is best-effort and must never affect session lifecycles.
  }
}

function createLogger(ctx) {
  return {
    info: (...args) => safeLog(ctx, 'info', args),
    warn: (...args) => safeLog(ctx, 'warn', args),
  };
}

/**
 * Apply the plugin.
 *
 * @param {import('cordis').Context} ctx DSH host plugin context.
 * @param {unknown} config Raw plugin config.
 */
export function apply(ctx, config) {
  let cleanup;
  try {
    install(ctx, config, (stop) => {
      cleanup = stop;
    });
  } catch (error) {
    // A hostile or incompatible host may throw from a context getter before
    // installation starts. Contain it at the plugin boundary and undo any
    // partial installation registered by install().
    safeLog(ctx, 'warn', [PREFIX + 'failed to install; plugin disabled', error]);
    try {
      cleanup?.();
    } catch {
      // Best-effort cleanup only.
    }
  }
}

function install(ctx, config, registerCleanup) {
  const logger = createLogger(ctx);
  const logInfo = (message) => logger.info(PREFIX + message);
  const logWarn = (message, error) => {
    if (error === undefined) logger.warn(PREFIX + message);
    else logger.warn(PREFIX + message, error);
  };

  // DSH supplies volatile references when the settings schema is active.
  // Keep reading them instead of freezing the first snapshot: configEditor
  // updates these references in place and emits loader/volatile-update,
  // without re-applying this plugin. A disabled plugin must still install so
  // the form can enable it again later.
  let configReadWarned = false;
  let normalized;
  try {
    normalized = normalizeConfig(readConfigSnapshot(config), (message) => logWarn(message));
  } catch (error) {
    configReadWarned = true;
    logWarn('failed to read plugin config; using defaults', error);
    normalized = normalizeConfig(undefined);
  }
  const refreshConfig = () => {
    try {
      normalized = normalizeConfig(readConfigSnapshot(config), () => {});
    } catch (error) {
      if (!configReadWarned) {
        configReadWarned = true;
        logWarn('failed to refresh plugin config; using the last valid values', error);
      }
    }
    return normalized;
  };

  const agents = ctx?.agents;
  let raw;
  try {
    raw = unwrapRegistry(agents);
  } catch {
    raw = undefined;
  }

  const missing = [];
  if (!agents || typeof agents.get !== 'function' || typeof agents.list !== 'function') {
    missing.push('ctx.agents.get/list');
  }
  if (!raw || typeof raw.start !== 'function') missing.push('ctx.agents.start');
  if (typeof ctx?.on !== 'function') missing.push('ctx.on');
  if (typeof ctx?.waterfall !== 'function') missing.push('ctx.waterfall');
  if (typeof ctx?.effect !== 'function') missing.push('ctx.effect');
  if (missing.length > 0) {
    logWarn(`unsupported DSH agent registry (missing ${missing.join(', ')}); plugin disabled`);
    return;
  }

  /**
   * Per-tracked-agent state. `goalWarned` suppresses repeated warnings when
   * the optional goal service cannot be read, while never disabling the
   * conservative skip itself. `version` increments on every status or session
   * event so an activity answer fetched across an await can be invalidated.
   *
   * @type {Map<string, { handle: any, agent: any, idleSince: number | null, disposing: boolean, checking: boolean, warned: boolean, goalWarned: boolean, durabilityWarned: boolean, requiresLiveWriterCheck: boolean, guardWarned: Set<string>, version: number, persistenceIdentity: symbol }>}
   */
  const entries = new Map();
  const listenerDisposers = [];
  const pendingChecks = new Set();
  let active = true;
  let stopped = false;
  let sweeping = false;
  let activeChecks = 0;
  let scheduleVersion = 0;
  let timer = null;
  let timerInterval = null;
  let wrapper = null;
  let trackPersistenceWarned = false;

  const now = () => Date.now();
  const isSubagent = (agent) => agent?.session?.header?.origin === 'subagent';
  // DSH 0.4 reports `idle` while an agent loop is in maintenance (for example
  // compaction or a worktree transfer). Both the status and loop phase must
  // report idle; an unfamiliar or missing phase is never treated as dormant.
  const isIdleNow = (agent) => {
    let status;
    let phase;
    try {
      status = agent?.status;
      phase = agent?.phase;
    } catch {
      return false;
    }
    return status === 'idle' && phase?.kind === 'idle';
  };
  const forget = (entry) => {
    // A queued candidate can be disposed or replaced before it gets a slot.
    // Drop its queued reference as well so it cannot retain a session object
    // for as long as every concurrency slot is occupied.
    pendingChecks.delete(entry);
    if (entries.get(entry.agent.id) === entry) entries.delete(entry.agent.id);
  };
  const markIdle = (entry) => {
    entry.idleSince = now();
    entry.warned = false;
    entry.version += 1;
  };
  const markActive = (entry) => {
    entry.idleSince = null;
    entry.warned = false;
    entry.version += 1;
  };

  const track = (handle) => {
    const agent = handle?.agent;
    const id = agent?.id;
    if (typeof id !== 'string' || id.length === 0) return;
    if (typeof handle.dispose !== 'function') return;
    if (isSubagent(agent)) return;
    const existing = entries.get(id);
    if (existing) {
      // A normal DSH teardown emits agent/disposed before reusing an id, but a
      // dropped or late notification must not make the new live instance
      // permanently untracked. Only replace when the registry confirms this
      // exact new object already owns the id; never drop an entry while the
      // old agent is still registered.
      if (existing.agent === agent) return;
      let registered;
      try {
        registered = agents.get(id);
      } catch {
        return;
      }
      if (registered !== agent) return;
      forget(existing);
    }

    // Without a persistence backend a disposed agent could never be resumed:
    // its Session data is memory-only, and installing a backend later does not
    // adopt that data. Do not track such a session at all. Also capture the
    // backend's stable identity so a later backend replacement is detected.
    let sessions;
    let persistence;
    try {
      if (typeof ctx?.get !== 'function') throw new Error('ctx.get is unavailable');
      sessions = ctx.get('sessions');
      persistence = ctx.get('sessionPersistence');
    } catch (error) {
      if (!trackPersistenceWarned) {
        trackPersistenceWarned = true;
        logWarn('session store unavailable; new sessions will not be tracked for eviction', error);
      }
      return;
    }
    if (
      typeof sessions?.flush !== 'function' ||
      typeof persistence?.stat !== 'function' ||
      persistence.identity === undefined ||
      persistence.identity === null
    ) {
      if (!trackPersistenceWarned) {
        trackPersistenceWarned = true;
        logWarn('session persistence is unavailable; new sessions will not be tracked for eviction');
      }
      return;
    }
    trackPersistenceWarned = false;
    entries.set(id, {
      handle,
      agent,
      idleSince: isIdleNow(agent) ? now() : null,
      disposing: false,
      checking: false,
      warned: false,
      goalWarned: false,
      durabilityWarned: false,
      requiresLiveWriterCheck: false,
      guardWarned: new Set(),
      version: 0,
      persistenceIdentity: persistence.identity,
    });
  };

  /**
   * The goal-round driver may keep an active, armed goal's agent idle while it
   * awaits session persistence and subtree work, then automatically continue
   * the goal. Such an agent is not dormant: evicting it would silently cancel
   * that continuation. Query the goal service lazily because it is optional.
   * Any uncertainty (a throwing service lookup or GoalError) is treated as
   * protected; the next sweep will retry after the state becomes readable.
   *
   * @param {any} agent
   * @param {{ goalWarned: boolean }} entry
   */
  const hasActiveGoal = (agent, entry) => {
    if (typeof ctx.get !== 'function') {
      entry.goalWarned = false;
      return false;
    }

    const warnOnce = (message, error) => {
      if (entry.goalWarned) return;
      entry.goalWarned = true;
      logWarn(message, error);
    };

    let goals;
    try {
      goals = ctx.get('goals');
    } catch (error) {
      warnOnce(`could not resolve goals service for ${agent.id}; skip`, error);
      return true;
    }
    if (goals === undefined || goals === null) {
      entry.goalWarned = false;
      return false;
    }
    if (typeof goals.get !== 'function') {
      warnOnce(`goals service has no get() for ${agent.id}; skip`);
      return true;
    }

    let goal;
    try {
      goal = goals.get(agent);
    } catch (error) {
      warnOnce(`goal check failed for ${agent.id}; skip`, error);
      return true;
    }
    if (goal === undefined || goal === null) {
      entry.goalWarned = false;
      return false;
    }
    if (typeof goal !== 'object') {
      warnOnce(`goal check returned an unsupported result for ${agent.id}; skip`);
      return true;
    }
    let thenable = false;
    try {
      thenable = typeof goal.then === 'function';
    } catch (error) {
      warnOnce(`goal check failed for ${agent.id}; skip`, error);
      return true;
    }
    if (thenable) {
      // The validated DSH goal service is synchronous. If a future service
      // returns a promise, observe its rejection (to avoid process noise) but
      // do not act on an unresolved answer.
      try {
        Promise.resolve(goal).catch(() => {});
      } catch {
        // Best-effort rejection containment only.
      }
      warnOnce(`goal check returned an asynchronous result for ${agent.id}; skip`);
      return true;
    }
    let phase;
    let activation;
    try {
      phase = goal.phase;
      activation = goal.activation;
    } catch (error) {
      warnOnce(`goal check failed for ${agent.id}; skip`, error);
      return true;
    }
    if (!GOAL_PHASES.has(phase) || !GOAL_ACTIVATIONS.has(activation)) {
      warnOnce(`goal check returned an unsupported state for ${agent.id}; skip`);
      return true;
    }
    entry.goalWarned = false;
    // This is the exact predicate used by dsh-goal-round-driver's drivable().
    return phase === 'active' && activation === 'armed';
  };

  const resumabilityFailure = (entry, sessionId, reason, error) => {
    if (!entry.durabilityWarned) {
      entry.durabilityWarned = true;
      logWarn(`session ${sessionId} cannot be confirmed resumable (${reason}); skip`, error);
    }
    return false;
  };

  /**
   * A JSONL snapshot's byte count does not prove that the live writer has
   * persisted every event in the Session log. On the validated DSH version a
   * live Session's data owns the write handle, and the JSONL backend's tracker
   * routes live events to that same handle. Require that open, writable,
   * materialized handle to be attached to the same backend and positioned
   * exactly at the live log length. Any unavailable or unfamiliar field is
   * treated as unconfirmed instead of guessing.
   *
   * @param {any} agent
   * @param {any} entry
   * @param {number} expectedSeq
   * @returns {{ reason: string, error?: unknown } | null}
   */
  const liveJsonlWriterFailure = (agent, entry, expectedSeq) => {
    try {
      const session = agent.session;
      const persistence = ctx.get('sessionPersistence');
      const handle = session?.data?.handle;
      const writer = persistence?.tracker?.writers?.get?.(session?.id);

      if (persistence?.identity !== entry.persistenceIdentity) {
        return { reason: 'session persistence backend changed' };
      }
      if (handle === undefined || handle === null) {
        return { reason: 'session has no live persistence writer' };
      }
      if (writer !== handle) {
        return { reason: 'live JSONL writer is not bound to this session' };
      }
      if (handle.id !== session?.id || handle.header?.id !== session?.id) {
        return { reason: 'live JSONL writer identity does not match' };
      }
      if (handle.access !== 'write') {
        return { reason: 'live JSONL writer is not writable' };
      }
      if (handle.closing !== undefined) {
        return { reason: 'live JSONL writer is closing' };
      }
      if (handle.storage?.identity !== entry.persistenceIdentity) {
        return { reason: 'live JSONL writer backend does not match' };
      }
      if (handle.state?.materialized !== true) {
        return { reason: 'live JSONL writer has not materialized' };
      }
      if (handle.state?.cursor !== expectedSeq) {
        return { reason: 'live JSONL writer has not persisted every event' };
      }
      return null;
    } catch (error) {
      return { reason: 'live JSONL writer could not be inspected', error };
    }
  };

  /**
   * Evicting an agent is only safe when its Session is durably recoverable
   * through the normal resume path. Flush first, then verify metadata from the
   * same persistence backend instance. A backend reload, failed flush, missing
   * snapshot, header mismatch, or lagging log all mean "skip".
   *
   * @param {any} agent
   * @param {any} entry
   * @param {number} expectedSeq Live log length captured before the first await.
   */
  const isResumable = async (agent, entry, expectedSeq) => {
    const session = agent.session;
    const sessionId = session?.id;
    const localHeader = session?.header;
    if (
      typeof sessionId !== 'string' ||
      sessionId.length === 0 ||
      typeof localHeader !== 'object' ||
      localHeader === null ||
      localHeader.id !== sessionId
    ) {
      return resumabilityFailure(entry, agent.id, 'missing session identity or header');
    }
    if (!Number.isSafeInteger(session.seq) || session.seq < 0) {
      return resumabilityFailure(entry, sessionId, 'live log has no usable sequence length');
    }
    if (session.seq !== expectedSeq) {
      return resumabilityFailure(entry, sessionId, 'live log changed before the durability check');
    }
    if (typeof ctx?.get !== 'function') {
      return resumabilityFailure(entry, sessionId, 'session services are unavailable');
    }

    let sessions;
    let persistence;
    try {
      sessions = ctx.get('sessions');
      persistence = ctx.get('sessionPersistence');
    } catch (error) {
      return resumabilityFailure(entry, sessionId, 'session service lookup failed', error);
    }
    if (typeof sessions?.flush !== 'function') {
      return resumabilityFailure(entry, sessionId, 'session store is unavailable');
    }
    if (
      typeof persistence?.stat !== 'function' ||
      persistence.identity === undefined ||
      persistence.identity === null
    ) {
      return resumabilityFailure(entry, sessionId, 'session persistence is unavailable');
    }
    if (persistence.identity !== entry.persistenceIdentity) {
      return resumabilityFailure(entry, sessionId, 'session persistence backend changed');
    }

    // dryRun is strictly observational: flushing may materialize an empty log
    // on disk, so it only reads the current snapshot. A real run flushes.
    if (!refreshConfig().dryRun) {
      let flushed;
      try {
        flushed = await sessions.flush(session);
      } catch (error) {
        return resumabilityFailure(entry, sessionId, 'session flush failed', error);
      }
      if (flushed !== true) {
        return resumabilityFailure(entry, sessionId, 'session flush did not persist');
      }
    }

    let snapshot;
    try {
      const currentPersistence = ctx.get('sessionPersistence');
      if (
        currentPersistence?.identity !== entry.persistenceIdentity ||
        typeof currentPersistence?.stat !== 'function'
      ) {
        return resumabilityFailure(entry, sessionId, 'session persistence backend changed');
      }
      snapshot = await currentPersistence.stat(sessionId);
      if (ctx.get('sessionPersistence')?.identity !== entry.persistenceIdentity) {
        return resumabilityFailure(entry, sessionId, 'session persistence backend changed');
      }
    } catch (error) {
      return resumabilityFailure(entry, sessionId, 'durable session metadata read failed', error);
    }

    if (agent.session?.seq !== expectedSeq) {
      return resumabilityFailure(entry, sessionId, 'live log changed during the durability check');
    }
    if (ctx.get('sessionPersistence')?.identity !== entry.persistenceIdentity) {
      return resumabilityFailure(entry, sessionId, 'session persistence backend changed');
    }

    const header = snapshot?.header;
    if (
      !header ||
      header.id !== sessionId ||
      localHeader.id !== sessionId
    ) {
      return resumabilityFailure(entry, sessionId, 'durable session identity does not match');
    }
    // DSH's ordinary Web resume path treats a missing cwd as not found.
    if (typeof header.cwd !== 'string' || header.cwd !== localHeader.cwd) {
      return resumabilityFailure(entry, sessionId, 'durable working directory is missing or differs');
    }
    if (header.createdAt !== localHeader.createdAt) {
      return resumabilityFailure(entry, sessionId, 'durable creation time differs');
    }
    if (header.version !== localHeader.version) {
      return resumabilityFailure(entry, sessionId, 'durable session format version differs');
    }
    if (header.origin !== localHeader.origin) {
      return resumabilityFailure(entry, sessionId, 'durable session origin differs');
    }
    if (snapshot.eventCount !== undefined) {
      if (!Number.isSafeInteger(snapshot.eventCount) || snapshot.eventCount !== expectedSeq) {
        return resumabilityFailure(entry, sessionId, 'durable event count does not match the live log');
      }
      entry.requiresLiveWriterCheck = false;
    } else {
      // A backend may omit the count. An unmaterialized JSONL snapshot or a
      // backend with neither a count nor materialized artifact cannot prove
      // the log is recoverable without reading it back, so skip it.
      const materializedJsonl =
        snapshot.formatStatus === 'current' &&
        snapshot.location?.kind === 'jsonl' &&
        typeof snapshot.sizeBytes === 'number' &&
        Number.isFinite(snapshot.sizeBytes) &&
        snapshot.sizeBytes > 0;
      if (!materializedJsonl) {
        return resumabilityFailure(entry, sessionId, 'durable copy is not confirmed materialized');
      }
      const writerFailure = liveJsonlWriterFailure(agent, entry, expectedSeq);
      if (writerFailure) {
        return resumabilityFailure(entry, sessionId, writerFailure.reason, writerFailure.error);
      }
      entry.requiresLiveWriterCheck = true;
    }

    entry.durabilityWarned = false;
    return true;
  };

  const guardFailure = (entry, agent, tag, message, error) => {
    if (!entry.guardWarned.has(tag)) {
      entry.guardWarned.add(tag);
      logWarn(`session ${agent.id} ${message}; skip`, error);
    }
    return true;
  };

  /**
   * The workspace activity waterfall does not cover terminal processes or
   * subagent trees. Terminals are killed when their owning agent is disposed,
   * so any published, reserved, or still-pending terminal protects the agent.
   * `terminalController.owners` has no public read API for not-yet-published
   * allocations in the validated DSH version; inspect its pending sets
   * conservatively and skip if that shape is unavailable.
   *
   * @param {any} agent
   * @param {any} entry
   */
  const hasTerminalActivity = (agent, entry) => {
    let terminals;
    let controller;
    try {
      terminals = ctx.get('terminals');
      controller = ctx.get('terminalController');
    } catch (error) {
      return guardFailure(entry, agent, 'terminalsLookup', 'terminal services could not be resolved', error);
    }
    entry.guardWarned.delete('terminalsLookup');

    if (terminals !== undefined && terminals !== null) {
      if (typeof terminals.hasOwnerActivity !== 'function') {
        return guardFailure(entry, agent, 'terminals', 'terminals service cannot be inspected');
      }
      let active;
      try {
        active = terminals.hasOwnerActivity(agent);
      } catch (error) {
        return guardFailure(entry, agent, 'terminals', 'terminal activity check failed', error);
      }
      if (active !== true && active !== false) {
        return guardFailure(entry, agent, 'terminals', 'terminals service returned an invalid activity result');
      }
      entry.guardWarned.delete('terminals');
      if (active) return true;
    } else {
      entry.guardWarned.delete('terminals');
    }

    if (controller !== undefined && controller !== null) {
      if (typeof controller.list !== 'function') {
        return guardFailure(entry, agent, 'terminalController', 'terminalController service cannot be inspected');
      }
      let listed;
      let owners;
      try {
        listed = controller.list(agent.id);
        owners = controller.owners;
      } catch (error) {
        return guardFailure(entry, agent, 'terminalController', 'terminalController inspection failed', error);
      }
      if (!Array.isArray(listed)) {
        return guardFailure(entry, agent, 'terminalController', 'terminalController returned an invalid list');
      }
      if (listed.length > 0) {
        entry.guardWarned.delete('terminalController');
        return true;
      }
      if (typeof owners?.get !== 'function') {
        return guardFailure(
          entry,
          agent,
          'terminalController',
          'terminalController pending allocations cannot be inspected',
        );
      }
      const owner = owners.get(agent.id);
      if (owner !== undefined && owner !== null) {
        const pending = owner.pending;
        const agentPending = owner.agentPending;
        if (typeof pending?.size !== 'number' || typeof agentPending?.size !== 'number') {
          return guardFailure(
            entry,
            agent,
            'terminalController',
            'terminalController pending allocations cannot be inspected',
          );
        }
        if (pending.size > 0 || agentPending.size > 0) {
          entry.guardWarned.delete('terminalController');
          return true;
        }
      }
      entry.guardWarned.delete('terminalController');
    } else {
      entry.guardWarned.delete('terminalController');
    }

    return false;
  };

  /**
   * `subagents.capacityOf(agent).running` includes starting, waiting,
   * stopping, and external children, and is not covered by the activity
   * waterfall. The root itself is not counted.
   *
   * @param {any} agent
   * @param {any} entry
   */
  const hasRunningSubagents = (agent, entry) => {
    let subagents;
    try {
      subagents = ctx.get('subagents');
    } catch (error) {
      return guardFailure(entry, agent, 'subagentsLookup', 'subagents service could not be resolved', error);
    }
    entry.guardWarned.delete('subagentsLookup');
    if (subagents === undefined || subagents === null) {
      entry.guardWarned.delete('subagents');
      return false;
    }
    if (typeof subagents.capacityOf !== 'function') {
      return guardFailure(entry, agent, 'subagents', 'subagents service cannot be inspected');
    }
    let capacity;
    try {
      capacity = subagents.capacityOf(agent);
    } catch (error) {
      return guardFailure(entry, agent, 'subagents', 'subagent capacity check failed', error);
    }
    const running = capacity?.running;
    if (typeof running !== 'number' || !Number.isFinite(running) || running < 0) {
      return guardFailure(entry, agent, 'subagents', 'subagents service returned an invalid capacity result');
    }
    entry.guardWarned.delete('subagents');
    return running > 0;
  };

  /**
   * Re-read the job registry synchronously after every await. The activity
   * waterfall's own job provider takes its snapshot before awaiting its
   * continuation, so a job started during that await could otherwise escape
   * an earlier empty answer. Only un-settled jobs owned by this Session count.
   *
   * @param {any} agent
   * @param {any} entry
   */
  const hasRunningJobs = (agent, entry) => {
    let jobs;
    try {
      jobs = ctx.get('jobs');
    } catch (error) {
      return guardFailure(entry, agent, 'jobsLookup', 'jobs service could not be resolved', error);
    }
    entry.guardWarned.delete('jobsLookup');
    if (jobs === undefined || jobs === null) {
      entry.guardWarned.delete('jobs');
      return false;
    }
    if (typeof jobs.list !== 'function') {
      return guardFailure(entry, agent, 'jobs', 'jobs service cannot be inspected');
    }
    let listed;
    try {
      listed = jobs.list(agent.id);
    } catch (error) {
      return guardFailure(entry, agent, 'jobs', 'jobs activity check failed', error);
    }
    if (!Array.isArray(listed)) {
      return guardFailure(entry, agent, 'jobs', 'jobs service returned an invalid list');
    }
    for (const job of listed) {
      if (!job || typeof job !== 'object' || typeof job.status !== 'string') {
        return guardFailure(entry, agent, 'jobs', 'jobs service returned an invalid job entry');
      }
      if (job.owner !== agent.id) continue;
      if (job.status === 'running' || job.status === 'stopping') {
        entry.guardWarned.delete('jobs');
        return true;
      }
      if (!['completed', 'killed', 'failed'].includes(job.status)) {
        return guardFailure(entry, agent, 'jobs', 'jobs service returned an unknown job status');
      }
    }
    entry.guardWarned.delete('jobs');
    return false;
  };

  const onStatus = (payload) => {
    if (!active) return;
    const agent = payload?.agent;
    const entry = entries.get(agent?.id);
    if (!entry || entry.agent !== agent) return;
    if (payload?.status === 'idle') markIdle(entry);
    else markActive(entry);
  };

  const onSessionEvent = (session) => {
    if (!active) return;
    const entry = entries.get(session?.id);
    if (!entry) return;
    let idle = false;
    try {
      idle = entry.agent.status === 'idle';
    } catch {
      idle = false;
    }
    if (idle) markIdle(entry);
    else markActive(entry);
  };

  const onScheduleChanged = () => {
    if (active) scheduleVersion += 1;
  };

  const onDisposed = (payload) => {
    const agent = payload?.agent;
    const entry = entries.get(agent?.id);
    if (entry && entry.agent === agent) forget(entry);
  };

  const checkCandidate = async (entry) => {
    const { agent, handle } = entry;
    const current = () => active && entries.get(agent.id) === entry && !entry.disposing;
    // 'stale' means the registry no longer maps this id to the tracked agent,
    // so the entry can be discarded. 'unknown' means the lookup itself failed;
    // skip this candidate for now without losing its tracking state.
    const registration = () => {
      try {
        return agents.get(agent.id) === agent ? 'current' : 'stale';
      } catch {
        return 'unknown';
      }
    };
    const checkRegistration = () => {
      const state = registration();
      if (state === 'stale') forget(entry);
      return state === 'current';
    };
    const samePersistence = () => {
      try {
        const persistence = ctx.get('sessionPersistence');
        return (
          persistence?.identity === entry.persistenceIdentity &&
          typeof persistence?.stat === 'function'
        );
      } catch {
        return false;
      }
    };
    const sameSequence = (expected) => {
      try {
        return agent.session?.seq === expected;
      } catch {
        return false;
      }
    };
    const idleAndExpired = () => {
      const currentConfig = refreshConfig();
      if (!currentConfig.enabled) return false;
      if (currentConfig.excludeSessionIds.includes(agent.id)) return false;
      if (!isIdleNow(agent)) return false;
      if (agent.inbox?.hasPending !== false) return false;
      if (hasTerminalActivity(agent, entry)) return false;
      if (hasRunningSubagents(agent, entry)) return false;
      if (hasRunningJobs(agent, entry)) return false;
      if (entry.idleSince == null) return false;
      return now() - entry.idleSince >= currentConfig.idleTimeoutMs;
    };

    if (!current()) return;
    // Check the cheap registry identity before any service guard: a stale
    // entry for a non-live agent must be discarded even if a guard would throw.
    if (!checkRegistration()) return;
    if (!idleAndExpired()) return;
    if (hasActiveGoal(agent, entry)) return;

    let persistedSequence;
    try {
      persistedSequence = agent.session?.seq;
    } catch (error) {
      logWarn(`could not read live log length for ${agent.id}; skip`, error);
      return;
    }
    const checkVersion = entry.version;
    if (!(await isResumable(agent, entry, persistedSequence))) return;

    if (!current()) return;
    if (entry.version !== checkVersion) return;
    if (!checkRegistration()) return;
    if (!idleAndExpired()) return;
    if (!samePersistence() || !sameSequence(persistedSequence)) return;

    const queriedScheduleVersion = scheduleVersion;
    let activity;
    try {
      activity = await ctx.waterfall(
        'workspace/session-activity',
        { sessionId: agent.id },
        () => Promise.resolve([]),
      );
    } catch (error) {
      logWarn(`activity check failed for ${agent.id}; skip`, error);
      return;
    }
    if (!current()) return;
    // Any status or session event since the query started invalidates its
    // answer, even if the refreshed idle clock expires while it was pending.
    if (entry.version !== checkVersion) return;
    // The schedule activity provider takes its snapshot before awaiting the
    // rest of the waterfall; a schedule change during that await must not be
    // judged by the stale empty answer.
    if (scheduleVersion !== queriedScheduleVersion) return;
    if (!Array.isArray(activity) || activity.length > 0) return;
    if (!checkRegistration()) return;
    if (!idleAndExpired()) return;
    // A goal may have been created/armed while the activity waterfall was
    // awaited. Re-read the goal service immediately before disposal.
    if (hasActiveGoal(agent, entry)) return;
    // Do not await again after the final activity query: these synchronous
    // checks leave no turn for new work to slip between validation and dispose.
    if (!samePersistence() || !sameSequence(persistedSequence)) return;
    // The JSONL writer was healthy before the waterfall, but it can start
    // closing while that asynchronous query is pending. Re-check the same
    // handle synchronously immediately before disposal without another I/O.
    if (entry.requiresLiveWriterCheck) {
      const writerFailure = liveJsonlWriterFailure(agent, entry, persistedSequence);
      if (writerFailure) {
        return resumabilityFailure(entry, agent.id, writerFailure.reason, writerFailure.error);
      }
    }

    const idleMs = now() - entry.idleSince;
    const finalConfig = refreshConfig();
    if (finalConfig.dryRun) {
      if (!entry.warned) {
        entry.warned = true;
        if (finalConfig.logEvictions) {
          logInfo(`would evict session ${agent.id} (idle ${Math.round(idleMs / 1000)}s)`);
        }
      }
      return;
    }

    entry.disposing = true;
    try {
      await handle.dispose();
      forget(entry);
      if (finalConfig.logEvictions) {
        logInfo(`evicted session ${agent.id} (idle ${Math.round(idleMs / 1000)}s)`);
      }
    } catch (error) {
      forget(entry);
      logWarn(`failed to evict session ${agent.id}`, error);
    } finally {
      entry.disposing = false;
    }
  };

  const startNextChecks = () => {
    if (!active) return;
    while (activeChecks < MAX_CONCURRENT_CHECKS && pendingChecks.size > 0) {
      const entry = pendingChecks.values().next().value;
      pendingChecks.delete(entry);
      let live = false;
      try {
        live = entries.get(entry.agent.id) === entry && !entry.disposing;
      } catch {
        live = false;
      }
      if (!live) {
        entry.checking = false;
        continue;
      }
      activeChecks += 1;
      // Each candidate runs independently. A slow or hanging provider or
      // getter occupies only its own slot; the remaining slots keep advancing
      // other candidates.
      void Promise.resolve()
        .then(() => checkCandidate(entry))
        .catch((error) => {
          let id = 'unknown';
          try {
            id = entry.agent?.id ?? id;
          } catch {
            // Keep the fallback id for diagnostics only.
          }
          logWarn(`idle check failed for ${id}; skip`, error);
        })
        .finally(() => {
          activeChecks -= 1;
          entry.checking = false;
          try {
            startNextChecks();
          } catch (error) {
            logWarn('could not schedule idle checks', error);
          }
        });
    }
  };

  const runCandidate = (entry) => {
    if (!active || entry.checking || entry.disposing) return;
    entry.checking = true;
    pendingChecks.add(entry);
    startNextChecks();
  };

  const sweep = async () => {
    if (!active || sweeping) return;
    if (!refreshConfig().enabled) return;
    sweeping = true;
    try {
      for (const entry of [...entries.values()]) {
        if (!active) break;
        if (entry.checking || entry.disposing) continue;
        runCandidate(entry);
      }
    } finally {
      sweeping = false;
    }
  };

  const startTimer = () => {
    if (!active) return;
    const interval = refreshConfig().sweepIntervalMs;
    if (timer != null && timerInterval === interval) return;
    if (timer != null) clearInterval(timer);
    timerInterval = interval;
    timer = setInterval(() => {
      sweep().catch((error) => logWarn('sweep failed', error));
    }, interval);
    timer?.unref?.();
  };

  const onConfigUpdate = () => {
    if (!active) return;
    refreshConfig();
    // A dry-run notice should be logged again when logging is re-enabled or
    // other settings change, but an unchanged config must not repeat it.
    for (const entry of entries.values()) entry.warned = false;
    try {
      startTimer();
    } catch (error) {
      logWarn('could not apply updated sweep interval', error);
    }
  };

  const stop = () => {
    if (stopped) return;
    stopped = true;
    active = false;
    if (timer != null) {
      clearInterval(timer);
      timer = null;
    }
    timerInterval = null;
    if (wrapper) wrapper.restore();
    for (const dispose of listenerDisposers.splice(0)) {
      try {
        if (typeof dispose === 'function') dispose();
      } catch {
        // Best-effort listener removal only.
      }
    }
    entries.clear();
    pendingChecks.clear();
  };

  registerCleanup(stop);
  try {
    listenerDisposers.push(ctx.on('agent/status', onStatus));
    listenerDisposers.push(ctx.on('session/event', onSessionEvent));
    listenerDisposers.push(ctx.on('agent/disposed', onDisposed));
    listenerDisposers.push(ctx.on('schedule/changed', onScheduleChanged));
    listenerDisposers.push(ctx.on('loader/volatile-update', onConfigUpdate));

    wrapper = wrapRegistryStart(raw, (handle) => {
      if (!active) return;
      try {
        track(handle);
      } catch (error) {
        logWarn('failed to track a started agent', error);
      }
    });

    ctx.effect(() => {
      startTimer();
      return () => stop();
    }, 'idle-evict: lifecycle');

    const startupConfig = refreshConfig();
    logInfo(
      `tracking enabled (idleTimeoutMs=${startupConfig.idleTimeoutMs}, sweepIntervalMs=${startupConfig.sweepIntervalMs}, dryRun=${startupConfig.dryRun}, tracked=${entries.size})`,
    );

    let preexisting = 0;
    const startupExcluded = new Set(startupConfig.excludeSessionIds);
    try {
      const live = ctx.agents.list();
      if (Array.isArray(live)) {
        for (const agent of live) {
          if (!agent || typeof agent.id !== 'string') continue;
          if (isSubagent(agent) || startupExcluded.has(agent.id)) continue;
          if (!entries.has(agent.id)) preexisting += 1;
        }
      }
    } catch (error) {
      logWarn('could not list pre-existing agents', error);
    }
    if (preexisting > 0) {
      logInfo(`${preexisting} pre-existing agent(s) are not tracked until restarted`);
    }
  } catch (error) {
    logWarn('failed to install; plugin disabled', error);
    try {
      stop();
    } catch {
      // Best-effort cleanup only.
    }
  }
}
