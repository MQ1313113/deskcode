# DeskCode v0.4.0 Linux / xvfb workbench acceptance

This harness launches **the actual freshly built Electron main, preload, renderer and native PTY**. It does not fake terminal output, shell execution, `window.desk`, IPC handlers, or React state. All test implementation lives here; reports and fixtures live under `/tmp/deskcode040-qa/`. No Git operations, release/publish operations, package edits or installation are performed.

## Run only after the current build is ready

Requirements: Linux, Node, `xvfb-run`, `unshare`, `mount`, Bash, Python 3, installed project Electron/native PTY dependencies. The sandbox supports `unshare -Urnm`; this is a finite local acceptance run, not an unattended service.

```bash
cd /home/ubuntu/deskcode
# Coordinate this product build with the other agents. This harness does not run it.
npm run build
# ONLY after the build succeeds; refuses old versions and output older than source.
node tests/workbench/run.mjs --record-build
# ONLY when explicitly told to run acceptance:
node tests/workbench/run.mjs --run
```

`node tests/workbench/run.mjs` without flags prints help and does not launch Electron. `--record-build` writes only a build provenance file under this directory and does not launch Electron. `--run` refuses if source, package/dependency lockfile, or built output changed after the fingerprint was recorded. An old pre-existing `out` cannot be silently used as the current release. Rebuild and record again after production changes. Do not edit the fingerprint by hand.

Each Electron phase has a **100-second hard timeout**, each normal wait is at most 5–8 seconds, and renderer readiness is at most 15 seconds. The first phase creates and exercises tasks; the second starts a new Electron process with the same isolated userData and checks saved tasks without shell/command replay. There is no long build polling loop.

## Isolation and permitted fixtures

`run.mjs` launches a clean, explicitly selected environment. Real HOME, API credentials, proxy variables, SSH agents, `NODE_OPTIONS`, development renderer URLs and real X authority are not inherited. HOME/userData/XDG/cache/runtime/Chromium data are separate temporary directories.

`isolate.sh` enters user, mount and network namespaces. It binds the project read-only at a temporary path, then hides `/home/ubuntu` for the tested process. Its network namespace has no configured interfaces or routes: this covers **native PTY/shell children as well as Chromium and Node**, rather than relying on a JavaScript fetch stub. X11 uses its local Unix socket (`-nolisten tcp`). Mounts exist only inside this finite namespace and do not modify the shared filesystem. Namespace failure is a blocker; do not downgrade to an unisolated Electron invocation.

Native directory selection returns two ordinary temporary directories, including Chinese, spaces, `$`, quotes, brackets, `&` and `#`. Native confirmation chooses **keep old data, do not import** at onboarding. A file selection fixture points to a temporary text file if used. For the actual UI stop action, `window.confirm` is set to confirm; this is the only renderer function fixture. No terminal/IPC handler is replaced. The bootstrap wraps IPC, child-process and sensitive fixture-file access for **observation only**, always forwarding to the real implementation.

Fake legacy `.claude`, `.codex`, `.gemini`, account/settings files and old DeskCode metadata are seeded in the temporary HOME/userData. Their SHA-256, mtime and mode must be identical after both phases. The bootstrap also verifies these model/account/settings fixtures were not accessed. This tests preservation with synthetic data; it deliberately does not inspect real accounts.

## Coverage

