# Changelog

All notable changes to this project are documented here. Versions listed here
are package versions prepared in the working tree; the project has not been
published to npm.

## [Unreleased]

## [0.1.0] - 2026-12-26

### Added

- DSH Host plugin `dsh-idle-evict` that unwraps the Cordis traceable registry,
  wraps `AgentRegistry.start()` without changing its receiver or contract,
  retains returned `AgentHandle`s, and disposes idle top-level agents through
  DSH's own lifecycle. Zero core changes, zero runtime dependencies, no build.
- Configuration validation for `enabled`, `idleTimeoutMs` (default 30 minutes),
  `sweepIntervalMs`, `excludeSessionIds`, `dryRun`, and `logEvictions`, with
  explicit defaults and a bundle patch for plugin-manager installation.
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
- Unit tests covering configuration, wrapper/restoration, events, gates,
  goals, persistence and JSONL writer states, hostile context objects,
  same-id reuse, concurrency with a permanently pending candidate, dry-run
  de-duplication, and disposal failures (153 tests on Node 24).
- English and Chinese READMEs, final design and compatibility documents,
  verification evidence, and a GitHub Actions CI workflow running the tests
  and `npm pack --dry-run`.
