# Task artifact tracking / authorized export tests

Run from the repository root:

```sh
node --test tests/artifacts/artifacts.test.cjs
npm run typecheck
```

The test compiles the actual TypeScript 7 sources to an isolated `/tmp/deskcode-artifacts-test-*` tree, uses actual filesystem operations, and cleans up after itself. Electron dialogs/window and IPC transport are fixtures; no real OS dialog or PDF reader is opened. Format preview parsing, filesystem authorization, token ownership, preload method/channel shapes, authoritative task lookup, baseline persistence, and full-content copying are the production implementations.

Coverage includes lazy no-task startup; pre-launch baseline; added/modified distinction; new nested files/directories; dependency/cache/hidden/credential exclusions; symlink and hardlink rejection; task root identity and task ID isolation; incomplete traversal budget; 1-second cached polling; task restart retaining prior valid output; clean app reopen without directory enumeration; unclean app exit recovery from the persisted pre-launch baseline; deleted outputs; revoked task grants; inert HTML preview; owner/frame rejection; and save-as cancel/full-byte/overwrite/original-target/source-replacement cases.

## Main-process contract

`ArtifactTracker()` needs no constructor arguments. Call `await begin(id, cwd)` before launching; call `finish(id)` after the process actually exits, `remove(id)` when removing a task, and `await dispose()` during normal shutdown. `ExtrasOptions` must receive `artifacts` and authoritative `getTaskDirectory(id)` (from `WorkbenchStore.taskDirectory`). No task path comes from renderer IPC.

`extras.artifacts(id)` returns at most 500 `{path,name,change}` entries. Paths are slash-separated relative paths. `previewArtifact(id,path)` returns the existing `ExtraFile` token/data shape, usable with refresh, release, PDF open, and `saveFileAs(token)`.

## Safety/performance boundaries

Default scan caps: 6000 visited entries, 600 opened directories, depth 10, 1500 ms soft wall-clock budget, at most two scans running across tasks. At most 8 refresh/lifecycle requests can queue for one task. Small-file fingerprinting reads at most 256 KiB per file and 8 MiB per scan; larger files use size/time/device/inode metadata. Directory entries and content hashes are persisted, never file contents. Incomplete baseline coverage does not imply an old unscanned file was newly created. Refreshes are cached for one second, and finished tasks only validate up to 500 already-known file paths, without walking the directory tree. Normal app reopen uses saved results. Only a task whose persisted last run was not finished performs one on-demand recovery scan when first viewed/restarted.

Metadata files are per UUID in `userData/workbench-artifacts-v1`; each JSON is limited to 2 MiB and atomically replaced with private mode. In-memory records and baseline entries are bounded, and finished least-recently-used records are evicted lazily; task removal deletes only its artifact metadata, not user files. Reserved `deskcode-task-<UUID>` child directories are excluded, preventing a shared project-root task from enumerating another isolated task directory.

Names beginning with `.` and dependency/cache, credentials/settings/private-key names are excluded conservatively. This is not a secret-content scanner: a user can put private contents into an ordinary `report.txt`. Ordinary path checks and no-follow file handles reject links/replacements, including hardlinks; HTML/SVG/code are inert text, and no local-file protocol/iframe permission is added. Standalone files may be atomically rewritten legitimately and then previewed via a fresh artifact click, but an older preview token rejects replacement.

Tasks explicitly sharing the same filesystem directory cannot have reliable per-process write attribution. The tracker reports directory changes during each task's run, not a claim about which process wrote them. Use the existing default isolated task folders for attribution isolation. Traversal budgets can omit very deep/large outputs; they never expand into dependency/config trees to compensate.

Save-as is an explicit native save dialog with overwrite confirmation. It copies actual file bytes, not truncated preview data, to a private temporary file followed by atomic rename, rejects original-source/symlink/special/hardlink targets and source replacement, and is capped at 256 MiB. Native chooser/overwrite confirmation itself must additionally be smoke-tested on supported desktop OSes.
