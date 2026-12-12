# 多 Agent 行业演进调研与 DSH Mesh 长期发展规划

> 版本基线：`dsh-mesh`（2026-12-12）｜ 适用范围：跨引擎调度内核（`@deepseek-ai/dsh-harness-mesh`）、通用驱动协议（`@deepseek-ai/dsh-harness-interface`）与前端监管体验

---

## 一、2025–2026 多 Agent 系统行业实证与长期终局调研

2025 至 2026 年间，软件工程与 AI 系统界对“多 Agent 编排”完成了一次完整的认知纠偏：从早期的“角色扮演群聊式 Swarm 狂热”，快速收敛到**以实证失败率和扩展律为依据的工程终局**。

### 1.1 第一代对等群聊 Swarm 为何普遍失效：三大实证依据

1. **UC Berkeley MAST 失败分类学（2025）**：研究团队对 MetaGPT、ChatDev、Magentic-One、OpenManus 等主流多 Agent 框架的真实执行轨迹进行系统解剖，发现复杂任务下的系统级失败率高达 **41%–87%**，失败并非主要源自单模型智力不足，而是集中于三类结构性问题：
   - **系统设计与规范失控（约 44%）**：步数死循环、缺乏全局终止判据（Termination Blindness）、长对话后需求与约束漂移（Specification Drift）。
   - **跨节点错位与上下文失真（约 32%）**：自然语言来回传话造成语义损耗、工具执行与推理计划脱节、忽略上游/同级交付物约束。
   - **验收缺失与盲目采信（约 24%）**：缺少实质性的确定性测试/校验门禁，下游直接把上一个 Agent 的瑕疵代码当正确前提继续放大。
2. **MIT & Google DeepMind 扩展律实证（*Towards a Science of Scaling Agent Systems*, 2025–2026）**：对 **180+ 种拓扑与配置**的系统评测揭示了两条反直觉规律：
   - **拓扑决定错误放大倍数**：无中心化裁决、让节点对等自由发言的 **Independent / P2P 拓扑**，会把单步错误放大 **17.2×**（相对于优化后的单 Agent 基线）；收束为由主控节点统一约束信息流与状态的 **Centralized 拓扑** 后，错误放大倍数骤降至 **4.4×**。
   - **任务结构决定收益还是倒退**：多 Agent 在**串行紧耦合推理任务**上不仅多消耗 **4×–220×** Token，成功率反而下降 **39%–70%**；只有在**边界清晰可独立分片的并行任务**（如跨模块调研/并行检索，实测最高带来 **+80.8%** 提升）、**上下文压缩探索**、**独立交叉评审**三类场景下才能形成显著正收益。
3. **Cognition 与 Anthropic 的一线生产复盘（*Don't Build Multi-Agents* / 2026 后续复盘 / *Multi-Agent Research System*）**：
   - **隐式语义冲突是并发写代码的头号杀手**：两个并发 Agent 改不同文件时，即便零 Git 文本冲突，也会因各自对接口字段、边界条件、错误处理的**隐式假设分叉**，导致“各自单测全过、合在一起崩溃”。
   - **Anthropic Research 的成功关键不在“聊天”，而在“上下文隔离压缩”**：Lead Agent 掌控主上下文，派出的子 Agent 大多数以**只读、短寿命隔离节点**运行，把海量搜索试错留在子上下文里消化，仅把高信噪比摘要交回主线。

### 1.2 行业正在收敛的 6 条长期架构铁律

