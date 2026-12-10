# DSH Multi Harness interface

The middle layer between the DSH-style frontend and every harness runtime:

```text
DSH frontend (session UI, composer, transcript, controls)
        │  generic HarnessEvent / HarnessDriver / SessionKernel
        ▼
┌───────────────┬──────────────────┬───────────────┐
│ StandardDriver│ ClaudeCodeDriver │ CodexDriver   │
│ (DSH native)  │ (Claude SDK/CLI) │ (Codex CLI)   │
└───────────────┴──────────────────┴───────────────┘
```

A driver owns everything that makes its agent what it is: model catalog and
selection, prompt/context, tools, approvals, permissions, commands, skills,
title policy, and durable native state. The kernel owns only session identity,
durable generic-event storage, transport, cancellation, and close.

The frontend never imports a harness implementation. It reads a
`HarnessUiManifest` and renders generic events. A capability a driver does not
advertise is hidden, never faked.

## Why this layer exists

The previous integration registered Claude Code as a DSH `LlmAdapter` and reused
`ReactLoopAgent` with `nativeContext: false`. That left DSH's turn/step,
request/header, model selection, presets, permissions, titles, and renderer in
the Claude Code path. This contract removes those assumptions.

## Closed-source harnesses

Claude Code is closed source. We do **not** replace its internals. The
`ClaudeCodeDriver` is a black-box adapter over the public Claude Agent SDK:

| Claude Agent SDK surface | Generic mapping |
| --- | --- |
| `query()` stream deltas | `message/delta`, `message/completed` |
| assistant `tool_use` | `tool/call` |
| user `tool_result` | `tool/result` |
| `canUseTool` callback | `approval-request` + `approve()` |
| `permissionMode` / `setPermissionMode` | `permission/mode` |
| `supportedModels()` | `HarnessModelCatalog` |
| `resume` / session id | `HarnessSessionState.driverSessionId` |
| `result` / usage | `turn/ended`, `usage` |
| `interrupt()` | `interrupt()` |
| init `slash_commands` / agents / MCP | `commands`, capability flags |

Anything the SDK does not expose is absent from the driver's capabilities. The
frontend hides that control. We do not synthesize DSH context, tools, model
metadata, or permission decisions on Claude Code's behalf.

## Driver contract

- `create()` / `resume()` establish a driver session and persist
  `HarnessSessionState`.
- `send()` runs one turn and streams `HarnessEvent`s.
- `approve()` answers a pending request; the turn remains open until answered.
- `interrupt()` cancels the current turn.
- `models()` returns the driver's own catalog.
- `capabilities` is the feature contract for the UI.

## Kernel contract

`SessionKernel` stores and transports generic events. It has no prompt
assembly, tool registry, model catalog, permission policy, preset, command,
skill, or title service. Those are driver concerns.

## Acceptance

A task run in a terminal Claude Code session and the same task entered in the
DSH frontend must produce the same driver behavior: same model selection, same
prompt/context ownership, same tool/approval sequence, same permission mode,
same native session, and equivalent transcript. The frontend is only the
renderer.

## Migration

1. Land this contract (types only).
2. Implement `ClaudeCodeDriver` over the SDK; emit generic events; own models,
   approvals, permissions, state.
3. Implement the generic host session runtime/kernel and route `claude-code`
   sessions to it; stop using `ReactLoopAgent`/`LlmAdapter` for CC.
4. Add the generic frontend renderer and per-driver UI manifest; remove DSH
   preset/permission/skill/command/model controls from CC sessions.
5. Port `CodexDriver` to the same contract; keep `StandardDriver` as the DSH
   native implementation.
6. Durable driver state, resume/fork, Remote capability API, parity tests.
