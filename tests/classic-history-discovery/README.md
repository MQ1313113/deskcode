# Classic 0.3.7 history / discovery regression

Run from the repository root:

```sh
node --test tests/classic-history-discovery/run.cjs
node_modules/.bin/tsc --noEmit -p tsconfig.node.json
```

The VM fixture loader uses the TypeScript compiler API. If the project uses TypeScript 7 (native package without `transpileModule`), the loader uses an installed global TypeScript compiler API. Alternatively set `CLASSIC_TYPESCRIPT` to an installed TypeScript 6 module path. No dependencies are installed by this test.

The 31 tests create only temporary fixtures, fixture Node CLI programs, and mocked Electron/store/environment modules. No actual old history, credentials, shell configuration, official account, paid model request, provider endpoint, SDK or real CLI is accessed. One compatibility test replays stored raw messages with the unmodified classic `TimelineBuilder`. Temporary fixtures are removed on process exit.

## Implemented boundaries

History is `<classic-preview userData>/data/classic-history-v1/<sha256(taskId)>.json`. Parent must set the independent app identity/profile before store/history initialization. No original 0.3.7 profile migration, terminal history import, `.claude/projects` scan, account-file read or workspace mutation occurs. The module accepts only explicitly registered tasks with absolute cwd; it does not enroll arbitrary existing metadata. Task names are not identity. Registration, append, resume binding and explicit authorized cwd relocation are separate operations.

Final `user`/`assistant` raw conversation envelopes, tool blocks, safe `result` usage/cost/duration and local `deskcode_error` events are stored. Protocol control, stream deltas, system/init/auth/stderr envelopes are rejected. Resume identity is persisted separately, only after engine verifies genuine matching CLI init. A registered task with no resume marker must start a new real CLI session using that task id; it must not resume a terminal session.

Atomic owner-only writes, schema checks, SHA-256 checksums and identity/cwd checks fail closed. Corrupt/unknown-schema/symlinked records are never reset, overwritten or deleted. Listing skips damaged records and exposes `getDeskHistoryWarnings()`; direct operations throw `DeskHistoryError`. Deletion writes an app-owned tombstone and prevents late messages from reviving the task; it never deletes workspace files or the CLI's own session source. No SDK fallback exists.

Discovery uses inherited absolute PATH plus bounded official-install locations: NVM, Homebrew, Volta, `.local/bin`, npm-global and standard npm install metadata. It never executes login shells, reads shell profiles or evaluates aliases/functions. Automatic Node entries must match the official npm package/bin metadata; native executables must have native headers. Version output must exactly match the Claude Code vendor marker, with successful exit, bounded output and timeout. Arbitrary text cannot trigger an implicit `/bin/sh` fallback. `.cmd` is parsed only as a strict official npm shim, never executed. Explicit absolute user path is authoritative; invalid explicit paths do not silently fall back to another installation/account. SDK bundle executables are rejected even when explicitly selected.

Root (`/`) or HOME launch cwd does not exclude all user/system installations. Runtime callers should pass `findClaude(false, taskCwd)` and `buildSpawnEnv(taskCwd, loc.path)` to exclude task-local PATH entries and resolved symlink targets. NVM's matching Node directory is preferred. Interpreter-preload/shell startup variables are stripped; provider routing and explicit user CLI config are preserved. The installed CLI, not DeskCode, resolves official OAuth/CC Switch configuration.

Account status is **unknown/unverified**, never falsely logged-in and never a readiness gate. No provider HEAD/API request or `claude auth status` runs. Explicit legacy installer actions open official manual guides only. Arbitrary terminal commands are no longer launched. An explicitly requested official CLI login remains available through the original API but is never started by discovery/checkEnv.

## Honest limitations

- The history file cap is 64 MiB per task and the accepted raw-message cap is 8 MiB. Append rewrites the task's own atomic record; this is not intended for unbounded transcripts. Files are plaintext, owner-only where POSIX modes are supported, not encrypted.
- Single Electron main-process writer is assumed. Atomic rename and external-change checks protect normal corruption/replacement, but this is not a multi-process transactional database or hostile same-user tamper defense. Checksums detect corruption, not authenticity.
- Duplicate UUIDs are dropped; messages without an id use a content hash, so intentional identical id-less messages are also deduplicated. Engine must preserve a unique user UUID across enqueue/CLI echo. Distinct UUIDs with identical text remain separate legitimate messages.
- Credentials in configuration keys, known API-token formats, Bearer strings, URL userinfo and common key/value text are redacted. Arbitrary secrets embedded in natural language, image bytes or custom encodings cannot be reliably recognized; do not intentionally send credentials as chat content. Protocol/control envelopes are never accepted as chat.
- Unknown future conversation block types are rejected rather than silently persisted as protocol. `deskcode_error` is retained raw; classic renderer's history `TimelineBuilder.apply()` does not currently render that event (live store handles it separately). Engine/UI owner may map local historical errors to notices without changing the raw persisted source.
- Discovery marker/package checks are local installation validation, not a vendor signature/attestation. Explicit user program paths are trusted to execute their `--version`; user-level native CLI configuration can itself load CLI-native hooks. DeskCode does not inspect or override provider policy, impersonate a client, execute project installers, or claim the CLI is sandboxed.
- Standard Windows npm shim parsing is fixture-tested; actual Windows/macOS launches were not exercised here. CLI protocol capability/authentication and paid model success are intentionally not verified by this suite. Legacy nonstandard wrappers must be replaced with a real executable or explicitly chosen JS entry.
- Installation and terminal-opening legacy APIs preserve callable shapes but now open documentation instead of running downloaded scripts/shells. No automatic install remains.
