# dsh-idle-evict design

Status: implemented v1 (0.1.0). This document describes the code in `lib/`
and the compatibility assumptions it relies on. It intentionally omits
deployment-specific hosts, credentials, and local paths.

The only DSH version used for source review and isolated integration at the
time of writing is **0.4.0-alpha.1**. See [compatibility.md](compatibility.md).

## 1. Problem

DeepSeek Harness (DSH) keeps a live agent for every top-level session that
has been opened or resumed. After a turn ends, its `ReactLoopAgent`, `Session`,
`SessionData`, projections, and cached history remain reachable from the
`AgentRegistry` until the process exits. Memory therefore grows with the
number of sessions the process has served, even when those sessions have not
been used for hours.

This is retained state rather than a reference leak. DSH already exposes the
complete release path: `AgentHandle.dispose()` tears down the agent loop,
scope, session subscription, registry entry, and persisted session writer.
Session history stays on disk and the session controller resumes it on the
next user action.

## 2. Goals and non-goals

Goals:

- Dispose an idle top-level agent after a configurable idle period
  (default: 30 minutes) using `AgentHandle.dispose()`.
- Preserve session history and transparent resume after eviction.
- Never dispose an agent that is working or still has pending automatic work.
- Work as a standalone plugin with no DSH core changes, no runtime
  dependencies, and safe degradation if an internal API changes.
- Offer dry-run observation, exclusions, and clear lifecycle behavior.

Non-goals for v1:

