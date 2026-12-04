# Classic directory import regression

This suite exercises the **classic** project/task model, not the 0.5 preview workbench. It never starts a CLI, reads a user profile, imports chat history, or builds shared `out/`.

## Run

From repository root:

```sh
node --test --test-concurrency=1 tests/classic-directory-import/store.test.cjs
node tests/classic-directory-import/ui.test.mjs
./node_modules/.bin/tsc --noEmit -p tsconfig.node.json
./node_modules/.bin/tsc --noEmit -p tsconfig.web.json
```

The disk suite compiles only store/import/shared modules into a fresh OS temporary directory, then removes the compiled output. Its VM adapter substitutes Electron's paths/dialogs and audits filesystem operations while all directory trees, metadata writes, SHA256 checks, symlink replacement, rename failures and recovery use **real temporary disk files**. It has 26 test cases, including six transaction rename failure positions, failed rollback, committed-journal cleanup failure, corrupt/link recovery files, and trust identity after replacement of the default directory by a different ordinary directory. No user data is used.

The UI suite launches a real Electron BrowserWindow against an isolated Vite fixture and temporary Electron userData; it uses API stubs, not a real native directory chooser. Linux without DISPLAY requires `xvfb-run`. Checks cover no API call on modal open, all rows initially unchecked, manual ordinary-folder role, existing-task protection, required-parent disclosure, token/id/kind-only confirmation, cancellation, confirm failure requiring rescan, refresh failure after committed success, refresh-only retry, focus trapping/return and viewport containment. The Vite server, Electron process, cache and temporary profile are closed/removed. It writes a fixture screenshot to `/tmp/dc-classic/import-ui/classic-import-dialog.png` by default; override `CLASSIC_IMPORT_UI_EVIDENCE` to change this.

## Main integration contract

See `/tmp/dc-classic/import-contract.md`. The parent task owns trusted per-window `main/index.ts` IPC routing. IPC exposes only `pick`, `confirm`, `cancel`; the main/test-only preview method is not renderer-callable. Dispose per-window instances on webContents destruction.

The engine companion owns first explicit send and real CLI testing: imported metadata alone appears in the classic list, history remains empty, no registration/spawn occurs on open; first send registers a new app-owned session and starts with `--session-id` using the independent task UUID at the original cwd. Later resume requires the history store's real matching CLI marker. Import uses new per-task memory without copying old/project memory.

## Atomicity and platform boundaries

The classic app has separate `projects.json` and `tasks.json`. A dedicated before/after-image journal gives one **logical, synchronous transaction**: prepared means rollback, committed means roll-forward; initStore recovers before loading indexes. A failed rollback blocks task/project storage until restart recovery succeeds. Corrupt/link recovery data fails closed rather than resetting indexes. A durable committed marker counts as success even if cleanup fails; access is then blocked until recovery, avoiding an apparent failed-import ghost that is silently re-imported.

Pending ordinary edits are strictly flushed before the transaction. No source files are written or opened for content. This is not a migration to a new workbench store and does not promise multi-process writers or hardware power-loss safety on every filesystem. File fsync is required; directory fsync is best-effort where supported. These Linux checks do not replace native macOS/Windows permission, reparse-point and power-loss testing.

Directory trust is persisted separately as canonical path + dev/ino/birthtime. Legacy string-only trust is intentionally untrusted until fresh confirmation. Missing paths, symlinks, symlink ancestors and replaced ordinary directories lose trust, including after app reopen. Genuine same-identity rename can retain it; keepTrust/string-only state cannot authorize a replacement.
