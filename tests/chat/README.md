# Chat backend tests

Run from the repository root:

```sh
node --test tests/chat/*.test.cjs
node --test tests/pty/driver.test.cjs
npm run typecheck
```

`compile.cjs` compiles only the audited backend and its imports into `.cache/chat-unit/`. Tests use temporary directories and do not read CLI account/configuration files, credentials or real user history. There is no network/model request. `fixture-tool.cjs` is explicitly a transport test fixture, never an application default or simulated assistant response. `native.test.cjs` really spawns it on a native PTY and checks computed Chinese/multiline output and stale-write rejection. These tests are independent of the UI/E2E suites.

## Covered behavior

- Fixed `desk.chat` IPC channels and trusted main-frame sender checks; select updates Extras' authoritative active directory without starting anything.
- Chat-context `desk.open` attaches only; explicit start/restart invokes the directly configured executable plus an argv array, only after the artifact baseline resolves. No shell fallback, no tool auto-restart, no message replay; `chat.send` cannot write into a legacy shell.
- Control-byte rejection, actual bracketed-paste state for multiline messages, separate paste and submit writes, no Enter following a process exit during paste, no headless auto-approval/device-query responder.
- Standard modern npm `.cmd` template is treated as installation metadata, never batch-executed. Package manifest `bin` name/path and package boundary are checked, then the command is converted to installed Node + absolute JS entry. Modified, traversal-bearing and nonstandard batch launchers are refused. Tests simulate Windows resolution, not a Windows host.
- Mac Finder/GUI PATH supplements common Homebrew/NVM/Volta locations without running a shell or reading profiles. NVM `/usr/bin/env node` resolution uses the matching tool's Node group. Tests simulate macOS resolution, not a Mac host.
- Readable xterm screen text, Unicode/wrapping, cursor overwrite, OSC suppression, bounded updatable redraw snapshots and per-message baseline differences. All displayed `output` text comes from the real tool; `notice` is explicitly application status.
- Native input is never persisted. Printable native editing pauses history capture; Enter or the next explicit chat send establishes a new screen baseline in the same process. Opaque hashes suppress replay of the changed private screen rows. Plain control/arrow/Enter interactions alone do not permanently disable capture.
- Per-task local history, redaction of recognizable credential labels, bounded search, reload, atomic writes, corrupt/symlink history preservation, clearing a successfully removed task's history/artifact index without deleting its working directory.
- Cancellation of quit/preparation leaves programs live; approved quit stops tools and awaits final artifact/chat flushing before `app.quit`.

## Deliberate limits

No generic program can prove semantic readiness, distinguish every secret that a CLI itself prints, or reconstruct text a full-screen program erased before a snapshot. We do not invent those states or parse vendor protocols. The user completes trust/login/approval in the original terminal. Native editing privacy boundaries conservatively omit some output around submission (about 180 ms), then capture resumes; the next explicit chat send also resets the boundary. A recognizable-credential redactor is defence in depth, not an assurance that arbitrary unlabeled secrets printed by a tool can be identified. Do not put credentials in chat or launch arguments.

History retains at most 600 entries / 512 KiB of text per task and 8 MiB of text globally, with a 12 MiB JSON read/write cap, up to 100 search results, 32 KiB per entry, 4000 emulated scrollback rows and a 1 MiB pending emulator-write cap. Oldest history is pruned. Full-screen redraws update one output entry rather than creating a frame log. Under overload an explicit notice indicates skipped history; raw terminal events still go to the native terminal and are never persisted.

Multiline chat requires the actual terminal to have enabled bracketed paste. Nonstandard/older npm launchers, `.bat`, shell executables, explicit shell-shebang wrappers, and idle language REPLs are rejected. For unsupported launchers select the actual native binary, or installed `node.exe` and the tool's real absolute `.js/.cjs/.mjs` entry. Configuring arbitrary programs is not an OS sandbox: the selected CLI retains normal local user permissions and its own networking/login behavior.