- Memory quotas, byte-size accounting, LRU, or a management UI.
- Evicting subagents (DSH's subagent service owns their lifetime).
- Editing, truncating, or deleting persisted session files.
- Replacing process supervisors or OS memory limits.
- Changing DSH core or requiring a new upstream API.

## 3. Approach

The session controller discards the `AgentHandle` returned by
`ctx.agents.create()`, `resume()`, and `createFromData()` and keeps only
`.agent`. The plugin intercepts the shared lower-level `AgentRegistry.start()`
method to see every handle without modifying core code.

```
Web/RPC -> session controller -> registry.create/resume -> AgentRegistry.start()
                                                   |
                    dsh-idle-evict wraps raw.start and keeps the returned handle
                                                   |
idle timer sweeps tracked entries -> conservative synchronous/asynchronous checks
                                                   |
                                      handle.dispose() or dry-run log
```

`ctx.agents` is normally a Cordis traceable proxy. Unwrapping uses
`Symbol.for('cordis.original')` (no Cordis import or dependency) and never
calls the wrapped `start` with a different receiver. A `start` rejection or
synchronous throw is propagated unchanged and never tracked.

## 4. Plugin surface and configuration

The package is ESM JavaScript for Node 24 with no build step and no runtime
dependencies. Its exports are `name = 'idle-evict'`, `inject = ['agents']`,
and `apply(ctx, config)`. `dsh.bundle.patch` inserts the plugin from
`cordis.patch.yml` with id `idle-evict`.

`lib/config.js` validates configuration once at load time. Missing or `null`
configuration uses defaults silently. Invalid values fall back to their
default and issue a warning. Unknown keys are ignored.

| Key | Type | Default | Validation / meaning |
| --- | --- | --- | --- |
| `enabled` | boolean | `true` | `false` installs no hooks, listeners, or timer |
| `idleTimeoutMs` | finite number | `1800000` | At least `1000` milliseconds; defaults to 30 minutes |
| `sweepIntervalMs` | finite number | `60000` | From `1000` through `3600000`; timer is unref'd |
| `excludeSessionIds` | string[] | `[]` | Non-empty strings only; duplicates removed; valid entries are kept if others are dropped |
| `dryRun` | boolean | `false` | Reads persistence state but never flushes or disposes |
| `logEvictions` | boolean | `true` | Controls info logs for would-evict and evicted events; warnings are still emitted |

Configuration is not hot-reloaded; restart or reload the plugin after editing
it. Log messages use the host logger when usable and fall back to `console`.
Every logging path is guarded; a throwing logger getter cannot prevent plugin
installation.

## 5. Lifecycle and state

`apply` calls `install` inside a boundary `try/catch`. A missing required
capability (`agents.get/list`, raw `start`, `ctx.on`, `ctx.waterfall`, or
`ctx.effect`) logs a warning and disables the plugin without hooking anything.
Unexpected errors from context getters or partial setup are contained and
cleaned up. `enabled: false` returns before any hook is installed.

Installation registers four listeners with `ctx.on` and keeps their disposers:
`agent/status`, `session/event`, `agent/disposed`, and `schedule/changed`.
It then wraps raw `start` and registers the timer. `start` is installed as an
own wrapper only after validation; `stop` restores an existing own `start` or
deletes the own wrapper when the original was inherited from the prototype.
It only restores if the raw property is still this plugin's wrapper, so it
never overwrites a foreign replacement.

`ctx.effect` owns the cleanup callback. `stop` is idempotent and:

1. sets `active = false` and clears the timer;
2. restores the wrapper if it is still installed;
3. invokes listener disposers best-effort;
4. clears tracked entries and queued check references.

**Stop does not dispose live agents or cancel a disposal already in progress.**
In-flight asynchronous checks notice `active = false` and return without
disposing, but the plugin cannot abort a host provider promise that never
settles. The bounded worker pool described below means at most four such calls
are occupied.

### Tracked entry

Each tracked top-level session has one entry with:

- the `agent` and its captured `handle`;
- `idleSince` (or `null`), `version`, `checking`, `disposing`;
- warning dedup flags for the idle cycle, goal failures, durability failures,
  and each named activity guard;
- `persistenceIdentity`, the exact identity of the persistence backend at
  tracking time;
- `requiresLiveWriterCheck`, remembering whether the last successful
  durability check used the uncounted JSONL path.

Tracking happens only for a handle returned by `start()` while the plugin is
active. Untracked cases are: no string id, no `dispose` function, session
header `origin === 'subagent'`, an excluded id, a missing or unusable session
store/persistence backend, and a start that resolves after plugin stop.

An existing entry with the same id is never replaced while its old agent is
still what `agents.get(id)` returns. If an old notification was missed and
the registry now confirms the new agent object, the old queued entry is
forgotten and the new entry is tracked. This prevents a stale or late
`agent/disposed` from dropping a live replacement.

Tracking requires `sessions.flush` and a persistence backend with `stat` and a
non-null identity. Without a persistence backend, a disposed agent could not
be resumed later; such sessions are left alone and warned about once.

### Events

- `agent/status` payload `{ agent, status }`: only for the exact tracked agent;
  `idle` starts/refreshes the idle clock, `running` clears it.
- `session/event` `(session, event)`: for a tracked session; if the agent's
  status is `idle`, the idle clock is refreshed; otherwise it is cleared. This
  includes background events, so evolving sessions are not treated as stale.
- `agent/disposed` payload `{ agent }`: forgets only when both id and agent
  object match the entry. Never calls dispose again.
- `schedule/changed`: increments a generation counter used to invalidate
  activity answers that raced with a schedule change. The plugin does not
  reset idle clocks from this global event.

Idle gating is stricter than the clock: it requires both
`agent.status === 'idle'` and `agent.phase?.kind === 'idle'` (section 6).

## 6. Eligibility and blocking gates

All gates are conservative: an error, unknown shape, or unexpected value
prevents eviction and leaves the tracked entry in place for a later retry.

### 6.1 Cheap synchronous guards

- The entry must still be active in this plugin, not disposing, and the exact
  agent object must still be registered. Registry lookup has three states:
  `current`, `stale` (lookup returned another value, so forget the entry), and
  `unknown` (lookup threw, so skip without forgetting).
- `agent.status === 'idle'` and `agent.phase.kind === 'idle'`. DSH reports
  `status: 'idle'` during maintenance/compaction, so status alone is not
  enough. A missing or unfamiliar phase is not dormant.
- `agent.inbox.hasPending === false` exactly (a getter, not a function).
- No active terminals. The plugin checks `terminals.hasOwnerActivity(agent)`
  when that optional service exists. It also checks
  `terminalController.list(agent.id)`, then conservatively inspects the
  controller's private owner record's `pending` and `agentPending` sets for
  allocations that have not yet been published. Terminal processes are killed
  when their owner is disposed, so none of these may be present.
- No running subagents: when the subagents service exists,
  `capacityOf(agent).running` must be a non-negative finite number and zero.
  This covers starting, waiting, stopping, and external children.
- No unfinished jobs: when the jobs service exists, `list(agent.id)` must
  return an array; any job whose `owner === agent.id` and whose `status` is
  `running` or `stopping` blocks. Only `completed`, `killed`, and `failed` are
  recognized as settled; an unknown status blocks.
- `idleSince` must be set and `Date.now() - idleSince >= idleTimeoutMs`.

For optional services, absence is allowed. If a service exists but cannot be
inspected, has the wrong shape, throws, or returns an invalid value, the
candidate is protected and a warning is emitted once per guard tag and idle
cycle.

### 6.2 Goal guard

DSH's goal-round driver may keep an active, armed goal's agent idle while it
waits for persistence or subtree work, then automatically continue the goal.
Eviction would cancel that work. The optional `ctx.get('goals').get(agent)`
projection is read conservatively:

- A readable goal protects only when `phase === 'active'` and
  `activation === 'armed'`.
- `paused`, `blocked`, `complete`, disarmed, or no goal does not block.
- Missing fields, unknown phases/activations, missing `get()`, a throw, or a
  thenable (this API must be synchronous) protect the candidate. Failures are
  warned once until a readable valid state is obtained.

The goal guard runs before durability work and again immediately after the
activity waterfall, because a goal may be created or armed while that query is
pending.

### 6.3 Durability: only evict when the session is confirmed resumable

Eviction still requires this session to come back through the normal resume
path. A persisted copy must be confirmed after the current log is captured.

1. Capture `session.seq` after passing initial guards. Reading it must not
   throw, and it must equal the value validated inside the durability check.
2. Require a valid session id, local header with the same id, non-negative
   safe-integer sequence, and usable `sessions.flush` plus a `stat`-capable
   persistence service with the same backend identity captured at tracking.
3. For a real run, `await sessions.flush(session)` must resolve exactly
   `true`. A rejection, `false`, or any other value skips. In `dryRun`, no
   flush is issued because flushing is a write; only the current snapshot is
   read. Dry-run may therefore keep reporting "cannot be confirmed resumable"
   for an unmaterialized empty session, which is intentional.
4. Re-read the persistence service, call `stat(sessionId)`, and re-check the
   backend identity. The live log length must still match the captured
   sequence.
5. Require snapshot header id to match; `cwd` to be a string equal
   to the local header's `cwd` (ordinary Web resume treats missing cwd as not
   found); and `createdAt`, `version`, and `origin` to match the local header.
