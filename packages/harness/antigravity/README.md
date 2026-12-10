# @deepseek-ai/dsh-harness-antigravity

Black-box Antigravity CLI (`agy`) driver implementing `@deepseek-ai/dsh-harness-interface`.

Antigravity owns its agent loop, prompts, tools, models, and durable conversation state. This driver spawns `agy --print --output-format stream-json` per turn, maps NDJSON `init` / `step_update` / `result` events onto generic `HarnessEvent` values, and resumes multi-turn conversations via `--conversation <id>`.
