/**
 * Black-box Codex CLI harness driver.
 *
 * Codex owns its loop, prompt/context, tools, sandbox, and model. The driver
 * spawns `codex exec --json` per turn, maps its JSONL item events onto generic
 * HarnessEvents, and keeps the native thread id for resume. Codex exec has no
 * interactive approval surface, so `approvals` is false; permission modes map
 * to Codex sandbox modes.
 */

import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import type {
  HarnessCapabilities,
  HarnessContentBlock,
  HarnessDiagnostics,
  HarnessDriver,
  HarnessDriverConfig,
  HarnessEvent,
  HarnessModel,
  HarnessModelCatalog,
  HarnessModelSelection,
  HarnessPermissionMode,
  HarnessSession,
  HarnessSessionCreate,
  HarnessSessionResume,
  HarnessSessionState,
  HarnessToolCallId,
  HarnessTurnId,
  HarnessTurnInput,
  HarnessUsageEvent,
} from '@deepseek-ai/dsh-harness-interface'
import { HARNESS_PROTOCOL_VERSION, fallbackHarnessTitle } from '@deepseek-ai/dsh-harness-interface'

const DEFAULT_MODEL = 'default'
const CAPABILITIES: HarnessCapabilities = {
  prompt: true,
  tools: true,
  approvals: false,
  permissions: true,
  models: true,
  commands: false,
  skills: false,
  title: true,
  reasoning: true,
  usage: true,
  resume: true,
  partialMessages: true,
  mcp: false,
  subagents: false,
}

function configuredCodexModel(): string | undefined {
  const codexHome = process.env.CODEX_HOME ?? join(homedir(), '.codex')
  const configPath = join(codexHome, 'config.toml')
  try {
    if (!existsSync(configPath)) return undefined
    const raw = readFileSync(configPath, 'utf8')
    const match = /^\s*model\s*=\s*["']([^"']+)["']/mu.exec(raw)
    return match?.[1]?.trim() || undefined
  } catch { /* config unreadable */
    return undefined
  }
}

function buildCodexModels(): readonly HarnessModel[] {
  const configured = configuredCodexModel()
  const models: HarnessModel[] = [{
    id: DEFAULT_MODEL,
    name: configured === undefined ? 'Default (Codex config)' : `Default (${configured})`,
    description: configured === undefined
      ? 'Use the model configured in ~/.codex/config.toml'
      : `Use ~/.codex/config.toml default (${configured})`,
    default: true,
  }]
  if (configured !== undefined && configured !== DEFAULT_MODEL) {
    models.push({ id: configured, name: configured, description: 'Configured in ~/.codex/config.toml' })
  }
  return models
}
const PERMISSIONS: readonly HarnessPermissionMode[] = [
  { id: 'read-only', name: 'Read only', description: 'Codex may read but not write' },
  { id: 'workspace-write', name: 'Workspace write', description: 'Codex may write inside the workspace' },
  { id: 'danger-full-access', name: 'Full access', description: 'Codex may run anything without sandboxing' },
]

