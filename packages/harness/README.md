# DSH Multi Harness

```text
DSH frontend (native right-sidebar panel / generic web page)
        │  HarnessDriver / HarnessEvent / SessionKernel contracts
        ▼
┌────────────────────┬────────────────────┬────────────────────┐
│ Standard (DSH)     │ Claude Code        │ Codex              │
│ dsh --profile acp  │ Claude Agent SDK   │ codex exec --json  │
└────────────────────┴────────────────────┴────────────────────┘
```

## Packages

- `interface` — versioned contracts, event union, driver/session/kernel, UI manifest.
- `kernel` — durable session identity, driver state, event log, transport, cancel.
- `claude-code` — black-box Claude Agent SDK driver.
- `codex` — black-box `codex exec --json` driver.
- `standard` — standard DSH driver over the public ACP stdio app.
- `web` (not a workspace package) — generic HTTP/SSE server and DSH-style page.

## Run

```sh
DSH_HOME=~/.dsh-multi HARNESS_WEB_PORT=8799 \
  node --import tsx packages/harness/web/src/server.ts
```

The standard driver expects an `acp` profile under the same DSH home:

```json
{ "dsh": { "profile": { "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-acp-app"] } } }
```

The DSH Multi Harness app embeds the generic surface as a native right-sidebar tab and calls
the same HTTP/SSE API.

## Boundaries

Driver owns: models/selection, prompt/context, tools, approvals, permissions,
commands/skills, title policy, native session state.

Kernel/frontend owns: session identity, durable generic event log, transport,
cancellation, generic rendering.

External drivers never use DSH's `ReactLoopAgent`, system prompt, tool registry,
presets, permission presets, model registry, or title service. The standard DSH
driver keeps DSH's own behavior through ACP.

## Verification

- `pnpm run build` — 10/10 gates.
- Terminal Claude Code and the `claude-code` driver both returned `OK` for the
  same prompt.
- Standard ACP text/tool turns and Claude Code Write approvals verified.
- Native right-sidebar panel: three drivers, sessions, models, permissions,
  tool cards, approval cards, composer, SSE.
