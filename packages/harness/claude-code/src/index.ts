/**
 * Black-box Claude Code harness driver.
 *
 * Claude Code is closed source: this driver never replaces its loop, prompt,
 * context, tools, or permission engine. It drives the public Claude Agent SDK
 * and maps the SDK's observable events onto the generic HarnessEvent protocol.
 * Everything the SDK does not expose is absent from `capabilities`.
 */

import { randomUUID } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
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
  partialMessages: false,
  mcp: false,
  subagents: false,
}

function findClaude(): string | undefined {
  const path = process.env.PATH ?? ''
  const candidates = [...path.split(':').filter(Boolean), ...CLAUDE_DIRS]
  for (const dir of candidates) {
    const candidate = join(dir, 'claude')
    try {
      if (existsSync(candidate)) return realpathSync.native(candidate)
    } catch { /* unreadable entry */ }
  }
  return undefined
}

function claudeEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const name of ['HOME', 'PATH', 'USER', 'SHELL', 'TMPDIR', 'LANG', 'LC_ALL', 'TERM', 'CLAUDE_CONFIG_DIR']) {
    const value = process.env[name]
    if (value !== undefined && value !== '') env[name] = value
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
    while (this.waiters.length > 0) this.waiters.shift()!({ value: undefined, done: true })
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

interface PendingApproval {
  readonly options: readonly HarnessApprovalOption[]
  readonly resolve: (optionId: string) => void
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
  private readonly executable: string | undefined

  constructor(
    sessionId: string,
    state: HarnessSessionState,
    executable: string | undefined,
    started: boolean,
  ) {
    this.sessionId = sessionId
    this.current = state
    this.executable = executable
    this.started = started
  }

  get state(): HarnessSessionState {
    return this.current
  }

  send(input: HarnessTurnInput): AsyncIterable<HarnessEvent> {
    if (this.closed) throw new Error('claude-code session is closed')
    if (this.running) throw new Error('claude-code session already has a running turn')
    if (this.executable === undefined) throw new Error('claude executable not found on PATH')
    if (input.attachments !== undefined && input.attachments.length > 0) {
      throw new Error('claude-code driver does not accept attachments in this version')
    }
    this.running = true
    const turnId = `turn-${++this.turnCounter}-${randomUUID()}` as HarnessTurnId
    const queue = new EventQueue<HarnessEvent>()
    this.queue = queue
    const abort = new AbortController()
    this.abort = abort
    queue.push(eventOf('session/opened', { state: this.current }))
    if (!this.titled) {
      this.titled = true
      queue.push(eventOf('title', { title: fallbackHarnessTitle(input.text) }))
    }
    queue.push(eventOf('turn/started', { turnId }))
    void this.run(turnId, input.text, abort, queue).catch((error: unknown) => {
      queue.push(eventOf('error', { message: error instanceof Error ? error.message : String(error) }))
      queue.push(eventOf('turn/ended', {
        turnId,
        reason: 'error',
        error: error instanceof Error ? error.message : String(error),
      }))
    }).finally(() => {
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
    pending.resolve(decision.optionId)
  }

  async selectModel(selection: HarnessModelSelection): Promise<void> {
    if (this.running) throw new Error('cannot change model during a running turn')
    this.current = { ...this.current, model: selection }
  }

  async setPermissionMode(mode: string): Promise<void> {
    if (this.running) throw new Error('cannot change permission mode during a running turn')
    this.current = { ...this.current, permissionMode: mode }
  }

  async interrupt(): Promise<void> {
    this.abort?.abort(new Error('interrupted'))
    for (const [requestId, pending] of this.pending) {
      this.pending.delete(requestId)
      pending.resolve('deny')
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
    abort: AbortController,
    queue: EventQueue<HarnessEvent>,
  ): Promise<void> {
    const useResume = this.started
    const sessionId = this.current.driverSessionId ?? randomUUID()
    this.current = { ...this.current, driverSessionId: sessionId }
    const permissionMode = this.current.permissionMode ?? 'default'
    const canUseTool: CanUseTool = async (toolName, input, options) => {
      if (options.signal.aborted) return { behavior: 'deny', message: 'aborted' }
      const requestId = `approval-${randomUUID()}`
      const choices: readonly HarnessApprovalOption[] = [
        { id: 'allow', label: '允许', kind: 'allow' },
        { id: 'deny', label: '拒绝', kind: 'deny' },
      ]
      const decision = await new Promise<string>((resolve) => {
        this.pending.set(requestId, { options: choices, resolve })
        const request: HarnessApprovalRequest = {
          type: 'approval-request',
          protocolVersion: HARNESS_PROTOCOL_VERSION,
          time: Date.now(),
          requestId,
          turnId,
          name: toolName,
          input,
          options: choices,
        }
        queue.push(request)
      })
      if (decision === 'deny') return { behavior: 'deny', message: 'Denied by user' }
      return { behavior: 'allow', updatedInput: input }
    }

    const active = query({
      prompt,
      options: {
        cwd: this.current.cwd,
        ...(modelOption(this.current.model) === undefined ? {} : { model: modelOption(this.current.model)! }),
        permissionMode: permissionMode as never,
        ...(permissionMode === 'bypassPermissions' ? { allowDangerouslySkipPermissions: true } : {}),
        includePartialMessages: false,
        persistSession: true,
        ...(this.executable === undefined ? {} : { pathToClaudeCodeExecutable: this.executable }),
        env: claudeEnv(),
        abortController: abort,
        canUseTool,
        ...(useResume ? { resume: sessionId } : { sessionId }),
      },
    })

    let text = ''
    let reasoning = ''
    let sawText = false
    try {
      for await (const message of active as AsyncIterable<SDKMessage>) {
        if ('parent_tool_use_id' in message && message.parent_tool_use_id !== null) continue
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
            } else if (block.type === 'thinking' && block.thinking !== '') {
              reasoning += block.thinking
            } else if (block.type === 'tool_use') {
              queue.push(eventOf('tool/call', {
                turnId,
                callId: block.id as HarnessToolCallId,
                name: block.name,
                input: block.input,
              }))
            }
          }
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
  private readonly executable: string | undefined
  private modelCache: { readonly at: number; readonly models: readonly ModelInfo[] } | undefined
  private modelInflight: Promise<readonly ModelInfo[]> | undefined

  constructor(options: { readonly executable?: string } = {}) {
    this.executable = options.executable ?? findClaude()
  }

  permissionModes(): readonly HarnessPermissionMode[] {
    return [
      { id: 'default', name: 'Default (ask)', description: 'Ask before privileged tools' },
      { id: 'acceptEdits', name: 'Accept edits', description: 'Auto-approve file edits' },
      { id: 'plan', name: 'Plan', description: 'Plan without executing tools' },
      { id: 'dontAsk', name: 'Do not ask', description: 'Use Claude Code rules without prompts' },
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

  async create(input: HarnessSessionCreate): Promise<HarnessSession> {
    const sessionId = randomUUID()
    const catalog = await this.models().catch(() => ({ models: [] as HarnessModel[], default: { model: DEFAULT_MODEL } }))
    const model = input.model ?? catalog.default
    const state: HarnessSessionState = {
      driverSessionId: sessionId,
      cwd: input.cwd,
      ...(model === undefined ? {} : { model }),
      permissionMode: input.permissionMode ?? 'default',
      ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
    }
    return new ClaudeCodeSession(sessionId, state, this.executable, false)
  }

  async resume(input: HarnessSessionResume): Promise<HarnessSession> {
    const sessionId = input.state.driverSessionId
    if (sessionId === undefined) throw new Error('claude-code resume state has no driverSessionId')
    const state: HarnessSessionState = {
      ...input.state,
      ...(input.model === undefined ? {} : { model: input.model }),
      ...(input.permissionMode === undefined ? {} : { permissionMode: input.permissionMode }),
    }
    return new ClaudeCodeSession(sessionId, state, this.executable, true)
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
    if (this.executable === undefined) return FALLBACK_MODELS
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
        ...(this.executable === undefined ? {} : { pathToClaudeCodeExecutable: this.executable }),
        env: claudeEnv(),
        abortController: abort,
      },
    })
    try {
      const models = await probe.supportedModels()
      return models.length === 0 ? FALLBACK_MODELS : models
    } finally {
      clearTimeout(timer)
      probe.close()
    }
  }
}

export default ClaudeCodeDriver