const CHATGPT_CODEX = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex'
const CODEX_DIRS = [join(homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin']

function bundledNativeCodex(resources: string): string | undefined {
  const platformPkg: readonly [string, string, string] | undefined = process.platform === 'darwin'
    ? (process.arch === 'arm64' ? ['@openai/codex-darwin-arm64', 'aarch64-apple-darwin', 'codex'] : ['@openai/codex-darwin-x64', 'x86_64-apple-darwin', 'codex'])
    : process.platform === 'win32'
      ? (process.arch === 'arm64' ? ['@openai/codex-win32-arm64', 'aarch64-pc-windows-msvc', 'codex.exe'] : ['@openai/codex-win32-x64', 'x86_64-pc-windows-msvc', 'codex.exe'])
      : process.platform === 'linux'
        ? (process.arch === 'arm64' ? ['@openai/codex-linux-arm64', 'aarch64-unknown-linux-musl', 'codex'] : ['@openai/codex-linux-x64', 'x86_64-unknown-linux-musl', 'codex'])
        : undefined
  if (platformPkg === undefined) return undefined
  const [pkg, triple, binary] = platformPkg
  const [scope, name] = pkg.split('/')
  if (scope === undefined || name === undefined) return undefined
  const candidate = join(resources, 'app.asar.unpacked', 'dsh', 'node_modules', scope, name, 'vendor', triple, 'bin', binary)
  return existsSync(candidate) ? candidate : undefined
}

function codexBin(configuredPath?: string): string | undefined {
  const trimmed = configuredPath?.trim()
  if (trimmed !== undefined && trimmed !== '') {
    return existsSync(trimmed) ? trimmed : undefined
  }
  const pathDirs = [...(process.env.PATH ?? '').split(':').filter(Boolean), ...CODEX_DIRS]
  for (const dir of pathDirs) {
    const candidate = join(dir, 'codex')
    if (existsSync(candidate)) return candidate
  }
  if (existsSync(CHATGPT_CODEX)) return CHATGPT_CODEX
  const resources = (process as NodeJS.Process & { readonly resourcesPath?: string }).resourcesPath
  if (resources !== undefined) {
    const nativeBin = bundledNativeCodex(resources)
    if (nativeBin !== undefined) return nativeBin
    const unpacked = join(resources, 'app.asar.unpacked', 'dsh', 'node_modules', '@openai', 'codex', 'bin', 'codex.js')
    if (existsSync(unpacked)) return unpacked
  }
  try {
    const require = createRequire(import.meta.url)
    const pkg = require.resolve('@openai/codex/package.json')
    const bin = join(dirname(pkg), 'bin', 'codex.js')
    if (existsSync(bin)) return bin
  } catch { /* not installed */ }
  return undefined
}

function summarizeCliError(raw: string, fallback: string): string {
  const cleaned = raw.trim()
  if (cleaned === '') return fallback
  const errorMatch = /\bError:\s*([^\n]+)/u.exec(cleaned)
  if (errorMatch?.[1] !== undefined) {
    return errorMatch[1].replace(/\s+at\s+\S+.*$/u, '').trim().slice(0, 200)
  }
  const firstMeaningful = cleaned
    .split('\n')
    .map(line => line.trim())
    .find(line => line !== '' && !line.startsWith('file://') && !line.startsWith('at ') && !line.startsWith('^') && !line.startsWith('throw '))
  return (firstMeaningful ?? fallback).slice(0, 200)
}

function nodeBinary(): string {
  const configured = process.env.DSH_DESKTOP_NODE_EXECUTABLE
  if (configured !== undefined && configured !== '' && existsSync(configured)) return configured
  // Electron's main binary runs as Node when ELECTRON_RUN_AS_NODE is set; the
  // app's runtime/bin/node wrapper depends on an environment variable that the
  // packaged host does not export to this child.
  return process.execPath
}

function codexSpawn(executable: string, args: readonly string[]): { command: string; argv: string[] } {
  return executable.endsWith('.js')
    ? { command: nodeBinary(), argv: [executable, ...args] }
    : { command: executable, argv: [...args] }
}

const CODEX_PASSTHROUGH_ENV = new Set([
  'HOME', 'PATH', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG', 'LC_ALL', 'TERM', 'COLORTERM',
  'CODEX_HOME', 'SSH_AUTH_SOCK', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
  'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'DSH_DESKTOP_NODE_EXECUTABLE', 'DSH_NODE_EXECUTABLE',
])

function codexEnv(isJsWrapper: boolean, config: HarnessDriverConfig = {}): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [name, value] of Object.entries(process.env)) {
    if (value === undefined || value === '') continue
    if (CODEX_PASSTHROUGH_ENV.has(name) || name.startsWith('OPENAI_') || name.startsWith('CODEX_')) {
      env[name] = value
    }
  }
  if (config.extraEnv !== undefined) {
    for (const [name, value] of Object.entries(config.extraEnv)) {
      if (name.trim() !== '' && value !== '') env[name.trim()] = value
    }
  }
  if (config.apiKey !== undefined && config.apiKey.trim() !== '') {
    env['OPENAI_API_KEY'] = config.apiKey.trim()
  }
  if (config.baseUrl !== undefined && config.baseUrl.trim() !== '') {
    env['OPENAI_BASE_URL'] = config.baseUrl.trim()
  }
  return isJsWrapper ? { ...env, ELECTRON_RUN_AS_NODE: '1' } : env
}

function eventOf<T extends HarnessEvent['type']>(
  type: T,
  data: Omit<Extract<HarnessEvent, { type: T }>, 'type' | 'protocolVersion' | 'time'>,
): Extract<HarnessEvent, { type: T }> {
  return { type, protocolVersion: HARNESS_PROTOCOL_VERSION, time: Date.now(), ...data } as Extract<HarnessEvent, { type: T }>
}