| 维度 | 淘汰形态（2024–2025 初） | 收敛终局（2026 及长期） |
| :--- | :--- | :--- |
| **1. 控制拓扑** | 对等自由群聊（P2P Chat Swarm） | **单主控 + 受控 DAG / Hub-and-Spoke**：默认单 Agent 顺畅跑到底，只在可并行分片、隔离探索、跨模型校验时派生受控节点 |
| **2. 读写分离** | 多个 Agent 同目录混写文件 | **多线程智能、单线程合流**：读与探索高并发；写操作隔离在独立 Worktree/沙箱与独立端口环境变量槽中，最终由主控或人类按依赖序单点合流 |
| **3. 通信介质** | 靠冗长自然语言互相转述 | **委派契约 + 共享工件（Contract & Blackboard）**：派单绑定允许改动的文件边界、验收命令（Gate）与结构化产出 Schema，共享事实沉淀在受版本控制或结构化状态中 |
| **4. 模型组合** | 同模型自我检查（Model Monoculture） | **异构编队 + Maker-Checker 对抗验证**：实现者禁止自审；派不同厂商模型在零共享上下文下对抗挑刺，由主控结合真实源码与测试去噪裁决 |
| **5. 人机交互** | 同步盯屏陪聊、逐条点击授权 | **异步决策收件箱（Attention Inbox）**：后台自治跑通确定性校验，把“阻塞审批、提问、冲突 Diff”聚合成带证据包（测试+Diff+耗时）的待办卡片，支持中途插话纠偏（Steer） |
| **6. 协议分层** | 各家私有胶水与耦合脚本 | **MCP + Driver/ACP + A2A 分层**：单 Agent 调工具/读数据走 MCP，IDE/宿主驱动原生引擎走 Driver/ACP，跨组织/跨系统长任务发现与产物交付走 A2A（Agent Card / Task / Artifact） |

### 1.3 主流多 Agent 编码方案横向对比

| 维度 | Claude Code Subagents / Agent Teams | Cursor Background Agents | Codex Parallel / Cloud Agents | Orca | **DSH Mesh（本项目）** |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **引擎异构性** | 单厂商（Claude 生态） | 紧耦合自研编辑器与订阅绑定 | 单厂商（Codex 生态） | 多终端 CLI 外壳编排 | **内核级四引擎同台（Claude / Codex / Antigravity / DSH Standard）** |
| **子 Agent 形态** | Subagent 为独立短暂上下文；Teams 通过共享任务列表协同 | 云端/后台容器沙箱独立运行 | 云端独立工作区并行派发 Best-of-N | 独立工作树 + 邮件 Mailbox + Watchdog | **Workspace 一等公民会话 + 物理身份注入 + 休眠后可无感冷恢复** |
| **Workspace 隔离** | 支持 `--worktree` 隔离子树 | 云端独立克隆容器 | 云端独立隔离容器 | 一等 Orca Worktree 树与父子血缘 | **支持 `new-child` Git Worktree 隔离（待补齐 Diff 预览与合流门禁）** |
| **人工介入深度** | 偏命令行接管，Teams 实验阶段较重 | 强绑定背景卡片看 Diff | 偏异步 PR 输出 | 终端/聊天双面与调度控制台 | **主/子会话均可直接在统一 Chat UI 内接管对话、暂停或脱离（Detach）** |
| **核心短板 / 演进重心** | 跨厂商模型正交互补弱；Teams 成本高 | 高度黑盒化、局部可编程编排弱 | 缺乏本地全工具链异构直连 | 终端形态 Agent 缺少精细统一对话 UI 表达 | **缺 Worktree 合流与契约硬门禁、缺内置异构对抗编排与全局决策收件箱** |

---

## 二、DSH Mesh 现有架构基线审计

对照 [MULTI_HARNESS.md](MULTI_HARNESS.md)、[interface/src/index.ts](packages/harness/interface/src/index.ts) 与 [mesh/src/types.ts](packages/harness/mesh/src/types.ts)，当前 DSH Mesh 的工程底座已经具备高起点：

### 2.1 已构筑的 4 项核心壁垒

