# Verification

This file records what was actually executed for the `dsh-idle-evict` 0.1.0
release, including its settings-page feature, and what remains a deployment
activity. It contains no credentials, server addresses, or operator-local
paths.

## Revision verified

- Published 0.1.0 release (with the settings page): `lib/index.js` SHA-256
  `eed9a1e39c6903d67d21bf66eeb8e19d31b46ab2ea1c3481ac7253c83939efb0`,
  `lib/config.js` SHA-256
  `1eaf9a6fa2de185c76fb1ce9cb388b708184b6d70bad0a41058b24ec3631f0b9`,
  and `client.js` SHA-256
  `f055e4b85dba3e6c2e4899b661bfd3cdc4a9b55e91119a366b37f337ba52a800`.
  The working-tree UI validation tarball was 28608 bytes, SHA-256
  `1e1eec56738d3c3937444830c4e4fa0b78ee5946a75b2fe97c22037d84f48477`;
  its installed `lib/index.js` and `client.js` matched the hashes above.
  An earlier release tarball built after the README/CHANGELOG edits was 30589
  bytes, SHA-256
  `96a2594f4e709928a162ab3f2dccf220a44bbd91dd58f8985e2c49ab3dda45b0`.
  The published tarball, with final repository metadata and install
  instructions, is 30569 bytes, SHA-256
  `d680406e931c775581c3f118c316539ff3bf6f7a1939b9a0288b6534cbb47330`,
  with 10 files: `lib/index.js`, `lib/config.js`, `lib/registry.js`,
  `client.js`, `cordis.patch.yml`, `package.json`, two READMEs, `LICENSE`,
  and `CHANGELOG.md`. It contains no tests, docs, lockfile, or local tooling.
- Original 0.1.0 revision: `lib/index.js` SHA-256
  `f328f345b4b64bb37d3856a9a60cd3eabf5089b9de167d9f5f6a127a5ac0014b`
  and its 9-file tarball SHA-256
  `ea86f9b9770b1ab3bbc08517c44912e1648bb1003ae800bb68db3a9051ed17d1`.
  The isolated eviction/resume runs described below used that revision
  before the settings feature was added.
- Package contents are limited by `package.json.files`. `npm pack --dry-run`
  and the final `npm pack --json` listed exactly the 10 files above.

## Unit tests

Executed with the bundled Node 24 toolchain on Windows (Node 24.9.0):

```text
node --test
tests 171
suites 0
pass 171
fail 0
cancelled 0
skipped 0
todo 0
```

Coverage areas include configuration schema defaults/bounds, tolerant fallback
behavior, reads from live volatile references, live timeout and exclusion
changes, timer rescheduling, disable/re-enable behavior, settings-form
rendering/localization, client validation, save success/error/conflict paths;
wrapper receiver/arguments/result/rejection propagation; prototype and
own-property restoration; lifecycle idempotence; status/session-event clock
behavior; strict `phase.kind`; inbox, terminals, subagents, jobs, goals,
schedule, and activity-waterfall guards; persistence absence, failed flush,
missing/stale snapshots, backend replacement, header/cwd/sequence matching,
counted snapshots, JSONL live-writer requirements, dry-run non-writing
behavior, hostile getters and partial setup, same-id reuse and missed/late
disposal notices, four-slot concurrency with a permanently pending candidate,
and failed disposal. No network, credentials, or real DSH is required.

## Isolated real-DSH integration

Environment: Linux, Node 24.24.0, DSH **0.4.0-alpha.1**. All runs used
separate temporary profile/configuration overlays and isolated home/data
directories with an ephemeral local Web port. A production profile was not
edited or restarted. Timeouts were shortened for testing; the plugin's
defaults remain 30 minutes / 60 seconds.

### Real eviction and automatic resume (final revision)

- 36 real HTTP RPC calls returned 200 across the run.
- A created test session finished its turn, was observed idle, and was evicted
  by the plugin about **1037 ms** later under the shortened test timing; after
  automatic resume and the second turn, the second eviction occurred about
  **1826 ms** after idle.
- The plugin logged 2 real evictions for the two tested top-level sessions and
  both were absent from the live registry (`agents.get(id) === undefined`);
  the real-host event totals were `created 2`, `disposed 2`, `evicted 2`,
  `absent 2`.
- Web-visible cursor moved 17 → offline 17 → resumed 27, then offline 27 again;
  retained history sequence numbers `[8, 15, 23, 25]` were still present.
- After eviction, a new prompt resumed each session automatically. Both
  top-level sessions completed a second run and were evicted again. The test
  process exited 0 and released its port.
- The persisted artifacts were real JSONL snapshots without `eventCount`
  (`formatStatus: current`, `location.kind: jsonl`), 15053 and 24859 bytes in
  this run. Four real flush/stat observations confirmed the live writer
  conditions used by the plugin: handle present, same object registered in the
  backend tracker, handle/header id matched the session, writable access,
  `closing === undefined`, same backend identity, materialized state, and
  cursor equal to the live sequence. Internal writer cursors 18 and 28 matched
  the live `seq`; the Web-visible cursor (17/27) is the last event position,
  not the log length.
- There were no plugin error/warning messages in the successful run.

### Dry-run (final revision)

- 7 real HTTP RPC calls returned 200.
- The plugin performed 3 `stat` calls and **0 flushes**, emitted exactly one
  `would evict session <id>` for the idle session, and called no real
  `handle.dispose()`.
- The materialized session file was 15058 bytes before and after; content and
  modification time were unchanged and a registry/history query still found
  the session. The run exited 0 without warnings.

### Protection counterexamples (final revision)

The script ran one ordinary control plus seven protected conditions with the
plugin in real mode (81 HTTP RPC calls returned 200):

