# Validation

## Record-first audio

The local recorder is tested separately from existing live transcription.
`SILENT_RECORD_FIRST_SMOKE=1` runs the full shell in an isolated browser profile
using a synthetic microphone, without generated Wasm packages or a cloud
provider. The test simulates offline operation after page load, confirms a
committed chunk before Stop, plays and downloads the finished file, checks the
download bytes against IndexedDB, persists and removes an explicit speaker
mapping, reloads during a second recording and exports its committed incomplete
audio, then deletes the test records. It observes no external network requests
during recording. Edge recorded `audio/webm;codecs=opus`; this is not evidence
of native MP3, real microphone, Android/iOS, or cold-offline support.
The local JavaScript suite passed 97 tests, including synthetic format fallback,
interruption, consent and speaker-mapping cases.
[Hosted run 46469237291](https://github.com/dvherk/silent-notetaker/actions/runs/46469237291)
passed all jobs for commit `68008cf`, including the record-first browser smoke
and existing Rust, Wasm, storage and live-path checks.

```powershell
$env:SILENT_BROWSER_BIN = 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'
$env:SILENT_RECORD_FIRST_SMOKE = '1'
node scripts\browser-capture-smoke.mjs
```

The MAI boundary tests use a synthetic adapter only. No endpoint, credentials,
paid service, production recording, cloud dispatcher or real provider was used.

The durable queue is currently **local intent only** and has no dispatcher.
Synthetic browser tests exercise consent persistence, automatic opt-in checks,
revocation racing with queueing, paused jobs after reload, job deletion with its
recording, and an IndexedDB v1-to-v2 upgrade retaining existing audio and review.
No provider request is made.

The optional desktop conversion helper was tested against both a synthetic
FFmpeg-generated WebM/Opus file and the synthetic Edge MediaRecorder download.
It checked the converted MP3 frames for mono and 64 kbps, decoded the result,
and verified the original bytes were unchanged. On the local Windows account,
the symlink-output test was skipped because symlink creation requires a privilege.
FFmpeg is supplied separately and is not included in the repository.
[Hosted run 46494838448](https://github.com/dvherk/silent-notetaker/actions/runs/46494838448)
passed, but its runner lacked FFmpeg: three conversion tests and the
browser-generated MP3 conversion were skipped there. CI now installs FFmpeg
only as a test dependency when it is missing; the application does not bundle it.
[Hosted run 46495545413](https://github.com/dvherk/silent-notetaker/actions/runs/46495545413)
passed all jobs for `7871b43`: all six Python conversion tests ran, and Chrome's
synthetic WebM was converted locally to verified mono 64 kbps MP3 without
changing the original. The synthetic queue made no provider request.

## Milestone 1 local-core increment

Acceptance criteria for this increment:

1. Failed capture startup releases acquired resources and restores a non-recording
   session; cancelling pending permissions does not revive recording.
2. Stop tears down capture even if a local note or meeting write fails, and
   transcript-write failures are visible rather than reported as committed.
3. Existing local speech/note paths remain in place; speaker identities are not
   inferred and applied automatically.
4. The Claude bridge cannot connect or transmit without a fresh, disclosed
   opt-in, including for previously saved settings.
5. Automated regression tests cover the above and existing JavaScript note
   behavior; browser, Wasm, storage and device limitations remain explicit.
6. Session, notes, storage and speaker-model initialization can recover from
   transient failures without corrupting shared Wasm initialization.
7. Whisper/Moonshine startup waits for model readiness before opening the
   microphone; failures and cancelled initialization release acquired resources.
8. Solo Whisper/Moonshine Stop drains a speech-bearing partial chunk and pending
   transcript callbacks before note flush and meeting close, or reports failure.
9. Consumed silent Whisper/Moonshine chunks do not accumulate indefinitely in
   the host-side audio mirror.

Local results on 2026-11-06, with later hosted checks below:

- **Passed:** 48 Node.js tests, including the existing notes tests and mocked
  local-core regressions, with Node v26.13.0. CI runs these suites on Node 24.
- **Passed:** headless Edge loaded the local shell with cross-origin isolation.
  In that browser, the settings disclosure and fresh/legacy consent behavior
  were checked, and a mocked shared-screen stream without audio was stopped.
  A separate browser smoke test used Edge's synthetic microphone and real
  AudioWorklet to deliver 16 kHz samples, stop, and restart after network
  connectivity was simulated as offline. This was not a physical microphone,
  model, full-app offline, or IndexedDB integration test.
- **Passed:** JavaScript module and inline-script syntax checks, `bash -n
  start.sh`, and `git diff --check`.
- **Blocked locally:** Windows Application Control blocked the pinned `cargo`
  executable with OS error 4551. No policy bypass was attempted.

Hosted Linux and local browser evidence:

- [Run 42585275292](https://github.com/dvherk/silent-notetaker/actions/runs/42585275292)
  passed the Rust workspace checks, tests and Clippy; JavaScript tests; browser
  Wasm tests; boundary and xtask gates; and dependency checks. Its new synthetic
  IndexedDB fixture timed out opening the upgraded database, so the overall
  Wasm integration gate failed.
- [Run 42586157800](https://github.com/dvherk/silent-notetaker/actions/runs/42586157800)
  built both Wasm packages twice with byte-identical results. Its synthetic
  migration, backup readback, local trigger-note generation, and reload passed
  after fixing the connection lifetime. Browser Wasm and standalone server
  tests also passed. The overall run failed at `cargo fmt --all --check` due to
  import ordering; dependent Rust gates were skipped in that run. The server
  audit reported an allowed Tokio unsoundness warning; the generated targeted
  lockfile update was verified in the next run.
- **Passed:** [Run 42587003743](https://github.com/dvherk/silent-notetaker/actions/runs/42587003743)
  on commit `ac8bf4e` completed all hosted jobs: Rust format, workspace check,
  tests and Clippy; JavaScript and browser Wasm tests; boundary and xtask gates;
  standalone server tests and audit; workspace dependency checks; two
  byte-identical Wasm builds; and the strengthened synthetic storage fixture.
  The workspace audit retained the documented pre-existing unmaintained
  `derivative` warning, RUSTSEC-2024-0388. No model or real microphone was used.
- [Run 42588723577](https://github.com/dvherk/silent-notetaker/actions/runs/42588723577)
  exposed a Wasm compilation error in the screenshot-field preservation change.
  Its first build step also masked the failed build behind `tee`; both issues
  were corrected.
- **Passed:** [Run 42589056622](https://github.com/dvherk/silent-notetaker/actions/runs/42589056622)
  on commit `cd67163` passed all hosted jobs, including the browser fixture
  checking synthetic unrecognized screenshot fields through migration and
  direct upgrade. The fixed Wasm artifact also passed that fixture locally in
  headless Edge.
- **Passed:** [Run 42594641616](https://github.com/dvherk/silent-notetaker/actions/runs/42594641616)
  on commit `7bac57a` passed all hosted jobs. The browser fixture drained an
  exact 4,000-sample synthetic Whisper tail and waited for its callback; the
  hosted Wasm artifact passed the same fixture in Edge. An additional Edge
  app-shell check persisted a synthetic final partial transcript through Stop
  and reload with a mocked model worker.
- **Passed locally:** 49 Node tests and headless Edge using the hosted
  `silent-web` package with a synthetic Dexie-v2 fixture. The fixture checks
  migration and backup event ordering, screenshot encodings and bytes, repeat
  migration, writes through `StorageEngine`, local trigger-note generation and
  persistence after reload. A separate direct legacy-to-v4 write through that
  adapter preserves the synthetic records but does not invoke backup. These
  tests do not establish preservation for every existing user database. A fresh
  database fixture also checks local CRUD and speaker-name maps, rejects a write
  to a missing meeting, and continues writing afterward; it does not simulate
  quota, permission, or device failures.
- **Passed locally:** 59 Node tests after the loader-retry changes. The Edge
  fixture loads the session, notes, and storage adapters concurrently against a
  hosted Wasm artifact and verifies that they share one initialized module and
  that the local trigger-note adapter responds.
- **Passed locally:** 68 Node tests after Whisper startup changes. A separate
  offline Edge scenario exercised the actual app, capture graph, Whisper adapter
  and Wasm policy using a synthetic microphone and a mocked model worker. It
  checked synthetic transcript and local-note persistence after reload. It did
  not load a model or test recognition quality.
- **Passed locally:** 77 Node tests with mocked worker and policy coverage for
  tail draining, ordered decode, Stop sequencing, and late transcript isolation.
- **Passed locally:** 78 Node tests after adding a bounded silence-buffer
  regression. [Run 42596075428](https://github.com/dvherk/silent-notetaker/actions/runs/42596075428)
  on commit `d11ce8c` passed all hosted jobs, including synthetic Stop →
  Continue and reload with separate meeting records. The hosted Wasm artifact
  also passed in Edge; a follow-up Edge check fed 100 seconds of synthetic
  silence in 20 chunks without retaining consumed audio, then drained a
  4,000-sample synthetic speech tail. No real ASR model was used.
- **Passed locally:** the actual app shell started and stopped with a synthetic
  microphone after its dependencies were preloaded and the network was
  simulated offline. A synthetic transcript injected into the app produced a
  local decision note; the meeting, transcript and note persisted after network
  restoration and reload. This substitutes the transcription engine and does not
  test ASR inference, model availability, cold offline startup, or full offline
  functionality.

The local-core increment is therefore **partial, not a completed Milestone 1**.
The full acceptance gate still requires a verified in-app backup/migration path,
an approved local Rust toolchain for local development, and a real
microphone-to-local-transcript and local-note-generation exercise. Full-app
offline behavior is unverified. Android and iOS validation require separate
devices.

Run the JavaScript suites from PowerShell:

```powershell
$tests = Get-ChildItem 'tests\*.test.mjs' | ForEach-Object { $_.FullName }
node --test $tests .evals\MeetingNotesQuality\score-output.test.mjs .rubrics\CanonicalMeetingNotes\verifiers\held-out.test.mjs
```

Run the optional browser capture smoke using an installed Chrome or Edge:

```powershell
$env:SILENT_BROWSER_BIN = 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'
node scripts\browser-capture-smoke.mjs
```

The harness starts a temporary loopback server and isolated browser profile,
uses the browser's fake-media flags rather than a physical microphone, and closes
both afterward. By default it exercises only capture. To additionally exercise
the synthetic storage fixture with an already-built `silent-web` package:

```powershell
$env:SILENT_STORAGE_WASM_SMOKE = '1'
$env:SILENT_WEB_PKG_DIR = '<path to silent-web package directory>'
node scripts\browser-capture-smoke.mjs
```

For the bounded app-shell smoke, use a built package as above and replace
`SILENT_STORAGE_WASM_SMOKE` with `SILENT_APP_SHELL_SMOKE = '1'`. The harness
uses an isolated temporary browser profile, a synthetic microphone and an
injected synthetic transcript; it does not capture physical audio.
Set `SILENT_WHISPER_WORKER_SMOKE = '1'` instead to use the real Whisper
adapter and Wasm policy with a synthetic model worker.

The fixture directly calls the Wasm migration API; the application does not
call it or offer its emitted backup. It also checks the separate, direct
upgrade used by the storage adapter. Neither path tests real audio, a model, or
the complete application.

The migration API is not an end-user recovery flow: its typed backup omits
unrecognized record fields, no importer is provided, and concurrent edits in
other tabs are not coordinated. The regression fixture checks preservation of
an additional synthetic screenshot property in the database itself.

For local Rust and Wasm validation, follow `scripts/ci-local.sh` and
`scripts/build-wasm.sh` after an administrator supplies or authorizes a trusted
toolchain. The older `browser_idb.rs` fixture-dependent test is a documented
skip, not migration proof; the separate synthetic fixture above supplies bounded
browser evidence.

### Approved environment required to finish Milestone 1

- An administrator must provide or authorize the Rust toolchain executables
  under the organization's Windows Application Control policy. The repository
  pins Rust 1.95.0, `rustfmt`, `clippy`, `rust-src`, and the
  `wasm32-unknown-unknown` target in `rust-toolchain.toml`; a trusted
  `wasm-pack` 0.13.1 and the Visual C++ build tools are also needed. The
  administrator may need to authorize additional toolchain or build-generated
  executables. Do not disable or work around the policy.
- Build `crates/silent-web` and `crates/nemotron-asr` Wasm packages using
  `scripts/build-wasm.sh` in a supported Bash environment, then run the
  workspace tests and browser Wasm tests with a matching Chrome/ChromeDriver.
  The existing shell scripts assume Unix-style tools and are not demonstrated
  to work unchanged in native Windows PowerShell.
- Implement and verify an in-app migration and user-accessible backup flow before
  relying on it for legacy data. The current app opens the legacy database at
  v4 on a normal write without invoking the migration API or offering a backup.
  Exercise representative user-approved legacy fixtures and additional local
  write failures, including quota and permission failures.
- Provide a real microphone, permission to capture test audio, and the required
  cached or downloadable model artifacts. Exercise microphone capture through
  local transcription and note generation, then repeat an appropriate
  full-application offline scenario. Synthetic capture alone is not that test.