1. **真·异构一等公民驱动底座（`dsh-harness-interface` + `dsh-harness-runtime`）**：相比把 Subagent 做成无状态 LLM API 调用的方案，DSH Mesh 通过单一内核接缝挂载了 **Claude Code**、**Codex**、**Antigravity** 与 **DSH Standard** 四套完整 Agent Harness，完整保留原生工具链、思考流、模型选择器、权限预设与重启后冷恢复。
2. **确定性物理身份注入与双通道通信（`mesh/src/index.ts`、`ipc-client.ts`、`mcp-server.ts`、`standard-tools.ts`）**：父在派生子会话时由内核直接注入 `DSH_MESH_*` 会话身份环境变量与签权 IPC 令牌，不依赖不可靠 Prompt 自报身份；Agent 既可调用原生 `mesh_*` MCP 工具，也可使用 `dshm` CLI。
3. **生产级调度状态机与容错机制（`store.ts`、`worktree.ts`、`reader.ts`）**：
   - `MeshRun -> MeshTask (deps DAG) -> MeshDispatch -> MeshMessage (Mailbox)` 持久化状态机；
   - `MeshMutationReceipt` 请求幂等去重；
   - `fenced` 护栏拦截过时 Dispatch 的幽灵上报；
   - `consecutiveFailures` 三次连续失败自动熔断（3-strike circuit breaker）；
   - Watchdog 巡检死锁/失联进程并升级为 `escalated`；
   - `idleReleaseSeconds` 空闲自动休眠释放外部 CLI 子进程且保持会话可随时冷恢复。
4. **透明可接管的一等会话界面（`ui-workspace` + `MeshStatusDock.tsx` + `MeshSettingsSection.tsx`）**：侧边栏通过独立身份槽位 `sidebar.session.row.identity` 清晰标识每个主/子会话的引擎图标，支持平铺与父子折叠嵌套切换、按一等公民粒度独立归档、父会话 Dock 实时追踪子状态，以及人工一键接管或 `detach` 脱离父树。

### 2.2 当前待补齐的 4 处核心断层

1. **Worktree “分得出去、合不回来”**：[worktree.ts](packages/harness/mesh/src/worktree.ts) 目前能创建 `dshm/*` 隔离分支目录，但在 Worker 完成时缺少真实 Git 变更采集（未提交脏区检测、commit 清单、变更文件统计、与基线分支的无损合并预检 `git merge-tree`），父会话 UI 与 `dshm` 均缺乏预览 Diff、一键 Squash/Cherry-pick 合流、冲突自动委派合流以及孤儿 Worktree 安全回收能力。
2. **`dshm done` 缺乏确定性硬门禁**：目前 Worker 上报 `outcome: 'succeeded'` 与 `filesModified` 全靠模型自觉填写；未配置“允许修改路径范围（`allowedPaths`）”与“必跑验收命令（`verifyCommand`）”时，极易产生 Berkeley MAST 所指出的 **Premature Acceptance（未验证即提前报喜）**。
3. **异构多引擎尚未产品化为杀手级原语**：目前需要人类在聊天里手写一长串 Prompt 指导主 Agent“分别去调 Codex 和 Claude Review 并汇总”；缺乏像 `dshm review`（零共享上下文对抗互审）、`dshm race`（多引擎独立 Worktree 竞速实现与对比择优）及引擎能力画像自动路由这样的一等能力。
4. **大规模后台运行缺少集中监管与护栏**：子会话处于 `waiting_approval`（待工具审批）或 `asking`（提问阻塞）时，人类仍需点进子会话处理，多子任务并发时缺乏全局聚合收件箱（Attention Inbox）、Run/Dispatch 级 Token 预算与轮次熔断，以及并行 Worktree 间本地监听端口/临时目录隔离。

---

## 三、DSH Mesh 分阶段演进规划（P1 → P4）

遵循“**先跑通本地闭环验收与合流，再放大异构编队优势，再做规模化监管体验，最后做平台化事件与开放协议**”的原则，规划如下：

---

### 阶段一（P1 · 优先级最高）：Worktree 合流管道与确定性契约门禁

> **核心目标**：让每一次跨 Worktree 写代码委派从“只派不验”升级为**可审计 Diff、可硬校验门禁、可无痛合流回主区、可安全清理回收**的工程闭环。

