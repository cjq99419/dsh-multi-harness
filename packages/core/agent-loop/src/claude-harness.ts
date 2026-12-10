/**
 * Development Claude Code harness model adapter.
 *
 * The `claude-code` harness delegates session creation, persistence, and
 * transcript events to the standard loop, but every conversation request is
 * executed by a real Claude Code SDK session (its own loop, tools, context,
 * and model configuration). Partial messages are mapped into DSH stream
 * blocks, and tool calls the SDK executed are recorded as DSH tool events so
 * the transcript shows reasoning, tool cards, and results. Approvals remain
 * inside Claude Code.
 */

import { createHash } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { query, type ModelInfo, type SDKMessage, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { brandString } from '@deepseek-ai/dsh-brand'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type {
  ContentBlock,
  ExternalToolOutcome,
  GenerateOptions,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  StreamChunk,
  TokenUsage,
  ToolCallId,
} from '@deepseek-ai/dsh-llm'
import { latestPrompt, titleFrom } from './harness-prompts.ts'

const CLAUDE_DIRS = [join(homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin']

/** Model value that asks Claude Code for its configured default. */
export const CLAUDE_DEFAULT_MODEL = 'default'

/** Placeholder model id persisted by earlier builds; routed like the CLI default. */
export const CLAUDE_LEGACY_MODEL = 'claude-code'

/** Model list used when the CLI is absent, so the selector still has a valid route. */
const FALLBACK_MODELS: readonly ModelInfo[] = [{
  value: CLAUDE_DEFAULT_MODEL,
  displayName: 'Default (recommended)',
  description: 'Use the model configured in Claude Code',
}]

/** How long a discovered Claude Code model list stays fresh. */
const MODEL_CACHE_MS = 60_000

/** Alias ids whose display name can be remapped by `ANTHROPIC_DEFAULT_*_MODEL`. */
const MODEL_ALIASES = new Set(['opus', 'sonnet', 'haiku', 'fable', 'mythos'])

/**
 * Keep the alias visible when Claude Code reports a custom backing model, so
 * `opus` and `sonnet` remapped to the same model stay distinguishable.
 * @param model - one row from `supportedModels()`.
 * @returns the selector label.
 */
function modelName(model: ModelInfo): string {
  const displayName = model.displayName === '' ? model.value : model.displayName
  if (!MODEL_ALIASES.has(model.value)) return displayName
  const alias = model.value.charAt(0).toUpperCase() + model.value.slice(1)
  return displayName.toLowerCase().includes(alias.toLowerCase()) ? displayName : `${alias} · ${displayName}`
}

/** Map a DSH model id onto the SDK `model` option; the CLI default needs no option. */
function claudeModelOption(model: string): string | undefined {
  return model === CLAUDE_DEFAULT_MODEL || model === CLAUDE_LEGACY_MODEL || model.trim() === ''
    ? undefined
    : model
}

/** Deterministic UUID so a DSH session resumes the same Claude Code session across restarts. */
function claudeSessionId(dshSessionId: string): string {
  const digest = createHash('sha1').update(`dsh-multi-harness:${dshSessionId}`).digest()
  const bytes = Buffer.from(digest.subarray(0, 16))
  bytes[6] = (bytes[6]! & 0x0f) | 0x50
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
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

/** One DSH content block currently being filled by the Claude stream. */
interface OpenBlock {
  readonly blockType: 'text' | 'reasoning' | 'tool-call'
  text: string
  readonly callId: string | undefined
  readonly name: string | undefined
  argumentsJson: string
}

type ClaudeUsage = Extract<SDKMessage, { type: 'result' }>['usage']
type AssistantContent = Extract<SDKMessage, { type: 'assistant' }>['message']['content']

/** Map Claude token accounting onto DSH's disjoint counters. */
function claudeUsage(usage: ClaudeUsage): TokenUsage {
  return {
    inputTokens: usage.input_tokens,
    outputTokens: usage.output_tokens,
    cacheReadTokens: usage.cache_read_input_tokens,
    cacheWriteTokens: usage.cache_creation_input_tokens,
    reasoningTokens: usage.output_tokens_details.thinking_tokens,
  }
}

/** Map one Claude tool-result payload into DSH text blocks. */
function toolResultContent(content: unknown): ContentBlock[] {
  if (typeof content === 'string') {
    return [{ type: 'text', text: content === '' ? '(no output)' : content }]
  }
  if (Array.isArray(content)) {
    const blocks: ContentBlock[] = []
    for (const item of content) {
      if (item !== null && typeof item === 'object') {
        const record = item as { readonly type?: unknown; readonly text?: unknown }
        if (record.type === 'text' && typeof record.text === 'string') {
          blocks.push({ type: 'text', text: record.text })
          continue
        }
      }
      blocks.push({ type: 'text', text: '[non-text tool result]' })
    }
    if (blocks.length > 0) return blocks
  }
  return [{ type: 'text', text: '(no output)' }]
}

/** JSON text for one complete tool input. */
function toolArguments(input: unknown): string {
  try {
    return JSON.stringify(input ?? {})
  } catch {
    return '{}'
  }
}

/**
 * Stream one Claude Code turn as DSH chunks, recording the tool outcomes the
 * SDK executed so the agent loop can persist them as tool events.
 */
async function* runClaude(
  executable: string,
  sessionKey: string,
  prompt: string,
  cwd: string,
  model: string | undefined,
  signal: AbortSignal | undefined,
  recordToolResult: (callId: string, content: readonly ContentBlock[], isError: boolean) => void,
): AsyncIterable<StreamChunk> {
  const attempt = async function* (resume: boolean): AsyncIterable<StreamChunk> {
    const abort = new AbortController()
    const onAbort = (): void => { abort.abort(signal?.reason) }
    if (signal !== undefined) {
      if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('aborted')
      signal.addEventListener('abort', onAbort, { once: true })
    }
    const active = query({
      prompt,
      options: {
        cwd,
        ...(model === undefined ? {} : { model }),
        permissionMode: 'bypassPermissions',
        allowDangerouslySkipPermissions: true,
        includePartialMessages: true,
        persistSession: true,
        pathToClaudeCodeExecutable: executable,
        env: claudeEnv(),
        abortController: abort,
        ...(resume ? { resume: sessionKey } : { sessionId: sessionKey }),
      },
    })
    let nextIndex = 0
    let sawBlock = false
    let sawText = false
    let resultText = ''
    let usage: TokenUsage | undefined
    const indexOf = new Map<number, number>()
    const open = new Map<number, OpenBlock>()
    const toolInputs = new Map<string, unknown>()
    const fallbackBlocks: AssistantContent = []

    try {
      for await (const message of active as AsyncIterable<SDKMessage>) {
        if ('parent_tool_use_id' in message && message.parent_tool_use_id !== null) continue
        if (message.type === 'stream_event') {
          const event = message.event
          switch (event.type) {
            case 'message_start':
              // Anthropic block indexes restart with every model response.
              indexOf.clear()
              break
            case 'content_block_start': {
              const block = event.content_block
              if (block.type === 'text') {
                const index = nextIndex++
                indexOf.set(event.index, index)
                open.set(index, { blockType: 'text', text: '', callId: undefined, name: undefined, argumentsJson: '' })
                sawBlock = true
                yield { type: 'block-start', index, blockType: 'text' }
              } else if (block.type === 'thinking') {
                const index = nextIndex++
                indexOf.set(event.index, index)
                open.set(index, { blockType: 'reasoning', text: '', callId: undefined, name: undefined, argumentsJson: '' })
                sawBlock = true
                yield { type: 'block-start', index, blockType: 'reasoning' }
              } else if (block.type === 'tool_use') {
                const index = nextIndex++
                indexOf.set(event.index, index)
                open.set(index, { blockType: 'tool-call', text: '', callId: block.id, name: block.name, argumentsJson: '' })
                sawBlock = true
                yield { type: 'block-start', index, blockType: 'tool-call' }
                // Open the live tool node before its arguments arrive.
                yield {
                  type: 'tool-call-delta', index,
                  id: brandString<ToolCallId>(block.id), name: block.name, argumentsDelta: '',
                }
              }
              break
            }
            case 'content_block_delta': {
              const index = indexOf.get(event.index)
              const current = index === undefined ? undefined : open.get(index)
              if (index === undefined || current === undefined) break
              const delta = event.delta
              if (delta.type === 'text_delta' && current.blockType === 'text') {
                current.text += delta.text
                if (delta.text !== '') {
                  sawText = true
                  yield { type: 'text-delta', index, text: delta.text }
                }
              } else if (delta.type === 'thinking_delta' && current.blockType === 'reasoning') {
                current.text += delta.thinking
                if (delta.thinking !== '') yield { type: 'reasoning-delta', index, text: delta.thinking }
              } else if (delta.type === 'input_json_delta' && current.blockType === 'tool-call') {
                current.argumentsJson += delta.partial_json
                if (delta.partial_json !== '') {
                  yield {
                    type: 'tool-call-delta', index,
                    id: brandString<ToolCallId>(current.callId ?? ''),
                    name: current.name ?? '',
                    argumentsDelta: delta.partial_json,
                  }
                }
              }
              break
            }
            case 'content_block_stop': {
              const index = indexOf.get(event.index)
              const current = index === undefined ? undefined : open.get(index)
              if (index === undefined || current === undefined) break
              indexOf.delete(event.index)
              open.delete(index)
              if (current.blockType === 'text') {
                yield { type: 'block-end', index, block: { type: 'text', text: current.text } }
              } else if (current.blockType === 'reasoning') {
                yield { type: 'block-end', index, block: { type: 'reasoning', text: current.text } }
              } else {
                const argumentsText = current.argumentsJson.trim() === ''
                  ? toolArguments(toolInputs.get(current.callId ?? ''))
                  : current.argumentsJson
                yield {
                  type: 'block-end', index,
                  block: {
                    type: 'tool-call',
                    id: brandString<ToolCallId>(current.callId ?? ''),
                    name: current.name ?? '',
                    arguments: argumentsText,
                  },
                }
              }
              break
            }
            default:
              break
          }
        } else if (message.type === 'assistant') {
          for (const block of message.message.content) {
            if (block.type === 'tool_use') toolInputs.set(block.id, block.input)
          }
          // Whole-block fallback for providers that do not stream partials.
          if (!sawBlock) fallbackBlocks.push(...message.message.content)
        } else if (message.type === 'user') {
          const content = message.message.content
          if (Array.isArray(content)) {
            for (const block of content) {
              if (block.type !== 'tool_result') continue
              recordToolResult(block.tool_use_id, toolResultContent(block.content), block.is_error === true)
            }
          }
        } else if (message.type === 'result') {
          if (message.subtype === 'success' && !message.is_error) {
            resultText = message.result
            usage = claudeUsage(message.usage)
          } else {
            const errors = 'errors' in message && Array.isArray(message.errors) ? message.errors.join('; ') : 'Claude Code turn failed'
            throw new Error(errors)
          }
        }
      }
    } finally {
      if (signal !== undefined) signal.removeEventListener('abort', onAbort)
      active.close()
    }

    if (!sawBlock && fallbackBlocks.length > 0) {
      for (const block of fallbackBlocks) {
        const index = nextIndex++
        if (block.type === 'text' && block.text !== '') {
          sawText = true
          yield { type: 'block-start', index, blockType: 'text' }
          yield { type: 'text-delta', index, text: block.text }
          yield { type: 'block-end', index, block: { type: 'text', text: block.text } }
        } else if (block.type === 'thinking' && block.thinking !== '') {
          yield { type: 'block-start', index, blockType: 'reasoning' }
          yield { type: 'reasoning-delta', index, text: block.thinking }
          yield { type: 'block-end', index, block: { type: 'reasoning', text: block.thinking } }
        } else if (block.type === 'tool_use') {
          const argumentsText = toolArguments(block.input)
          yield { type: 'block-start', index, blockType: 'tool-call' }
          yield {
            type: 'tool-call-delta', index,
            id: brandString<ToolCallId>(block.id), name: block.name, argumentsDelta: argumentsText,
          }
          yield {
            type: 'block-end', index,
            block: {
              type: 'tool-call', id: brandString<ToolCallId>(block.id), name: block.name, arguments: argumentsText,
            },
          }
        }
      }
    }
    if (!sawText && resultText !== '') {
      const index = nextIndex++
      yield { type: 'block-start', index, blockType: 'text' }
      yield { type: 'text-delta', index, text: resultText }
      yield { type: 'block-end', index, block: { type: 'text', text: resultText } }
    }
    if (usage !== undefined) yield { type: 'usage', usage }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }

  let emitted = false
  try {
    for await (const chunk of attempt(true)) {
      emitted = true
      yield chunk
    }
  } catch (error) {
    // A first turn in a fresh DSH session has no Claude conversation to resume.
    if (emitted || !/not found|no conversation|does not exist/i.test(error instanceof Error ? error.message : String(error))) {
      throw error
    }
    for await (const chunk of attempt(false)) {
      emitted = true
      yield chunk
    }
  }
}

/** Adapter that turns conversation requests into real Claude Code sessions. */
export class ClaudeCodeHarnessAdapter extends LlmAdapter {
  private readonly executable: string | undefined
  private readonly sessionKey = new Map<string, string>()
  /** Tool outcomes the SDK executed itself, keyed by DSH Session and call id. */
  private readonly externalToolResults = new Map<string, Map<string, ExternalToolOutcome>>()
  private modelCache: { readonly at: number; readonly models: readonly ModelInfo[] } | undefined
  private modelInflight: Promise<readonly ModelInfo[]> | undefined

  constructor(private readonly cwdOf: (sessionId: string) => string | undefined) {
    super()
    this.executable = findClaude()
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: 'Claude Code' }
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    const models = await this.availableModels()
    return models.map(model => ({
      provider,
      id: model.value,
      name: modelName(model),
      ...(model.description === '' ? {} : { description: model.description }),
    }))
  }

  override async resolveModel(provider: string, model: string, _signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    const info = (await this.availableModels()).find(entry => entry.value === model)
    return {
      provider,
      id: model,
      name: info === undefined ? model : modelName(info),
      ...(info === undefined || info.description === '' ? {} : { description: info.description }),
      toolExecution: 'adapter',
    }
  }

  override takeExternalToolResults(_provider: string, sessionId: string | undefined): readonly ExternalToolOutcome[] {
    const key = sessionId ?? 'anonymous'
    const outcomes = this.externalToolResults.get(key)
    if (outcomes === undefined) return []
    this.externalToolResults.delete(key)
    return [...outcomes.values()]
  }

  /** Cached `supportedModels()` lookup; a failed probe is retried on the next call. */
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

  /** Ask the local Claude Code CLI which models its account and config expose. */
  private async fetchModels(): Promise<readonly ModelInfo[]> {
    if (this.executable === undefined) return FALLBACK_MODELS
    async function* idle(): AsyncGenerator<SDKUserMessage> {
      // Streaming input keeps the process at its initialization control
      // request, so the model list needs no user turn.
      await new Promise<never>(() => {})
    }
    // A stuck CLI must not hold the whole model catalog open.
    const abort = new AbortController()
    const timer = setTimeout(() => { abort.abort(new Error('claude model discovery timed out')) }, 10_000)
    const probe = query({
      prompt: idle(),
      options: {
        cwd: homedir(),
        permissionMode: 'default',
        pathToClaudeCodeExecutable: this.executable,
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

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const prompt = latestPrompt(options)
    if (options.purpose !== undefined) {
      // Auxiliary requests (title generation and similar) never start a harness process.
      const reply = titleFrom(prompt)
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: reply }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    if (this.executable === undefined) throw new Error('claude executable not found on PATH')
    const dshSessionId = options.sessionId === undefined ? 'anonymous' : String(options.sessionId)
    const cwd = options.sessionId === undefined ? process.cwd() : (this.cwdOf(String(options.sessionId)) ?? process.cwd())
    const key = this.sessionKey.get(dshSessionId) ?? claudeSessionId(dshSessionId)
    this.sessionKey.set(dshSessionId, key)
    const outcomes = new Map<string, ExternalToolOutcome>()
    this.externalToolResults.set(dshSessionId, outcomes)
    for await (const chunk of runClaude(
      this.executable,
      key,
      prompt,
      cwd,
      claudeModelOption(options.model),
      options.signal,
      (callId, content, isError) => {
        outcomes.set(callId, { callId: brandString<ToolCallId>(callId), content, isError })
      },
    )) {
      yield chunk
    }
  }
}
