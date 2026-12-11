<div align="center">

<img src="apps/desktop/resources/icon.svg" alt="DSH Multi Harness Logo" width="112" height="112" />

# DSH Multi Harness

**One Workspace, Every Agent · 一处驾驭多引擎**

[![Release](https://img.shields.io/github/v/release/cjq99419/dsh-multi-harness?include_prereleases&style=flat-square&color=7564FF&label=Release)](https://github.com/cjq99419/dsh-multi-harness/releases/latest) [![macOS arm64 DMG](https://img.shields.io/badge/macOS_Apple_Silicon-DMG_Installer-252050?style=flat-square&logo=apple&logoColor=white)](https://github.com/cjq99419/dsh-multi-harness/releases/latest) [![Engines](https://img.shields.io/badge/Agents-Claude_Code_%7C_Codex_%7C_Antigravity_%7C_DSH-6451EB?style=flat-square)](#engine-matrix) [![Architecture](https://img.shields.io/badge/Architecture-Cordis_%C2%B7_Single_Kernel_Seam-0ea5e9?style=flat-square)](#architecture) [![License](https://img.shields.io/badge/License-MIT-22c55e?style=flat-square)](LICENSE)

[Highlights](#highlights) · [Architecture](#architecture) · [Turn Lifecycle](#turn-lifecycle) · [Engine Matrix](#engine-matrix) · [Quick Start](#run) · [Packages](#package-map)

</div>

English | [中文](README.zh.md)

DSH Multi Harness (`dsh-multi-harness`) is an unofficial community fork of [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`) that keeps the native full-plugin Chat UI, workspaces, and durable session engine while mounting independent **Claude Code**, **Codex**, and **Antigravity (`agy`)** drivers through a **single kernel seam plus standalone Cordis plugins**. See [MULTI_HARNESS.md](MULTI_HARNESS.md) for architectural notes and protocol details.

Like upstream DeepSeek Harness, it is built on an **everything-is-a-plugin** architecture powered by [Cordis](https://github.com/cordiverse/cordis), whose design is described in [_A Programming Paradigm for Spatiotemporal Composability_](https://arxiv.org/abs/2608.25512). Upstream documentation lives at [DeepSeek Harness Docs](https://deepseek-harness.github.io/deepseek-harness/).

<a id="highlights"></a>

## ✨ Highlights

| Area | Design & Capabilities |
| :--- | :--- |
| **🧩 Single Kernel Seam** | Modifies only one core file relative to upstream DSH ([packages/core/agent/src/index.ts](packages/core/agent/src/index.ts) multi-factory `AgentRegistry`), keeping upstream `agent-loop`, `session`, `llm`, `workspace`, and chat chrome zero-diff for clean upstream rebases |
| **🤖 Four Engines Side by Side** | Runs **Claude Code** (Agent SDK), **Codex** (`app-server` persistent channel), **Antigravity** (`agy` stream-json), and **DSH Standard** together with per-session switching of harness, model, and permission mode |
| **🖼️ Streaming, Approvals & Attachments** | Unifies live text and reasoning deltas, tool call cards (shell, file patches, MCP, search), interactive approvals, image/file attachment forwarding, and durable V4 session logs with cross-restart cold resume |
| **🎛️ Setup Wizard & Graphical Table Config** | Launches straight into a first-run multi-agent setup wizard and provides a graphical Settings table with expandable forms for CLI path, redacted API key, API base URL, default model, and editable environment variables with live re-probing |
| **📦 Ready-to-Install Desktop App** | Ships an Apple Silicon macOS `.dmg` installer and isolates profiles and sessions under `~/.dsh-multi` so official `~/.dsh` data stays untouched |

<a id="architecture"></a>

## 🏗️ System Architecture

DSH Multi Harness follows a **minimal kernel seam + pure plugin multi-harness runtime** design: every external agent keeps its own loop, prompt, context, and native tools as a black box, speaking only the generic `HarnessDriver` / `HarnessEvent` protocol to the DSH kernel and UI.

```mermaid
flowchart TB
    subgraph UI["Desktop / Web UI Layer (DSH Shell + Cordis Slots)"]
        direction LR
        Brand["Brand & Sidebar\nsidebar.brand.* / hero.brand.mark"]
        Wizard["First-Run Setup Wizard\nsettings.onboarding"]
        Settings["Graphical Config Table\nsettings.section (harnesses)"]
        Chat["Unified Chat UI\nHarnessChip · ModelSelect · Approvals · Attachments"]
    end

    subgraph Transport["Transport & Persistence (100% Upstream)"]
        direction LR
        RPC["Typert RPC Channel\nctx.remote.harness.*"]
        V4["Session V4 Durable Log\nCold resume & timeline replay"]
    end

    subgraph Kernel["Single Kernel Seam (packages/core/agent)"]
        Registry["AgentRegistry Multi-Factory Router\nregisterFactory() + ownsSession()"]
    end

    subgraph Native["Native DSH Track (Zero Diff)"]
        Loop["packages/core/agent-loop\nReactLoopAgent · ctx.llm · Tools · Presets"]
    end

    subgraph Plugin["Standalone Multi-Harness Runtime (packages/harness/runtime)"]
        direction TB
        Service["HarnessRuntimeService\nDiscovery · Model catalogs · Diagnostics · Live config"]
        Factory["DriverAgentFactory & DriverAgent\nEvent bridge · Permission mapping · Attachments"]
        Stores["Durable Storage (storageDomain)\nHarnessSessionStore · HarnessConfigStore"]
    end

    subgraph Drivers["Black-Box Drivers (packages/harness/*)"]
        direction LR
        CC["ClaudeCodeDriver\nClaude Agent SDK"]
        CX["CodexDriver\nCodex app-server JSON-RPC"]
        AGY["AntigravityDriver\nagy CLI stream-json"]
        EXT["Custom HarnessDriver\nPlug in via shared interface"]
    end

    UI --> RPC
    Chat --> V4
    RPC --> Service
    Chat --> Registry
    Registry -->|"standard"| Loop
    Registry -->|"external harness"| Factory
    Service --> Factory
    Service --> Stores
    Factory --> Stores
    Factory --> V4
    Factory --> CC
    Factory --> CX
    Factory --> AGY
    Factory -.-> EXT

    style Kernel fill:#ede9fe,stroke:#7564ff,stroke-width:2px,color:#1e1b4b
    style Plugin fill:#eef2ff,stroke:#6451eb,stroke-width:1.5px,color:#1e1b4b
    style Drivers fill:#ecfdf5,stroke:#10b981,stroke-width:1.5px,color:#064e3b
    style Native fill:#f8fafc,stroke:#94a3b8,stroke-width:1px,color:#334155
    style UI fill:#fff7ed,stroke:#f59e0b,stroke-width:1.5px,color:#7c2d12
```

<a id="turn-lifecycle"></a>

## 🔄 Turn Execution and Cold Resume Sequence

Every user turn — from engine selection and attachment forwarding to interactive tool approval, streaming deltas, durable V4 logging, and cross-restart cold resume — flows through one unified lifecycle:

```mermaid
sequenceDiagram
    autonumber
    actor User as User (Desktop / Web)
    participant Shell as DSH Chat UI & HarnessChip
    participant Runtime as HarnessRuntimeService / DriverAgent
    participant Store as Session V4 + HarnessSessionStore
    participant Driver as External Driver (Claude / Codex / Antigravity)

    User->>Shell: Select harness & model, send prompt (+ optional attachments)
    Shell->>Runtime: switchBlankSession / submit turn
    Runtime->>Driver: create() or resume(driverSessionId)
    Driver-->>Runtime: session/opened + native thread/session ID
    Runtime->>Store: Persist DSH SessionId <-> driverSessionId binding

    loop Streaming turn execution
        Driver-->>Runtime: message/delta (reasoning / text)
        Runtime-->>Shell: Stream live reasoning & assistant text
        Driver-->>Runtime: tool/call or approval-request
        opt Interactive approval required
            Runtime-->>Shell: Native approval card / AskUserQuestion
            User->>Shell: Allow / deny / submit answers
            Shell->>Runtime: resolveApproval()
            Runtime->>Driver: approve(decision)
        end
        Driver-->>Runtime: tool/result + usage + turn/ended
        Runtime->>Store: Append durable V4 session events
    end

    Note over User,Driver: After application restart (Cold Resume)
    User->>Shell: Reopen session and continue prompt
    Shell->>Runtime: AgentRegistry.ownsSession() routes to owning driver
    Runtime->>Store: Load persisted driverSessionId and cwd
    Runtime->>Driver: resume() restores native context seamlessly
```

<a id="ui-slots"></a>

## 🎛️ UI Slot Composition and Live Config Loop

The browser half (`@deepseek-ai/dsh-harness-runtime/client`) injects directly into upstream Cordis UI slots, and saving configuration changes applies live to mounted drivers without restarting the app:

```mermaid
flowchart LR
    subgraph ClientSlots["Client UI Slot Contributions"]
        S1["sidebar.brand.mark / name\nUnified whale mark & title"]
        S2["conversation.hero.brand.mark\nCentered home brand mark"]
        S3["conversation.hero.agentPreset\nHarnessChip switcher"]
        S4["conversation.input.model\nPer-harness model catalog"]
        S5["settings.onboarding\nFirst-run multi-agent wizard"]
        S6["settings.section (harnesses)\nGraphical table & env editor"]
    end

    subgraph LiveConfig["Live Configuration & Diagnostics Loop"]
        Save["saveConfig / resetConfig\nTypert Remote RPC"]
        Disk["~/.dsh-multi persistence\nRedacted API key previews"]
        Apply["driver.configure() hot reload\nClear model cache & re-probe"]
        Probe["diagnose() live feedback\nStatus pills · Copy command · Raw details"]
    end

    S5 --> Save
    S6 --> Save
    Save --> Disk
    Save --> Apply
    Apply --> Probe
    Probe --> S5
    Probe --> S6
    Apply -.-> S4

    style ClientSlots fill:#f0f9ff,stroke:#0284c7,stroke-width:1.5px,color:#0c4a6e
    style LiveConfig fill:#f5f3ff,stroke:#7c3aed,stroke-width:1.5px,color:#3b0764
```

<a id="engine-matrix"></a>

## 📊 Engine Capability Matrix

| Capability | DSH (Standard) | Claude Code | Codex | Antigravity (`agy`) |
| :--- | :---: | :---: | :---: | :---: |
| **Transport / Backend** | Native DSH loop (`ctx.llm`) | `@anthropic-ai/claude-agent-sdk` | `codex app-server` (JSON-RPC) | `agy --output-format stream-json` |
| **Streaming Text & Reasoning** | ✅ | ✅ | ✅ | ✅ |
| **Structured Tool Cards** | ✅ | ✅ | ✅ | ✅ |
| **Interactive Approvals / Questions** | ✅ | ✅ (incl. `AskUserQuestion`) | ✅ (command & patch approval) | Permission mode controls |
| **Permission Modes** | ✅ | ✅ (6 native modes) | ✅ (Read-only / Workspace / Full) | ✅ (Plan / Accept-edits / Auto / Full) |
| **Image & File Attachments** | ✅ | ✅ | ✅ | ✅ |
| **Cross-Restart Cold Resume** | ✅ | ✅ (`--resume`) | ✅ (native `thread_id`) | ✅ (`--conversation`) |
| **Graphical Table Config** | ✅ (API key / Models link) | ✅ (CLI path / Key / Base URL / Env) | ✅ (CLI path / Key / Base URL / Env) | ✅ (CLI path / Key / Base URL / Env) |

<a id="package-map"></a>

## 🗂️ Multi-Harness Package Map

| Package | Responsibility |
| :--- | :--- |
| [packages/core/agent](packages/core/agent/src/index.ts) | Single kernel seam: multi-factory `AgentRegistry` with session ownership routing |
| [packages/harness/interface](packages/harness/interface/src/index.ts) | Transport-neutral `HarnessDriver`, `HarnessEvent`, `HarnessDriverConfig`, and `HarnessDiagnostics` protocol |
| [packages/harness/runtime](packages/harness/runtime/src/index.ts) | Full-stack Cordis plugin: Host factories, session bindings, config store, diagnostics RPC + Client slot UI, setup wizard, and config table |
| [packages/harness/claude-code](packages/harness/claude-code/src/index.ts) | Black-box Claude Code driver via Claude Agent SDK with streaming, approvals, and `AskUserQuestion` |
| [packages/harness/codex](packages/harness/codex/src/index.ts) | Black-box Codex driver via `codex app-server`, attachment forwarding, and native binary discovery |
| [packages/harness/antigravity](packages/harness/antigravity/src/index.ts) | Black-box Antigravity (`agy`) driver with NDJSON streaming, model discovery, and conversation resume |
| [packages/bundle/web-app](packages/bundle/web-app/cordis.patch.yml) | Mounts `harness-runtime` by default and disables upstream brand override and blocking modal |

## 🛡️ Status and safety

DSH Multi Harness is ready for daily multi-harness workflows across **Claude Code**, **Codex**, **Antigravity**, and **DSH (Standard)**, with full streaming, tool execution, permission modes, attachment forwarding, and cross-restart session persistence. Because upstream DeepSeek Harness is currently on `0.2.x` pre-stable APIs, internal plugin interfaces may still evolve as upstream advances.

Review the [safety notice](SAFETY.md) before running the project.

<a id="run"></a>

## 🚀 Run

### Download Desktop Installer (Recommended)

Download the latest macOS (Apple Silicon / `arm64`) `.dmg` directly from [GitHub Releases](https://github.com/cjq99419/dsh-multi-harness/releases/latest) — it bundles the complete Node, pnpm, Web, Office runtime, and unpacked Codex binary so you can drag **DSH Multi Harness.app** into **Applications** and run immediately.

Because community builds are ad-hoc signed without Apple notarization, run this command once after copying the app to `/Applications` to clear the macOS Gatekeeper quarantine flag:

```sh
xattr -dr com.apple.quarantine "/Applications/DSH Multi Harness.app"
```

The desktop app stores its profiles and sessions under `~/.dsh-multi` by default so it stays isolated from an official `~/.dsh` installation, and launches with the multi-agent setup wizard on first run.

<a id="run-from-source"></a>

### Run from source

Prerequisites:

- **Node.js `^24.22.3 || >=26.13.1`** (full installation with Node-API headers for building the native addon) and **`pnpm@11.28.5`**.
- **Harness CLIs & authentication** (install only the harnesses you plan to use, or configure custom paths, API keys, and proxy env vars graphically under **Settings → Agent harnesses**):
  - **Standard (DSH)**: configure `DEEPSEEK_API_KEY` or sign in with a DeepSeek account.
  - **Claude Code**: install and sign in with the `claude` CLI (`PATH` or `~/.local/bin/claude`), or set `ANTHROPIC_API_KEY`.
  - **Codex**: install and sign in with `codex` (resolved from custom path, `PATH`, macOS `/Applications/ChatGPT.app`, or the bundled `@openai/codex` package), or set `OPENAI_API_KEY`.
  - **Antigravity**: install and sign in with the `agy` CLI (`PATH` or `~/.local/bin/agy`).

To run the Web UI from a repository checkout:

```sh
git clone https://github.com/cjq99419/dsh-multi-harness.git
cd dsh-multi-harness
pnpm install
pnpm run build
pnpm dsh web
```

`pnpm run build` prepares the repository artifacts. `pnpm dsh web` uses those built artifacts without rebuilding, starts the Web UI at `http://127.0.0.1:3080` by default, prints a signed `http://127.0.0.1:<port>/?token=...` entry URL to stdout, and opens it in the default browser for a local launch. Pass `--no-open` to run the server without opening a browser and open the printed `?token=...` URL (bare `/` returns HTTP 401 until authenticated). See [Web UI guide](docs/user/guide/index.md).

To launch or package the desktop app (`DSH Multi Harness`):

```sh
pnpm run dev:desktop
pnpm run package:desktop:mac:arm64:unsigned
```

## 💬 Upstream community and support

- Upstream DeepSeek Harness discussions: [GitHub Discussions](https://github.com/deepseek-ai/deepseek-harness/discussions).
- Add the [`dsh-plugin`](https://github.com/topics/dsh-plugin) topic to your plugin repository for discoverability.
- Join <a href="https://discord.gg/4MrtZUhpxg">DeepSeek Harness Discord community</a>.

## 🤝 Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## 🛠️ Development

Start with the [development guide](docs/development.md) and [architecture documentation](docs/architecture.md).

`pnpm run dev:web` builds, serves, and rebuilds client bundles on source edits in one terminal, and `make help` lists the matching Make targets for Web and Desktop; the guide's application commands section owns the full table.

For agents, follow [AGENTS.md](AGENTS.md).

## 📚 Citation

```bibtex
@misc{deepseek-harness2026,
  title={DeepSeek Harness: Everything is a Plugin},
  author={DeepSeek-AI},
  year={2026},
  publisher={GitHub},
  howpublished={\url{https://github.com/deepseek-ai/deepseek-harness}},
}
```

## 📄 License

[MIT](LICENSE)

Third-party dependencies and their licenses are disclosed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
