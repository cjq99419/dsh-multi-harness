# DSH Mesh Architecture

DSH Mesh extends upstream DeepSeek Harness (DSH) so multiple external agent harnesses (Claude Code, Codex, Antigravity, and any future `HarnessDriver`) run side by side with DSH's native Standard loop — while keeping the upstream DSH core virtually untouched.

## Design Invariant: Single Kernel Seam, Pure Plugin Runtime

Compared to upstream DSH, **the only kernel change** is extending `@deepseek-ai/dsh-agent`'s `AgentRegistry` from a single factory slot (`setFactory`) to a multi-factory registry (`registerFactory` + `ownsSession` resume routing):

```text
DSH Shell (Web/Desktop UI, SessionController, SessionStore, Workspace, Approval)
                          │
                          │ depends only on @deepseek-ai/dsh-agent
                          │ (AgentRegistry / AgentFactory / Agent)
         ┌────────────────┴────────────────┐
         ▼                                 ▼
packages/core/agent-loop           packages/harness/runtime (standalone Cordis plugin)
(100% upstream, 0 diff)             ├─ Host: DriverAgentFactory (implements AgentFactory)
 └─ ReactLoopAgent                  │   ├─ DriverAgent (implements Agent directly)
     └─ ctx.llm / tools / prompt    │   ├─ HarnessSessionStore (ctx.storageDomain)
                                    │   └─ HarnessRuntimeService (@Remote namespace 'harness')
                                    │       ├─ ClaudeCodeDriver (@deepseek-ai/dsh-harness-claude-code)
                                    │       ├─ CodexDriver (@deepseek-ai/dsh-harness-codex)
                                    │       └─ AntigravityDriver (@deepseek-ai/dsh-harness-antigravity)
                                    └─ Client: mounts ./remote via ctx.remote.$mount()
                                        ├─ conversation.hero.agentPreset (HarnessChip + conditional Standard preset)
                                        ├─ conversation.input.model (per-harness model catalog)
                                        └─ conversation.session.header.actions (external harness badge)
```

### Zero-Diff Upstream Packages

Because external harnesses implement `AgentFactory` + `Agent` independently instead of running inside `ReactLoopAgent` or posing as fake `LlmAdapter`s:

- `packages/core/agent-loop`: **0 diff** vs upstream (no `nativeContext` skip branches, no driver imports).
- `packages/llm/llm`: **0 diff** vs upstream (no `toolExecution: 'adapter'` hooks, no model pollution in `ctx.llm`).
- `packages/core/session` & `packages/session/session-format*`: **0 diff** vs upstream (session bindings and native `driverSessionId`s are persisted in `ctx.storageDomain`).
- `packages/api/session-controller` & `packages/api/remotes`: **0 diff** vs upstream.
- `packages/client/ui-agent-preset`, `ui-conversation`, `ui-model-selection`, `ui-workspace`: **0 diff** vs upstream.

## Adding a New External Harness Driver

1. Implement `HarnessDriver` from `@deepseek-ai/dsh-harness-interface` in a new package under `packages/harness/<name>/`.
2. Pass an instance into `HarnessRuntimeService` (or call `ctx.harnessRuntime.mountDriver(driver)` from your own Cordis plugin).
3. It automatically gains an independent `DriverAgentFactory`, `DriverAgent`, durable `driverSessionId` cold resume across restarts, per-driver model discovery/selection, permission preset bridging, approval/question bridging, and UI controls.

## Multi-Agent Industry Research & Mesh Roadmap

For the 2025–2026 multi-agent engineering research summary and DSH Mesh's phased evolution roadmap (P1 Worktree convergence & contract verification gates, P2 cross-engine adversarial review & arena racing, P3 attention inbox & budget guardrails, P4 shared blackboard & A2A interoperability), see [MESH_ROADMAP.md](MESH_ROADMAP.md).
