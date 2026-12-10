# DSH Multi Harness

DSH Multi Harness (`dsh-multi-harness`) is an unofficial community fork of [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) that adds a generic harness contract and independent Claude Code and Codex drivers while keeping the DSH native Chat UI.

## Architecture

```text
DSH native Chat UI
        │  DSH turn/step/assistant/tool/approval/title events
        ▼
NativeHarnessAdapter
        │  HarnessDriver / HarnessEvent contract
        ├── ClaudeCodeDriver   (Claude Agent SDK)
        ├── CodexDriver        (codex exec --json)
        └── AntigravityDriver  (agy -p --output-format stream-json)
```

The standard DSH loop remains the default `Standard (DSH)` harness. External harnesses own their
models, prompt/context, tools, approvals, permissions, commands and durable native session state;
the shared layer owns session identity, persistence, transport, cancellation and event rendering.

## Packages added by this fork

- `packages/harness/interface` — versioned driver/session/event/kernel contracts and UI manifest.
- `packages/harness/claude-code` — black-box Claude Agent SDK driver.
- `packages/harness/codex` — black-box Codex CLI driver.
- `packages/harness/antigravity` — black-box Antigravity CLI (`agy`) driver.
- `packages/harness/kernel` — durable generic session kernel.
- `packages/harness/standard` — DSH ACP driver for the generic harness service.
- `packages/harness/web` — development-only generic HTTP/SSE surface, not a product entry.
- `packages/core/agent-loop/src/native-harness-adapter.ts` — native DSH UI bridge for the new drivers.

## Status

The native bridge has been exercised with Claude Code and Codex text turns, native titles, native
approval cards, and tool-result rows folded into the completed process. Remaining work includes
external command-menu registration, a fully self-contained Codex platform package, and the final
parity matrix. See `packages/harness/interface/NATIVE_PARITY.md`.

## Build

The fork’s whale mark appears in the native sidebar, browser tabs, and app launcher icons. Desktop tile SVGs live in `apps/desktop/resources/`. After changing the tiles, export their corresponding PNGs and run `pnpm --filter @deepseek-ai/dsh-web-frontend run render:app-icons` and `pnpm --dir apps/desktop run render:tray-icon` to refresh the Web install and Windows tray assets.

Follow the upstream developer instructions. The additional workspace packages are picked up by the
existing `pnpm run build` and desktop packaging flow.