interface CodexItem {
  readonly id?: unknown
  readonly type?: unknown
  readonly text?: unknown
  readonly command?: unknown
  readonly aggregated_output?: unknown
  readonly exit_code?: unknown
  readonly status?: unknown
  readonly phase?: unknown
  readonly changes?: unknown
  readonly tool?: unknown
  readonly server?: unknown
  readonly arguments?: unknown
  readonly result?: unknown
  readonly error?: unknown
  readonly query?: unknown
}

function itemText(item: CodexItem): string {
  return typeof item.text === 'string' ? item.text : ''
}

function commandOf(item: CodexItem): string {
  return typeof item.command === 'string' ? item.command : ''
}

function outputOf(item: CodexItem): string {
  return typeof item.aggregated_output === 'string' ? item.aggregated_output : ''
}

class CodexSession implements HarnessSession {
  readonly sessionId: string
  private current: HarnessSessionState
  private started: boolean
  private closed = false
  private running = false
  private turnCounter = 0
  private titled = false
  private abort: AbortController | undefined
  private readonly resolveExecutable: () => string | undefined
  private readonly resolveConfig: () => HarnessDriverConfig

  constructor(
    sessionId: string,
    state: HarnessSessionState,
    resolveExecutable: () => string | undefined,
    resolveConfig: () => HarnessDriverConfig,
    started: boolean,
  ) {
    this.sessionId = sessionId
    this.current = state
    this.resolveExecutable = resolveExecutable
    this.resolveConfig = resolveConfig
    this.started = started
  }

  get state(): HarnessSessionState { return this.current }

  send(input: HarnessTurnInput): AsyncIterable<HarnessEvent> {
    if (this.closed) throw new Error('codex session is closed')
    if (this.running) throw new Error('codex session already has a running turn')
    if (this.resolveExecutable() === undefined) throw new Error('codex executable not found')
    this.running = true
    const turnId = `turn-${++this.turnCounter}` as HarnessTurnId
    const abort = new AbortController()
    this.abort = abort
    const onInputAbort = (): void => { abort.abort(input.signal?.reason ?? new Error('interrupted')) }
    if (input.signal?.aborted) {
      abort.abort(input.signal.reason ?? new Error('interrupted'))
    } else {
      input.signal?.addEventListener('abort', onInputAbort, { once: true })
    }
    async function* run(this: CodexSession): AsyncIterable<HarnessEvent> {
      try {
        yield* this.turn(turnId, input.text, abort)
      } finally {
        input.signal?.removeEventListener('abort', onInputAbort)
        this.running = false
        this.abort = undefined
      }
    }
    return run.call(this)
  }

  async approve(): Promise<void> {
    throw new Error('codex exec has no interactive approval surface')
  }

  async selectModel(selection: HarnessModelSelection): Promise<void> {
    if (this.running) throw new Error('cannot change model during a running turn')
    this.current = { ...this.current, model: selection }
  }

  async setPermissionMode(mode: string): Promise<void> {
    this.current = { ...this.current, permissionMode: mode }
  }

  async interrupt(): Promise<void> { this.abort?.abort(new Error('interrupted')) }
  async close(): Promise<void> { this.closed = true; await this.interrupt() }

