# Harness parity record

The same task is run through the terminal tool and through the generic frontend
drivers. Both sides use the same closed-source harness or DSH ACP process; the
frontend only renders generic `HarnessEvent`s.

## Claude Code

Terminal:

```sh
cd <workspace>
claude -p "只回复 OK 两个字母，不要调用工具。" --output-format text
# OK  (warning: [claude-code:unrecognized_model] {"model":"deepseek-flash[1m]"})
```

Frontend driver (`claude-code` session via the harness web API):

```text
events: session/opened, user/message, turn/started, usage, message/completed, turn/ended
message/completed content: reasoning + text "OK"
```

The final answer matches; the driver additionally reports Claude's reasoning
block. A Write tool turn produces `tool/call` + `approval-request`; selecting
allow executes the write and the turn completes. This matches Claude Code's
interactive permission behavior.

## Codex

Terminal and driver both use `codex exec --json` with the same cwd/model. The
frontend driver returned a text turn `OK` with usage. Codex's network reconnect
messages arrive as driver `error` events while the turn continues. `codex exec`
has no interactive approval surface, so the driver advertises `approvals:false`.

## Standard DSH (ACP)

The standard driver starts `dsh --profile acp` and speaks public ACP. The same
prompt returned `OK` in a text turn. A Bash tool turn created a file and
reported `tool/call` + `tool/result`; DSH's own sandbox decided whether to ask.
The ACP session id is persisted and reused for resume.

## Ownership boundary

- Driver: model catalog/selection, prompt/context, tools, approvals,
  permissions, commands/skills, title policy, native session state.
- Kernel/frontend: session identity, durable generic event log, transport,
  cancellation, generic rendering.
- DSH's `ReactLoopAgent`, system prompt, tool registry, presets, permissions,
  model registry, and title service are not used by external drivers.
