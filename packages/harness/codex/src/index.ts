/**
 * Black-box Codex CLI harness driver.
 *
 * Codex owns its loop, prompt/context, tools, sandbox, and model. The driver
 * spawns `codex exec --json` per turn, maps its JSONL item events onto generic
 * HarnessEvents, and keeps the native thread id for resume. Codex exec has no
 * interactive approval surface, so `approvals` is false; permission modes map
 * to Codex sandbox modes.
 */

import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import type {
  HarnessCapabilities,
  HarnessContentBlock,
  HarnessDriver,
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

const DEFAULT_MODEL = 'gpt-5.6-luna'
const MODELS: readonly HarnessModel[] = [
  { id: DEFAULT_MODEL, name: 'GPT-5.6 Luna', default: true },
  { id: 'default', name: 'Codex configured default' },
]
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
  partialMessages: false,
  mcp: false,
  subagents: false,
}
const PERMISSIONS: readonly HarnessPermissionMode[] = [
  { id: 'read-only', name: 'Read only', description: 'Codex may read but not write' },
  { id: 'workspace-write', name: 'Workspace write', description: 'Codex may write inside the workspace' },
  { id: 'danger-full-access', name: 'Full access', description: 'Codex may run anything without sandboxing' },
]

const CHATGPT_CODEX = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex'

