# Generic harness session kernel

Durable shared runtime between the DSH-style frontend and harness drivers.

- Owns session identity, driver state (`state.json`), durable event log
  (`events.jsonl`), turn serialization, subscriptions, and close.
- Never assembles prompts, injects context, resolves tools, selects models, or
  decides permissions. Those belong to the driver.
- Registers `HarnessDriver` implementations and exposes `HarnessUiManifest`
  plus the driver-owned model catalog.
- `send()` appends a `user/message` event, streams every driver event to the
  durable log and subscribers, and persists `session/state` updates.

Verified against the Claude Code driver: create, text turn, subscription,
durable log, and resume after a new kernel instance.
