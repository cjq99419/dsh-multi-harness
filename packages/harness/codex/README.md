# Codex harness driver

Black-box `HarnessDriver` over `codex app-server --listen stdio://`. Codex owns its loop, prompt/context, tools, sandbox, model, and native thread. Each session keeps one persistent `codex app-server` child process across turns, resumes native threads via `thread/resume`, discovers models via `model/list`, forwards image and file attachments via `localImage`/`image`/`mention` turn inputs, and bridges interactive command, file-change, and user-input approval requests (`approvals: true`).
