# dsh-idle-evict

A small DeepSeek Harness (DSH) plugin that releases **idle top-level agents**
after a configurable period, so long-running Web hosts do not keep every
session's in-memory agent state until process restart. It calls DSH's own
`AgentHandle.dispose()`; session history remains in durable storage and DSH
resumes the session on the next interaction.

- Zero DSH core changes and no build step. The Host entry has one runtime
  dependency, `@deepseek-ai/schemastery`, for the official configuration schema.
- A built-in DSH settings page for editing and validating all options, with
  saved changes applied to the running plugin without restarting DSH.
- Default idle timeout: **30 minutes**.
- Dry-run mode, per-session exclusions, and conservative safety checks.
- Validated in unit tests and against an isolated real DSH instance
  (**0.4.0-alpha.1**, Node 24). Published on
  [npm](https://www.npmjs.com/package/dsh-idle-evict); source and issues are on
  [GitHub](https://github.com/gtdsj/dsh-idle-evict). Compatibility with other
  DSH versions is not yet verified.

See [Chinese README](README.zh.md) and [compatibility notes](docs/compatibility.md).

## Requirements

- DSH `0.4.0-alpha.1` with the `dsh-agent-loop` and persistence APIs described
  in [docs/compatibility.md](docs/compatibility.md).
- Node.js 24 (unit tests use `node --test`).
- A persisted session backend. Sessions without a usable persistence service
  are intentionally left untracked because they could not be resumed after
  disposal.

## Install

Add the package to the DSH profile that hosts the Web UI:

```sh
dsh plugin --profile <profile> add dsh-idle-evict
```

Alternatively, build the checkout and install the local tarball:

```sh
npm pack
dsh plugin --profile <profile> add ./dsh-idle-evict-0.1.0.tgz
```

The isolated validation installed a local tarball with the same contents using
`dsh plugin --profile web add <local.tgz> --offline --ignore-scripts` with
pnpm 11.28.5 / npm 11.21.3; the plugin manager automatically activated the
bundle patch and loaded the plugin with its defaults. See
[verification.md](docs/verification.md#installation-check).

Restart that DSH process after installation. The package declares a
`dsh.bundle.patch` (`cordis.patch.yml`) that inserts the plugin as
`idle-evict`; DSH's plugin manager applies it to the profile. The plugin is
enabled with safe defaults.

After the restart, open **Plugins -> dsh-idle-evict -> Settings -> Configure
dsh-idle-evict** in the DSH Web UI. The form edits the profile's
`cordis.patch.yml` through DSH's `configEditor` and validates values with the
plugin's exported `Config` schema. Saving a valid form does not restart the
Host process or reload this plugin.

> **Existing live sessions are not tracked.** The plugin can only retain
> handles for sessions started after it is active. Restart DSH once after
> installing so existing sessions are reopened through `AgentRegistry.start()`
> and become trackable. The startup log reports how many pre-existing agents
> were not tracked.

### Recommended rollout

1. Start with `dryRun: true` and a short timeout in an **isolated test
   profile/overlay**. Do not change a production profile first.
2. Confirm `would evict session ...` appears only after the session has
   finished working and stayed idle for the threshold.
3. Switch `dryRun: false` in the isolated test, verify eviction, readable
   history, and a successful resume on the next prompt.
4. Only then consider a longer dry-run observation in production. The
   24-hour production observation is a deployment step, not something this
   package performs or claims as completed.

To override the inserted bundle configuration, use the standard profile
`cordis.patch.yml` override by plugin id. For example, to observe only:

```yaml
- id: idle-evict
  config:
    dryRun: true
    idleTimeoutMs: 120000
    sweepIntervalMs: 10000
```

Exact profile patch syntax depends on your DSH version; merging the plugin
bundle's `cordis.patch.yml` is the reference.

## Configuration

| Option | Default | Description |
| --- | --- | --- |
| `enabled` | `true` | `false` pauses sweeps and evictions; live tracking stays installed so the settings page can re-enable it. |
| `idleTimeoutMs` | `1800000` (30 min) | Minimum idle time; finite number at least `1000` ms. |
| `sweepIntervalMs` | `60000` | Sweep period, `1000`–`3600000` ms. The timer is unref'd. |
| `excludeSessionIds` | `[]` | Session ids that must never be evicted. Non-empty strings only. |
| `dryRun` | `false` | Log candidates once per idle cycle without flushing or disposing. |
| `logEvictions` | `true` | Emit info logs for would-evict/evicted events. Warnings are still logged when false. |

All six fields are declared volatile in the exported `Config` schema, so DSH's
settings controller can save them while the plugin is running. A saved value is
validated by the Host, written to the profile patch, and pushed into the live
config references; the plugin immediately uses the new timeout, exclusion
list, dry-run/logging flags, and enabled state, and reschedules the sweep timer
when the interval changes. The form accepts newline- or comma-separated
exclusion ids, trims them, and removes duplicates. Invalid form input shows a
field error and disables Save. If profile YAML is edited by hand instead of
through the settings page or `configEditor`, reload or restart the DSH profile
as usual.

`enabled: false` stops new candidate work and prevents eviction, but the
listener and `start` wrapper remain installed so the form can re-enable the
plugin later. Sessions started while the plugin is installed keep being
tracked (idle clocks included) while it is disabled; after re-enabling,
existing tracked sessions may become immediately eligible. Enabling still does
not retroactively track sessions that were already live before the plugin was
installed.

Programmatic and legacy plain-object configurations still go through
`normalizeConfig`: invalid values fall back to their defaults with a warning,
and unknown keys are ignored. DSH's schema-backed path rejects invalid form
saves before they reach the plugin.

## How it decides

The plugin wraps `AgentRegistry.start()` on the unwrapped registry, keeps the
`AgentHandle`, and preserves the receiver and return value. It refreshes each
session's idle clock from `agent/status`, `session/event`, and
`agent/disposed`. A candidate is evicted only when all of the following hold:

- Both `agent.status` and `agent.phase.kind` say idle. DSH can report
  `status: 'idle'` during maintenance, which is **not** treated as dormant.
- Its inbox has no pending work (`inbox.hasPending === false` is a getter).
- No terminal is active or awaiting publication for this owner.
- No subagent (starting, waiting, running, stopping, or external) remains.
- No `running` or `stopping` background job belongs to this session.
- No active armed goal needs the agent for automatic continuation.
- The idle clock is at least `idleTimeoutMs` old and still current after
  asynchronous checks.
- The official `workspace/session-activity` waterfall returns an empty array
  and the registry still maps the id to the exact same agent object.
- The session is **confirmed resumable** through the normal persistence path:
  `sessions.flush(session)` returned `true` (real runs only), the same backend
  is still installed, the snapshot header id/cwd/createdAt/version/origin match,
  and the persisted log is confirmed to contain the captured live sequence.
  If a backend reports `eventCount`, it must equal that sequence. For JSONL
  snapshots without `eventCount`, the plugin additionally requires the open
  writable writer attached to the session to be the live materialized JSONL
  writer with its cursor exactly at the sequence; an unknown shape is skipped.
- `dryRun` only reads the snapshot; it never flushes or disposes. In dry-run,
  an unmaterialized or unconfirmed session is skipped with a warning.

After async work the plugin performs synchronous rechecks of lifecycle state,
registry identity, idle gates, goal state, persistence backend/sequence, and
(when needed) the JSONL writer. There is no `await` between those final checks
and calling `handle.dispose()`. Checks are bounded to four concurrent
candidate inspections so one hanging provider cannot block all other
candidates.

Failures, unknown shapes, throwing getters/services, and absent required
persistence are **fail closed**: the candidate stays live. Warnings are
deduplicated for repeated failures in the same idle cycle.

## Logs

Messages use the DSH host logger with the prefix `idle-evict:` and fall back
to `console` if the logger cannot be used.

- `tracking enabled ... pre-existing agent(s) not tracked`: installation
  summary. Restart DSH after installing to make existing sessions trackable.
- `would evict session <id> (idle Ns)`: dry-run candidate, once per idle cycle.
- `evicted session <id> (idle Ns)`: successful real disposal.
- `cannot be confirmed resumable (...); skip`: durability evidence is missing
  or did not match; the session is left alive.
- `...; skip` warnings for activity or goal checks: the guard is taking the
  conservative path. Investigate if they persist after the relevant work
  finishes.

`logEvictions: false` suppresses only the two info-level eviction messages.

## Lifecycle and important limits

- Unloading/reloading the plugin restores `start`, removes listeners, and
  clears tracked entries. It **never disposes live agents**. An in-flight
  disposal already started cannot be cancelled.
- Only agents started while the plugin is active and backed by a usable
  persistence service are tracked. Subagent sessions (`origin: 'subagent'`)
  and `excludeSessionIds` are skipped.
- There is a small upstream admission race: another host task can dispose a
  session between a prompt's registration check and its use. The final
  rechecks narrow this window substantially, but do not make it atomic across
  host services. A request can fail as not-found; retrying goes through
  normal auto-resume. Prefer conservative timeouts for important sessions.
- This plugin removes the plugin's tracked memory references; V8 may not
  return freed pages to the OS immediately. Observe `heapUsed`/RSS over time
  and GC behavior rather than expecting an instant RSS drop.
- No `skipIfOpen` feature in v1: an open client tab may briefly show stale
  live state; history remains on disk and the next operation can resume it.
- Internal DSH APIs are version-sensitive. If core capabilities are not
  recognized, installation warns and disables itself; unrecognized optional
  structures protect candidates. See [compatibility.md](docs/compatibility.md).

## Development

```sh
npm test        # Node 24 built-in test runner; no network or real DSH needed
npm pack --dry-run
```

The suite currently has **171 passing tests**. Source layout:

- `lib/index.js` — install/lifecycle, event tracking, gates, durability
  checks, bounded sweep, and disposal.
- `lib/config.js` — exported volatile `Config` schema, tolerant defaults and
  validation, and the live-reference snapshot reader.
- `lib/registry.js` — Cordis original unwrapping and `start` wrapper/restore.
- `client.js` — dependency-free DSH Web client module for the localized
  settings page; it uses the host module loader and the official row-config
  slot rather than a second build step.
- `test/` and `test-support/` — fake registry/handles, timers, persistence and
  writer fixtures, and unit tests.
- [docs/design.md](docs/design.md) — architecture and exact safety logic.
- [docs/compatibility.md](docs/compatibility.md) — verified versions, assumed
  internals, and upgrade checklist.
- [docs/verification.md](docs/verification.md) — validation evidence and
  what was not tested.

No credentials, production hostnames, or operator-local paths belong in this
repository. Issues and pull requests are welcome in the
[GitHub repository](https://github.com/gtdsj/dsh-idle-evict/issues).

## License

[MIT](LICENSE)
