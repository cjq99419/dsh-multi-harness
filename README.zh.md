<div align="center">

<img src="apps/desktop/resources/icon.svg" alt="DSH Multi Harness Logo" width="112" height="112" />

# DSH Multi Harness

**一处驾驭多引擎 · One Workspace, Every Agent**

[![Release](https://img.shields.io/github/v/release/cjq99419/dsh-multi-harness?include_prereleases&style=flat-square&color=7564FF&label=Release)](https://github.com/cjq99419/dsh-multi-harness/releases/latest) [![macOS arm64 DMG](https://img.shields.io/badge/macOS_Apple_Silicon-DMG_Installer-252050?style=flat-square&logo=apple&logoColor=white)](https://github.com/cjq99419/dsh-multi-harness/releases/latest) [![Engines](https://img.shields.io/badge/Agents-Claude_Code_%7C_Codex_%7C_Antigravity_%7C_DSH-6451EB?style=flat-square)](#engine-matrix) [![Architecture](https://img.shields.io/badge/Architecture-Cordis_%C2%B7_Single_Kernel_Seam-0ea5e9?style=flat-square)](#architecture) [![License](https://img.shields.io/badge/License-MIT-22c55e?style=flat-square)](LICENSE)

[核心亮点](#highlights) · [架构全景](#architecture) · [交互时序](#turn-lifecycle) · [引擎矩阵](#engine-matrix) · [快速开始](#run) · [包结构](#package-map)

</div>

[English](README.md) | 中文

DSH Multi Harness（`dsh-multi-harness`）是基于 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（`dsh`）的非官方社区分支，在保留 DSH 原生全插件 Chat UI、工作区与会话持久化底座的同时，以**单一内核扩展点 + 独立 Cordis 插件组**的方式原生接入 **Claude Code**、**Codex** 与 **Antigravity（`agy`）** 三大外部 Agent 引擎。多 Harness 架构细节与协议设计见 [MULTI_HARNESS.md](MULTI_HARNESS.md)。

与上游 DeepSeek Harness 一样，本项目构建于**一切皆插件**的架构之上，由 [Cordis](https://github.com/cordiverse/cordis) 驱动，其设计参见论文 [_A Programming Paradigm for Spatiotemporal Composability_](https://arxiv.org/abs/2608.25512)，上游文档见 [DeepSeek Harness Docs](https://deepseek-harness.github.io/deepseek-harness/)。

<a id="highlights"></a>

## ✨ 核心亮点

| 维度 | 设计与能力 |
| :--- | :--- |
| **🧩 单一内核扩展点** | 相对上游 DSH 核心仅扩展 1 个文件（[packages/core/agent/src/index.ts](packages/core/agent/src/index.ts) 的 `AgentRegistry` 多工厂路由），上游 `agent-loop`、`session`、`llm`、`workspace` 与聊天主壳保持零侵入，便于长期同步上游更新 |
| **🤖 四大引擎同台协作** | **Claude Code**（Agent SDK）、**Codex**（`app-server` 持久通道）、**Antigravity**（`agy` stream-json）与 **DSH Standard** 并排运行，支持按会话自由切换引擎、模型与权限模式 |
| **🖼️ 完整流式与附件透传** | 统一实时流式文本与思考过程（reasoning）、工具调用卡片（Shell / 文件修改 / MCP / 搜索）、交互式权限审批与图片/文件附件透传，并落盘为标准 V4 会话日志支持跨重启冷恢复 |
| **🎛️ 引导向导与图形化配置** | 桌面端/Web 首次启动自动进入多 Agent 初始化向导；设置页提供表格化总览与展开式表单，支持图形化配置 CLI 路径、脱敏 API Key、API Base URL、默认模型及自定义环境变量表，保存即实时探测生效 |
| **📦 开箱即用与数据隔离** | 提供 Apple Silicon 原生 `.dmg` 桌面安装包，默认使用 `~/.dsh-multi` 隔离配置与会话数据，与官方 `~/.dsh` 互不干扰 |

<a id="architecture"></a>

## 🏗️ 架构全景

DSH Multi Harness 的核心原则是**“极简内核 seam + 纯插件多引擎运行时”**：每个外部引擎都作为黑盒保留自身的 Agent Loop、工具链、Prompt 与上下文策略，仅通过统一的 `HarnessDriver` / `HarnessEvent` 协议接入 DSH 的会话内核与原生 UI。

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

## 🔄 会话执行与冷恢复时序

从用户在输入框选择引擎、发送带附件的消息，到审批工具调用、实时流式渲染，再到重启桌面端后的会话冷恢复，全链路通过标准化事件贯通：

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

## 🎛️ 插件 Slot 拼装与实时配置流

客户端通过 `@deepseek-ai/dsh-harness-runtime/client` 动态挂载进 DSH 的 Cordis Slot 体系，配置变更无需重启即可热更新到运行中的驱动实例：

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

## 📊 引擎能力矩阵

| 能力项 | DSH (Standard) | Claude Code | Codex | Antigravity (`agy`) |
| :--- | :---: | :---: | :---: | :---: |
| **底层接入方式** | DSH 原生 Loop (`ctx.llm`) | `@anthropic-ai/claude-agent-sdk` | `codex app-server` (JSON-RPC) | `agy --output-format stream-json` |
| **实时流式回复 & 思考** | ✅ | ✅ | ✅ | ✅ |
| **工具调用可视化卡片** | ✅ | ✅ | ✅ | ✅ |
| **交互式审批 / 问答** | ✅ | ✅（含 `AskUserQuestion`） | ✅（命令与补丁审批） | 权限模式控制 |
| **多权限模式切换** | ✅ | ✅（6 种原生模式） | ✅（Read-only / Workspace / Full） | ✅（Plan / Accept-edits / Auto / Full） |
| **图片 / 文件附件透传** | ✅ | ✅ | ✅ | ✅ |
| **跨重启会话冷恢复** | ✅ | ✅（`--resume`） | ✅（原生 `thread_id`） | ✅（`--conversation`） |
| **图形化表格配置** | ✅（API Key / 模型页直达） | ✅（CLI 路径 / Key / Base URL / 环境变量） | ✅（CLI 路径 / Key / Base URL / 环境变量） | ✅（CLI 路径 / Key / Base URL / 环境变量） |

<a id="package-map"></a>

## 🗂️ 多引擎包结构

| 路径 | 职责说明 |
| :--- | :--- |
| [packages/core/agent](packages/core/agent/src/index.ts) | 唯一内核扩展：`AgentRegistry` 多工厂注册表与会话归属路由 |
| [packages/harness/interface](packages/harness/interface/src/index.ts) | 传输无关的 `HarnessDriver`、`HarnessEvent`、`HarnessDriverConfig` 与 `HarnessDiagnostics` 协议定义 |
| [packages/harness/runtime](packages/harness/runtime/src/index.ts) | 全栈 Cordis 插件：Host 侧工厂/会话绑定/持久化配置/诊断 RPC + Client 侧 Slot 注入、初始化向导与表格配置 UI |
| [packages/harness/claude-code](packages/harness/claude-code/src/index.ts) | Claude Code 黑盒驱动（Agent SDK 流式事件、审批与问答桥接） |
| [packages/harness/codex](packages/harness/codex/src/index.ts) | Codex 黑盒驱动（`app-server` 持久协议、附件透传、本地/内置二进制自动解析） |
| [packages/harness/antigravity](packages/harness/antigravity/src/index.ts) | Antigravity（`agy`）黑盒驱动（NDJSON 流式事件、模型发现与对话恢复） |
| [packages/bundle/web-app](packages/bundle/web-app/cordis.patch.yml) | 默认挂载 `harness-runtime` 插件并禁用上游品牌覆盖与阻塞弹窗 |

## 🛡️ 项目状态与安全说明

DSH Multi Harness 已可用于日常多引擎开发工作流，完整支持 **Claude Code**、**Codex**、**Antigravity** 与 **DSH (Standard)** 的实时流式输出、工具执行、权限模式切换、附件透传与跨重启会话冷恢复。由于上游 DeepSeek Harness 仍处于 `0.2.x` 预稳定版本，部分内部插件 API 可能随上游演进调整。

运行本项目前，请阅读[安全说明](SAFETY.zh.md)。

<a id="run"></a>

## 🚀 运行

### 下载桌面端安装包（推荐）

前往 [GitHub Releases](https://github.com/cjq99419/dsh-multi-harness/releases/latest) 直接下载最新版本的 macOS（Apple Silicon / `arm64`）`.dmg` 安装包（已内置完整 Node、pnpm、Web 与 Office 运行时以及解包后的 Codex 二进制，拖入 `Applications` 即可启动）。

由于社区构建采用 ad-hoc 签名、未经 Apple 公证，从浏览器下载并拖入「应用程序」后，在终端执行一次以下命令解除 macOS Gatekeeper 隔离标记即可直接打开：

```sh
xattr -dr com.apple.quarantine "/Applications/DSH Multi Harness.app"
```

桌面端默认将配置与会话存放在 `~/.dsh-multi`，与官方 `~/.dsh` 相互隔离；首次启动会自动弹出多 Agent 初始化向导，可按需只配置你想用的引擎。

<a id="run-from-source"></a>

### 从源码运行

前置环境要求：

- **Node.js `^24.22.3 || >=26.13.1`**（需包含 Node-API 开发头文件以编译原生插件）与 **`pnpm@11.28.5`**。
- **各 Harness CLI 与登录鉴权**（按需安装你要使用的驱动，也可以启动后在「设置 → Agent 引擎」中图形化配置路径、API Key 与代理环境变量）：
  - **Standard (DSH)**：配置 `DEEPSEEK_API_KEY` 或登录 DeepSeek 账号。
  - **Claude Code**：安装并登录 `claude` CLI（位于 `PATH` 或 `~/.local/bin/claude`），或配置 `ANTHROPIC_API_KEY`。
  - **Codex**：安装并登录 `codex`（自动依次查找自定义路径、`PATH`、macOS `/Applications/ChatGPT.app` 与内置 `@openai/codex`），或配置 `OPENAI_API_KEY`。
  - **Antigravity**：安装并登录 `agy` CLI（位于 `PATH` 或 `~/.local/bin/agy`）。

如需从仓库源码运行 Web UI：

```sh
git clone https://github.com/cjq99419/dsh-multi-harness.git
cd dsh-multi-harness
pnpm install
pnpm run build
pnpm dsh web
```

`pnpm run build` 会准备仓库产物。`pnpm dsh web` 会直接使用这些已构建产物，默认在 `http://127.0.0.1:3080` 启动 Web UI、在终端打印带签名的 `http://127.0.0.1:<port>/?token=...` 访问链接并在本机打开默认浏览器。传入 `--no-open` 可仅运行服务器而不自动打开浏览器，随后通过终端打印的 `?token=...` 链接访问（未鉴权直接访问 `/` 会返回 HTTP 401）。详见 [Web UI 指南](docs/user/guide/index.zh.md)。

启动桌面开发模式或本地打包 macOS 安装包（`DSH Multi Harness`）：

```sh
pnpm run dev:desktop
pnpm run package:desktop:mac:arm64:unsigned
```

## 💬 上游社区与支持

- 通过 [GitHub Discussions](https://github.com/deepseek-ai/deepseek-harness/discussions) 提交上游反馈或 bug 报告。
- 为你的插件仓库添加 [`dsh-plugin`](https://github.com/topics/dsh-plugin) 话题，便于被发现。
- 欢迎加入 DeepSeek Harness 企微群！扫描下方二维码填写入群问卷，小助手会定期发送入群邀请。

<table>
  <thead>
    <tr>
      <th align="center">入群问卷</th>
      <th align="center">微信公众号</th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td align="center"><a href="https://trtgsjkv6r.feishu.cn/share/base/form/shrcnIt5twSVdLGD52KJBckGCgg"><img src="https://cdn.deepseek.com/harness/readme/community-wecom-survey.png" alt="DeepSeek Harness 入群问卷二维码" width="180" height="180"></a></td>
      <td align="center"><img src="https://cdn.deepseek.com/harness/readme/community-wechat-official-account.png" alt="DeepSeek Harness 团队微信公众号二维码" width="180" height="180"></td>
    </tr>
  </tbody>
</table>

## 🤝 参与贡献

参见 [CONTRIBUTING.md](CONTRIBUTING.zh.md)。

## 🛠️ 开发

请先阅读[开发指南](docs/development.zh.md)与[架构文档](docs/architecture.zh.md)。

`pnpm run dev:web` 会在一个终端里完成构建、启动，并在源码修改时重建 client bundle；`make help` 列出 Web 与 Desktop 对应的 Make target。完整表格见开发指南的「应用命令」一节。

面向 agent：请遵循 [AGENTS.md](AGENTS.md)。

## 📚 引用

```bibtex
@misc{deepseek-harness2026,
  title={DeepSeek Harness: Everything is a Plugin},
  author={DeepSeek-AI},
  year={2026},
  publisher={GitHub},
  howpublished={\url{https://github.com/deepseek-ai/deepseek-harness}},
}
```

## 📄 许可证

[MIT](LICENSE)

第三方依赖及其许可证见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
