/**
 * Black-box Antigravity CLI (`agy`) harness driver.
 *
 * Antigravity owns its loop, prompt/context, tools, modes, and models. This
 * driver spawns `agy -p <prompt> --output-format stream-json` per turn, maps
 * its NDJSON `init`, `step_update`, and `result` events onto generic
 * HarnessEvents, and preserves `conversation_id` for multi-turn `--conversation`
 * resume.
 *
 * @module @deepseek-ai/dsh-harness-antigravity
 */

import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import type {
  HarnessAttachment,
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
  HarnessTurnId,
  HarnessTurnInput,
  HarnessUsageEvent,
} from '@deepseek-ai/dsh-harness-interface'
import { HARNESS_PROTOCOL_VERSION, fallbackHarnessTitle, mergeHarnessEnv } from '@deepseek-ai/dsh-harness-interface'

const AGY_DIRS = [join(homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin']
const DEFAULT_MODEL = 'default'
const MODEL_CACHE_MS = 60_000
const MODEL_LIST_TIMEOUT_MS = 10_000

const DEFAULT_MODEL_ENTRY: HarnessModel = {
  id: DEFAULT_MODEL,
  name: 'Default (Antigravity)',
  description: 'Use the default model configured in Antigravity CLI',
  default: true,
}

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

const PERMISSIONS: readonly HarnessPermissionMode[] = [
  { id: 'plan', name: 'Plan (read-only)', description: 'Analyze and plan without modifying files' },
  { id: 'accept-edits', name: 'Accept edits', description: 'Auto-accept workspace file edits' },
  { id: 'auto', name: 'Auto', description: 'Run with Antigravity auto execution mode' },
  { id: 'bypassPermissions', name: 'Full access', description: 'Skip all permission prompts (--dangerously-skip-permissions)' },
]

const AGY_PASSTHROUGH_ENV = new Set([
  'HOME', 'PATH', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG', 'LC_ALL', 'TERM', 'COLORTERM',
  'SSH_AUTH_SOCK', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
  'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
])

function findAgy(configuredPath?: string): string | undefined {
  const trimmed = configuredPath?.trim()
  if (trimmed !== undefined && trimmed !== '') {
    try {
      return existsSync(trimmed) ? realpathSync.native(trimmed) : undefined
    } catch (_unreadablePath: unknown) {
      // Unreadable custom path is reported as missing by diagnose().
      return undefined
    }
  }
  const path = process.env.PATH ?? ''
  const candidates = [...path.split(':').filter(Boolean), ...AGY_DIRS]
  for (const dir of candidates) {
    const candidate = join(dir, 'agy')
    try {
      if (existsSync(candidate)) return realpathSync.native(candidate)
    } catch (_unreadableCandidate: unknown) {
      // Skip unreadable PATH directories while probing candidates.
    }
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
    .find(line => line !== '' && !line.startsWith('file://') && !line.startsWith('at ') && !line.startsWith('^'))
  return (firstMeaningful ?? fallback).slice(0, 200)
}

function agyEnv(config: HarnessDriverConfig = {}): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [name, value] of Object.entries(process.env)) {
    if (value === undefined || value === '') continue
    if (
      AGY_PASSTHROUGH_ENV.has(name)
      || name.startsWith('GEMINI_')
      || name.startsWith('GOOGLE_')
      || name.startsWith('ANTIGRAVITY_')
      || name.startsWith('AGY_')
    ) {
      env[name] = value
    }
  }
  if (config.extraEnv !== undefined) {
    for (const [name, value] of Object.entries(config.extraEnv)) {
      if (name.trim() !== '' && value !== '') env[name.trim()] = value
    }
  }
  if (config.apiKey !== undefined && config.apiKey.trim() !== '') {
    env['GEMINI_API_KEY'] = config.apiKey.trim()
  }
  if (config.baseUrl !== undefined && config.baseUrl.trim() !== '') {
    env['GOOGLE_GEMINI_BASE_URL'] = config.baseUrl.trim()
  }
  return env
}

function permissionArgsFor(mode: string): string[] {
  switch (mode) {
    case 'bypassPermissions':
    case 'danger-full-access':
      return ['--dangerously-skip-permissions']
    case 'plan':
    case 'read-only':
      return ['--mode', 'plan']
    case 'auto':
      return ['--mode', 'auto']
    case 'accept-edits':
    case 'workspace-write':
    default:
      return ['--mode', 'accept-edits']
  }
}

/**
 * Parse tab-separated `agy models` output into HarnessModel entries.
 * @param stdout - Raw stdout from `agy models`.
 * @returns Normalized model list with the default entry first.
 */
export function parseAgyModelsOutput(stdout: string): readonly HarnessModel[] {
  const models: HarnessModel[] = [DEFAULT_MODEL_ENTRY]
  const seen = new Set<string>([DEFAULT_MODEL])
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '' || !trimmed.includes('\t')) continue
    const [rawId, ...rest] = trimmed.split('\t')
    const id = rawId?.trim() ?? ''
    const name = rest.join(' ').trim()
    if (id === '' || seen.has(id)) continue
    seen.add(id)
    models.push({ id, name: name === '' ? id : name })
  }
  return models
}

