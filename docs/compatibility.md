# Compatibility

## Verified matrix

| Component | Version / environment | What was verified |
| --- | --- | --- |
| DSH | `0.4.0-alpha.1` | Source/API review and isolated real-host integration |
| Node.js | `24.24.0` on Linux | Real-host integration |
| Node.js | `24.9.0` on Windows | Unit suite (`node --test`), 171 tests |
| Session backend | JSONL, uncounted snapshots | Real-host eviction, resume, dry-run, and live-writer checks |
| Session backend | Counted snapshots (`eventCount`) | Unit fixtures only; no separate real SQLite integration |
| DSH plugin manager | `dsh plugin --profile web add <local.tgz> --offline --ignore-scripts` in isolation | Bundle auto-insertion, default load, and a 1000/1000 ms two-eviction run; no manual patch |
| DSH settings page | DSH `0.4.0-alpha.1`, official plugin manager and settings services in an isolated Web profile | Form opened in a real browser, invalid input blocked, six fields saved to the profile patch and read back, Host PID unchanged |

Other DSH versions, other persistence backends, and other Node major versions
are **untested**. `package.json` declares `engines.node: ">=24"` and
`engines.dsh: "0.4.0-alpha.1"`. The exact DSH version is intentional: a caret
range would imply compatibility with future APIs that have not been verified.
Widen it only after running the upgrade checklist below.

## Internal contracts used

The plugin is intentionally small but relies on these host contracts:

1. **Registry proxy:** `ctx.agents` exposes `get(id)` and `list()`. The
   original registry is reachable through `Symbol.for('cordis.original')`.
   `start` is an ordinary method invoked as `start({ target }, request)` and
   resolves to an `AgentHandle` with `.agent` and `.dispose()`.
2. **Cordis lifecycle:** `ctx.effect(callback)` calls the callback at install
   time and its returned function at unload. `ctx.on(event, listener)` returns
   a disposer. `ctx.get(serviceName)` locates optional/core services.
   `ctx.waterfall('workspace/session-activity', { sessionId }, next)` returns
   an array or a promise of one.
3. **Agent shape:** the exact object returned by `agents.get(id)` is the live
   agent. `status` is `'idle' | 'running'`; during maintenance `status` can be
   `'idle'` while `phase.kind !== 'idle'`, so `phase.kind === 'idle'` is
   required as well. `inbox.hasPending` is a boolean getter.
   `agent.session` exposes `id`, `header`, `seq`, `data.handle` (live writes),
   and `data`/writer ownership is tied to the same backend.
4. **Events:** `agent/status` delivers one `{ agent, status }` payload;
   `agent/disposed` delivers `{ agent }`; `session/event` is called as
   `(session, event)`; `schedule/changed` is a global change signal with no
   payload needed by this plugin.
5. **Session lifecycle:** `ctx.get('sessions').flush(session)` resolves to
   `true` when a real flush was attempted and persisted. Session header fields
   used for matching are `id`, `cwd`, `createdAt`, `version`, and `origin`.
6. **Persistence:** `ctx.get('sessionPersistence')` has a stable `identity`
   (same value across Cordis proxy access, different after backend
   replacement), an async `stat(id)`, and ordinary persisted snapshots.
   Counted snapshots provide `eventCount`. JSONL `stat` may omit the count and
   instead expose `formatStatus`, `location.kind === 'jsonl'`, `sizeBytes`,
   plus the live write handle in the shape below.
7. **JSONL live writer (uncounted branch only):** the handle at
   `session.data.handle` is identical (`===`) to
   `persistence.tracker.writers.get(session.id)`. It has `id`, `header.id`,
   `access: 'write'`, `closing === undefined`, `storage.identity` equal to the
   persistence backend's identity, `state.materialized === true`, and
   `state.cursor` equal to the captured live `session.seq`. After a successful
   real flush, normal official DSH JSONL sessions satisfy these conditions.
8. **Goal projection:** optional `ctx.get('goals').get(agent)` is synchronous
   and returns `undefined` or a view with known
   `phase` (`active | paused | blocked | complete`) and
   `activation` (`armed | disarmed`). A missing or unrecognized value protects
   the candidate instead of guessing.
9. **Additional activity guards:** optional `terminals.hasOwnerActivity(agent)`,
   `terminalController.list(sessionId)` and its private `owners` map entries
   with `pending` / `agentPending` sets, `subagents.capacityOf(agent).running`,
   and `jobs.list(sessionId)` (owner/status fields) are used when those
   services exist. Malformed or uninspectable present services protect the
   session. The terminal/controller owner shape is version-specific.
10. **Settings schema and live config:** the Host entry exports a
    `@deepseek-ai/schemastery` `Config` object whose six fields are
    `.volatile()`. With a schema-backed profile, `apply()` receives live
    references with `.get()` rather than a plain object. Saving a volatile
    field updates those references and emits `loader/volatile-update` on the
    owning context without re-applying the plugin. `readConfigSnapshot()`
    converts either form to a plain snapshot; plain/old configs still use the
    tolerant `normalizeConfig()` fallback. The runtime dependency is
    `@deepseek-ai/schemastery` `~3.20.2-alpha.3` (resolved to
    `3.20.2-alpha.3` here); all other Host APIs are read from `ctx`.