| Acceptance contract | Evidence |
| --- | --- |
| Actual `window.desk` methods, `list` shape, v0.4.0 | Real preload callable methods; `{ projects, tasks, version }` |
| Empty startup has no command, model lookup or model/account read | IPC/child-process/module/file audit; `/proc` shell descendants; empty list |
| Chinese/special paths | Add projects via native selection fixture; real Python cwd and file paths |
| New task does not automatically run shell | Empty descendant/child-process audit after metadata creation |
| Real interactive TTY | Python `sys.stdin/stdout/stderr.isatty()` on native terminal |
| Actual bidirectional input/output | Python blocks on `input()`, accepts Chinese data, emits reversed value |
| Actual UI keyboard through xterm | Trusted Chromium native keypresses target `.xterm-helper-textarea`, real `desk:input`, shell-generated framed result |
| Actual system clipboard paste | Real Electron system clipboard and visible paste button; no added Return; multiline cancel sends no input, approve permits input; browser permissions remain unchanged |
| Switch tasks retains shell/state/scrollback | Real sidebar clicks; exported variable survives; no stop/restart IPC |
| Working directory and state isolation | Same-project isolated child task plus another project; distinct real cwd and unset variable |
| Terminal dimensions | `resize` reflected in `os.get_terminal_size`; real window resize matches displayed xterm columns/rows |
| Ctrl+C leaves shell usable | Native Ctrl+C interrupts a waiting foreground Python process; next native keyboard command returns from shell |
| Stop never automatically restarts | UI stop, real `onExit`, switching and repeated `open` stay stopped; stopped input does not execute |
| Explicit user restart | Actual UI restart control issues one real restart; fresh shell state; no replay |
| Saved task reopen without execution/replay | New Electron process, identical metadata, stopped snapshots and empty transient buffer |
| No command replay | A one-time file counter remains `1` after stop/restart/relaunch |
| Event routing and sequence | Real output subscriptions; per-task strictly increasing seq, including explicit restart |
| Old settings/model directories unchanged | Synthetic legacy fixture bytes/mtime/mode preserved; no model/settings accesses |

Every shell assertion uses a fresh marker assembled from **separate strings at execution time**. The expected contiguous marker is absent from the command sent to the terminal, and results must appear as complete framed output lines. Echoing the command cannot count as successful execution. JSON results are base64-framed to handle Unicode safely. The interactive round-trip additionally checks a transformed payload, not the original echoed input.

## UI integration points

`ui.cjs` is the sole locator adapter. Prefer a real sidebar control with `data-task-id="<id>"` (`data-testid="task-item"` is recommended). A narrow exact-title control fallback is provided; it never calls a React setter or dispatches a synthetic click. Terminal integration expects:

- `[data-testid="terminal-pane"][data-task-id="<id>"]` with `data-phase="running|stopped"`.
- Real xterm `.xterm-screen` and `.xterm-helper-textarea`.
- `[data-testid="terminal-stop"]`, `[data-testid="terminal-restart"]`, `[data-testid="terminal-size"]` inside that pane.

Tests create initial metadata through real IPC then reload the real built renderer once to refresh its list. All switch/stop/restart/keyboard assertions subsequently use actual UI controls. This setup reload is not a substitute for task-switch testing.

## Results and delivery

- `/tmp/deskcode040-qa/summary.json`: aggregate assertions, phase exit codes, fixture directory, provenance timestamp.
- `/tmp/deskcode040-qa/terminal.png`: screenshot from the actual product window after successful keyboard-to-shell output.
- `/tmp/deskcode040-qa/runs/run-*/reports/`: phase logs, JSONL observations, per-phase summaries, build provenance, keyboard evidence, saved metadata, real output events, failure screenshots/HTML.

`clipboard-evidence.json` records confirmed/cancelled multiline pastes and trusted system paste events when that check passes. The final implementation's visible paste button opens an explicit panel: the harness clicks its textarea, invokes native Electron `webContents.paste()` using the real system clipboard, verifies the visible text, and clicks the panel's send button. It does **not** grant clipboard permission, mock `navigator.clipboard`, assign textarea values, dispatch synthetic paste events, or substitute direct terminal IPC for the paste interaction. Cancelling unsafe content must send zero bytes and keep the review panel visible; approving the same content must reach xterm. The harness clears its safe temporary clipboard text, closes any leftover panel with Escape, and cancels a pending terminal line before continuing independent checks.

Exit code `0` means both phases and all assertions passed. A timeout, prerequisite error, missing second phase or abnormal Electron exit fails the run even if some earlier assertions passed. A screenshot is an acceptance artifact only after `--run`; this initial authored asset does not claim that any current old build was tested.

Static checks without product execution:

```bash
node --check tests/workbench/run.mjs
node --check tests/workbench/electron-bootstrap.cjs
node --check tests/workbench/ui.cjs
node --check tests/workbench/suite.cjs
bash -n tests/workbench/isolate.sh
node tests/workbench/run.mjs
```
