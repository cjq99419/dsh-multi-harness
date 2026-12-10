# Standard DSH harness driver

Black-box `HarnessDriver` over the DSH ACP stdio application
(`dsh --profile acp`). DSH owns its model, prompt/context, tools, approvals,
permissions, commands, skills, and durable session. The driver starts the ACP
process, speaks the public ACP protocol, maps updates to `HarnessEvent`s, and
keeps the native ACP session id for resume.

Verified directly: model catalog from ACP config options, a text turn, a tool
call/result, and file creation through the DSH sandbox.
