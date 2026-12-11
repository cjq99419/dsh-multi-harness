# DSH Multi Harness

[English](README.md) | 中文

DSH Multi Harness（`dsh-multi-harness`）是基于 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（`dsh`）的非官方社区分支，在保留 DSH 原生 Chat UI 的同时加入了独立的 Claude Code、Codex 与 Antigravity（`agy`）驱动。多 Harness 架构、新增包、权限映射及能力对齐进度见 [MULTI_HARNESS.md](MULTI_HARNESS.md)。

与上游 DeepSeek Harness 一样，它构建于**一切皆插件**的架构之上，由 [Cordis](https://github.com/cordiverse/cordis) 驱动，其设计参见论文 [_A Programming Paradigm for Spatiotemporal Composability_](https://arxiv.org/abs/2608.25512)。

上游文档：[https://deepseek-harness.github.io/deepseek-harness/](https://deepseek-harness.github.io/deepseek-harness/)

## 项目状态与安全说明

DSH Multi Harness 已可用于日常多引擎开发工作流，完整支持 **Claude Code**、**Codex**、**Antigravity** 与 **DSH (Standard)** 的实时流式输出、工具执行、权限模式切换与跨重启会话冷恢复。由于上游 DeepSeek Harness 仍处于 `0.2.x` 预稳定版本，部分内部插件 API 可能随上游演进调整。

运行本项目前，请阅读[安全说明](SAFETY.zh.md)。

<a id="run"></a>

## 运行

<a id="run-from-source"></a>

### 从源码运行

前置环境要求：

- **Node.js `^24.22.3 || >=26.13.1`**（需包含 Node-API 开发头文件以编译原生插件）与 **`pnpm@11.28.5`**。
- **各 Harness CLI 与登录鉴权**（按需安装你要使用的驱动）：
  - **Standard (DSH)**：配置 `DEEPSEEK_API_KEY` 或登录 DeepSeek 账号。
  - **Claude Code**：安装并登录 `claude` CLI（位于 `PATH` 或 `~/.local/bin/claude`）。
  - **Codex**：安装并登录 `codex`（自动依次查找 macOS `/Applications/ChatGPT.app` 内置 CLI、工作区 `@openai/codex` 或 `PATH` 中的 `codex`；默认使用 `~/.codex/config.toml` 配置的模型）。
  - **Antigravity**：安装并登录 `agy` CLI（位于 `PATH` 或 `~/.local/bin/agy`）。

如需从仓库源码运行：

```sh
git clone https://github.com/cjq99419/dsh-multi-harness.git
cd dsh-multi-harness
pnpm install
pnpm run build
pnpm dsh web
```

`pnpm run build` 会准备仓库产物。`pnpm dsh web` 会直接使用这些已构建产物，默认在 `http://127.0.0.1:3080` 启动 Web UI、在终端打印带签名的 `http://127.0.0.1:<port>/?token=...` 访问链接并在本机打开默认浏览器。传入 `--no-open` 可仅运行服务器而不自动打开浏览器，随后通过终端打印的 `?token=...` 链接访问（未鉴权直接访问 `/` 会返回 HTTP 401）。详见 [Web UI 指南](docs/user/guide/index.zh.md)。

启动或打包桌面端（`DSH Multi Harness`）：

```sh
pnpm run dev:desktop
pnpm run package:desktop:mac:arm64:unsigned
```

桌面端默认将配置与会话存放在 `~/.dsh-multi`，与官方 `~/.dsh` 相互隔离。

## 上游社区与支持

- 通过 [GitHub Discussions](https://github.com/deepseek-ai/deepseek-harness/discussions) 提交反馈或 bug 报告。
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

## 参与贡献

参见 [CONTRIBUTING.md](CONTRIBUTING.zh.md)。

## 开发

请先阅读[开发指南](docs/development.zh.md)与[架构文档](docs/architecture.zh.md)。

`pnpm run dev:web` 会在一个终端里完成构建、启动，并在源码修改时重建 client bundle；`make help` 列出 Web 与 Desktop 对应的 Make target。完整表格见开发指南的「应用命令」一节。

面向 agent：请遵循 [AGENTS.md](AGENTS.md)。

## 引用

```bibtex
@misc{deepseek-harness2026,
  title={DeepSeek Harness: Everything is a Plugin},
  author={DeepSeek-AI},
  year={2026},
  publisher={GitHub},
  howpublished={\url{https://github.com/deepseek-ai/deepseek-harness}},
}
```

## 许可证

[MIT](LICENSE)

第三方依赖及其许可证见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