function eventOf<T extends HarnessEvent['type']>(
  type: T,
  data: Omit<Extract<HarnessEvent, { type: T }>, 'type' | 'protocolVersion' | 'time'>,
): Extract<HarnessEvent, { type: T }> {
  return { type, protocolVersion: HARNESS_PROTOCOL_VERSION, time: Date.now(), ...data } as Extract<HarnessEvent, { type: T }>
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function usageFromRecord(record: Record<string, unknown> | undefined): HarnessUsageEvent | undefined {
  if (record === undefined) return undefined
  const inputTokens = typeof record['input_tokens'] === 'number' ? record['input_tokens'] : 0
  const outputTokens = typeof record['output_tokens'] === 'number' ? record['output_tokens'] : 0
  const cacheReadTokens = typeof record['cache_read_tokens'] === 'number' ? record['cache_read_tokens'] : undefined
  const totalTokens = typeof record['total_tokens'] === 'number' ? record['total_tokens'] : inputTokens + outputTokens
  return {
    type: 'usage',
    protocolVersion: HARNESS_PROTOCOL_VERSION,
    time: Date.now(),
    inputTokens,
    outputTokens,
    ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
    totalTokens,
  }
}

function toolOutputText(toolInfo: Record<string, unknown> | undefined): string {
  if (toolInfo === undefined) return '(completed)'
  const candidate = toolInfo['output'] ?? toolInfo['result'] ?? toolInfo['error']
  if (typeof candidate === 'string') return candidate === '' ? '(no output)' : candidate
  if (candidate !== undefined && candidate !== null) return JSON.stringify(candidate)
  return '(completed)'
}

function extensionForMediaType(mediaType: string | undefined): string {
  switch (mediaType?.toLowerCase()) {
    case 'image/jpeg':
    case 'image/jpg':
      return '.jpg'
    case 'image/gif':
      return '.gif'
    case 'image/webp':
      return '.webp'
    case 'image/png':
      return '.png'
    default:
      return '.bin'
  }
}

function prepareAgyAttachments(
  prompt: string,
  attachments: readonly HarnessAttachment[] | undefined,
  cwd: string,
): { prompt: string; extraDirs: string[]; cleanup: () => void } {
  if (attachments === undefined || attachments.length === 0) {
    return { prompt, extraDirs: [], cleanup: () => {} }
  }
  const notes: string[] = []
  const dirSet = new Set<string>()
  let tempDir: string | undefined

  const addDirIfOutsideCwd = (filePath: string): void => {
    const dir = dirname(filePath)
    if (dir !== '' && dir !== cwd && !dir.startsWith(`${cwd}/`)) {
      dirSet.add(dir)
    }
  }

  for (const [i, attachment] of attachments.entries()) {
    let resolvedPath = attachment.path
    if ((resolvedPath === undefined || resolvedPath === '') && attachment.data !== undefined && attachment.data.byteLength > 0) {
      tempDir ??= mkdtempSync(join(tmpdir(), 'dsh-agy-att-'))
      const safeName = attachment.name !== undefined && attachment.name.trim() !== ''
        ? basename(attachment.name.trim()).replace(/[^a-zA-Z0-9._-]/gu, '_')
        : `attachment-${String(i + 1)}${extensionForMediaType(attachment.mediaType)}`
      resolvedPath = join(tempDir, safeName)
      writeFileSync(resolvedPath, attachment.data, { mode: 0o600 })
    }
    if (resolvedPath !== undefined && resolvedPath !== '') {
      addDirIfOutsideCwd(resolvedPath)
      const label = attachment.name ?? basename(resolvedPath)
      const tag = attachment.kind === 'image' ? 'Attached image' : 'Attached file'
      notes.push(`[${tag}: ${label} (${resolvedPath})]`)
    }
  }

  const combined = [prompt, ...notes].filter(part => part !== '').join('\n\n')
  const cleanup = (): void => {
    if (tempDir !== undefined) {
      try {
        rmSync(tempDir, { recursive: true, force: true })
      } catch (error: unknown) {
        // Best-effort temp attachment cleanup.
        void error
      }
    }
  }
  return { prompt: combined, extraDirs: [...dirSet], cleanup }
}

class AntigravitySession implements HarnessSession {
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
  private readonly sessionEnv: Readonly<Record<string, string>> | undefined
  private readonly instructionsAppend: string | undefined
  private instructionsApplied: boolean

  constructor(
    sessionId: string,
    state: HarnessSessionState,
    resolveExecutable: () => string | undefined,
    resolveConfig: () => HarnessDriverConfig,
    started: boolean,
    sessionEnv?: Readonly<Record<string, string>>,
    instructionsAppend?: string,
  ) {
    this.sessionId = sessionId
    this.current = state
    this.resolveExecutable = resolveExecutable
    this.resolveConfig = resolveConfig
    this.started = started
    this.sessionEnv = sessionEnv
    this.instructionsAppend = instructionsAppend?.trim() || undefined
    this.instructionsApplied = started
  }

  get state(): HarnessSessionState {
    return this.current
  }

  send(input: HarnessTurnInput): AsyncIterable<HarnessEvent> {
    if (this.closed) throw new Error('antigravity session is closed')
    if (this.running) throw new Error('antigravity session already has a running turn')
    if (this.resolveExecutable() === undefined) throw new Error('agy executable not found on PATH')
    this.running = true
    const turnId = `turn-${String(++this.turnCounter)}`
    const abort = new AbortController()
    this.abort = abort
    const onInputAbort = (): void => { abort.abort(input.signal?.reason ?? new Error('interrupted')) }
    if (input.signal?.aborted) {
      abort.abort(input.signal.reason ?? new Error('interrupted'))
    } else {
      input.signal?.addEventListener('abort', onInputAbort, { once: true })
    }
    async function* run(this: AntigravitySession): AsyncIterable<HarnessEvent> {
      try {
        yield* this.turn(turnId, input.text, input.attachments, abort)
      } finally {
        input.signal?.removeEventListener('abort', onInputAbort)
        this.running = false
        this.abort = undefined
      }
    }
    return run.call(this)
  }

  async approve(): Promise<void> {
    throw new Error('antigravity print mode has no interactive approval surface')
  }

  async selectModel(selection: HarnessModelSelection): Promise<void> {
    if (this.running) throw new Error('cannot change model during a running turn')
    this.current = { ...this.current, model: selection }
  }

  async setPermissionMode(mode: string): Promise<void> {
    this.current = { ...this.current, permissionMode: mode }
  }

  async interrupt(): Promise<void> {
    this.abort?.abort(new Error('interrupted'))
  }

  async close(): Promise<void> {
    this.closed = true
    await this.interrupt()
  }

  private async *turn(
    turnId: HarnessTurnId,
    prompt: string,
    attachments: readonly HarnessAttachment[] | undefined,
    abort: AbortController,
  ): AsyncIterable<HarnessEvent> {
    const executable = this.resolveExecutable()
    if (executable === undefined) throw new Error('agy executable not found on PATH')
    const config = this.resolveConfig()
    const conversationId = this.current.driverSessionId
    const configuredDefault = config.defaultModel?.trim() || undefined
    const rawModel = this.current.model?.model
    const model = rawModel === undefined || rawModel === '' || rawModel === DEFAULT_MODEL ? configuredDefault : rawModel
    const permission = this.current.permissionMode ?? 'accept-edits'
    let promptText = prompt
    if (!this.instructionsApplied && this.instructionsAppend !== undefined) {
      this.instructionsApplied = true
      promptText = promptText === ''
        ? this.instructionsAppend
        : `${this.instructionsAppend}\n\n${promptText}`
    }
    const prepared = prepareAgyAttachments(promptText, attachments, this.current.cwd)
    const addDirArgs = prepared.extraDirs.flatMap(dir => ['--add-dir', dir])
    const args: string[] = [
      '--output-format', 'stream-json',
      ...permissionArgsFor(permission),
      ...addDirArgs,
      ...(model === undefined || model === '' || model === DEFAULT_MODEL ? [] : ['--model', model]),
      ...(this.started && conversationId !== undefined ? ['--conversation', conversationId] : []),
      '-p', prepared.prompt,
    ]
    const child = spawn(executable, args, {
      cwd: this.current.cwd,
      env: mergeHarnessEnv(agyEnv(config), this.sessionEnv),
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stderr = ''
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
      if (stderr.length > 16_000) stderr = stderr.slice(-16_000)
    })
    const signal = abort.signal
    const onAbort = (): void => { child.kill('SIGTERM') }
    signal.addEventListener('abort', onAbort, { once: true })

    try {
      const titleSeed = prompt.trim() !== ''
        ? prompt
        : (attachments?.[0]?.name ?? 'Attachment')
      yield eventOf('session/opened', { state: this.current })
      if (!this.titled) {
        this.titled = true
        yield eventOf('title', { title: fallbackHarnessTitle(titleSeed) })
      }
      yield eventOf('turn/started', { turnId })

      const messageId = `message-${turnId}`
      let text = ''
      let reasoning = ''
      let usage: HarnessUsageEvent | undefined
      let resultError: string | undefined
      const emittedCalls = new Set<string>()
      const settledCalls = new Set<string>()
      const lines = createInterface({ input: child.stdout })

      for await (const line of lines) {
        if (line.trim() === '') continue
        let payload: Record<string, unknown>
        try {
          const parsed: unknown = JSON.parse(line)
          const record = asRecord(parsed)
          if (record === undefined) continue
          payload = record
        } catch { /* ignore non-JSON status lines */
          continue
        }
        const eventType = payload['event']
        const topConversationId = typeof payload['conversation_id'] === 'string' ? payload['conversation_id'] : undefined
        if (topConversationId !== undefined && topConversationId !== '' && topConversationId !== this.current.driverSessionId) {
          this.current = { ...this.current, driverSessionId: topConversationId }
          yield eventOf('session/state', { state: this.current })
        }

        if (eventType === 'step_update') {
          const update = asRecord(payload['step_update'])
          if (update === undefined) continue
          const convId = typeof update['conversation_id'] === 'string' ? update['conversation_id'] : undefined
          if (convId !== undefined && convId !== '' && convId !== this.current.driverSessionId) {
            this.current = { ...this.current, driverSessionId: convId }
            yield eventOf('session/state', { state: this.current })
          }
          const stepType = update['step_type']
          const state = typeof update['state'] === 'string' ? update['state'] : ''
          if (stepType === 'tool') {
            const stepIndex = typeof update['step_index'] === 'number' ? update['step_index'] : Date.now()
            const callId = `agy-step-${String(stepIndex)}`
            const toolInfo = asRecord(update['tool_info'])
            const name = typeof toolInfo?.['name'] === 'string'
              ? toolInfo['name']
              : (typeof update['tool_name'] === 'string' ? update['tool_name'] : 'tool')
            const params = toolInfo?.['parameters'] ?? {}
            if (!emittedCalls.has(callId)) {
              emittedCalls.add(callId)
              yield eventOf('tool/call', { turnId, callId, name, input: params })
            }
            if (state !== '' && state !== 'ACTIVE' && state !== 'PENDING' && !settledCalls.has(callId)) {
              settledCalls.add(callId)
              const isError = state !== 'DONE' || Boolean(toolInfo?.['error'])
              yield eventOf('tool/result', {
                turnId,
                callId,
                content: toolOutputText(toolInfo),
                ...(isError ? { isError: true } : {}),
              })
            }
          } else if (stepType === 'agent_response') {
            const thinkingDelta = update['thinking_delta']
            if (typeof thinkingDelta === 'string' && thinkingDelta !== '') {
              reasoning += thinkingDelta
              yield eventOf('message/delta', { turnId, messageId, block: 'reasoning', delta: thinkingDelta })
            }
            const textDelta = update['text_delta']
            if (typeof textDelta === 'string' && textDelta !== '') {
              text += textDelta
              yield eventOf('message/delta', { turnId, messageId, block: 'text', delta: textDelta })
            }
          }
        } else if (eventType === 'result') {
          const result = asRecord(payload['result'])
          if (result === undefined) continue
          const convId = typeof result['conversation_id'] === 'string' ? result['conversation_id'] : undefined
          if (convId !== undefined && convId !== '' && convId !== this.current.driverSessionId) {
            this.current = { ...this.current, driverSessionId: convId }
            yield eventOf('session/state', { state: this.current })
          }
          const status = typeof result['status'] === 'string' ? result['status'] : 'SUCCESS'
          if (status !== 'SUCCESS') {
            const detail = typeof result['error'] === 'string'
              ? result['error']
              : (typeof result['response'] === 'string' && result['response'] !== '' ? result['response'] : `Antigravity ended with status ${status}`)
            resultError = detail
          }
          const response = result['response']
          if (text === '' && typeof response === 'string' && response !== '') {
            text = response
            yield eventOf('message/delta', { turnId, messageId, block: 'text', delta: response })
          }
          const parsedUsage = usageFromRecord(asRecord(result['usage']))
          if (parsedUsage !== undefined) usage = parsedUsage
        } else if (eventType === 'error') {
          const message = typeof payload['message'] === 'string' ? payload['message'] : 'Antigravity error'
          resultError = message
        }
      }

      const code = await new Promise<number | null>((resolve) => { child.once('close', resolve) })
      if (signal.aborted) {
        yield eventOf('turn/ended', { turnId, reason: 'interrupted' })
        return
      }
      if (resultError !== undefined) {
        yield eventOf('error', { message: resultError })
        yield eventOf('turn/ended', { turnId, reason: 'error', error: resultError })
        return
      }
      if (code !== 0) {
        const message = stderr.trim() === '' ? `agy exited ${String(code)}` : stderr.trim().slice(-1000)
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
    } finally {
      signal.removeEventListener('abort', onAbort)
      prepared.cleanup()
    }
  }
}

/** Antigravity CLI (`agy`) driver: models, streaming turns, permission modes, and conversation resume. */
export class AntigravityDriver implements HarnessDriver {
  readonly id = 'antigravity'
  readonly displayName = 'Antigravity'
  readonly description = 'Antigravity CLI (agy)'
  readonly capabilities = CAPABILITIES
  private readonly initialExecutable: string | undefined
  private config: HarnessDriverConfig = {}
  private modelCache: { readonly at: number; readonly models: readonly HarnessModel[] } | undefined
  private modelInflight: Promise<readonly HarnessModel[]> | undefined

  constructor(options: { readonly executable?: string } = {}) {
    this.initialExecutable = options.executable
  }

  configure(config: HarnessDriverConfig): void {
    this.config = { ...config }
    this.modelCache = undefined
  }

  private currentExecutable(): string | undefined {
    const configured = this.config.executablePath?.trim()
    if (configured !== undefined && configured !== '') {
      return findAgy(configured)
    }
    return this.initialExecutable ?? findAgy()
  }

  permissionModes(): readonly HarnessPermissionMode[] {
    return PERMISSIONS
  }

  async models(): Promise<HarnessModelCatalog> {
    const models = await this.availableModels()
    return { models, default: { model: DEFAULT_MODEL } }
  }

  async create(input: HarnessSessionCreate): Promise<HarnessSession> {
    const state: HarnessSessionState = {
      cwd: input.cwd,
      model: input.model ?? { model: DEFAULT_MODEL },
      permissionMode: input.permissionMode ?? 'accept-edits',
      ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
    }
    return new AntigravitySession(
      `antigravity-${randomUUID()}`,
      state,
      () => this.currentExecutable(),
      () => this.config,
      false,
      input.env,
      input.instructionsAppend,
    )
  }

  async resume(input: HarnessSessionResume): Promise<HarnessSession> {
    const state: HarnessSessionState = {
      ...input.state,
      ...(input.model === undefined ? {} : { model: input.model }),
      ...(input.permissionMode === undefined ? {} : { permissionMode: input.permissionMode }),
    }
    return new AntigravitySession(
      `antigravity-${input.state.driverSessionId ?? randomUUID()}`,
      state,
      () => this.currentExecutable(),
      () => this.config,
      input.state.driverSessionId !== undefined,
      input.env,
      input.instructionsAppend,
    )
  }

  async diagnose(signal?: AbortSignal): Promise<HarnessDiagnostics> {
    const configuredPath = this.config.executablePath?.trim()
    if (configuredPath !== undefined && configuredPath !== '' && !existsSync(configuredPath)) {
      return {
        status: 'missing',
        executablePath: configuredPath,
        authenticated: false,
        detail: `Custom CLI path not found: ${configuredPath}`,
        hint: 'Verify the CLI path below, or clear it to auto-detect Antigravity.',
      }
    }
    const executable = this.currentExecutable()
    if (executable === undefined) {
      return {
        status: 'missing',
        authenticated: false,
        detail: 'agy CLI not found on PATH or ~/.local/bin/agy',
        hint: 'Install Antigravity CLI (`agy`) or specify its executable path below.',
        commandHint: 'agy',
      }
    }
    const env = agyEnv(this.config)
    const runProbe = (args: readonly string[], timeout: number): Promise<{ ok: boolean; stdout: string; stderr: string }> =>
      new Promise((resolve) => {
        execFile(
          executable,
          [...args],
          { env, timeout, maxBuffer: 512 * 1024, ...(signal === undefined ? {} : { signal }) },
          (error, stdout, stderr) => {
            resolve({ ok: error === null, stdout: stdout.trim(), stderr: stderr.trim() })
          },
        )
      })
    const verRes = await runProbe(['--version'], 6000)
    if (!verRes.ok) {
      const raw = verRes.stderr || verRes.stdout
      return {
        status: 'error',
        executablePath: executable,
        authenticated: false,
        detail: summarizeCliError(raw, 'Antigravity CLI failed to start'),
        hint: 'Verify the `agy` installation or configure a working executable path below.',
        ...(raw === '' ? {} : { rawError: raw }),
      }
    }
    const version = verRes.stdout !== '' ? verRes.stdout.split('\n')[0]?.trim() : undefined
    const modelsRes = await runProbe(['models'], MODEL_LIST_TIMEOUT_MS)
    if (!modelsRes.ok) {
      const errText = modelsRes.stderr || modelsRes.stdout || 'Failed to query Antigravity models'
      const needsAuth = /auth|login|sign in|credential|unauthenticated|token/i.test(errText)
      return {
        status: needsAuth ? 'needs-auth' : 'error',
        executablePath: executable,
        ...(version === undefined ? {} : { version }),
        authenticated: false,
        detail: summarizeCliError(errText, 'Antigravity CLI check failed'),
        hint: 'Run `agy` in a terminal to sign in and verify `agy models` succeeds.',
        commandHint: 'agy',
        ...(errText.includes('\n') ? { rawError: errText } : {}),
      }
    }
    const parsed = parseAgyModelsOutput(modelsRes.stdout)
    const modelCount = parsed.filter(m => m.id !== 'default').length
    return {
      status: 'ready',
      executablePath: executable,
      ...(version === undefined ? {} : { version }),
      authenticated: true,
      detail: modelCount > 0 ? `Authenticated · ${modelCount} models available` : 'Authenticated',
    }
  }

  private async availableModels(): Promise<readonly HarnessModel[]> {
    if (this.modelCache !== undefined && Date.now() - this.modelCache.at < MODEL_CACHE_MS) {
      return this.modelCache.models
    }
    this.modelInflight ??= this.fetchModels()
      .then((models) => {
        this.modelCache = { at: Date.now(), models }
        return models
      })
      .finally(() => { this.modelInflight = undefined })
    return this.modelInflight
  }

  private async fetchModels(): Promise<readonly HarnessModel[]> {
    const executable = this.currentExecutable()
    if (executable === undefined) return [DEFAULT_MODEL_ENTRY]
    return await new Promise<readonly HarnessModel[]>((resolve) => {
      execFile(
        executable,
        ['models'],
        { env: agyEnv(this.config), timeout: MODEL_LIST_TIMEOUT_MS, maxBuffer: 1024 * 1024 },
        (error, stdout) => {
          if (error !== null) {
            resolve([DEFAULT_MODEL_ENTRY])
            return
          }
          resolve(parseAgyModelsOutput(stdout))
        },
      )
    })
  }
}

export default AntigravityDriver
