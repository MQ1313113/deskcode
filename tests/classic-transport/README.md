# Classic transport tests

`src/main/classicTransport.ts` is DeskCode's dependency-free transport for the locally installed official Claude Code CLI. It does not import an Anthropic/MCP SDK, read credentials or existing user sessions, or call a model HTTP API. Each query owns its child process and stdio control channel. The application supplies task identity, tool callbacks and permission UI.

## Run

From the repository root after dependencies are installed:

```sh
sh tests/classic-transport/run-fixtures.sh
sh tests/classic-transport/run-official.sh
```

The fixture suite compiles only `classicTransport.ts` to a temporary directory, then runs Node's test runner. No product `out/`, packages or account state is changed. There is a finite suite deadline. The official suite is Linux-only because it uses `unshare`, mount namespaces and a loopback-only network namespace. Override `CLASSIC_TEST_CLI` with the path to an independently installed official native CLI if needed.

The official runner masks real `/home` and `/root` and platform managed-config directories. It asserts an external TCP connection fails with `ENETUNREACH`. The CLI is pointed only at a synthetic local fixed-response SSE gateway, with a synthetic token and a disposable config directory. The transport itself never connects to the gateway: only the official CLI does. Session creation, real CLI persistence and resume occur solely under this isolated synthetic HOME. These tests are not evidence of real-account login or paid-provider compatibility.

## Contract

```ts
import { query, createLocalTool, createLocalServer } from './classicTransport'

const deskcode = createLocalServer({
  name: 'deskcode', version: '1.0.0',
  tools: [createLocalTool('echo', 'Echo text', {
    type: 'object', properties: { text: { type: 'string' } },
    required: ['text'], additionalProperties: false
  }, async (args, { signal }) => {
    if (signal.aborted) throw new Error('Cancelled')
    return { content: [{ type: 'text', text: args.text }] }
  }, { annotations: { readOnlyHint: true } })]
})

const q = query({ prompt: userMessageAsyncIterable, options: {
  cwd, env, pathToClaudeCodeExecutable: nativeCliPath,
  sessionId: taskUuid, // OR resume: the same already registered task UUID
  mcpServers: { deskcode },
  canUseTool: async (name, fullInput, { signal, toolUseID, requestId }) => {
    // Display the COMPLETE input; wait for an actual user decision.
    // Return deny if display or confirmation is unavailable/cancelled.
    return { behavior: 'deny', message: 'No approval received' }
  }
}})
for await (const rawMessage of q) { /* legacy engine/renderer data events */ }
```

`Query` also provides `close`, `interrupt`, `setModel`, `setPermissionMode`, `stopTask`, `supportedModels`, `supportedCommands` and `initializationResult`. Initialization-only probes do not send a user prompt. Control methods await actual matching CLI acknowledgements; error/unsupported/timeout terminates rather than reporting success.

A local tool uses a complete JSON Schema, not a zod shape. The supported, validated subset includes explicit primitive/object/array types, properties/required/additionalProperties, items, enum/const, minimum/maximum, minLength/maxLength and minItems/maxItems; description/title/default/examples/$schema are annotations. Unknown keywords are rejected instead of ignored. Tool metadata may contain `annotations`, `title`, `_meta`, never replacements for name/description/schema. The bridge speaks official `initialize.sdkMcpServers` and `mcp_message` control envelopes, carrying JSON-RPC initialize/initialized/tools/list/tools/call/ping/cancelled frames. It is not an HTTP MCP service and does not claim to be an SDK.

## Safety invariants

- Raw assistant/user/tool-result/result/stream/system messages are preserved. The transport neither interprets model prose as a tool call nor discards native tool blocks. Malformed/unknown frames and mismatched sessions fail closed.
- JSON lines are at most 8 MiB; queued output and stdin backpressure are at most 32 MiB; output queue also caps at 2,048 messages. Approval input is at most 128 KiB and is never truncated for an allow decision. Pending inbound/outbound controls each cap at 32; incoming request identities cap at 8,192 per task.
- Missing/null/throwing/expired permission callbacks deny. Oversized, credential-bearing or unsafe-control-character approval details do not reach an allow UI. Only explicit valid `session` permission updates are accepted; no user/project allow rules are silently persisted.
- `control_cancel_request`, interrupt, close and timeout abort pending callbacks; late allow/results are not written. MCP cancellation notifications reach the actual local handler's AbortSignal. Local handlers must honor that signal before side effects; cancellation cannot undo an already executed action.
- Hooks use official `hookCallbackIds`, `onFailure: 'block'`, and require explicit `hooks_applied` and `hook_on_failure_supported` acknowledgements. The CLI's actual `get_hooks_listing` policy is checked before input. User/organization-disabled hooks cause failure, not policy override. Hook exceptions/timeouts never fall through to allow.
- `system:init` must confirm every requested local server is connected and every descriptor is visible. A missing tool bridge is an error, not a silent downgrade.
- No SDK identity is injected. Legacy SDK identity environment variables are removed. No default dangerous skip flag is passed. This transport can pass bypass only if explicitly selected AND authorized at task startup; the classic engine separately rejects that mode. Unsupported options do not silently downgrade.
- stderr is bounded and redacted after complete-line assembly, including split secrets and multi-line private-key blocks. Protocol data itself remains raw as required by the legacy engine contract; callers must not persist control/auth/stderr data as conversation history.
- A real 403 is a service access denial, not proof the local official account is signed out. Missing credentials distinguish official login from third-party service configuration. Errors reject the iterator; no automatic account switch, retry or replay occurs.

This transport is not an OS filesystem sandbox and does not claim that hooks isolate arbitrary shell operations. Memory/path policy comes from the engine's registered hooks plus the official CLI's native controls. The integration tests prove the actual typed-tool hook guard and explicit native permissions, not universal filesystem confinement.

## Verified

On 2026-12-04, official CLI `2.1.335` passed isolated initialization-only discovery (5 models, 44 commands, no model request), real control acknowledgements, complete raw/partial messages, same-process two-turn followup, persisted same-UUID resume, in-process MCP tool execution, PreToolUse denial even under `acceptEdits`, native manual approval allow/deny with actual file-side-effect checks, actual provider 403 and missing-credential failure classification. The fixture suite additionally covers bad JSON/UTF-8, truncated/disconnected output, foreign sessions, unknown controls, duplicate requests, hook policy disabling, resource ceilings, cancellation and callback failures.