#### P1-A：契约化任务派单与硬验收门禁（Contract & Gate）
- **数据结构扩展（[types.ts](packages/harness/mesh/src/types.ts)）**：
  - 在 `MeshTask` 与 `dispatch` / `task-create` 指令中增加可选契约 `contract?: MeshTaskContract`：
    - `allowedPaths?: readonly string[]`：声明允许修改的 glob 路径边界；
    - `verifyCommand?: string`（及 `verifyTimeoutMs?: number`）：结项前由 Host 强制执行的确定性检查命令（如测试/类型检查）；
    - `requiredOutputs?: readonly string[]`：要求必须生成或更新的工件路径。
  - 在 `MeshDispatch` 中增加 `verification?: { passed: boolean; exitCode: number; summary: string; outOfScopeFiles?: readonly string[]; dirtyFiles?: readonly string[] }`。
- **执行语义（[index.ts](packages/harness/mesh/src/index.ts)、[worktree.ts](packages/harness/mesh/src/worktree.ts)）**：
  - 当 Worker 调用 `dshm done --outcome succeeded` 时：
    1. 若处于 `--worktree new-child`，Host 先校验 Git 工作区是否残留未提交修改（或按策略自动提示 Worker 提交 / 拒绝空提交结项），并基于 `git diff --name-only <baseRef>...HEAD` 采集**真实改动文件清单**覆盖模型口述清单。
    2. 若声明了 `allowedPaths`，校验真实改动文件是否越界。
    3. 若声明了 `verifyCommand`，在子 Worktree 目录下由 Host 执行命令并截取尾部诊断日志。
    4. **门禁失败处理**：不将 Dispatch 置为 `settled` / Task 置为 `completed`，直接返回结构化拒绝错误与真实校验日志给 Worker，促使其就地修复后重试 `dshm done`（计入保护上限防止无限循环）。

#### P1-B：Worktree 真实状态预览、合流原语与自动回收
- **Host / IPC 原语扩展**：
  - 新增 `dshm worktree diff <dispatchId>` / `merge-preview <dispatchId>`：返回 commit 列表、stat、patch 摘要以及 `git merge-tree` 无损冲突预检结果（不影响主工作区工作目录）。
  - 新增 `dshm worktree merge <dispatchId> [--strategy squash|cherry-pick|ff]` 与 `dshm worktree prune [--dispatch <id>]`：预检通过后安全合入主分支，并在确认干净后回收 Worktree 目录与临时 `dshm/*` 分支；遇到真实冲突时保留分支并允许将冲突文件清单作为新上下文派发合流 Task。
- **UI 联动（[MeshStatusDock.tsx](packages/harness/mesh/src/client/MeshStatusDock.tsx)）**：
  - 子卡片在 `settled` 且关联了 `worktree` 时显示变更文件数与分支状态角标，支持展开查看 Diff 摘要、一键合流到主工作区与清理孤儿 Worktree。
- **阶段验收标准**：
  - 模拟 Worker 越界修改文件或单测失败仍调用 `dshm done --outcome succeeded` 时，Host 稳定拦截并退回失败原因；
  - `git merge-tree` 冲突预检能提前发现两个并行 Worktree 之间的合并冲突而不污染主目录。

---

### 阶段二（P2 · 放大异构王牌）：内置跨引擎编排模式与智能路由

> **核心目标**：把“Claude Code + Codex + Antigravity + DSH Standard 同台”转化为单模型架构根本不具备的**异构对抗质量优势**与**自动选优效率**。

