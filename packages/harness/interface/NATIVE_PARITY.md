# Native DSH UI parity record

All entries below use the DSH native Chat UI. The independent harness server and
its standalone Web page are not product surfaces.

## Claude Code

Terminal:

```sh
cd <workspace>
claude -p "只回复 OK 两个字母，不要调用工具。" --output-format text
# OK
```

Native DSH session, harness `claude-code`:

- transcript: `OK`
- session title: `只回复 OK 两个字母，不要调用工具。`
- driver state: `~/.dsh-multi/harness-native/harness-claude-session-*.json`
- a Write turn produced the native approval card:
  `等待审批 · Claude Code requests permission for this tool call`
  with `拒绝 / 允许一次`; allowing created the file and the turn completed.

## Codex

Native DSH session, harness `codex`:

- transcript: `OK`
- session model: `GPT-5.6 Luna`
- driver state: `~/.dsh-multi/harness-native/harness-codex-session-*.json`
  with a native `driverSessionId`

The packaged Codex CLI currently resolves the vendored launcher from
`app.asar.unpacked` and falls back to the installed ChatGPT Codex CLI. The
platform package still needs to be bundled to remove that machine dependency.

## Standard

The default `Standard (DSH)` session remains the native DSH loop. The ACP
`StandardDriver` is available to the generic harness service but is not routed
through the native DSH Chat UI.

## Known gaps

- Adapter-executed tool calls are persisted, but the native transcript does not
  yet render a full external-tool card; it shows the preparing/running status.
- Driver command catalogs are not yet written into the native slash-command
  registry.
- Codex has no interactive approval surface in `codex exec`.
