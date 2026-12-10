# Codex harness driver

Black-box `HarnessDriver` over `codex exec --json`. Codex owns its loop,
prompt/context, tools, sandbox, model, and native thread. The driver maps JSONL
item events to generic `HarnessEvent`s, maps permission modes to Codex sandbox
modes, and keeps the native thread id for resume. Codex exec has no interactive
approval surface, so `approvals` is false.

Verified directly: model catalog, a text turn, and usage. Network reconnects
surface as driver `error` events without failing the turn.