6. If `eventCount` is present (for example SQLite), it must be a safe integer
   equal to the captured sequence. This also accepts a legitimate zero-event
   snapshot.
7. If `eventCount` is absent, only a current, materialized JSONL snapshot may
   proceed: `formatStatus === 'current'`, `location.kind === 'jsonl'`, and a
   finite `sizeBytes > 0`. In the validated DSH version JSONL snapshots omit
   `eventCount`, so the live writer itself is also checked:
   - `agent.session.data.handle` must exist and be the exact same object as
     `persistence.tracker.writers.get(session.id)`;
   - its id and header id must equal the session id, `access === 'write'`,
     and `closing === undefined`;
   - its `storage.identity` must equal the persistence backend identity;
   - `state.materialized === true` and `state.cursor === captured sequence`.

   The JSONL tracker and writer fields are internal to DSH 0.4.0-alpha.1. If
   any field is missing or unrecognized, the plugin skips with "cannot be
   confirmed resumable" instead of assuming the file is complete.

### 6.4 Activity waterfall and final rechecks

After durability succeeds, record `scheduleVersion` and await:

```js
ctx.waterfall('workspace/session-activity', { sessionId: agent.id }, () => Promise.resolve([]))
```

The answer must be an array, and it must be empty. A throw, non-array, or any
entry blocks. The official providers cover running turns, jobs, subagent
turns, schedules, and the workspace fallback; the additional synchronous
guards above compensate for cases those providers do not cover (maintenance,
terminal processes, external or pending subagents, goal idle gaps, and events
that race with a provider snapshot).

After the await, synchronously re-check:

- plugin active and same entry; session/status `version` unchanged;
- `scheduleVersion` unchanged (a global schedule change invalidates the
  answer even when the event did not reset this idle clock);
- exact live registry identity again;
- idle/phase, inbox, terminal, subagent, and job guards again;
- the goal guard again;
- persistence identity and the exact live sequence again;
- for uncounted JSONL entries, the same live writer handle again immediately
  before disposal. The writer may start closing while the waterfall awaits;
  this recheck performs no further I/O and does not flush again.