  private async *turn(turnId: HarnessTurnId, prompt: string, abort: AbortController): AsyncIterable<HarnessEvent> {
    const executable = this.resolveExecutable()
    if (executable === undefined) throw new Error('codex executable not found')
    const config = this.resolveConfig()
    const thread = this.current.driverSessionId
    const configuredDefault = config.defaultModel?.trim() || undefined
    const rawModel = this.current.model?.model
    const model = rawModel === undefined || rawModel === 'default' ? configuredDefault : rawModel
    const permission = this.current.permissionMode ?? 'workspace-write'
    const base = ['exec']
    const permissionArgs = permission === 'danger-full-access'
      ? ['--dangerously-bypass-approvals-and-sandbox']
      : permission === 'workspace-write'
        ? ['--approve-for-me']
        : ['-s', 'read-only']
    const args = thread === undefined || !this.started
      ? [...base, '--json', '--skip-git-repo-check', ...(model === undefined || model === 'default' ? [] : ['-m', model]),
        ...permissionArgs, '-C', this.current.cwd, prompt]
      : [...base, 'resume', '--json', '--skip-git-repo-check', ...(model === undefined || model === 'default' ? [] : ['-m', model]),
        ...(permission === 'danger-full-access'
          ? ['--dangerously-bypass-approvals-and-sandbox']
          : ['-c', `sandbox_mode="${permission === 'read-only' ? 'read-only' : 'workspace-write'}"`]),
        thread, prompt]
    const invocation = codexSpawn(executable, args)
    const child = spawn(invocation.command, invocation.argv, {
      cwd: this.current.cwd, env: codexEnv(executable.endsWith('.js'), config), stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stderr = ''
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); if (stderr.length > 16_000) stderr = stderr.slice(-16_000) })
    const signal = abort.signal
    const onAbort = (): void => { child.kill('SIGTERM') }
    signal.addEventListener('abort', onAbort, { once: true })
    yield eventOf('session/opened', { state: this.current })
    if (!this.titled) {
      this.titled = true
      yield eventOf('title', { title: fallbackHarnessTitle(prompt) })
    }
    yield eventOf('turn/started', { turnId })
    const messageId = `message-${turnId}`
    let text = ''
    let reasoning = ''
    let usage: HarnessUsageEvent | undefined
    const emittedCalls = new Set<string>()
    const lines = createInterface({ input: child.stdout })
    for await (const line of lines) {
      if (line.trim() === '') continue
      let value: Record<string, unknown>
      try { value = JSON.parse(line) as Record<string, unknown> } catch { continue }
      if (value['type'] === 'thread.started' && typeof value['thread_id'] === 'string') {
        this.current = { ...this.current, driverSessionId: value['thread_id'] }
        yield eventOf('session/state', { state: this.current })
      } else if (value['type'] === 'item.started') {
        const item = (value['item'] ?? {}) as CodexItem
        if (item.type === 'command_execution') {
          const callId = String(item.id ?? `call-${String(Date.now())}`) as HarnessToolCallId
          emittedCalls.add(callId)
          yield eventOf('tool/call', {
            turnId, callId, name: 'shell', input: { command: commandOf(item) },
          })
        } else if (item.type === 'mcp_tool_call') {
          const callId = String(item.id ?? `call-${String(Date.now())}`) as HarnessToolCallId
          const name = typeof item.tool === 'string'
            ? (typeof item.server === 'string' && item.server !== '' ? `${item.server}:${item.tool}` : item.tool)
            : 'mcp_tool'
          emittedCalls.add(callId)
          yield eventOf('tool/call', { turnId, callId, name, input: item.arguments ?? {} })
        }
      } else if (value['type'] === 'item.completed') {
        const item = (value['item'] ?? {}) as CodexItem
        if (item.type === 'agent_message') {
          const chunk = itemText(item)
          if (chunk !== '') {
            const delta = text === '' ? chunk : `\n\n${chunk}`
            text += delta
            yield eventOf('message/delta', { turnId, messageId, block: 'text', delta })
          }
        } else if (item.type === 'reasoning') {
          const chunk = itemText(item)
          if (chunk !== '') {
            const delta = reasoning === '' ? chunk : `\n${chunk}`
            reasoning += delta
            yield eventOf('message/delta', { turnId, messageId, block: 'reasoning', delta })
          }
        } else if (item.type === 'command_execution') {
          const callId = String(item.id ?? `call-${String(Date.now())}`) as HarnessToolCallId
          if (!emittedCalls.has(callId)) {
            emittedCalls.add(callId)
            yield eventOf('tool/call', {
              turnId, callId, name: 'shell', input: { command: commandOf(item) },
            })
          }
          yield eventOf('tool/result', {
            turnId, callId,
            content: outputOf(item) === '' ? '(no output)' : outputOf(item),
            ...(typeof item.exit_code === 'number' && item.exit_code !== 0 ? { isError: true } : {}),
          })
        } else if (item.type === 'file_change') {
          const callId = String(item.id ?? `call-${String(Date.now())}`) as HarnessToolCallId
          const changes = Array.isArray(item.changes) ? item.changes : []
          if (!emittedCalls.has(callId)) {
            emittedCalls.add(callId)
            yield eventOf('tool/call', { turnId, callId, name: 'apply_patch', input: { changes } })
          }
          const summary = changes
            .map((entry) => {
              if (entry !== null && typeof entry === 'object') {
                const record = entry as { readonly kind?: unknown; readonly path?: unknown }
                return `${String(record.kind ?? 'update')} ${String(record.path ?? '')}`.trim()
              }
              return ''
            })
            .filter(Boolean)
            .join('\n')
          yield eventOf('tool/result', {
            turnId, callId,
            content: summary === '' ? '(file updated)' : summary,
            ...(item.status === 'failed' ? { isError: true } : {}),
          })
        } else if (item.type === 'mcp_tool_call') {
          const callId = String(item.id ?? `call-${String(Date.now())}`) as HarnessToolCallId
          const name = typeof item.tool === 'string'
            ? (typeof item.server === 'string' && item.server !== '' ? `${item.server}:${item.tool}` : item.tool)
            : 'mcp_tool'
          if (!emittedCalls.has(callId)) {
            emittedCalls.add(callId)
            yield eventOf('tool/call', { turnId, callId, name, input: item.arguments ?? {} })
          }
          const isError = item.error !== undefined && item.error !== null
          const content = isError
            ? (typeof item.error === 'string' ? item.error : JSON.stringify(item.error))
            : (typeof item.result === 'string' ? item.result : JSON.stringify(item.result ?? '(no output)'))
          yield eventOf('tool/result', { turnId, callId, content, ...(isError ? { isError: true } : {}) })
        } else if (item.type === 'web_search') {
          const callId = String(item.id ?? `call-${String(Date.now())}`) as HarnessToolCallId
          yield eventOf('tool/call', { turnId, callId, name: 'web_search', input: { query: item.query ?? '' } })
          yield eventOf('tool/result', { turnId, callId, content: '(search completed)' })
        }
      } else if (value['type'] === 'turn.completed' && value['usage'] !== null && typeof value['usage'] === 'object') {
        const record = value['usage'] as Record<string, unknown>
        const inputTokens = typeof record['input_tokens'] === 'number' ? record['input_tokens'] : 0
        const outputTokens = typeof record['output_tokens'] === 'number' ? record['output_tokens'] : 0
        usage = {
          type: 'usage',
          protocolVersion: HARNESS_PROTOCOL_VERSION,
          time: Date.now(),
          inputTokens,
          outputTokens,
          totalTokens: inputTokens + outputTokens,
          ...(typeof record['cached_input_tokens'] === 'number' ? { cacheReadTokens: record['cached_input_tokens'] } : {}),
          ...(typeof record['cache_write_input_tokens'] === 'number' ? { cacheWriteTokens: record['cache_write_input_tokens'] } : {}),
        }
      } else if (value['type'] === 'error' && typeof value['message'] === 'string') {
        yield eventOf('error', { message: value['message'] })
      }
    }
    const code = await new Promise<number | null>((resolve) => { child.once('close', resolve) })
    signal.removeEventListener('abort', onAbort)
    if (signal.aborted) {
      yield eventOf('turn/ended', { turnId, reason: 'interrupted' })
      return
    }
    if (code !== 0) {
      const message = stderr.trim() === '' ? `codex exited ${String(code)}` : stderr.trim().slice(-1000)
      yield eventOf('error', { message })
      yield eventOf('turn/ended', { turnId, reason: 'error', error: message })
      return
    }
    if (text !== '' || reasoning !== '') {
      const content: HarnessContentBlock[] = []
      if (reasoning !== '') content.push({ type: 'reasoning', text: reasoning })
      if (text !== '') content.push({ type: 'text', text })
      yield eventOf('message/completed', { turnId, messageId, content })
    }
    if (usage !== undefined) yield usage
    this.started = true
    yield eventOf('turn/ended', { turnId, reason: 'completed' })
  }
}

