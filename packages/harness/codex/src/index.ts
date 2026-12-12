/**
 * Black-box Codex CLI harness driver over `codex app-server` (JSON-RPC stdio).
 *
 * Codex owns its loop, prompt/context, tools, sandbox, and model. Each live
 * session keeps one persistent `codex app-server --listen stdio://` child
 * process across turns, resumes native threads by `driverSessionId`, streams
 * text/reasoning deltas and tool lifecycles, forwards image/file attachments,
 * and bridges interactive command, file-change, and user-input approval
 * requests onto the generic HarnessEvent protocol.
 *
 * @module @deepseek-ai/dsh-harness-codex
 */

import { Buffer } from 'node:buffer'
import { execFile, spawn, type ChildProcessByStdio } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import type { Readable, Writable } from 'node:stream'
import type {
  HarnessApprovalDecision,
  HarnessApprovalOption,
  HarnessApprovalRequest,
  HarnessAttachment,
  HarnessCapabilities,
  HarnessContentBlock,
  HarnessDiagnostics,
  HarnessDriver,
  HarnessDriverConfig,
  HarnessEvent,
  HarnessMcpServerConfig,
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
import { HARNESS_PROTOCOL_VERSION, fallbackHarnessTitle, mergeHarnessEnv } from '@deepseek-ai/dsh-harness-interface'

const DEFAULT_MODEL = 'default'
const MODEL_CACHE_MS = 60_000
const MODEL_PROBE_TIMEOUT_MS = 6_000

const CAPABILITIES: HarnessCapabilities = {
  prompt: true,
  tools: true,
  approvals: true,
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

const PERMISSIONS: readonly HarnessPermissionMode[] = [
  { id: 'read-only', name: 'Read only', description: 'Codex may read but not write; risky commands ask for approval' },
  { id: 'workspace-write', name: 'Workspace write', description: 'Codex may write inside the workspace and asks for approval when needed' },
  { id: 'danger-full-access', name: 'Full access', description: 'Codex may run anything without sandboxing or approval prompts' },
]

const CHATGPT_CODEX = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex'
const CODEX_DIRS = [join(homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin']

const CODEX_PASSTHROUGH_ENV = new Set([
  'HOME', 'PATH', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG', 'LC_ALL', 'TERM', 'COLORTERM',
  'CODEX_HOME', 'SSH_AUTH_SOCK', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
  'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'DSH_DESKTOP_NODE_EXECUTABLE', 'DSH_NODE_EXECUTABLE',
])

type JsonRpcId = string | number

interface JsonRpcServerRequest {
  readonly id: JsonRpcId
  readonly method: string
  readonly params?: unknown
}

interface JsonRpcNotification {
  readonly method: string
  readonly params?: unknown
}

interface PendingRpcCall {
  readonly resolve: (result: unknown) => void
  readonly reject: (error: Error) => void
}

interface PendingApproval {
  readonly options: readonly HarnessApprovalOption[]
  readonly respond: (decision: HarnessApprovalDecision) => void
  readonly decline: () => void
}

type CodexSandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'
type CodexApprovalPolicy = 'untrusted' | 'on-request' | 'never'

type CodexSandboxPolicy =
  | { readonly type: 'dangerFullAccess' }
  | { readonly type: 'readOnly'; readonly networkAccess: boolean }
  | {
    readonly type: 'workspaceWrite'
    readonly writableRoots: readonly string[]
    readonly networkAccess: boolean
    readonly excludeTmpdirEnvVar: boolean
    readonly excludeSlashTmp: boolean
  }

type CodexUserInput =
  | { readonly type: 'text'; readonly text: string; readonly text_elements: readonly unknown[] }
  | { readonly type: 'localImage'; readonly path: string }
  | { readonly type: 'image'; readonly url: string }
  | { readonly type: 'mention'; readonly name: string; readonly path: string }

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function readString(record: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = record?.[key]
  return typeof value === 'string' && value !== '' ? value : undefined
}

function readNumber(record: Record<string, unknown> | undefined, key: string): number | undefined {
  const value = record?.[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function configuredCodexModel(): string | undefined {
  const codexHome = process.env.CODEX_HOME ?? join(homedir(), '.codex')
  const configPath = join(codexHome, 'config.toml')
  try {
    if (!existsSync(configPath)) return undefined
    const raw = readFileSync(configPath, 'utf8')
    const match = /^\s*model\s*=\s*["']([^"']+)["']/mu.exec(raw)
    return match?.[1]?.trim() || undefined
  } catch (error: unknown) {
    // Unreadable ~/.codex/config.toml falls back to dynamic discovery or default.
    void error
    return undefined
  }
}

function buildFallbackCodexModels(overrideDefault?: string): readonly HarnessModel[] {
  const configured = overrideDefault?.trim() || configuredCodexModel()
  const models: HarnessModel[] = [{
    id: DEFAULT_MODEL,
    name: configured === undefined ? 'Default (Codex config)' : `Default (${configured})`,
    description: configured === undefined
      ? 'Use the model configured in ~/.codex/config.toml'
      : `Use configured default (${configured})`,
    default: true,
  }]
  if (configured !== undefined && configured !== DEFAULT_MODEL) {
    models.push({
      id: configured,
      name: configured,
      description: overrideDefault?.trim()
        ? 'Configured in DSH Mesh settings'
        : 'Configured in ~/.codex/config.toml',
    })
  }
  return models
}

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
  } catch (error: unknown) {
    // Package not installed in node_modules; fall through.
    void error
  }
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
  return process.execPath
}

function isJsExecutable(executable: string): boolean {
  return executable.endsWith('.js') || executable.endsWith('.mjs') || executable.endsWith('.cjs')
}

function codexSpawn(executable: string, args: readonly string[]): { command: string; argv: string[] } {
  return isJsExecutable(executable)
    ? { command: nodeBinary(), argv: [executable, ...args] }
    : { command: executable, argv: [...args] }
}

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

function mcpServerConfigArgs(mcpServers?: Readonly<Record<string, HarnessMcpServerConfig>>): string[] {
  if (mcpServers === undefined) return []
  const args: string[] = []
  for (const [name, cfg] of Object.entries(mcpServers)) {
    if (!/^[a-zA-Z0-9_-]+$/u.test(name)) continue
    args.push('-c', `mcp_servers.${name}.command=${JSON.stringify(cfg.command)}`)
    if (cfg.args !== undefined && cfg.args.length > 0) {
      args.push('-c', `mcp_servers.${name}.args=[${cfg.args.map(a => JSON.stringify(a)).join(',')}]`)
    }
    if (cfg.env !== undefined) {
      for (const [envKey, envVal] of Object.entries(cfg.env)) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(envKey)) continue
        args.push('-c', `mcp_servers.${name}.env.${envKey}=${JSON.stringify(envVal)}`)
      }
    }
  }
  return args
}

function eventOf<T extends HarnessEvent['type']>(
  type: T,
  data: Omit<Extract<HarnessEvent, { type: T }>, 'type' | 'protocolVersion' | 'time'>,
): Extract<HarnessEvent, { type: T }> {
  return { type, protocolVersion: HARNESS_PROTOCOL_VERSION, time: Date.now(), ...data } as Extract<HarnessEvent, { type: T }>
}

function permissionConfigFor(
  mode: string | undefined,
  cwd: string,
): { sandbox: CodexSandboxMode; sandboxPolicy: CodexSandboxPolicy; approvalPolicy: CodexApprovalPolicy } {
  switch (mode) {
    case 'danger-full-access':
      return {
        sandbox: 'danger-full-access',
        sandboxPolicy: { type: 'dangerFullAccess' },
        approvalPolicy: 'never',
      }
    case 'read-only':
      return {
        sandbox: 'read-only',
        sandboxPolicy: { type: 'readOnly', networkAccess: false },
        approvalPolicy: 'on-request',
      }
    default:
      return {
        sandbox: 'workspace-write',
        sandboxPolicy: {
          type: 'workspaceWrite',
          writableRoots: [cwd],
          networkAccess: false,
          excludeTmpdirEnvVar: false,
          excludeSlashTmp: false,
        },
        approvalPolicy: 'on-request',
      }
  }
}

function modelArg(selection: HarnessModelSelection | undefined, configuredDefault?: string): string | undefined {
  const id = selection?.model.trim()
  if (id === undefined || id === '' || id === DEFAULT_MODEL) {
    const override = configuredDefault?.trim()
    return override === undefined || override === '' || override === DEFAULT_MODEL ? undefined : override
  }
  return id
}

function buildTurnInputs(text: string, attachments?: readonly HarnessAttachment[]): CodexUserInput[] {
  const items: CodexUserInput[] = []
  const fileNotes: string[] = []

  if (attachments !== undefined) {
    for (const attachment of attachments) {
      if (attachment.kind === 'image') {
        if (attachment.path !== undefined && attachment.path !== '') {
          items.push({ type: 'localImage', path: attachment.path })
        } else if (attachment.data !== undefined && attachment.data.byteLength > 0) {
          const mediaType = attachment.mediaType ?? 'image/png'
          const encoded = Buffer.from(attachment.data).toString('base64')
          items.push({ type: 'image', url: `data:${mediaType};base64,${encoded}` })
        }
      } else {
        if (attachment.path !== undefined && attachment.path !== '') {
          const name = attachment.name ?? basename(attachment.path)
          items.push({ type: 'mention', name, path: attachment.path })
          fileNotes.push(`[Attached file: ${name} (${attachment.path})]`)
        }
      }
    }
  }

  const combinedText = [text, ...fileNotes].filter(part => part !== '').join('\n\n')
  if (combinedText !== '' || items.length === 0) {
    items.unshift({ type: 'text', text: combinedText, text_elements: [] })
  }
  return items
}

function summarizeFileChanges(changes: unknown): string {
  if (!Array.isArray(changes)) return '(file updated)'
  const summary = changes
    .map((entry) => {
      const record = asRecord(entry)
      if (record === undefined) return ''
      const kind = record['kind']
      const kindLabel = typeof kind === 'string'
        ? kind
        : (readString(asRecord(kind), 'type') ?? 'update')
      const path = readString(record, 'path') ?? ''
      return `${kindLabel} ${path}`.trim()
    })
    .filter(Boolean)
    .join('\n')
  return summary === '' ? '(file updated)' : summary
}

function formatToolOutput(value: unknown): string {
  if (typeof value === 'string') return value === '' ? '(no output)' : value
  if (value === undefined || value === null) return '(no output)'
  const record = asRecord(value)
  if (record !== undefined && Array.isArray(record['content'])) {
    const textParts: string[] = []
    for (const block of record['content']) {
      const b = asRecord(block)
      if (b !== undefined && typeof b['text'] === 'string') {
        textParts.push(b['text'])
      }
    }
    if (textParts.length > 0) return textParts.join('\n')
  }
  try {
    return JSON.stringify(value)
  } catch (error: unknown) {
    void error
    return '(unserializable output)'
  }
}

function parseModelsFromResponse(result: unknown, overrideDefault?: string): HarnessModelCatalog | undefined {
  const record = asRecord(result)
  const data = record?.['data']
  if (!Array.isArray(data) || data.length === 0) return undefined

  const discovered: HarnessModel[] = []
  let defaultEntry: HarnessModel | undefined
  for (const raw of data) {
    const item = asRecord(raw)
    if (item === undefined || item['hidden'] === true) continue
    const id = readString(item, 'model') ?? readString(item, 'id')
    if (id === undefined) continue
    const name = readString(item, 'displayName') ?? id
    const description = readString(item, 'description')
    const rawEfforts = Array.isArray(item['supportedReasoningEfforts']) ? item['supportedReasoningEfforts'] : []
    const efforts = rawEfforts.flatMap((entry) => {
      const e = asRecord(entry)
      const effortId = readString(e, 'reasoningEffort')
      if (effortId === undefined) return []
      const effortDesc = readString(e, 'description')
      return [{
        id: effortId,
        name: effortId,
        ...(effortDesc === undefined ? {} : { description: effortDesc }),
      }]
    })
    const defaultEffort = readString(item, 'defaultReasoningEffort')
    const model: HarnessModel = {
      id,
      name,
      ...(description === undefined ? {} : { description }),
      ...(item['isDefault'] === true ? { default: true } : {}),
      ...(efforts.length > 0
        ? {
          reasoning: {
            efforts,
            ...(defaultEffort === undefined ? {} : { defaultEffort }),
          },
        }
        : {}),
    }
    if (item['isDefault'] === true) defaultEntry = model
    discovered.push(model)
  }

  if (discovered.length === 0) return undefined
  const override = overrideDefault?.trim()
  if (override !== undefined && override !== '' && !discovered.some(m => m.id === override)) {
    discovered.push({ id: override, name: override, description: 'Configured in DSH Mesh settings' })
  }
  const configured = override || configuredCodexModel()
  const resolvedDefault = configured ?? defaultEntry?.id ?? discovered[0]?.id
  const models: HarnessModel[] = [
    {
      id: DEFAULT_MODEL,
      name: resolvedDefault === undefined ? 'Default (Codex)' : `Default (${resolvedDefault})`,
      description: resolvedDefault === undefined
        ? 'Use Codex default model'
        : `Use Codex default (${resolvedDefault})`,
      default: true,
    },
    ...discovered.map(m => ({ ...m, default: false })),
  ]
  return { models, default: { model: DEFAULT_MODEL } }
}

/** Single-consumer async queue for streaming events out of event-driven JSON-RPC callbacks. */
class EventQueue<T> implements AsyncIterable<T> {
  private readonly items: T[] = []
  private readonly waiters: Array<(result: IteratorResult<T>) => void> = []
  private closed = false

  push(item: T): void {
    if (this.closed) return
    const waiter = this.waiters.shift()
    if (waiter !== undefined) {
      waiter({ value: item, done: false })
    } else {
      this.items.push(item)
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()
      waiter?.({ value: undefined as never, done: true })
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: (): Promise<IteratorResult<T>> => {
        if (this.items.length > 0) {
          return Promise.resolve({ value: this.items.shift() as T, done: false })
        }
        if (this.closed) {
          return Promise.resolve({ value: undefined as never, done: true })
        }
        return new Promise<IteratorResult<T>>((resolve) => {
          this.waiters.push(resolve)
        })
      },
    }
  }
}

/** Persistent JSON-RPC stdio client for one `codex app-server` child process. */
class AppServerClient {
  private readonly child: ChildProcessByStdio<Writable, Readable, Readable>
  private readonly pending = new Map<JsonRpcId, PendingRpcCall>()
  private nextId = 0
  private closed = false
  private stderrBuf = ''
  private onNotification: ((notification: JsonRpcNotification) => void) | undefined
  private onServerRequest: ((request: JsonRpcServerRequest) => void) | undefined
  private onExit: ((code: number | null, signal: NodeJS.Signals | null, stderr: string) => void) | undefined

  constructor(
    executable: string,
    cwd: string,
    config: HarnessDriverConfig = {},
    sessionEnv?: Readonly<Record<string, string>>,
    mcpServers?: Readonly<Record<string, HarnessMcpServerConfig>>,
  ) {
    const invocation = codexSpawn(executable, [...mcpServerConfigArgs(mcpServers), 'app-server', '--listen', 'stdio://'])
    this.child = spawn(invocation.command, invocation.argv, {
      cwd,
      env: mergeHarnessEnv(codexEnv(isJsExecutable(executable), config), sessionEnv),
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    this.child.stderr.on('data', (chunk: Buffer) => {
      this.stderrBuf += chunk.toString('utf8')
      if (this.stderrBuf.length > 16_000) this.stderrBuf = this.stderrBuf.slice(-16_000)
    })

    const rl = createInterface({ input: this.child.stdout })
    rl.on('line', (line) => {
      if (line.trim() === '') return
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch (error: unknown) {
        // Ignore stray non-JSON stdout lines emitted by wrapper scripts.
        void error
        return
      }
      const msg = asRecord(parsed)
      if (msg === undefined) return

      const hasId = typeof msg['id'] === 'number' || typeof msg['id'] === 'string'
      const method = readString(msg, 'method')

      if (hasId && method === undefined) {
        const rpcId = msg['id'] as JsonRpcId
        const call = this.pending.get(rpcId)
        if (call === undefined) return
        this.pending.delete(rpcId)
        const rpcError = asRecord(msg['error'])
        if (rpcError !== undefined) {
          const code = readNumber(rpcError, 'code')
          const message = readString(rpcError, 'message')
          call.reject(new Error(message ?? `codex app-server error ${String(code ?? '')}`))
        } else {
          call.resolve(msg['result'])
        }
      } else if (hasId && method !== undefined) {
        const req: JsonRpcServerRequest = {
          id: msg['id'] as JsonRpcId,
          method,
          ...(msg['params'] === undefined ? {} : { params: msg['params'] }),
        }
        if (this.onServerRequest !== undefined) {
          this.onServerRequest(req)
        } else {
          this.respondError(req.id, -32601, `Unhandled server request: ${req.method}`)
        }
      } else if (method !== undefined) {
        this.onNotification?.({
          method,
          ...(msg['params'] === undefined ? {} : { params: msg['params'] }),
        })
      }
    })

    this.child.once('error', (err) => {
      this.rejectAll(new Error(`codex app-server spawn error: ${err.message}`))
    })

    this.child.once('close', (code, signal) => {
      this.closed = true
      const detail = this.stderrBuf.trim()
      const suffix = detail === '' ? '' : `: ${detail.slice(-500)}`
      this.rejectAll(new Error(`codex app-server exited (${String(code ?? signal)})${suffix}`))
      this.onExit?.(code, signal, detail)
    })
  }

  get isClosed(): boolean {
    return this.closed
  }

  setHandlers(handlers: {
    onNotification?: (notification: JsonRpcNotification) => void
    onServerRequest?: (request: JsonRpcServerRequest) => void
    onExit?: (code: number | null, signal: NodeJS.Signals | null, stderr: string) => void
  }): void {
    this.onNotification = handlers.onNotification
    this.onServerRequest = handlers.onServerRequest
    this.onExit = handlers.onExit
  }

  private writeLine(payload: Record<string, unknown>): void {
    if (this.closed || this.child.stdin.destroyed) {
      throw new Error('codex app-server stdin is closed')
    }
    this.child.stdin.write(`${JSON.stringify(payload)}\n`)
  }

  request(method: string, params?: unknown, signal?: AbortSignal): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error('codex app-server is closed'))
    if (signal?.aborted) {
      return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'))
    }
    const id = ++this.nextId
    return new Promise<unknown>((resolve, reject) => {
      const cleanup = (): void => {
        signal?.removeEventListener('abort', onAbort)
      }
      const onAbort = (): void => {
        this.pending.delete(id)
        reject(signal?.reason instanceof Error ? signal.reason : new Error('aborted'))
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      this.pending.set(id, {
        resolve: (value) => { cleanup(); resolve(value) },
        reject: (err) => { cleanup(); reject(err) },
      })
      try {
        this.writeLine({ id, method, ...(params === undefined ? {} : { params }) })
      } catch (error: unknown) {
        this.pending.delete(id)
        cleanup()
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  notify(method: string, params?: unknown): void {
    if (this.closed) return
    try {
      this.writeLine({ method, ...(params === undefined ? {} : { params }) })
    } catch (error: unknown) {
      // Best-effort notification during shutdown.
      void error
    }
  }

  respond(id: JsonRpcId, result: unknown): void {
    if (this.closed) return
    try {
      this.writeLine({ id, result })
    } catch (error: unknown) {
      // Server may have exited before response flushed.
      void error
    }
  }

  respondError(id: JsonRpcId, code: number, message: string): void {
    if (this.closed) return
    try {
      this.writeLine({ id, error: { code, message } })
    } catch (error: unknown) {
      void error
    }
  }

  async initialize(signal?: AbortSignal): Promise<void> {
    await this.request(
      'initialize',
      {
        clientInfo: { name: 'dsh-harness-codex', title: 'DSH Mesh', version: '0.2.3' },
        capabilities: null,
      },
      signal,
    )
    this.notify('initialized')
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.rejectAll(new Error('codex app-server closed'))
    const exited = new Promise<void>((resolve) => {
      if (this.child.exitCode !== null || this.child.signalCode !== null) {
        resolve()
        return
      }
      const forceTimer = setTimeout(() => {
        try { this.child.kill('SIGKILL') } catch (error: unknown) { void error }
      }, 1500)
      this.child.once('close', () => {
        clearTimeout(forceTimer)
        resolve()
      })
    })
    try {
      this.child.stdin.end()
    } catch (error: unknown) {
      void error
    }
    try {
      this.child.kill('SIGTERM')
    } catch (error: unknown) {
      void error
    }
    await exited
  }

  private rejectAll(error: Error): void {
    for (const [id, call] of this.pending) {
      this.pending.delete(id)
      call.reject(error)
    }
  }
}

interface ActiveTurnContext {
  readonly turnId: HarnessTurnId
  readonly messageId: string
  readonly queue: EventQueue<HarnessEvent>
  readonly abort: AbortController
  readonly done: PromiseWithResolvers<void>
  serverTurnId: string | undefined
  text: string
  reasoning: string
  readonly streamedTextItems: Set<string>
  readonly streamedReasoningItems: Set<string>
  readonly emittedCalls: Set<string>
  usage: HarnessUsageEvent | undefined
  turnError: string | undefined
  settled: boolean
}

class CodexSession implements HarnessSession {
  readonly sessionId: string
  private current: HarnessSessionState
  private started: boolean
  private closed = false
  private running = false
  private turnCounter = 0
  private titled = false
  private server: AppServerClient | undefined
  private threadOpen = false
  private activeTurn: ActiveTurnContext | undefined
  private readonly pendingApprovals = new Map<string, PendingApproval>()
  private readonly resolveExecutable: () => string | undefined
  private readonly resolveConfig: () => HarnessDriverConfig
  private readonly sessionEnv: Readonly<Record<string, string>> | undefined
  private readonly mcpServers: Readonly<Record<string, HarnessMcpServerConfig>> | undefined
  private readonly instructionsAppend: string | undefined
  private prependInstructionsPending = false

  constructor(
    sessionId: string,
    state: HarnessSessionState,
    resolveExecutable: () => string | undefined,
    resolveConfig: () => HarnessDriverConfig,
    started: boolean,
    sessionEnv?: Readonly<Record<string, string>>,
    instructionsAppend?: string,
    mcpServers?: Readonly<Record<string, HarnessMcpServerConfig>>,
  ) {
    this.sessionId = sessionId
    this.current = state
    this.resolveExecutable = resolveExecutable
    this.resolveConfig = resolveConfig
    this.started = started
    this.sessionEnv = sessionEnv
    this.mcpServers = mcpServers
    this.instructionsAppend = instructionsAppend?.trim() || undefined
  }

  get state(): HarnessSessionState { return this.current }

  send(input: HarnessTurnInput): AsyncIterable<HarnessEvent> {
    if (this.closed) throw new Error('codex session is closed')
    if (this.running) throw new Error('codex session already has a running turn')
    if (this.resolveExecutable() === undefined) throw new Error('codex executable not found')

    this.running = true
    const turnId: HarnessTurnId = `turn-${String(++this.turnCounter)}`
    const queue = new EventQueue<HarnessEvent>()
    const abort = new AbortController()
    const done = Promise.withResolvers<void>()
    const turnCtx: ActiveTurnContext = {
      turnId,
      messageId: `message-${turnId}`,
      queue,
      abort,
      done,
      serverTurnId: undefined,
      text: '',
      reasoning: '',
      streamedTextItems: new Set(),
      streamedReasoningItems: new Set(),
      emittedCalls: new Set(),
      usage: undefined,
      turnError: undefined,
      settled: false,
    }
    this.activeTurn = turnCtx

    const onInputAbort = (): void => { void this.interrupt() }
    if (input.signal?.aborted) {
      abort.abort(input.signal.reason ?? new Error('interrupted'))
    } else {
      input.signal?.addEventListener('abort', onInputAbort, { once: true })
    }

    const titleSeed = input.text.trim() !== ''
      ? input.text
      : (input.attachments?.[0]?.name ?? 'Attachment')

    queue.push(eventOf('session/opened', { state: this.current }))
    if (!this.titled) {
      this.titled = true
      queue.push(eventOf('title', { title: fallbackHarnessTitle(titleSeed) }))
    }
    queue.push(eventOf('turn/started', { turnId }))

    void this.executeTurn(turnCtx, input).catch((error: unknown) => {
      if (!turnCtx.settled) {
        const message = error instanceof Error ? error.message : String(error)
        if (turnCtx.abort.signal.aborted) {
          this.settleTurn(turnCtx, 'interrupted')
        } else {
          queue.push(eventOf('error', { message }))
          this.settleTurn(turnCtx, 'error', message)
        }
      }
    }).finally(() => {
      input.signal?.removeEventListener('abort', onInputAbort)
      this.declinePendingApprovals()
      if (this.activeTurn === turnCtx) this.activeTurn = undefined
      this.running = false
      queue.close()
    })

    return queue
  }

  approve(decision: HarnessApprovalDecision): Promise<void> {
    const entry = this.pendingApprovals.get(decision.requestId)
    if (entry === undefined) return Promise.reject(new Error(`unknown approval request ${decision.requestId}`))
    const valid = entry.options.some(option => option.id === decision.optionId)
    if (!valid) return Promise.reject(new Error(`unknown approval option ${decision.optionId}`))
    this.pendingApprovals.delete(decision.requestId)
    this.activeTurn?.queue.push(eventOf('approval/resolved', {
      requestId: decision.requestId,
      optionId: decision.optionId,
    }))
    entry.respond(decision)
    return Promise.resolve()
  }

  selectModel(selection: HarnessModelSelection): Promise<void> {
    if (this.running) return Promise.reject(new Error('cannot change model during a running turn'))
    this.current = { ...this.current, model: selection }
    return Promise.resolve()
  }

  setPermissionMode(mode: string): Promise<void> {
    this.current = { ...this.current, permissionMode: mode }
    this.activeTurn?.queue.push(eventOf('session/state', { state: this.current }))
    return Promise.resolve()
  }

  async interrupt(): Promise<void> {
    const turnCtx = this.activeTurn
    if (turnCtx !== undefined && !turnCtx.abort.signal.aborted) {
      turnCtx.abort.abort(new Error('interrupted'))
    }
    this.declinePendingApprovals()
    const threadId = this.current.driverSessionId
    const serverTurnId = turnCtx?.serverTurnId
    if (this.server !== undefined && !this.server.isClosed && threadId !== undefined && serverTurnId !== undefined) {
      try {
        await this.server.request('turn/interrupt', { threadId, turnId: serverTurnId })
      } catch (error: unknown) {
        // Server may have already completed or exited while interrupting.
        void error
      }
    }
  }

  async close(): Promise<void> {
    this.closed = true
    await this.interrupt()
    const server = this.server
    this.server = undefined
    this.threadOpen = false
    if (server !== undefined) {
      await server.close()
    }
  }

  private declinePendingApprovals(): void {
    for (const [requestId, entry] of this.pendingApprovals) {
      this.pendingApprovals.delete(requestId)
      entry.decline()
    }
  }

  private async ensureServer(signal: AbortSignal): Promise<AppServerClient> {
    if (this.server !== undefined && !this.server.isClosed) {
      return this.server
    }
    const executable = this.resolveExecutable()
    if (executable === undefined) throw new Error('codex executable not found')
    this.threadOpen = false
    const client = new AppServerClient(
      executable,
      this.current.cwd,
      this.resolveConfig(),
      this.sessionEnv,
      this.mcpServers,
    )
    client.setHandlers({
      onNotification: (notification) => { this.handleNotification(notification) },
      onServerRequest: (request) => { this.handleServerRequest(client, request) },
      onExit: (code, exitSignal, stderr) => {
        if (this.server === client) {
          this.server = undefined
          this.threadOpen = false
        }
        const turnCtx = this.activeTurn
        if (turnCtx !== undefined && !turnCtx.settled) {
          if (turnCtx.abort.signal.aborted) {
            this.settleTurn(turnCtx, 'interrupted')
          } else {
            const message = stderr.trim() === ''
              ? `codex app-server exited (${String(code ?? exitSignal)})`
              : stderr.trim().slice(-1000)
            turnCtx.queue.push(eventOf('error', { message }))
            this.settleTurn(turnCtx, 'error', message)
          }
        }
      },
    })
    this.server = client
    try {
      await client.initialize(signal)
    } catch (error: unknown) {
      if (this.server === client) this.server = undefined
      await client.close()
      throw error
    }
    return client
  }

  private async ensureThread(server: AppServerClient, signal: AbortSignal): Promise<string> {
    const existingId = this.current.driverSessionId
    if (this.threadOpen && existingId !== undefined) {
      return existingId
    }
    const perm = permissionConfigFor(this.current.permissionMode, this.current.cwd)
    const model = modelArg(this.current.model, this.resolveConfig().defaultModel)

    if (this.started && existingId !== undefined) {
      const baseResumeParams = {
        threadId: existingId,
        cwd: this.current.cwd,
        approvalPolicy: perm.approvalPolicy,
        sandbox: perm.sandbox,
        ...(model === undefined ? {} : { model }),
      }
      let resumed: Record<string, unknown> | undefined
      if (this.instructionsAppend !== undefined) {
        try {
          resumed = asRecord(await server.request('thread/resume', {
            ...baseResumeParams,
            developerInstructions: this.instructionsAppend,
          }, signal))
        } catch (error: unknown) {
          if (signal.aborted) throw error
          // Fall back if an older codex app-server binary rejects developerInstructions.
          resumed = asRecord(await server.request('thread/resume', baseResumeParams, signal))
        }
      } else {
        resumed = asRecord(await server.request('thread/resume', baseResumeParams, signal))
      }
      const threadId = readString(asRecord(resumed?.['thread']), 'id') ?? existingId
      if (threadId !== this.current.driverSessionId) {
        this.current = { ...this.current, driverSessionId: threadId }
        this.activeTurn?.queue.push(eventOf('session/state', { state: this.current }))
      }
      this.threadOpen = true
      return threadId
    }

    const baseStartParams = {
      cwd: this.current.cwd,
      approvalPolicy: perm.approvalPolicy,
      sandbox: perm.sandbox,
      ...(model === undefined ? {} : { model }),
    }
    let created: Record<string, unknown> | undefined
    if (this.instructionsAppend !== undefined) {
      try {
        created = asRecord(await server.request('thread/start', {
          ...baseStartParams,
          developerInstructions: this.instructionsAppend,
        }, signal))
      } catch (error: unknown) {
        if (signal.aborted) throw error
        // Fall back to a one-time prompt prefix on the first turn if developerInstructions is unsupported.
        this.prependInstructionsPending = true
        created = asRecord(await server.request('thread/start', baseStartParams, signal))
      }
    } else {
      created = asRecord(await server.request('thread/start', baseStartParams, signal))
    }
    const threadId = readString(asRecord(created?.['thread']), 'id')
    if (threadId === undefined) {
      throw new Error('codex app-server thread/start did not return a thread id')
    }
    this.current = { ...this.current, driverSessionId: threadId }
    this.activeTurn?.queue.push(eventOf('session/state', { state: this.current }))
    this.threadOpen = true
    return threadId
  }

  private async executeTurn(turnCtx: ActiveTurnContext, input: HarnessTurnInput): Promise<void> {
    const signal = turnCtx.abort.signal
    const isAborted = (): boolean => turnCtx.abort.signal.aborted
    if (isAborted()) {
      this.settleTurn(turnCtx, 'interrupted')
      return
    }
    const server = await this.ensureServer(signal)
    const threadId = await this.ensureThread(server, signal)
    if (isAborted()) {
      this.settleTurn(turnCtx, 'interrupted')
      return
    }

    const perm = permissionConfigFor(this.current.permissionMode, this.current.cwd)
    const model = modelArg(this.current.model, this.resolveConfig().defaultModel)
    const effort = this.current.model?.reasoningEffort

    let promptText = input.text
    if (this.prependInstructionsPending && this.instructionsAppend !== undefined) {
      this.prependInstructionsPending = false
      promptText = promptText === ''
        ? this.instructionsAppend
        : `${this.instructionsAppend}\n\n${promptText}`
    }

    const started = asRecord(await server.request('turn/start', {
      threadId,
      input: buildTurnInputs(promptText, input.attachments),
      cwd: this.current.cwd,
      approvalPolicy: perm.approvalPolicy,
      sandboxPolicy: perm.sandboxPolicy,
      ...(model === undefined ? {} : { model }),
      ...(effort === undefined || effort === '' ? {} : { effort }),
    }, signal))

    const serverTurnId = readString(asRecord(started?.['turn']), 'id')
    if (serverTurnId !== undefined) {
      turnCtx.serverTurnId = serverTurnId
    }
    if (isAborted() && serverTurnId !== undefined) {
      void server.request('turn/interrupt', { threadId, turnId: serverTurnId }).catch((error: unknown) => {
        // Turn may already be ending.
        void error
      })
    }

    await turnCtx.done.promise
  }

  private settleTurn(
    turnCtx: ActiveTurnContext,
    reason: 'completed' | 'interrupted' | 'error',
    error?: string,
  ): void {
    if (turnCtx.settled) return
    turnCtx.settled = true
    if (reason === 'completed') {
      if (turnCtx.text !== '' || turnCtx.reasoning !== '') {
        const content: HarnessContentBlock[] = []
        if (turnCtx.reasoning !== '') content.push({ type: 'reasoning', text: turnCtx.reasoning })
        if (turnCtx.text !== '') content.push({ type: 'text', text: turnCtx.text })
        turnCtx.queue.push(eventOf('message/completed', {
          turnId: turnCtx.turnId,
          messageId: turnCtx.messageId,
          content,
        }))
      }
      if (turnCtx.usage !== undefined) {
        turnCtx.queue.push(turnCtx.usage)
      }
      this.started = true
    }
    turnCtx.queue.push(eventOf('turn/ended', {
      turnId: turnCtx.turnId,
      reason,
      ...(error === undefined ? {} : { error }),
    }))
    turnCtx.done.resolve()
  }

  private handleNotification(notification: JsonRpcNotification): void {
    const turnCtx = this.activeTurn
    const params = asRecord(notification.params)
    if (turnCtx === undefined || turnCtx.settled || params === undefined) return

    const threadId = readString(params, 'threadId')
    if (threadId !== undefined && this.current.driverSessionId !== undefined && threadId !== this.current.driverSessionId) {
      return
    }

    switch (notification.method) {
      case 'thread/started': {
        const id = readString(asRecord(params['thread']), 'id')
        if (id !== undefined && id !== this.current.driverSessionId) {
          this.current = { ...this.current, driverSessionId: id }
          turnCtx.queue.push(eventOf('session/state', { state: this.current }))
        }
        break
      }
      case 'turn/started': {
        const id = readString(asRecord(params['turn']), 'id')
        if (id !== undefined && turnCtx.serverTurnId === undefined) {
          turnCtx.serverTurnId = id
        }
        break
      }
      case 'item/agentMessage/delta': {
        const delta = typeof params['delta'] === 'string' ? params['delta'] : ''
        const itemId = readString(params, 'itemId')
        if (delta !== '') {
          if (itemId !== undefined) turnCtx.streamedTextItems.add(itemId)
          turnCtx.text += delta
          turnCtx.queue.push(eventOf('message/delta', {
            turnId: turnCtx.turnId,
            messageId: turnCtx.messageId,
            block: 'text',
            delta,
          }))
        }
        break
      }
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta': {
        const delta = typeof params['delta'] === 'string' ? params['delta'] : ''
        const itemId = readString(params, 'itemId')
        if (delta !== '') {
          if (itemId !== undefined) turnCtx.streamedReasoningItems.add(itemId)
          turnCtx.reasoning += delta
          turnCtx.queue.push(eventOf('message/delta', {
            turnId: turnCtx.turnId,
            messageId: turnCtx.messageId,
            block: 'reasoning',
            delta,
          }))
        }
        break
      }
      case 'item/started': {
        this.handleItemStarted(turnCtx, asRecord(params['item']))
        break
      }
      case 'item/completed': {
        this.handleItemCompleted(turnCtx, asRecord(params['item']))
        break
      }
      case 'thread/tokenUsage/updated': {
        const tokenUsage = asRecord(params['tokenUsage'])
        const breakdown = asRecord(tokenUsage?.['last']) ?? asRecord(tokenUsage?.['total'])
        if (breakdown !== undefined) {
          const inputTokens = readNumber(breakdown, 'inputTokens') ?? 0
          const outputTokens = readNumber(breakdown, 'outputTokens') ?? 0
          const totalTokens = readNumber(breakdown, 'totalTokens') ?? (inputTokens + outputTokens)
          const cacheReadTokens = readNumber(breakdown, 'cachedInputTokens')
          const cacheWriteTokens = readNumber(breakdown, 'cacheWriteInputTokens')
          turnCtx.usage = {
            type: 'usage',
            protocolVersion: HARNESS_PROTOCOL_VERSION,
            time: Date.now(),
            inputTokens,
            outputTokens,
            totalTokens,
            ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
            ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
          }
        }
        break
      }
      case 'error': {
        if (params['willRetry'] === true) break
        const errObj = asRecord(params['error'])
        const message = readString(errObj, 'message') ?? readString(params, 'message') ?? 'Codex turn error'
        turnCtx.turnError = message
        turnCtx.queue.push(eventOf('error', { message }))
        break
      }
      case 'turn/completed': {
        const turn = asRecord(params['turn'])
        const completedId = readString(turn, 'id')
        if (turnCtx.serverTurnId !== undefined && completedId !== undefined && completedId !== turnCtx.serverTurnId) {
          break
        }
        const status = readString(turn, 'status') ?? 'completed'
        if (status === 'interrupted' || turnCtx.abort.signal.aborted) {
          this.settleTurn(turnCtx, 'interrupted')
        } else if (status === 'failed') {
          const errMsg = readString(asRecord(turn?.['error']), 'message') ?? turnCtx.turnError ?? 'Codex turn failed'
          turnCtx.queue.push(eventOf('error', { message: errMsg }))
          this.settleTurn(turnCtx, 'error', errMsg)
        } else {
          this.settleTurn(turnCtx, 'completed')
        }
        break
      }
      default:
        break
    }
  }

  private handleItemStarted(turnCtx: ActiveTurnContext, item: Record<string, unknown> | undefined): void {
    if (item === undefined) return
    const type = readString(item, 'type')
    const itemId = readString(item, 'id')
    if (type === 'commandExecution') {
      const callId: HarnessToolCallId = itemId ?? `call-${String(Date.now())}`
      if (turnCtx.emittedCalls.has(callId)) return
      turnCtx.emittedCalls.add(callId)
      const command = readString(item, 'command') ?? ''
      const cwd = readString(item, 'cwd')
      turnCtx.queue.push(eventOf('tool/call', {
        turnId: turnCtx.turnId,
        callId,
        name: 'shell',
        input: { command, ...(cwd === undefined ? {} : { cwd }) },
      }))
    } else if (type === 'fileChange') {
      const callId: HarnessToolCallId = itemId ?? `call-${String(Date.now())}`
      if (turnCtx.emittedCalls.has(callId)) return
      turnCtx.emittedCalls.add(callId)
      const changes = Array.isArray(item['changes']) ? item['changes'] : []
      turnCtx.queue.push(eventOf('tool/call', {
        turnId: turnCtx.turnId,
        callId,
        name: 'apply_patch',
        input: { changes },
      }))
    } else if (type === 'mcpToolCall') {
      const callId: HarnessToolCallId = itemId ?? `call-${String(Date.now())}`
      if (turnCtx.emittedCalls.has(callId)) return
      turnCtx.emittedCalls.add(callId)
      const server = readString(item, 'server')
      const tool = readString(item, 'tool') ?? 'mcp_tool'
      const name = server !== undefined ? `${server}:${tool}` : tool
      turnCtx.queue.push(eventOf('tool/call', {
        turnId: turnCtx.turnId,
        callId,
        name,
        input: item['arguments'] ?? {},
      }))
    } else if (type === 'webSearch') {
      const callId: HarnessToolCallId = itemId ?? `call-${String(Date.now())}`
      if (turnCtx.emittedCalls.has(callId)) return
      turnCtx.emittedCalls.add(callId)
      turnCtx.queue.push(eventOf('tool/call', {
        turnId: turnCtx.turnId,
        callId,
        name: 'web_search',
        input: { query: readString(item, 'query') ?? '' },
      }))
    }
  }

  private handleItemCompleted(turnCtx: ActiveTurnContext, item: Record<string, unknown> | undefined): void {
    if (item === undefined) return
    const type = readString(item, 'type')
    const itemId = readString(item, 'id')

    if (type === 'agentMessage') {
      const chunk = typeof item['text'] === 'string' ? item['text'] : ''
      if (chunk !== '' && (itemId === undefined || !turnCtx.streamedTextItems.has(itemId))) {
        const delta = turnCtx.text === '' ? chunk : `\n\n${chunk}`
        turnCtx.text += delta
        turnCtx.queue.push(eventOf('message/delta', {
          turnId: turnCtx.turnId,
          messageId: turnCtx.messageId,
          block: 'text',
          delta,
        }))
      }
      return
    }

    if (type === 'reasoning') {
      if (itemId !== undefined && turnCtx.streamedReasoningItems.has(itemId)) return
      const parts: string[] = []
      if (Array.isArray(item['summary'])) {
        for (const s of item['summary']) {
          if (typeof s === 'string' && s !== '') parts.push(s)
        }
      }
      if (parts.length === 0 && Array.isArray(item['content'])) {
        for (const c of item['content']) {
          if (typeof c === 'string' && c !== '') parts.push(c)
        }
      }
      const chunk = parts.join('\n')
      if (chunk !== '') {
        const delta = turnCtx.reasoning === '' ? chunk : `\n${chunk}`
        turnCtx.reasoning += delta
        turnCtx.queue.push(eventOf('message/delta', {
          turnId: turnCtx.turnId,
          messageId: turnCtx.messageId,
          block: 'reasoning',
          delta,
        }))
      }
      return
    }

    if (type === 'commandExecution') {
      const callId: HarnessToolCallId = itemId ?? `call-${String(Date.now())}`
      if (!turnCtx.emittedCalls.has(callId)) {
        turnCtx.emittedCalls.add(callId)
        turnCtx.queue.push(eventOf('tool/call', {
          turnId: turnCtx.turnId,
          callId,
          name: 'shell',
          input: { command: readString(item, 'command') ?? '' },
        }))
      }
      const output = typeof item['aggregatedOutput'] === 'string' ? item['aggregatedOutput'] : ''
      const exitCode = readNumber(item, 'exitCode')
      const status = readString(item, 'status')
      const isError = (exitCode !== undefined && exitCode !== 0) || status === 'failed' || status === 'declined'
      turnCtx.queue.push(eventOf('tool/result', {
        turnId: turnCtx.turnId,
        callId,
        content: output === '' ? '(no output)' : output,
        ...(isError ? { isError: true } : {}),
      }))
      return
    }

    if (type === 'fileChange') {
      const callId: HarnessToolCallId = itemId ?? `call-${String(Date.now())}`
      const changes = Array.isArray(item['changes']) ? item['changes'] : []
      if (!turnCtx.emittedCalls.has(callId)) {
        turnCtx.emittedCalls.add(callId)
        turnCtx.queue.push(eventOf('tool/call', {
          turnId: turnCtx.turnId,
          callId,
          name: 'apply_patch',
          input: { changes },
        }))
      }
      const status = readString(item, 'status')
      const isError = status === 'failed' || status === 'declined'
      turnCtx.queue.push(eventOf('tool/result', {
        turnId: turnCtx.turnId,
        callId,
        content: summarizeFileChanges(changes),
        ...(isError ? { isError: true } : {}),
      }))
      return
    }

    if (type === 'mcpToolCall') {
      const callId: HarnessToolCallId = itemId ?? `call-${String(Date.now())}`
      const server = readString(item, 'server')
      const tool = readString(item, 'tool') ?? 'mcp_tool'
      const name = server !== undefined ? `${server}:${tool}` : tool
      if (!turnCtx.emittedCalls.has(callId)) {
        turnCtx.emittedCalls.add(callId)
        turnCtx.queue.push(eventOf('tool/call', {
          turnId: turnCtx.turnId,
          callId,
          name,
          input: item['arguments'] ?? {},
        }))
      }
      const hasError = item['error'] !== undefined && item['error'] !== null
      const content = hasError ? formatToolOutput(item['error']) : formatToolOutput(item['result'])
      turnCtx.queue.push(eventOf('tool/result', {
        turnId: turnCtx.turnId,
        callId,
        content,
        ...(hasError ? { isError: true } : {}),
      }))
      return
    }

    if (type === 'webSearch') {
      const callId: HarnessToolCallId = itemId ?? `call-${String(Date.now())}`
      if (!turnCtx.emittedCalls.has(callId)) {
        turnCtx.emittedCalls.add(callId)
        turnCtx.queue.push(eventOf('tool/call', {
          turnId: turnCtx.turnId,
          callId,
          name: 'web_search',
          input: { query: readString(item, 'query') ?? '' },
        }))
      }
      turnCtx.queue.push(eventOf('tool/result', {
        turnId: turnCtx.turnId,
        callId,
        content: '(search completed)',
      }))
    }
  }

  private handleServerRequest(client: AppServerClient, request: JsonRpcServerRequest): void {
    const turnCtx = this.activeTurn
    const params = asRecord(request.params)
    if (turnCtx === undefined || turnCtx.settled) {
      if (request.method === 'item/commandExecution/requestApproval' || request.method === 'item/fileChange/requestApproval') {
        client.respond(request.id, { decision: 'cancel' })
      } else if (request.method === 'execCommandApproval' || request.method === 'applyPatchApproval') {
        client.respond(request.id, { decision: 'abort' })
      } else {
        client.respondError(request.id, -32000, 'No active turn for server request')
      }
      return
    }

    if (request.method === 'item/commandExecution/requestApproval') {
      const requestId = `codex-approval-${randomUUID()}`
      const options: readonly HarnessApprovalOption[] = [
        { id: 'accept', label: '允许', kind: 'allow' },
        { id: 'acceptForSession', label: '本会话允许', kind: 'allow-always' },
        { id: 'decline', label: '拒绝', kind: 'deny' },
      ]
      const command = readString(params, 'command')
      const cwd = readString(params, 'cwd')
      const reason = readString(params, 'reason')
      const callId: HarnessToolCallId | undefined = readString(params, 'itemId')

      this.pendingApprovals.set(requestId, {
        options,
        respond: (decision) => {
          const mapped = decision.optionId === 'acceptForSession'
            ? 'acceptForSession'
            : decision.optionId === 'accept'
              ? 'accept'
              : 'decline'
          client.respond(request.id, { decision: mapped })
        },
        decline: () => {
          client.respond(request.id, { decision: 'cancel' })
        },
      })

      const approvalReq: HarnessApprovalRequest = {
        type: 'approval-request',
        protocolVersion: HARNESS_PROTOCOL_VERSION,
        time: Date.now(),
        requestId,
        turnId: turnCtx.turnId,
        ...(callId === undefined ? {} : { callId }),
        name: 'shell',
        input: {
          ...(command === undefined ? {} : { command }),
          ...(cwd === undefined ? {} : { cwd }),
        },
        ...(reason === undefined ? {} : { description: reason }),
        options,
      }
      turnCtx.queue.push(approvalReq)
      return
    }

    if (request.method === 'item/fileChange/requestApproval') {
      const requestId = `codex-approval-${randomUUID()}`
      const options: readonly HarnessApprovalOption[] = [
        { id: 'accept', label: '允许', kind: 'allow' },
        { id: 'acceptForSession', label: '本会话允许', kind: 'allow-always' },
        { id: 'decline', label: '拒绝', kind: 'deny' },
      ]
      const grantRoot = readString(params, 'grantRoot')
      const reason = readString(params, 'reason') ?? 'Codex requests permission to modify files'
      const callId: HarnessToolCallId | undefined = readString(params, 'itemId')

      this.pendingApprovals.set(requestId, {
        options,
        respond: (decision) => {
          const mapped = decision.optionId === 'acceptForSession'
            ? 'acceptForSession'
            : decision.optionId === 'accept'
              ? 'accept'
              : 'decline'
          client.respond(request.id, { decision: mapped })
        },
        decline: () => {
          client.respond(request.id, { decision: 'cancel' })
        },
      })

      const approvalReq: HarnessApprovalRequest = {
        type: 'approval-request',
        protocolVersion: HARNESS_PROTOCOL_VERSION,
        time: Date.now(),
        requestId,
        turnId: turnCtx.turnId,
        ...(callId === undefined ? {} : { callId }),
        name: 'apply_patch',
        input: grantRoot === undefined ? {} : { path: grantRoot },
        description: reason,
        options,
      }
      turnCtx.queue.push(approvalReq)
      return
    }

    if (request.method === 'execCommandApproval' || request.method === 'applyPatchApproval') {
      const requestId = `codex-approval-${randomUUID()}`
      const options: readonly HarnessApprovalOption[] = [
        { id: 'allow', label: '允许', kind: 'allow' },
        { id: 'allow-always', label: '本会话允许', kind: 'allow-always' },
        { id: 'deny', label: '拒绝', kind: 'deny' },
      ]
      const callId: HarnessToolCallId | undefined = readString(params, 'callId')
      const reason = readString(params, 'reason')
      const command = Array.isArray(params?.['command'])
        ? params['command'].map(String).join(' ')
        : readString(params, 'command')

      this.pendingApprovals.set(requestId, {
        options,
        respond: (decision) => {
          const mapped = decision.optionId === 'allow-always'
            ? 'approved_for_session'
            : decision.optionId === 'allow'
              ? 'approved'
              : 'denied'
          client.respond(request.id, { decision: mapped })
        },
        decline: () => {
          client.respond(request.id, { decision: 'abort' })
        },
      })

      turnCtx.queue.push({
        type: 'approval-request',
        protocolVersion: HARNESS_PROTOCOL_VERSION,
        time: Date.now(),
        requestId,
        turnId: turnCtx.turnId,
        ...(callId === undefined ? {} : { callId }),
        name: request.method === 'execCommandApproval' ? 'shell' : 'apply_patch',
        input: command === undefined ? (params ?? {}) : { command },
        ...(reason === undefined ? {} : { description: reason }),
        options,
      })
      return
    }

    if (request.method === 'item/tool/requestUserInput') {
      const rawQuestions = Array.isArray(params?.['questions']) ? params['questions'] : []
      const questionMeta: Array<{ readonly id: string; readonly text: string }> = []
      const normalizedQuestions: Array<Record<string, unknown>> = []
      for (const rawQ of rawQuestions) {
        const q = asRecord(rawQ)
        const id = readString(q, 'id')
        const question = readString(q, 'question')
        if (id === undefined || question === undefined) continue
        questionMeta.push({ id, text: question })
        const header = readString(q, 'header')
        const rawOpts = Array.isArray(q?.['options']) ? q['options'] : []
        const opts = rawOpts.flatMap((rawOpt) => {
          const o = asRecord(rawOpt)
          const label = readString(o, 'label')
          if (label === undefined) return []
          const description = readString(o, 'description')
          return [{ label, ...(description === undefined ? {} : { description }) }]
        })
        normalizedQuestions.push({
          question,
          ...(header === undefined ? {} : { header }),
          ...(opts.length > 0 ? { options: opts } : {}),
          multiSelect: false,
        })
      }

      if (normalizedQuestions.length === 0) {
        client.respond(request.id, { answers: {} })
        return
      }

      const requestId = `codex-question-${randomUUID()}`
      const options: readonly HarnessApprovalOption[] = [
        { id: 'allow', label: '提交', kind: 'allow' },
        { id: 'deny', label: '取消', kind: 'deny' },
      ]
      const callId: HarnessToolCallId | undefined = readString(params, 'itemId')

      this.pendingApprovals.set(requestId, {
        options,
        respond: (decision) => {
          if (decision.optionId === 'deny') {
            client.respond(request.id, { answers: {} })
            return
          }
          const rawAnswers = asRecord(decision.updatedInput?.['answers'])
          const answers: Record<string, { answers: string[] }> = {}
          for (const meta of questionMeta) {
            const answerValue = rawAnswers?.[meta.text] ?? rawAnswers?.[meta.id]
            if (typeof answerValue === 'string' && answerValue.trim() !== '') {
              answers[meta.id] = { answers: [answerValue.trim()] }
            }
          }
          client.respond(request.id, { answers })
        },
        decline: () => {
          client.respond(request.id, { answers: {} })
        },
      })

      turnCtx.queue.push({
        type: 'approval-request',
        protocolVersion: HARNESS_PROTOCOL_VERSION,
        time: Date.now(),
        requestId,
        turnId: turnCtx.turnId,
        ...(callId === undefined ? {} : { callId }),
        name: 'AskUserQuestion',
        input: { questions: normalizedQuestions },
        options,
      })
      return
    }

    client.respondError(request.id, -32601, `Unsupported server request: ${request.method}`)
  }
}

/** Black-box Codex CLI driver backed by persistent `codex app-server` sessions. */
export class CodexDriver implements HarnessDriver {
  readonly id = 'codex'
  readonly displayName = 'Codex'
  readonly description = 'Codex CLI (app-server)'
  readonly capabilities = CAPABILITIES
  private readonly initialExecutable: string | undefined
  private config: HarnessDriverConfig = {}
  private cachedModels: { readonly catalog: HarnessModelCatalog; readonly expiresAt: number } | undefined

  constructor(options: { readonly executable?: string } = {}) {
    this.initialExecutable = options.executable
  }

  configure(config: HarnessDriverConfig): void {
    this.config = { ...config }
    this.cachedModels = undefined
  }

  private currentExecutable(): string | undefined {
    const configured = this.config.executablePath?.trim()
    if (configured !== undefined && configured !== '') {
      return existsSync(configured) ? configured : undefined
    }
    return this.initialExecutable ?? codexBin()
  }

  permissionModes(): readonly HarnessPermissionMode[] { return PERMISSIONS }

  async models(signal?: AbortSignal): Promise<HarnessModelCatalog> {
    if (this.cachedModels !== undefined && Date.now() < this.cachedModels.expiresAt) {
      return this.cachedModels.catalog
    }
    const executable = this.currentExecutable()
    if (executable !== undefined) {
      const probed = await this.probeModelsViaAppServer(executable, signal)
      if (probed !== undefined) {
        this.cachedModels = { catalog: probed, expiresAt: Date.now() + MODEL_CACHE_MS }
        return probed
      }
    }
    return { models: buildFallbackCodexModels(this.config.defaultModel), default: { model: DEFAULT_MODEL } }
  }

  private async probeModelsViaAppServer(
    executable: string,
    outerSignal?: AbortSignal,
  ): Promise<HarnessModelCatalog | undefined> {
    const controller = new AbortController()
    const onOuterAbort = (): void => { controller.abort(outerSignal?.reason) }
    if (outerSignal?.aborted) return undefined
    outerSignal?.addEventListener('abort', onOuterAbort, { once: true })
    const timer = setTimeout(() => { controller.abort(new Error('model/list timed out')) }, MODEL_PROBE_TIMEOUT_MS)
    const client = new AppServerClient(executable, process.cwd(), this.config)
    try {
      await client.initialize(controller.signal)
      const res = await client.request('model/list', {}, controller.signal)
      return parseModelsFromResponse(res, this.config.defaultModel)
    } catch (error: unknown) {
      // Fallback to ~/.codex/config.toml when app-server model/list is unavailable.
      void error
      return undefined
    } finally {
      clearTimeout(timer)
      outerSignal?.removeEventListener('abort', onOuterAbort)
      await client.close()
    }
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
    const env = codexEnv(isJsExecutable(executable), this.config)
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

  create(input: HarnessSessionCreate): Promise<HarnessSession> {
    const state: HarnessSessionState = {
      cwd: input.cwd,
      ...(input.model === undefined ? { model: { model: DEFAULT_MODEL } } : { model: input.model }),
      permissionMode: input.permissionMode ?? 'workspace-write',
      ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
    }
    return Promise.resolve(new CodexSession(
      `codex-${randomUUID()}`,
      state,
      () => this.currentExecutable(),
      () => this.config,
      false,
      input.env,
      input.instructionsAppend,
      input.mcpServers,
    ))
  }

  resume(input: HarnessSessionResume): Promise<HarnessSession> {
    const state: HarnessSessionState = {
      ...input.state,
      ...(input.model === undefined ? {} : { model: input.model }),
      ...(input.permissionMode === undefined ? {} : { permissionMode: input.permissionMode }),
    }
    return Promise.resolve(new CodexSession(
      `codex-${randomUUID()}`,
      state,
      () => this.currentExecutable(),
      () => this.config,
      true,
      input.env,
      input.instructionsAppend,
      input.mcpServers,
    ))
  }
}

export default CodexDriver