1. control idle session;
2. long-running turn;
3. background job owned by the session;
4. live terminal;
5. active schedule;
6. active armed goal;
7. maintenance phase while DSH's coarse status is idle;
8. real locally spawned child subagent session.

All **8/8** behaved as intended: each protected condition kept the top-level
agent live while active, then allowed normal eviction after the activity was
released. Status checks of the protected window occurred at 2371–2382 ms.
The schedule case required `session/resumeQueue` to consume one or two
non-waking notifications before the inbox became empty; while those
notifications were pending the inbox gate correctly protected the session.
The goal case delayed one already-flushed continuation to create a real idle
gap; the active armed goal kept the session alive while the driver completed
two further rounds, reaching its blocked cap, after which normal eviction
occurred. Across the three instances involved, there were no Error/warnings,
all processes exited 0, ports were released, 8 top-level evictions and 9
`disposed` events (including the subagent) were observed.

### Installation check

An offline local-tarball installation was verified in an isolated profile:

- Built the tarball from the workspace, then ran
  `dsh plugin --profile web add <dsh-idle-evict-0.1.0.tgz> --offline --ignore-scripts`
  with isolated DSH home/profile directories (pnpm 11.28.5, npm 11.21.3).
- The plugin manager added `dsh-idle-evict` to `dsh.profile.bundles` alongside
  the base and Web app bundles. No manual profile patch entry was needed: the
  package's `dsh.bundle.patch` (`./cordis.patch.yml`) inserted exactly one
  `idle-evict` entry in the effective configuration; the installed entry
  matched the final working-tree file hash.
- The unmodified package started once with the single expected log
  `tracking enabled (idleTimeoutMs=1800000, sweepIntervalMs=60000, dryRun=false, tracked=0)`
  and no warning/error.
- A follow-up installed-package run with `idleTimeoutMs: 1000` and
  `sweepIntervalMs: 1000` completed **40** real HTTP RPC calls (all 200) with
  2 plugin flushes, 2 stats, 2 disposals/evictions and 2 deliverability checks.
  The first eviction occurred at **1675 ms**; the same session id resumed and
  was evicted again. All test servers exited 0 without warning or exception.
- That initial test was intentionally offline and used `--ignore-scripts`; the
  0.1.0 baseline had no install scripts or runtime dependencies. It validates
  bundle patch activation and loading through the real plugin manager, not
  publication to npm.

### Settings page through the real Web UI (settings-page revision)

This used a fresh isolated Linux home, state, work, and temp directory on the
same Node 24.24.0 / DSH 0.4.0-alpha.1 environment, a real local-tarball plugin
installation through `dsh plugin --profile web add`, and a real DSH Web server
on an ephemeral port. The browser was headless Chrome driven through
Playwright; no Host API, settings controller, or network response was mocked.

- The plugin manager listed `dsh-idle-evict` as an installed bundle. Opening
  the official Plugins row, **Settings** tab, and **Configure dsh-idle-evict**
  displayed the plugin's page and all six controls in the real Web UI.
  The page was localized in Chinese; the browser reported no page errors.
- Initial controls matched the Host defaults: enabled `true`, idle
  `1800000`, sweep `60000`, exclusions empty, dry-run `false`, eviction logging
  `true`; Save was disabled.
- Entering `idleTimeoutMs=999` and `sweepIntervalMs=3600001` showed both
  localized field errors, disabled Save, and hid the discard control. The
  saved profile had not changed at that point.
- The form was then changed to `enabled=false`, `idleTimeoutMs=123456`,
  `sweepIntervalMs=2500`, exclusion input
  `alpha\nbeta, alpha\n gamma ` (multiline with duplication and whitespace),
  `dryRun=true`, `logEvictions=false`. Save became enabled.
- Clicking Save produced the notice `设置已保存。` after **1378 ms**. Reading
  the isolated profile's `cordis.patch.yml` independently showed exactly those
  six `idle-evict` fields with exclusions `[alpha, beta, gamma]` (each once).
  The pre-existing `ui-settings-general` entry and the file's comments
  remained intact.
- Reopening the plugin settings page in a fresh page read back `false`,
  `123456`, `2500`, `alpha/beta/gamma`, `true`, `false` and showed Save
  disabled again. The Host process PID was unchanged before the form open,
  after the save, and after the fresh-page readback; no restart or plugin
  reload occurred.
- A live page also completed 6 consecutive single-field saves and 6
  consecutive six-field saves, each showing the success notice in roughly
  0.85–1.37 seconds.

### Observed UI timing (not reproduced in final runs)

During harness development, one earlier save attempt left the page on
“Saving…” for the 20-second wait while the Host had already persisted the
edited values to the profile; a fresh page showed them saved and the Host PID
was unchanged. That case did not recur in the 12 consecutive saves above or
in the final reset-and-full-E2E rerun. The root cause of that isolated
pending UI state was not established; the evidence here does not claim that
the upstream settings transport can never leave a form pending.

## Not performed / limits of this evidence

- The production 24-hour `dryRun` observation and production cutover were
  **not** performed: those require explicit deployment authorization and a
  real production operating window.
- No production RSS or `heapUsed` benchmark was run. The test runs verified
  release of live handles and automatic resume; they do not claim a specific
  memory saving. V8 page return to the OS is not immediate in any case.
- Other DSH versions, other Node major versions, real SQLite eviction, and
  third-party persistence backends were not integrated here. Counted and
  alternate backends are covered by unit fixtures, and unknown shapes fail
  closed.
- The integration harness used temporary overlays for functional tests and a
  local packed tarball for the isolated plugin-manager installation check. It
  did not use a published npm artifact. The package was subsequently published
  to npm and the GitHub repository was made public; the registry artifact is
  byte-identical to the release tarball checked above.