#### P2-A：跨引擎对抗式评审原语（`dshm review`）
- **设计要点**：
  - 新增 `dshm review`（同步支持 `mesh_review` MCP 工具及父会话 Dock 快捷触发）：默认以当前工作区/指定 Dispatch 的 Git Diff 为对象，强制选取**与实现者不同引擎/不同模型**的 2 个评审节点，在 `read-only` 权限与**零相互可见上下文（Zero-Knowledge Isolation）**下并发评审。
  - 每个评审者按统一 Rubric 输出结构化分级发现（`severity: critical | major | minor`、文件行号范围、可复现反例/证据、修复建议）。
  - 主控会话收到全部评审结果后自动做去重、源码核实与裁决汇总，有效消除单模型“自编自审”造成的认知盲区。

#### P2-B：多引擎竞速 Arena 模式（`dshm race`）
- **设计要点**：
  - 针对高难度重构、复杂 Bug 根因定位或 UI/算法多方案探索，提供 `dshm race --engines claude-code,codex --verify "..."`：自动为同一 `MeshTask` 派生 N 个分别运行于独立 `new-child` Worktree 的竞速 Dispatch。
  - 每个分支完成后自动跑相同的 `verifyCommand`；UI 面板或主会话可并排对比各引擎的**通过率、耗时、Token 消耗、改动范围与 Diff 复杂度**，人工或主控择优合流一条分支，自动丢弃其余分支与 Worktree。