export class CodexDriver implements HarnessDriver {
  readonly id = 'codex'
  readonly displayName = 'Codex'
  readonly description = 'Codex CLI'
  readonly capabilities = CAPABILITIES
  private readonly initialExecutable: string | undefined
  private config: HarnessDriverConfig = {}

  constructor(options: { readonly executable?: string } = {}) {
    this.initialExecutable = options.executable
  }

  configure(config: HarnessDriverConfig): void {
    this.config = { ...config }
  }

  private currentExecutable(): string | undefined {
    const configured = this.config.executablePath?.trim()
    if (configured !== undefined && configured !== '') {
      return existsSync(configured) ? configured : undefined
    }
    return this.initialExecutable ?? codexBin()
  }

  permissionModes(): readonly HarnessPermissionMode[] { return PERMISSIONS }

  async models(): Promise<HarnessModelCatalog> {
    const models = [...buildCodexModels()]
    const override = this.config.defaultModel?.trim()
    if (override !== undefined && override !== '' && !models.some(m => m.id === override)) {
      models.push({ id: override, name: override, description: 'Configured in DSH Multi Harness settings' })
    }
    return { models, default: { model: DEFAULT_MODEL } }
  }

  async diagnose(signal?: AbortSignal): Promise<HarnessDiagnostics> {
    const configuredPath = this.config.executablePath?.trim()
    if (configuredPath !== undefined && configuredPath !== '' && !existsSync(configuredPath)) {
      return {
        status: 'missing',
        executablePath: configuredPath,
        authenticated: false,
        detail: `Custom CLI path not found: ${configuredPath}`,
        hint: 'Verify the CLI path below, or clear it to auto-detect Codex.',
      }
    }
    const executable = this.currentExecutable()
    if (executable === undefined) {
      return {
        status: 'missing',
        authenticated: false,
        detail: 'Codex CLI not found on PATH or ChatGPT.app',
        hint: 'Install Codex CLI globally or specify an existing codex binary path below.',
        commandHint: 'npm install -g @openai/codex',
      }
    }
    const env = codexEnv(executable.endsWith('.js'), this.config)
    const runProbe = (args: readonly string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> =>
      new Promise((resolve) => {
        const { command, argv } = codexSpawn(executable, args)
        execFile(
          command,
          argv,
          { env, timeout: 6000, maxBuffer: 256 * 1024, ...(signal === undefined ? {} : { signal }) },
          (error, stdout, stderr) => {
            resolve({ ok: error === null, stdout: stdout.trim(), stderr: stderr.trim() })
          },
        )
      })
    const verRes = await runProbe(['--version'])
    if (!verRes.ok) {
      const raw = verRes.stderr || verRes.stdout
      return {
        status: 'error',
        executablePath: executable,
        authenticated: false,
        detail: summarizeCliError(raw, 'Codex CLI failed to start'),
        hint: 'Install Codex CLI globally or set a working codex executable path below.',
        commandHint: 'npm install -g @openai/codex',
        ...(raw === '' ? {} : { rawError: raw }),
      }
    }
    const version = verRes.stdout !== '' ? verRes.stdout.split('\n')[0]?.trim() : undefined
    const loginRes = await runProbe(['login', 'status'])
    const loginText = loginRes.stdout || loginRes.stderr
    const hasApiKey = Boolean(env['OPENAI_API_KEY'] || env['CODEX_API_KEY'])
    const loggedIn = (loginRes.ok && /logged in/i.test(loginText)) || hasApiKey
    if (!loggedIn) {
      return {
        status: 'needs-auth',
        executablePath: executable,
        ...(version === undefined ? {} : { version }),
        authenticated: false,
        detail: summarizeCliError(loginText, 'Codex CLI is installed, but not signed in'),
        hint: 'Enter an OpenAI API key below, or run `codex login` in a terminal.',
        commandHint: 'codex login',
        ...(loginText !== '' && loginText.includes('\n') ? { rawError: loginText } : {}),
      }
    }
    const authDetail = hasApiKey && !(loginRes.ok && /logged in/i.test(loginText))
      ? 'Authenticated via API key'
      : (loginText.split('\n')[0]?.trim() || 'Authenticated')
    const configured = this.config.defaultModel?.trim() || configuredCodexModel()
    return {
      status: 'ready',
      executablePath: executable,
      ...(version === undefined ? {} : { version }),
      authenticated: true,
      detail: configured === undefined
        ? authDetail
        : `${authDetail} · default model: ${configured}`,
    }
  }

  async create(input: HarnessSessionCreate): Promise<HarnessSession> {
    const state: HarnessSessionState = {
      cwd: input.cwd,
      ...(input.model === undefined ? { model: { model: DEFAULT_MODEL } } : { model: input.model }),
      permissionMode: input.permissionMode ?? 'workspace-write',
      ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
    }
    return new CodexSession(
      `codex-${randomUUID()}`,
      state,
      () => this.currentExecutable(),
      () => this.config,
      false,
    )
  }

  async resume(input: HarnessSessionResume): Promise<HarnessSession> {
    const state: HarnessSessionState = {
      ...input.state,
      ...(input.model === undefined ? {} : { model: input.model }),
      ...(input.permissionMode === undefined ? {} : { permissionMode: input.permissionMode }),
    }
    return new CodexSession(
      `codex-${randomUUID()}`,
      state,
      () => this.currentExecutable(),
      () => this.config,
      true,
    )
  }
}

export default CodexDriver