11. **Settings save path:** the browser module only uses the official
    `form.state` and `form.mutate(ops, expectedRevision)` supplied by the
    plugin-manager row page. DSH validates against the Host `Config` schema,
    writes the profile patch through `configEditor`, updates volatile
    references, and emits `settings/document-updated`. The client sends
    atomic path operations (`set`/`unset`) and never opens its own RPC or
    writes profile files. Saving ordinary volatile fields in this version
    does not reload the plugin; a valid save takes effect live.
12. **Browser module and slot:** `package.json.exports["./client"]` points at
    a plain `window.__ModuleLoader__.load({ id, factory(require) { ... } })`
    module; `dsh.client` declares `platform: 'web'`, `immediately: true`, and
    injection of `@deepseek-ai/dsh-client-ui-plugin-manager`. The factory
    resolves React and `h` from the host module table, uses
    `ctx.slots.inject('plugins.row.config', ...)` with key
    `dsh-idle-evict#idle-evict` and the locale namespace `idleEvict`, and registers
    a stylesheet through loader metadata. The slot's `{ view, form }` props,
    `form.mutate` return/conflict behavior, and loader conventions are the
    DSH 0.4.0-alpha.1 browser contracts, not a public cross-version API.

The services above are accessed through `ctx.get` or host context; there are
no imports of Cordis for Host services. The Host entry imports only the
published schemastery schema builder; the browser module imports nothing at
build time and receives React from DSH's module loader.

## Failure behavior by contract

| Condition | Behavior |
| --- | --- |
| Missing `agents.get/list`, raw `start`, `ctx.on`, `ctx.waterfall`, or `ctx.effect` | Warn `unsupported DSH agent registry ...`; install nothing; do not throw |
| Getter or partial-install exception | Catch at the plugin boundary, warn, restore any partial wrapper/listeners; host startup is not blocked |
| No `sessionPersistence` or `sessions.flush` at track time | Session is not tracked; warn once for the cause |
| Persistence missing/changed/failing at eviction | Skip; warn `cannot be confirmed resumable (...)`, deduplicated per idle cycle |
| `eventCount` unsupported and snapshot not a materialized JSONL artifact | Skip with durability warning |
| JSONL writer fields missing or unrecognized | Skip with the specific reason in the warning; never guess |
| Goal lookup throws, returns unknown fields, or is thenable | Protect and warn once until a readable valid projection is available |
| Optional guard service absent | Ignore that guard (unless a core service is absent) |
| Present guard service lacks expected method/shape or throws | Protect and warn once per guard tag per idle cycle |
| `workspace/session-activity` throws/returns non-array/non-empty | Skip; only a separately logged failure on throw |
| Registry lookup throws | Skip without discarding tracking; retry later |
| Registry lookup returns a different object/null | Forget stale entry; never call its handle |
| Disposal throws | Log warning once, forget entry; do not retry automatically |
| `enabled: false` saved live | Sweeps and new/continuing checks stop evicting; listeners, wrapper, tracking, and timer remain so the form can re-enable it without a restart |
| Plugin stopped/unloaded | Hooks/listeners/timer removed; unloading never disposes live agents |
| Invalid settings-page input | Field error shown; Save disabled. DSH schema/configEditor also rejects invalid saves; valid volatile updates apply live |
| Settings form missing, no longer writable, rejected, or conflicting | Client shows localized loading/unavailable/error message; eviction in the Host entry is unaffected. A rejected/conflicting save does not silently claim success |

"Skip" always means keep the agent alive; it is not a claim that a session is
lost. A permanent inability to verify persistence simply suppresses eviction
for that session.

## Upgrade checklist

Run this after any DSH upgrade or before widening the declared DSH range:

1. Record `node --version`, `dsh --version`, and the persistence backend in
   use. Do not paste credentials or production hostnames into this repository.
2. Run `npm test` with Node 24. Inspect the DSH source/type declarations for
   `AgentRegistry.start`, Cordis `original`, `agent.phase`, session header,
   `sessions.flush`, persistence `stat`, and JSONL writer/tracker layout.
3. Create an **isolated** profile/overlay with `dryRun: true`, short timeout,
   and short sweep interval. Never switch a production profile directly.
4. Create a top-level test session, finish a turn, and confirm `would evict`
   appears only after the threshold and with no guard/durability warning.
   Check that `stat` succeeded and, for uncounted JSONL, inspect materialized
   writer fields as listed above.
5. Switch `dryRun: false` in isolation. Confirm exactly one `evicted session`,
   the registry no longer has the agent, persisted history remains readable,
   and a new prompt resumes the session. Verify a control turn, running turn,
   terminal, background job, subagent, schedule, and active goal are not
   evicted; inspect any "skip" warnings for real incompatibility.
6. Confirm plugin reload/stop restores `start` and leaves existing sessions
   alive. Check local package installation through the DSH plugin manager in an
   isolated profile.
7. Open the plugin row in the Web UI, check the settings slot renders all six
   fields and localizes labels/errors, then save invalid and valid values.
   Confirm the valid save persists in the isolated profile patch, survives a
   fresh page read, and leaves the Host PID unchanged. Check the
   `loader/volatile-update` listener, `Config` schema metadata, and row slot
   contract in the DSH distribution before changing versions.
8. Only then update this file, the README status, package `engines.dsh`, and
   the changelog. Keep `enabled: false` as the immediate fallback if a host
   upgrade changes internals.

A failed compatibility check should degrade to skipped eviction and a
warning; if an unexpected exception escapes, it is caught at `apply` and the
plugin disables itself. File an issue with the DSH/Node versions and warning
text (redact credentials and private paths).