function codexBin(): string | undefined {
  if (existsSync(CHATGPT_CODEX)) return CHATGPT_CODEX
  const resources = (process as NodeJS.Process & { readonly resourcesPath?: string }).resourcesPath
  if (resources !== undefined) {
    const unpacked = join(resources, 'app.asar.unpacked', 'dsh', 'node_modules', '@openai', 'codex', 'bin', 'codex.js')
    if (existsSync(unpacked)) return unpacked
  }
  try {
    const require = createRequire(import.meta.url)
    const pkg = require.resolve('@openai/codex/package.json')
    const bin = join(dirname(pkg), 'bin', 'codex.js')
    if (existsSync(bin)) return bin
  } catch { /* not installed */ }
  for (const dir of (process.env.PATH ?? '').split(':').filter(Boolean)) {
    const candidate = join(dir, 'codex')
    if (existsSync(candidate)) return candidate
  }
  return undefined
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

function codexEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const name of ['HOME', 'PATH', 'USER', 'SHELL', 'TMPDIR', 'LANG', 'LC_ALL', 'TERM', 'CODEX_HOME', 'DSH_DESKTOP_NODE_EXECUTABLE', 'DSH_NODE_EXECUTABLE', 'ELECTRON_RUN_AS_NODE']) {
    const value = process.env[name]
    if (value !== undefined && value !== '') env[name] = value
  }
  return { ...env, ELECTRON_RUN_AS_NODE: '1' }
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
  private readonly executable: string | undefined

  constructor(sessionId: string, state: HarnessSessionState, executable: string | undefined, started: boolean) {
    this.sessionId = sessionId
    this.current = state
    this.executable = executable
    this.started = started
  }

  get state(): HarnessSessionState { return this.current }

  send(input: HarnessTurnInput): AsyncIterable<HarnessEvent> {
    if (this.closed) throw new Error('codex session is closed')
    if (this.running) throw new Error('codex session already has a running turn')
    if (this.executable === undefined) throw new Error('codex executable not found')
    this.running = true
    const turnId = `turn-${++this.turnCounter}` as HarnessTurnId
    const abort = new AbortController()
    this.abort = abort
    async function* run(this: CodexSession): AsyncIterable<HarnessEvent> {
      try {
        yield* this.turn(turnId, input.text, abort)
      } finally {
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
    if (this.running) throw new Error('cannot change permission mode during a running turn')
    this.current = { ...this.current, permissionMode: mode }
  }

  async interrupt(): Promise<void> { this.abort?.abort(new Error('interrupted')) }
  async close(): Promise<void> { this.closed = true; await this.interrupt() }

  private async *turn(turnId: HarnessTurnId, prompt: string, abort: AbortController): AsyncIterable<HarnessEvent> {
    const thread = this.current.driverSessionId
    const model = this.current.model?.model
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
      : [...base, 'resume', '--json', ...(model === undefined || model === 'default' ? [] : ['-m', model]),
        ...(permission === 'danger-full-access' ? ['--dangerously-bypass-approvals-and-sandbox'] : []), thread, prompt]
    const invocation = codexSpawn(this.executable!, args)
    const child = spawn(invocation.command, invocation.argv, {
      cwd: this.current.cwd, env: codexEnv(), stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stderr = ''
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); if (stderr.length > 16_000) stderr = stderr.slice(-16_000) })
    const queue: HarnessEvent[] = []
    const signal = abort.signal
    const onAbort = (): void => { child.kill('SIGTERM') }
    signal.addEventListener('abort', onAbort, { once: true })
    yield eventOf('session/opened', { state: this.current })
    if (!this.titled) {
      this.titled = true
      yield eventOf('title', { title: fallbackHarnessTitle(prompt) })
    }
    yield eventOf('turn/started', { turnId })
    let text = ''
    let reasoning = ''
    let usage: HarnessUsageEvent | undefined
    let closed = false
    const lines = createInterface({ input: child.stdout })
    for await (const line of lines) {
      if (line.trim() === '') continue
      let value: Record<string, unknown>
      try { value = JSON.parse(line) as Record<string, unknown> } catch { continue }
      if (value['type'] === 'thread.started' && typeof value['thread_id'] === 'string') {
        this.current = { ...this.current, driverSessionId: value['thread_id'] }
        yield eventOf('session/state', { state: this.current })
      } else if (value['type'] === 'item.completed') {
        const item = (value['item'] ?? {}) as CodexItem
        if (item.type === 'agent_message') text += itemText(item)
        else if (item.type === 'reasoning') reasoning += itemText(item)
        else if (item.type === 'command_execution') {
          const callId = String(item.id ?? `call-${String(Date.now())}`) as HarnessToolCallId
          yield eventOf('tool/call', {
            turnId, callId, name: 'shell', input: { command: commandOf(item) },
          })
          yield eventOf('tool/result', {
            turnId, callId,
            content: outputOf(item) === '' ? '(no output)' : outputOf(item),
            ...(typeof item.exit_code === 'number' && item.exit_code !== 0 ? { isError: true } : {}),
          })
        }
      } else if (value['type'] === 'turn.completed' && value['usage'] !== null && typeof value['usage'] === 'object') {
        const record = value['usage'] as Record<string, unknown>
        usage = {
          type: 'usage',
          protocolVersion: HARNESS_PROTOCOL_VERSION,
          time: Date.now(),
          inputTokens: typeof record['input_tokens'] === 'number' ? record['input_tokens'] : 0,
          outputTokens: typeof record['output_tokens'] === 'number' ? record['output_tokens'] : 0,
          ...(typeof record['cached_input_tokens'] === 'number' ? { cacheReadTokens: record['cached_input_tokens'] } : {}),
        }
      } else if (value['type'] === 'error' && typeof value['message'] === 'string') {
        yield eventOf('error', { message: value['message'] })
      }
      void queue
    }
    const code = await new Promise<number | null>(resolve => { child.once('close', resolve) })
    signal.removeEventListener('abort', onAbort)
    if (closed) return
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
      yield eventOf('message/completed', { turnId, messageId: `message-${turnId}`, content })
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
  private readonly executable: string | undefined

  constructor(options: { readonly executable?: string } = {}) {
    this.executable = options.executable ?? codexBin()
  }

  permissionModes(): readonly HarnessPermissionMode[] { return PERMISSIONS }

  async models(): Promise<HarnessModelCatalog> {
    return { models: MODELS, default: { model: DEFAULT_MODEL } }
  }

  async create(input: HarnessSessionCreate): Promise<HarnessSession> {
    const state: HarnessSessionState = {
      cwd: input.cwd,
      ...(input.model === undefined ? { model: { model: DEFAULT_MODEL } } : { model: input.model }),
      permissionMode: input.permissionMode ?? 'workspace-write',
      ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
    }
    return new CodexSession(`codex-${crypto.randomUUID()}`, state, this.executable, false)
  }

  async resume(input: HarnessSessionResume): Promise<HarnessSession> {
    const state: HarnessSessionState = {
      ...input.state,
      ...(input.model === undefined ? {} : { model: input.model }),
      ...(input.permissionMode === undefined ? {} : { permissionMode: input.permissionMode }),
    }
    return new CodexSession(`codex-${crypto.randomUUID()}`, state, this.executable, true)
  }
}

export default CodexDriver
