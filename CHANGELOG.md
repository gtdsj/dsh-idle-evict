# Changelog

All notable changes to this project are documented here. This is the first
public release.

## [0.1.0] - 2026-12-26

### Added

- DSH Host plugin `dsh-idle-evict` that unwraps the Cordis traceable registry,
  wraps `AgentRegistry.start()` without changing its receiver or contract,
  retains returned `AgentHandle`s, and disposes idle top-level agents through
  DSH's own lifecycle. Zero DSH core changes and no build step.
- Configurable `enabled`, `idleTimeoutMs` (default 30 minutes),
  `sweepIntervalMs`, `excludeSessionIds`, `dryRun`, and `logEvictions`, with a
  bundle patch for plugin-manager installation and a profile-level
  `cordis.patch.yml` escape hatch.
- A Host-exported `@deepseek-ai/schemastery` `Config` schema with all six
  fields marked volatile. Valid settings-page saves are persisted through
  DSH's `configEditor` and applied to the running plugin without restarting
  or re-applying it: timeouts and exclusions are read on each check, the sweep
  timer is rescheduled when its interval changes, and dry-run notices reset.
- A DSH Web plugin settings page (`client.js`) registered through the official
  `plugins.row.config` slot. It localizes labels, hints, and status messages
  in English and Chinese, edits all six options, validates numeric bounds and
  the exclusion list client-side, supports discarding a draft, and reports
  saving errors without bypassing DSH's settings RPC.
- Strict idle detection requiring both `status === 'idle'` and
  `phase.kind === 'idle'`, plus an event-driven idle clock that is invalidated
  by status and session events.
- Conservative activity protection: pending inbox, active or pending terminals,
  running subagents, running/stopping jobs, active armed goals, schedule-change
  generation invalidation, and the `workspace/session-activity` waterfall.
  Unreadable, malformed, or unknown optional structures protect the session.
- Durable-resumability verification through the same persistence backend:
  real-run flush, snapshot stat, header and live-sequence matching, exact
  `eventCount` when the backend supplies it, and live-materialized JSONL
  writer validation (identity, write access, backend binding, cursor) when
  JSONL snapshots omit the count. The checks fail closed, dry-run only reads,
  and the JSONL handle is checked again after the final asynchronous gate.
- Bounded candidate inspection with at most four concurrent checks, isolated
  per-candidate failure handling, queued-reference cleanup, and same-id
  tracking that tolerates missed or late disposal notifications without
  dropping a live replacement.
- Failure-safe installation and lifecycle: capability detection, containment
  of throwing context getters, partial-setup cleanup, exact prototype/own
  `start` restoration, safe logging fallback, timer `unref`, and no disposal
  of live agents when the plugin unloads.
- Unit coverage for configuration, schema defaults and bounds, volatile
  reference reads, live timeout/exclusion/timer updates, disable/re-enable,
  form rendering and validation, settings-save success/failure paths,
  wrapper restoration, events, goals, persistence and JSONL writer states,
  hostile context objects, same-id reuse, concurrency with a permanently
  pending candidate, dry-run de-duplication, and disposal failures.
- Isolated real-DSH Web UI evidence: the settings page was opened through the
  official plugin manager, invalid input blocked saving, a six-field edit was
  written to the profile patch and read back in a fresh page, and the Host PID
  stayed unchanged.
- English and Chinese READMEs, design and compatibility documents, verification
  evidence, and a GitHub Actions CI workflow running the tests and
  `npm pack --dry-run`.
