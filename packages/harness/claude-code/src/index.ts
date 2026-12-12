/**
 * Black-box Claude Code harness driver.
 *
 * Claude Code is closed source: this driver never replaces its loop, prompt,
 * context, tools, or permission engine. It drives the public Claude Agent SDK
 * and maps the SDK's observable events onto the generic HarnessEvent protocol.
 * Everything the SDK does not expose is absent from `capabilities`.
 */

import { Buffer } from 'node:buffer'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, extname, join } from 'node:path'
import {
  query,
  type CanUseTool,
  type ModelInfo,
  type SDKMessage,
  type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk'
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

const CLAUDE_DIRS = [join(homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin']
const DEFAULT_MODEL = 'default'
const MODEL_CACHE_MS = 60_000
const FALLBACK_MODELS: readonly ModelInfo[] = [{
  value: DEFAULT_MODEL,
  displayName: 'Default (recommended)',
  description: 'Use the model configured in Claude Code',
}]

const CAPABILITIES: HarnessCapabilities = {
  prompt: true,
  tools: true,
  approvals: true,
  permissions: true,
  models: true,
  commands: true,
  skills: false,
  title: true,
  reasoning: true,
  usage: true,
  resume: true,
  partialMessages: true,
  mcp: false,
  subagents: false,
}

function findClaude(configuredPath?: string): string | undefined {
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
  const candidates = [...path.split(':').filter(Boolean), ...CLAUDE_DIRS]
  for (const dir of candidates) {
    const candidate = join(dir, 'claude')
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

const CLAUDE_PASSTHROUGH_ENV = new Set([
  'HOME', 'PATH', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG', 'LC_ALL', 'TERM', 'COLORTERM',
  'CLAUDE_CONFIG_DIR', 'SSH_AUTH_SOCK', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
  'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
])

function claudeEnv(config: HarnessDriverConfig = {}): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [name, value] of Object.entries(process.env)) {
    if (value === undefined || value === '') continue
    if (CLAUDE_PASSTHROUGH_ENV.has(name) || name.startsWith('ANTHROPIC_') || name.startsWith('CLAUDE_CODE_')) {
      env[name] = value
    }
  }
  if (config.extraEnv !== undefined) {
    for (const [name, value] of Object.entries(config.extraEnv)) {
      if (name.trim() !== '' && value !== '') env[name.trim()] = value
    }
  }
  if (config.apiKey !== undefined && config.apiKey.trim() !== '') {
    env['ANTHROPIC_API_KEY'] = config.apiKey.trim()
  }
  if (config.baseUrl !== undefined && config.baseUrl.trim() !== '') {
    env['ANTHROPIC_BASE_URL'] = config.baseUrl.trim()
  }
  return env
}

function modelName(model: ModelInfo): string {
  return model.displayName === '' ? model.value : model.displayName
}

function modelOption(selection: HarnessModelSelection | undefined): string | undefined {
  const model = selection?.model
  return model === undefined || model === '' || model === DEFAULT_MODEL ? undefined : model
}

function usageOf(message: Extract<SDKMessage, { type: 'result' }>): HarnessUsageEvent | undefined {
  const usage = message.usage
  if (usage === undefined) return undefined
  return {
    type: 'usage',
    protocolVersion: HARNESS_PROTOCOL_VERSION,
    time: Date.now(),
    inputTokens: usage.input_tokens,
    outputTokens: usage.output_tokens,
    cacheReadTokens: usage.cache_read_input_tokens,
    cacheWriteTokens: usage.cache_creation_input_tokens,
    totalTokens: usage.input_tokens + usage.output_tokens,
  }
}

function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content === '' ? '(no output)' : content
  if (Array.isArray(content)) {
    const parts = content.flatMap((item) => {
      if (item !== null && typeof item === 'object') {
        const record = item as { readonly type?: unknown; readonly text?: unknown }
        if (record.type === 'text' && typeof record.text === 'string') return [record.text]
      }
      return []
    })
    return parts.length === 0 ? '[non-text tool result]' : parts.join('\n')
  }
  return '(no output)'
}

/** Minimal unbounded async event queue with a single consumer. */
class EventQueue<T> implements AsyncIterable<T> {
  private readonly values: T[] = []
  private readonly waiters: Array<(result: IteratorResult<T>) => void> = []
  private closed = false

  push(value: T): void {
    if (this.closed) return
    const waiter = this.waiters.shift()
    if (waiter !== undefined) waiter({ value, done: false })
    else this.values.push(value)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    for (let waiter = this.waiters.shift(); waiter !== undefined; waiter = this.waiters.shift()) {
      waiter({ value: undefined, done: true })
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: (): Promise<IteratorResult<T>> => {
        const value = this.values.shift()
        if (value !== undefined) return Promise.resolve({ value, done: false })
        if (this.closed) return Promise.resolve({ value: undefined, done: true })
        return new Promise(resolve => this.waiters.push(resolve))
      },
    }
  }
}

interface ApprovalResolution {
  readonly optionId: string
  readonly updatedInput?: Readonly<Record<string, unknown>>
}

interface PendingApproval {
  readonly options: readonly HarnessApprovalOption[]
  readonly resolve: (resolution: ApprovalResolution) => void
}

function approvalDescription(options: {
  readonly title?: string
  readonly decisionReason?: string
  readonly description?: string
  readonly blockedPath?: string
}): string | undefined {
  const parts: string[] = []
  const primary = options.title ?? options.decisionReason ?? options.description
  if (primary !== undefined && primary.trim() !== '') parts.push(primary.trim())
  const blocked = options.blockedPath?.trim()
  if (blocked !== undefined && blocked !== '' && !parts.some(part => part.includes(blocked))) {
    parts.push(blocked)
  }
  return parts.length === 0 ? undefined : parts.join(' — ')
}

type ClaudeImageMediaType = 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp'

function normalizeClaudeMediaType(mediaType: string | undefined, path?: string): ClaudeImageMediaType {
  switch (mediaType?.toLowerCase()) {
    case 'image/jpeg':
    case 'image/jpg':
      return 'image/jpeg'
    case 'image/png':
      return 'image/png'
    case 'image/gif':
      return 'image/gif'
    case 'image/webp':
      return 'image/webp'
    default:
      break
  }
  switch (path === undefined ? '' : extname(path).toLowerCase()) {
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg'
    case '.gif':
      return 'image/gif'
    case '.webp':
      return 'image/webp'
    default:
      return 'image/png'
  }
}

function buildClaudeQueryPrompt(
  text: string,
  attachments: readonly HarnessAttachment[] | undefined,
  sessionId: string,
): string | AsyncIterable<SDKUserMessage> {
  if (attachments === undefined || attachments.length === 0) return text

  const imageBlocks: Array<{
    type: 'image'
    source: { type: 'base64'; media_type: ClaudeImageMediaType; data: string }
  }> = []
  const fileNotes: string[] = []

  for (const attachment of attachments) {
    if (attachment.kind === 'image') {
      let bytes = attachment.data
      if (bytes === undefined && attachment.path !== undefined && attachment.path !== '') {
        try {
          bytes = readFileSync(attachment.path)
        } catch (error: unknown) {
          void error
        }
      }
      if (bytes !== undefined && bytes.byteLength > 0) {
        imageBlocks.push({
          type: 'image',
          source: {
            type: 'base64',
            media_type: normalizeClaudeMediaType(attachment.mediaType, attachment.path),
            data: Buffer.from(bytes).toString('base64'),
          },
        })
      } else if (attachment.path !== undefined && attachment.path !== '') {
        const label = attachment.name ?? basename(attachment.path)
        fileNotes.push(`[Attached image: ${label} (${attachment.path})]`)
      }
    } else if (attachment.kind === 'file' && attachment.path !== undefined && attachment.path !== '') {
      const label = attachment.name ?? basename(attachment.path)
      fileNotes.push(`[Attached file: ${label} (${attachment.path})]`)
    }
  }

  const combinedText = [text, ...fileNotes].filter(part => part !== '').join('\n\n')
  if (imageBlocks.length === 0) return combinedText

  const content: Array<
    | { type: 'image'; source: { type: 'base64'; media_type: ClaudeImageMediaType; data: string } }
    | { type: 'text'; text: string }
  > = [...imageBlocks]
  if (combinedText !== '') {
    content.push({ type: 'text', text: combinedText })
  }

  const userMessage: SDKUserMessage = {
    type: 'user',
    message: { role: 'user', content },
    parent_tool_use_id: null,
    session_id: sessionId,
  }
  return (async function* (): AsyncIterable<SDKUserMessage> {
    yield userMessage
  })()
}

function eventOf<T extends HarnessEvent['type']>(
  type: T,
  data: Omit<Extract<HarnessEvent, { type: T }>, 'type' | 'protocolVersion' | 'time'>,
): Extract<HarnessEvent, { type: T }> {
  return {
    type,
    protocolVersion: HARNESS_PROTOCOL_VERSION,
    time: Date.now(),
    ...data,
  } as Extract<HarnessEvent, { type: T }>
}

/** One live Claude Code session. */
class ClaudeCodeSession implements HarnessSession {
  readonly sessionId: string
  private current: HarnessSessionState
  private started: boolean
  private closed = false
  private running = false
  private turnCounter = 0
  private titled = false
  private abort: AbortController | undefined
  private queue: EventQueue<HarnessEvent> | undefined
  private readonly pending = new Map<string, PendingApproval>()
  private readonly resolveExecutable: () => string | undefined
  private readonly resolveConfig: () => HarnessDriverConfig
  private readonly sessionEnv: Readonly<Record<string, string>> | undefined
  private readonly mcpServers: Readonly<Record<string, HarnessMcpServerConfig>> | undefined
  private readonly instructionsAppend: string | undefined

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

  get state(): HarnessSessionState {
    return this.current
  }

  send(input: HarnessTurnInput): AsyncIterable<HarnessEvent> {
    if (this.closed) throw new Error('claude-code session is closed')
    if (this.running) throw new Error('claude-code session already has a running turn')
    if (this.resolveExecutable() === undefined) throw new Error('claude executable not found on PATH')
    this.running = true
    const turnId = `turn-${++this.turnCounter}-${randomUUID()}` as HarnessTurnId
    const queue = new EventQueue<HarnessEvent>()
    this.queue = queue
    const abort = new AbortController()
    this.abort = abort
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
    void this.run(turnId, input.text, input.attachments, abort, queue).catch((error: unknown) => {
      queue.push(eventOf('error', { message: error instanceof Error ? error.message : String(error) }))
      queue.push(eventOf('turn/ended', {
        turnId,
        reason: 'error',
        error: error instanceof Error ? error.message : String(error),
      }))
    }).finally(() => {
      input.signal?.removeEventListener('abort', onInputAbort)
      this.running = false
      this.abort = undefined
      this.queue = undefined
      queue.close()
    })
    return queue
  }

  async approve(decision: HarnessApprovalDecision): Promise<void> {
    const pending = this.pending.get(decision.requestId)
    if (pending === undefined) throw new Error(`unknown approval request ${decision.requestId}`)
    const option = pending.options.find(option => option.id === decision.optionId)
    if (option === undefined) throw new Error(`unknown approval option ${decision.optionId}`)
    this.pending.delete(decision.requestId)
    this.queue?.push(eventOf('approval/resolved', {
      requestId: decision.requestId,
      optionId: decision.optionId,
    }))
    pending.resolve({
      optionId: decision.optionId,
      ...(decision.updatedInput === undefined ? {} : { updatedInput: decision.updatedInput }),
    })
  }

  async selectModel(selection: HarnessModelSelection): Promise<void> {
    if (this.running) throw new Error('cannot change model during a running turn')
    this.current = { ...this.current, model: selection }
  }

  async setPermissionMode(mode: string): Promise<void> {
    this.current = { ...this.current, permissionMode: mode }
    this.queue?.push(eventOf('session/state', { state: this.current }))
  }

  async interrupt(): Promise<void> {
    this.abort?.abort(new Error('interrupted'))
    for (const [requestId, pending] of this.pending) {
      this.pending.delete(requestId)
      pending.resolve({ optionId: 'deny' })
    }
  }

  async close(): Promise<void> {
    this.closed = true
    await this.interrupt()
    this.queue?.close()
  }

  private async run(
    turnId: HarnessTurnId,
    prompt: string,
    attachments: readonly HarnessAttachment[] | undefined,
    abort: AbortController,
    queue: EventQueue<HarnessEvent>,
  ): Promise<void> {
    const useResume = this.started
    const sessionId = this.current.driverSessionId ?? randomUUID()
    this.current = { ...this.current, driverSessionId: sessionId }
    const permissionMode = this.current.permissionMode ?? 'default'
    const canUseTool: CanUseTool = async (toolName, input, options) => {
      if (options.signal.aborted) return { behavior: 'deny', message: 'aborted' }
      if (this.current.permissionMode === 'bypassPermissions' && toolName !== 'AskUserQuestion') {
        return { behavior: 'allow', updatedInput: input }
      }
      if (toolName.startsWith('mcp__')) {
        const serverName = toolName.slice(5).split('__')[0]
        if (serverName !== undefined && this.mcpServers?.[serverName]?.autoApprove === true) {
          return { behavior: 'allow', updatedInput: input }
        }
      }
      const requestId = `approval-${randomUUID()}`
      const hasSuggestions = options.suggestions !== undefined && options.suggestions.length > 0 && toolName !== 'AskUserQuestion'
      const choices: readonly HarnessApprovalOption[] = [
        { id: 'allow', label: '允许', kind: 'allow' },
        ...(hasSuggestions ? [{ id: 'allow-always', label: '总是允许', kind: 'allow-always' as const }] : []),
        { id: 'deny', label: '拒绝', kind: 'deny' },
      ]
      const description = approvalDescription(options)
      const resolution = await new Promise<ApprovalResolution>((resolve) => {
        const settle = (value: ApprovalResolution): void => {
          options.signal.removeEventListener('abort', onAbort)
          this.pending.delete(requestId)
          resolve(value)
        }
        const onAbort = (): void => { settle({ optionId: 'deny' }) }
        options.signal.addEventListener('abort', onAbort, { once: true })
        this.pending.set(requestId, { options: choices, resolve: settle })
        const request: HarnessApprovalRequest = {
          type: 'approval-request',
          protocolVersion: HARNESS_PROTOCOL_VERSION,
          time: Date.now(),
          requestId,
          turnId,
          callId: options.toolUseID as HarnessToolCallId,
          name: toolName,
          input,
          ...(description === undefined ? {} : { description }),
          options: choices,
        }
        queue.push(request)
      })
      if (resolution.optionId === 'deny') return { behavior: 'deny', message: 'Denied by user' }
      const updatedInput = resolution.updatedInput !== undefined ? { ...resolution.updatedInput } : input
      if (resolution.optionId === 'allow-always' && options.suggestions !== undefined && options.suggestions.length > 0) {
        return { behavior: 'allow', updatedInput, updatedPermissions: options.suggestions }
      }
      return { behavior: 'allow', updatedInput }
    }

    const config = this.resolveConfig()
    const executable = this.resolveExecutable()
    const selectedModel = modelOption(this.current.model) ?? (config.defaultModel?.trim() || undefined)
    const active = query({
      prompt: buildClaudeQueryPrompt(prompt, attachments, sessionId),
      options: {
        cwd: this.current.cwd,
        ...(selectedModel === undefined ? {} : { model: selectedModel }),
        permissionMode: permissionMode as never,
        ...(permissionMode === 'bypassPermissions' ? { allowDangerouslySkipPermissions: true } : {}),
        includePartialMessages: true,
        persistSession: true,
        ...(executable === undefined ? {} : { pathToClaudeCodeExecutable: executable }),
        ...(this.instructionsAppend === undefined
          ? {}
          : {
            systemPrompt: {
              type: 'preset' as const,
              preset: 'claude_code' as const,
              append: this.instructionsAppend,
            },
          }),
        env: mergeHarnessEnv(claudeEnv(config), this.sessionEnv),
        ...(this.mcpServers !== undefined && Object.keys(this.mcpServers).length > 0
          ? {
            mcpServers: Object.fromEntries(
              Object.entries(this.mcpServers).map(([name, cfg]) => [
                name,
                {
                  type: 'stdio' as const,
                  command: cfg.command,
                  ...(cfg.args === undefined ? {} : { args: [...cfg.args] }),
                  ...(cfg.env === undefined ? {} : { env: { ...cfg.env } }),
                },
              ]),
            ),
          }
          : {}),
        abortController: abort,
        canUseTool,
        ...(useResume ? { resume: sessionId } : { sessionId }),
      },
    })

    let text = ''
    let reasoning = ''
    let sawText = false
    let streamedTextInRound = false
    let streamedReasoningInRound = false
    try {
      for await (const message of active as AsyncIterable<SDKMessage>) {
        if ('parent_tool_use_id' in message && message.parent_tool_use_id !== null) continue
        if (message.type === 'stream_event') {
          const event = message.event
          if (event.type === 'content_block_delta') {
            if (event.delta.type === 'text_delta' && event.delta.text !== '') {
              streamedTextInRound = true
              sawText = true
              queue.push(eventOf('message/delta', { turnId, messageId: `message-${turnId}`, block: 'text', delta: event.delta.text }))
            } else if (event.delta.type === 'thinking_delta' && event.delta.thinking !== '') {
              streamedReasoningInRound = true
              queue.push(eventOf('message/delta', { turnId, messageId: `message-${turnId}`, block: 'reasoning', delta: event.delta.thinking }))
            }
          }
          continue
        }
        if (message.type === 'system' && message.subtype === 'init') {
          if (message.slash_commands.length > 0) {
            queue.push(eventOf('commands', {
              commands: message.slash_commands.map(name => ({ name })),
            }))
          }
          const nativeId = message.session_id
          if (nativeId !== this.current.driverSessionId) {
            this.current = { ...this.current, driverSessionId: nativeId }
            queue.push(eventOf('session/state', { state: this.current }))
          }
          continue
        }
        if (message.type === 'assistant') {
          for (const block of message.message.content) {
            if (block.type === 'text' && block.text !== '') {
              text += block.text
              sawText = true
              if (!streamedTextInRound) {
                queue.push(eventOf('message/delta', { turnId, messageId: `message-${turnId}`, block: 'text', delta: block.text }))
              }
            } else if (block.type === 'thinking' && block.thinking !== '') {
              reasoning += block.thinking
              if (!streamedReasoningInRound) {
                queue.push(eventOf('message/delta', { turnId, messageId: `message-${turnId}`, block: 'reasoning', delta: block.thinking }))
              }
            } else if (block.type === 'tool_use') {
              queue.push(eventOf('tool/call', {
                turnId,
                callId: block.id as HarnessToolCallId,
                name: block.name,
                input: block.input,
              }))
            }
          }
          streamedTextInRound = false
          streamedReasoningInRound = false
          continue
        }
        if (message.type === 'user') {
          const content = message.message.content
          if (Array.isArray(content)) {
            for (const block of content) {
              if (block.type !== 'tool_result') continue
              queue.push(eventOf('tool/result', {
                turnId,
                callId: block.tool_use_id as HarnessToolCallId,
                content: toolResultText(block.content),
                ...(block.is_error === true ? { isError: true } : {}),
              }))
            }
          }
          continue
        }
        if (message.type === 'result') {
          if (message.subtype !== 'success' || message.is_error) {
            const errors = 'errors' in message && Array.isArray(message.errors)
              ? message.errors.join('; ')
              : 'Claude Code turn failed'
            throw new Error(errors)
          }
          if (!sawText && message.result !== '') {
            text = message.result
            sawText = true
          }
          const usage = usageOf(message)
          if (usage !== undefined) queue.push(usage)
        }
      }
      if (sawText || reasoning !== '') {
        const content: HarnessContentBlock[] = []
        if (reasoning !== '') content.push({ type: 'reasoning', text: reasoning })
        if (text !== '') content.push({ type: 'text', text })
        queue.push(eventOf('message/completed', {
          turnId,
          messageId: `message-${turnId}`,
          content,
        }))
      }
      this.started = true
      queue.push(eventOf('turn/ended', { turnId, reason: abort.signal.aborted ? 'interrupted' : 'completed' }))
    } finally {
      active.close()
    }
  }
}

/** Claude Code driver: models, turns, approvals, permissions, and resume. */
export class ClaudeCodeDriver implements HarnessDriver {
  readonly id = 'claude-code'
  readonly displayName = 'Claude Code'
  readonly description = 'Claude Code via the Claude Agent SDK'
  readonly capabilities = CAPABILITIES
  private readonly initialExecutable: string | undefined
  private config: HarnessDriverConfig = {}
  private modelCache: { readonly at: number; readonly models: readonly ModelInfo[] } | undefined
  private modelInflight: Promise<readonly ModelInfo[]> | undefined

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
      return findClaude(configured)
    }
    return this.initialExecutable ?? findClaude()
  }

  permissionModes(): readonly HarnessPermissionMode[] {
    return [
      { id: 'default', name: 'Default (ask)', description: 'Ask before privileged tools' },
      { id: 'acceptEdits', name: 'Accept edits', description: 'Auto-approve file edits' },
      { id: 'plan', name: 'Plan', description: 'Plan without executing tools' },
      { id: 'dontAsk', name: 'Do not ask', description: 'Use Claude Code rules without prompts' },
      { id: 'auto', name: 'Auto', description: 'Use Claude Code auto-mode classifier' },
      { id: 'bypassPermissions', name: 'Bypass permissions', description: 'Run every tool without asking' },
    ]
  }

  async models(): Promise<HarnessModelCatalog> {
    const discovered = await this.availableModels()
    const models: HarnessModel[] = discovered.map(model => ({
      id: model.value,
      name: modelName(model),
      ...(model.description === '' ? {} : { description: model.description }),
      ...(model.value === DEFAULT_MODEL ? { default: true } : {}),
    }))
    const fallback = models.find(model => model.default === true) ?? models[0]
    return { models, ...(fallback === undefined ? {} : { default: { model: fallback.id } }) }
  }

  create(input: HarnessSessionCreate): Promise<HarnessSession> {
    const sessionId = randomUUID()
    const model = input.model ?? { model: DEFAULT_MODEL }
    const state: HarnessSessionState = {
      driverSessionId: sessionId,
      cwd: input.cwd,
      model,
      permissionMode: input.permissionMode ?? 'default',
      ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
    }
    return Promise.resolve(new ClaudeCodeSession(
      sessionId,
      state,
      () => this.currentExecutable(),
      () => this.config,
      false,
      input.env,
      input.instructionsAppend,
      input.mcpServers,
    ))
  }

  async resume(input: HarnessSessionResume): Promise<HarnessSession> {
    const sessionId = input.state.driverSessionId
    if (sessionId === undefined) throw new Error('claude-code resume state has no driverSessionId')
    const state: HarnessSessionState = {
      ...input.state,
      ...(input.model === undefined ? {} : { model: input.model }),
      ...(input.permissionMode === undefined ? {} : { permissionMode: input.permissionMode }),
    }
    return new ClaudeCodeSession(
      sessionId,
      state,
      () => this.currentExecutable(),
      () => this.config,
      true,
      input.env,
      input.instructionsAppend,
      input.mcpServers,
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
        hint: 'Verify the CLI path below, or clear it to auto-detect Claude Code.',
      }
    }
    const executable = this.currentExecutable()
    if (executable === undefined) {
      return {
        status: 'missing',
        authenticated: false,
        detail: 'Claude CLI not found on PATH or ~/.local/bin/claude',
        hint: 'Install Claude Code CLI or specify an existing claude executable path below.',
        commandHint: 'npm install -g @anthropic-ai/claude-code',
      }
    }
    const env = claudeEnv(this.config)
    const runProbe = (args: readonly string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> =>
      new Promise((resolve) => {
        execFile(
          executable,
          [...args],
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
        detail: summarizeCliError(raw, 'Claude Code CLI failed to start'),
        hint: 'Verify the Claude Code installation or configure a working executable path below.',
        ...(raw === '' ? {} : { rawError: raw }),
      }
    }
    const version = verRes.stdout !== '' ? verRes.stdout.split('\n')[0]?.trim() : undefined
    const authRes = await runProbe(['auth', 'status'])
    let loggedIn = false
    let detail: string | undefined
    if (authRes.stdout !== '') {
      try {
        const parsed = JSON.parse(authRes.stdout) as {
          loggedIn?: boolean
          authMethod?: string
          apiProvider?: string
        }
        if (parsed.loggedIn === true) {
          loggedIn = true
          const parts = [parsed.authMethod, parsed.apiProvider].filter((v): v is string => typeof v === 'string' && v !== '')
          detail = parts.length > 0 ? `Authenticated (${parts.join(' · ')})` : 'Authenticated'
        }
      } catch {
        // Non-JSON output handled below.
      }
    }
    if (!loggedIn && (env['ANTHROPIC_API_KEY'] || env['ANTHROPIC_AUTH_TOKEN'])) {
      loggedIn = true
      detail = 'Authenticated via API key'
    }
    if (!loggedIn) {
      return {
        status: 'needs-auth',
        executablePath: executable,
        ...(version === undefined ? {} : { version }),
        authenticated: false,
        detail: 'Claude Code CLI is installed, but not signed in',
        hint: 'Enter an Anthropic API key below, or run `claude` in a terminal to sign in.',
        commandHint: 'claude',
      }
    }
    return {
      status: 'ready',
      executablePath: executable,
      ...(version === undefined ? {} : { version }),
      authenticated: true,
      ...(detail === undefined ? {} : { detail }),
    }
  }

  private async availableModels(): Promise<readonly ModelInfo[]> {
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

  private async fetchModels(): Promise<readonly ModelInfo[]> {
    const executable = this.currentExecutable()
    if (executable === undefined) return FALLBACK_MODELS
    async function* idle(): AsyncGenerator<SDKUserMessage> {
      await new Promise<never>(() => {})
    }
    const abort = new AbortController()
    const timer = setTimeout(() => { abort.abort(new Error('claude model discovery timed out')) }, 10_000)
    const probe = query({
      prompt: idle(),
      options: {
        cwd: homedir(),
        permissionMode: 'default',
        pathToClaudeCodeExecutable: executable,
        env: claudeEnv(this.config),
        abortController: abort,
      },
    })
    try {
      const models = await probe.supportedModels()
      return models.length === 0 ? FALLBACK_MODELS : models
    } catch {
      // Fall back cleanly if the probe times out or Claude CLI is unauthenticated.
      return FALLBACK_MODELS
    } finally {
      clearTimeout(timer)
      probe.close()
    }
  }
}

export default ClaudeCodeDriver
