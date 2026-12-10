# Claude Code harness driver

Black-box `HarnessDriver` over the public Claude Agent SDK. It owns the Claude
Code session, model catalog, permissions, approvals, tool events, and durable
native session id. It does not use DSH's agent loop, system prompt, tools, model
registry, presets, permissions, titles, or skills.

The DSH frontend consumes only `HarnessEvent`s from
`@deepseek-ai/dsh-harness-interface`; the session kernel stores/transports those
events. Claude Code is closed source, so unsupported SDK capabilities are
declared `false` instead of being synthesized.

Verified directly against the SDK: model discovery, a text turn, a tool call
and result, a `canUseTool` approval request/decision, usage, and a resumed
second turn.