There is no `await` between these final checks and either logging a dry-run
result or setting `disposing` and calling `handle.dispose()`. This minimizes,
but cannot eliminate, races with new requests admitted by another async task
in the host (see limitations).

### 6.5 Dispose outcome and logging

On a real eviction, `handle.dispose()` is awaited once. Success forgets the
entry and logs `evicted session <id> (idle Ns)` when `logEvictions` is true.
A failure logs a warning, forgets the entry, and is not retried automatically.
A concurrent disposal by another actor can only cause at most one call from
this plugin; DSH's underlying Cordis disposal is idempotent.

In dry-run, `would evict session <id> (idle Ns)` is logged at most once per
idle cycle when `logEvictions` is true; `idleSince`/`warned` reset on activity
and new idle periods. Dry-run never calls dispose or flush and never modifies
the session file.

## 7. Sweep scheduling and bounded concurrency

The interval callback starts a sweep. The synchronous sweep loop only queues
eligible entries; it does not await candidate checks. A candidate is skipped
while `checking` or `disposing`. A set holds queued entries, and a pool allows
at most **four** candidates to be checked concurrently. Each slot always
releases in `finally` and attempts to start the next queued candidate. A
permanently pending provider or getter can occupy its own slot, but cannot
stop the other three from making progress. Queued entries forgotten by
disposal or replacement are removed from the queue immediately.

After `stop`, queued work never starts and in-flight candidates return at
their next check. Each candidate's completion and success/failure log is
isolated so one failure does not abort the sweep or other candidates. The
timer is `unref()`'d so it does not keep a process alive by itself.

## 8. Failure handling and limitations

- **Upstream admission race:** DSH checks that an agent is still registered
  around prompt admission, but another async task can dispose it between that
  check and use. Final synchronous gates and a 30-minute default greatly
  narrow the window; they cannot make cross-service admission atomic. The
  request may fail as not-found and a retry triggers normal resume. Do not run
  very short thresholds against important live sessions.
- **Persistence must be proven:** no persistence, a changed backend, failed
  flush, missing/late durable copy, incomplete JSONL writer knowledge, or
  local/durable header mismatch all skip. A session that cannot be evicted
  safely stays resident and, where appropriate, warns once per idle cycle.
- **Internal compatibility:** wrapping `start`, unwrapping Cordis traceable
  proxies, phase shape, persistence tracker/writer layout, and terminal owner
  fields are version-specific. Unsupported core capabilities disable the
  plugin; unfamiliar optional structures protect candidates. Rerun isolated
  validation after any DSH upgrade.
- **Pre-existing agents:** sessions already live when the plugin is enabled
  have no handle known to the plugin and are not tracked. Restart DSH once
  after installation so existing sessions are resumed through `start()` and
  become trackable; `idle-evict: tracking enabled... pre-existing agent(s) not
  tracked` reports the startup count.
- **Open clients:** no `skipIfOpen` check is implemented. History remains on
  disk, but an open tab can briefly hold stale live state until resume.
- **Memory:** disposal releases JS references; V8 may not immediately return
  heap pages to the OS. Observe `heapUsed` and RSS over time and allow for GC
  before interpreting memory numbers. This plugin is not an OS memory limit.
- **Subagents and other owners:** the plugin skips `origin === 'subagent'`.
  Other DSH plugins can hold the same top-level handle; subsequent disposal
  remains idempotent. `excludeSessionIds` or `enabled: false` is available.
- **Schedule:** non-waking schedule notifications can leave the inbox pending;
  the inbox gate correctly protects such a session. This is separate from
  scheduled work reported by the activity provider.
- **Reload/stop:** no live agents are disposed on unload, and in-flight
  external promises cannot be cancelled by this plugin.

## 9. Testing and acceptance

Unit tests run on Node's built-in runner (`npm test` = `node --test`) with no
real DSH dependency. The suite at this revision contains **153 passing tests**
across configuration, wrapper/receiver/restoration, lifecycle, events, idle
gates, goal behavior, persistence and JSONL writer validation, concurrency,
error containment, and same-id edge cases. Test helpers provide a fake
registry, handle, timers, activity waterfall, optional services, and a live
JSONL writer shape. No test requires network access or credentials.

The isolated real-DSH validation and its limits are documented in
[verification.md](verification.md). The production 24-hour dry-run and
production cutover from the original handoff are deployment activities and
were not performed automatically as part of implementing this package.
