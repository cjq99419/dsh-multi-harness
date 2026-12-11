# DSH Multi Harness

English | [中文](README.zh.md)

DSH Multi Harness (`dsh-multi-harness`) is an unofficial community fork of [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`) that adds independent Claude Code, Codex, and Antigravity (`agy`) drivers while keeping the native DSH Chat UI. See [MULTI_HARNESS.md](MULTI_HARNESS.md) for the multi-harness architecture, added packages, permission mappings, and parity status.

Like upstream DeepSeek Harness, it is built on an **everything-is-a-plugin** architecture and powered by [Cordis](https://github.com/cordiverse/cordis), whose design is described in [_A Programming Paradigm for Spatiotemporal Composability_](https://arxiv.org/abs/2608.25512).

Upstream documentation: [https://deepseek-harness.github.io/deepseek-harness/](https://deepseek-harness.github.io/deepseek-harness/)

## Status and safety

DSH Multi Harness is ready for daily multi-harness workflows across **Claude Code**, **Codex**, **Antigravity**, and **DSH (Standard)**, with full streaming, tool execution, permission modes, and cross-restart session persistence. Because upstream DeepSeek Harness is currently on `0.2.x` pre-stable APIs, internal plugin interfaces may still evolve as upstream advances.

Review the [safety notice](SAFETY.md) before running the project.

## Run

### Run from source

Prerequisites:

- **Node.js `^24.22.3 || >=26.13.1`** (full installation with Node-API headers for building the native addon) and **`pnpm@11.28.5`**.
- **Harness CLIs & authentication** (install only the harnesses you plan to use):
  - **Standard (DSH)**: configure `DEEPSEEK_API_KEY` or sign in with a DeepSeek account.
  - **Claude Code**: install and sign in with the `claude` CLI (`PATH` or `~/.local/bin/claude`).
  - **Codex**: install and sign in with `codex` (resolved from `PATH`, macOS `/Applications/ChatGPT.app`, or the bundled `@openai/codex` package; uses the default model in `~/.codex/config.toml`).
  - **Antigravity**: install and sign in with the `agy` CLI (`PATH` or `~/.local/bin/agy`).

To run from a repository checkout:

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

The desktop app stores its profiles and sessions under `~/.dsh-multi` by default so it stays isolated from an official `~/.dsh` installation.

## Upstream community and support

- Upstream DeepSeek Harness discussions: [GitHub Discussions](https://github.com/deepseek-ai/deepseek-harness/discussions).
- Add the [`dsh-plugin`](https://github.com/topics/dsh-plugin) topic to your plugin repository for discoverability.
- Join <a href="https://discord.gg/4MrtZUhpxg">DeepSeek Harness Discord community</a>.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## Development

Start with the [development guide](docs/development.md) and [architecture documentation](docs/architecture.md).

`pnpm run dev:web` builds, serves, and rebuilds client bundles on source edits in one terminal, and `make help` lists the matching Make targets for Web and Desktop; the guide's application commands section owns the full table.

For agents, follow [AGENTS.md](AGENTS.md).

## Citation

```bibtex
@misc{deepseek-harness2026,
  title={DeepSeek Harness: Everything is a Plugin},
  author={DeepSeek-AI},
  year={2026},
  publisher={GitHub},
  howpublished={\url{https://github.com/deepseek-ai/deepseek-harness}},
}
```

## License

[MIT](LICENSE)

Third-party dependencies and their licenses are disclosed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