#### P2-C：引擎能力画像与故障转移路由（`MeshEngineInfo` 增强）
- **设计要点**：
  - 扩展 [MeshEngineInfo](packages/harness/mesh/src/types.ts#L251-L262)（以及按需补充 [HarnessCapabilities](packages/harness/interface/src/index.ts#L43-L72)），增加能力标签（如 `strengths` / `costTier` / `contextTier`）与实时健康状态（如最近是否命中 `rate_limited` / `quota_exhausted`）。
  - `dshm dispatch` 支持按**角色意图**路由（如 `--role explorer | implementer | verifier` 或备选列表 `--harness codex --fallback claude-code`），当首选引擎认证异常或限流时，结合现有 3-strike 熔断与 `--retry-of` 语义无缝切换备选引擎重放任务。

- **阶段验收标准**：
  - 针对含人为注入隐蔽逻辑缺陷的 Diff 运行 `dshm review`，跨引擎评审在零互相沟通前提下生成结构化独立报告并汇总定位出问题；
  - `dshm race` 能并排完成多引擎独立 Worktree 实现与测试比对，采纳获胜分支后零残留清理失败分支 Worktree。

---

### 阶段三（P3 · 规模化监管体验）：全局决策收件箱、内联审批与预算护栏

> **核心目标**：让用户能像看 PR 队列一样同时驾驭多个异步后台 Run，彻底解决切窗审批疲劳与后台烧 Token 失控问题。

#### P3-A：全局 Mesh 决策收件箱与内联审批/回复
- **全局聚合（`MeshService` + 前端新视图/Dock 升级）**：
  - 将所有活跃与阻塞子会话的三类需人工决断事项统一汇总至 **Mesh Attention Inbox**：
    1. `waiting_approval`（子会话工具调用待授权）；
    2. `asking`（子会话发起的 `dshm ask` 问题）；
    3. `escalated`（Watchdog / 3-strike 熔断升级事件）。
  - **免切窗内联操作**：直接在父会话 [MeshStatusDock](packages/harness/mesh/src/client/MeshStatusDock.tsx) 或全局收件箱中渲染来自子会话的工具命令摘要/Diff 预览，支持**一键批准 / 拒绝**与**直接内联输入回复**，后端通过 Typert `@Remote` 路由到对应子会话（支持休眠会话先冷唤醒再恢复执行）。

#### P3-B：Token/轮次预算护栏与并行环境分区
- **预算计量与强制刹车**：
  - 从各引擎事件流中聚合 `usage` 与耗时至 `MeshDispatch` 和 `MeshRun`；支持通过设置或派单参数配置 `maxTurns` / `maxCostUsd` / `timeoutSeconds` 软硬上限，逼近阈值预警、超限由 Watchdog 安全中止并保留现场。
- **并行 Worktree 环境隔离**：
  - 在 [worktree.ts](packages/harness/mesh/src/worktree.ts) 分配独立 Worktree 时，按规则注入确定性偏移环境变量（如 `DSH_MESH_WORKER_INDEX`、`DSH_MESH_PORT_OFFSET` / `TMPDIR` 独立子目录），避免多引擎并行跑集成测试或 Dev Server 时争抢固定端口或共享临时目录。

- **阶段验收标准**：
  - 子会话触发高危工具审批时，用户在父会话页无需跳转即可完成授权并驱动子会话继续；
  - 预算或超时触达时，Watchdog 确定性终止子进程并向父会话和收件箱投递带上下文现场的 `escalation`。

---

### 阶段四（P4 · 远期平台化）：Run 级共享黑板、事件驱动后台运行与 A2A 互通

> **核心目标**：打通长周期跨会话共享状态、无人值守事件触发与外部 Agent 生态双向互操作。

1. **Run 级结构化共享黑板（Run Blackboard & Typed Artifacts）**：
   - 在 `MeshRun` 下引入轻量版本化工件区（如 Spec 草案、已冻结接口签名、验证结果 JSON），新增 `dshm artifact put/get/list`，使上下游 DAG 任务通过确定性工件指针交接上下文，减少冗余长对话搬运。
2. **与 `schedule` / SSH / Webhook 联动的事件驱动流水线**：
   - 打通 DSH 内置的定时任务与远端执行提供方（SSH / 远端沙箱），让 PR 评审、CI 失败自愈或定时巡检直接拉起后台 `MeshRun`，跑完门禁与跨引擎评审后将成果推送至用户收件箱待拍板合流。
3. **Google / Linux Foundation A2A 协议双向适配**：
   - **入站适配**：实现一个 `A2ADriver`（作为 `@deepseek-ai/dsh-harness-interface` 的新 `HarnessDriver`），让远端部署的外部 Agent 能直接作为 `dshm dispatch` 的调度目标之一；
   - **出站暴露**：可选将本地或服务器部署的 DSH Mesh 能力包装为标准 A2A Agent Card + Task 端点，供外部自动化系统按标准协议委派任务。

---

## 四、供新会话重点评估拍板的 5 个核心架构决策

在开始编码下一阶段之前，建议在新会话中重点对齐以下 5 个边界与取舍问题：

1. **P1 切入粒度问题**：P1 第一期是“**契约硬门禁（`verifyCommand` + `allowedPaths`）与 Worktree Diff 预览 + 一键合流**一起作为一个完整闭环交付”，还是“先做契约硬门禁，再做 UI 合流与冲突处理”？（建议尽量拆成两个连贯的小里程碑，先保证不漏检，再打通一键合入体验。）
2. **版本控制底座演进取舍**：Worktree 合流与冲突预检层，是**专注于标准 Git（`git worktree` + `git merge-tree`）做到极致稳定**，还是要在接口层**预留 Jujutsu（`jj workspace`）一等冲突图适配器**以便将来处理更复杂的多分支即时合流？
3. **契约验收命令的执行与安全边界**：当 `verifyCommand` 在子 Worktree 运行时，是交由 Mesh Host 用带超时和工作目录限制的子进程直接执行，还是必须复用 DSH 的 `sandbox` / `shell` 能力接缝实施同等进程约束？
4. **跨引擎对抗评审（`dshm review`）的封装定位**：是把它做成 `dshm` 的**内置一等命令 / MCP 工具**（内核强制保证零共享上下文隔离与标准分级输出格式），还是做成上层 **Skill / Workflow 模板**让主控 Agent 自己组合 `dshm dispatch` 实现？
5. **全局收件箱跨会话内联审批的安全策略**：当子会话在隔离目录或主工作区触发高危操作请求（`waiting_approval`），用户从父会话 Dock 或全局收件箱点击批准时，应该只允许**逐次精确放行 / 拒绝**，还是允许设置**当前 Dispatch 生命周期内同类规则免二次弹窗**？
