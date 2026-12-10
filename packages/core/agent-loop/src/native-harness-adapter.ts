/**
 * Native DSH UI bridge for the generic HarnessDriver contract.
 *
 * The DSH Chat UI keeps its own Agent loop and session transcript. This adapter
 * executes each conversational turn on an independent harness driver and maps
 * its HarnessEvents into DSH stream chunks and external tool outcomes. The
 * driver owns prompt/context, tools, approvals, permissions, models and its
 * native session; DSH only records and renders the resulting turn.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { brandString } from '@deepseek-ai/dsh-brand'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type {
  ExternalToolOutcome,
  GenerateOptions,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  StreamChunk,
  TokenUsage,
  ToolCallId,
} from '@deepseek-ai/dsh-llm'
export interface NativeApprovalRequest {
  readonly name: string
  readonly callId?: string
  readonly input: unknown
  readonly description?: string
  readonly signal?: AbortSignal
  readonly options: readonly { readonly id: string; readonly label: string; readonly kind?: 'allow' | 'deny' | 'allow-always' }[]
}

export type NativeApprovalOutcome =
  | 'allowed-once'
  | 'allowed-always'
  | 'rejected'
  | 'cancelled'
  | 'unavailable'
  | { readonly kind: 'allowed-once'; readonly updatedInput?: Readonly<Record<string, unknown>> }

export type NativeApprovalBridge = (
  sessionId: string,
  request: NativeApprovalRequest,
) => Promise<NativeApprovalOutcome>

import type {
  HarnessDriver,
  HarnessEvent,
  HarnessModelCatalog,
  HarnessSession,
  HarnessSessionState,
} from '@deepseek-ai/dsh-harness-interface'
import { latestPrompt, titleFrom } from './harness-prompts.ts'

interface OpenBlock {
  readonly index: number
  readonly type: 'text' | 'reasoning'
  text: string
}

function stateDirectory(): string {
  return process.env.DSH_HARNESS_NATIVE_DIR
    ?? join(process.env.DSH_HOME ?? join(homedir(), '.dsh-multi'), 'harness-native')
}

function tokenUsage(event: Extract<HarnessEvent, { type: 'usage' }>): TokenUsage {
  return {
    inputTokens: event.inputTokens ?? 0,
    outputTokens: event.outputTokens ?? 0,
    ...(event.cacheReadTokens === undefined ? {} : { cacheReadTokens: event.cacheReadTokens }),
    ...(event.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: event.cacheWriteTokens }),
  }
}

/** Thin provider adapter over one generic harness driver. */
export class NativeHarnessAdapter extends LlmAdapter {
  private readonly sessions = new Map<string, HarnessSession>()
  private readonly toolResults = new Map<string, Map<string, ExternalToolOutcome>>()
  private catalog: HarnessModelCatalog | undefined
  private catalogInflight: Promise<HarnessModelCatalog> | undefined

  constructor(
    private readonly driver: HarnessDriver,
    private readonly cwdOf: (sessionId: string) => string | undefined,
    private readonly permissionModeOf: string | ((sessionId: string) => string),
    private readonly approval?: NativeApprovalBridge,
    private readonly onTitle?: (sessionId: string, title: string) => Promise<void>,
    private readonly onCommands?: (
      sessionId: string,
      commands: readonly { readonly name: string; readonly description?: string }[],
    ) => Promise<void>,
  ) {
    super()
  }

  private resolvePermissionMode(sessionId: string): string {
    return typeof this.permissionModeOf === 'function' ? this.permissionModeOf(sessionId) : this.permissionModeOf
  }

  /** Synchronize a live session's permission mode after a host preset change. */
  syncPermissionMode(sessionId: string, mode: string): void {
    const existing = this.sessions.get(sessionId)
    if (existing === undefined || existing.state.permissionMode === mode) return
    void existing.setPermissionMode(mode).catch(() => { /* session closed or mode unsupported */ })
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: this.driver.displayName }
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    const catalog = await this.models()
    return catalog.models.map(model => ({
      provider,
      id: model.id,
      name: model.name,
      ...(model.description === undefined || model.description === '' ? {} : { description: model.description }),
    }))
  }

  override async resolveModel(provider: string, model: string, _signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    const catalog = await this.models()
    const info = catalog.models.find(entry => entry.id === model)
    return {
      provider,
      id: model,
      name: info?.name ?? model,
      ...(info?.description === undefined || info.description === '' ? {} : { description: info.description }),
      toolExecution: 'adapter',
    }
  }

  override takeExternalToolResults(_provider: string, sessionId: string | undefined): readonly ExternalToolOutcome[] {
    const key = sessionId ?? 'anonymous'
    const outcomes = this.toolResults.get(key)
    if (outcomes === undefined) return []
    this.toolResults.delete(key)
    return [...outcomes.values()]
  }

  private async models(): Promise<HarnessModelCatalog> {
    if (this.catalog !== undefined) return this.catalog
    this.catalogInflight ??= this.driver.models().then((catalog) => {
      this.catalog = catalog
      return catalog
    }).finally(() => { this.catalogInflight = undefined })
    return this.catalogInflight
  }

  private statePath(provider: string, sessionId: string): string {
    return join(stateDirectory(), `${provider}-${sessionId.replace(/[^a-zA-Z0-9._-]/gu, '_')}.json`)
  }

  private async loadState(provider: string, sessionId: string): Promise<HarnessSessionState | undefined> {
    try {
      const raw = await readFile(this.statePath(provider, sessionId), 'utf8')
      return JSON.parse(raw) as HarnessSessionState
    } catch {
      return undefined
    }
  }

  private async saveState(provider: string, sessionId: string, state: HarnessSessionState): Promise<void> {
    await mkdir(stateDirectory(), { recursive: true })
    await writeFile(this.statePath(provider, sessionId), JSON.stringify(state, null, 2), 'utf8')
  }

  private async sessionFor(
    provider: string,
    sessionId: string,
    model: string,
    signal: AbortSignal | undefined,
  ): Promise<HarnessSession> {
    const permissionMode = this.resolvePermissionMode(sessionId)
    const existing = this.sessions.get(sessionId)
    if (existing !== undefined) {
      if (existing.state.permissionMode !== permissionMode) {
        await existing.setPermissionMode(permissionMode)
      }
      if (existing.state.model?.model !== model) {
        await existing.selectModel({ model })
      }
      return existing
    }
    const state = await this.loadState(provider, sessionId)
    const selection = { model }
    let session: HarnessSession
    const createInput = {
      cwd: this.cwdOf(sessionId) ?? process.cwd(),
      model: selection,
      permissionMode,
      ...(signal === undefined ? {} : { signal }),
    }
    if (state !== undefined) {
      try {
        session = await this.driver.resume({
          state,
          model: selection,
          permissionMode,
          ...(signal === undefined ? {} : { signal }),
        })
      } catch {
        session = await this.driver.create(createInput)
      }
    } else {
      session = await this.driver.create(createInput)
    }
    this.sessions.set(sessionId, session)
    await this.saveState(provider, sessionId, session.state)
    return session
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const prompt = latestPrompt(options)
    if (options.purpose !== undefined) {
      const reply = titleFrom(prompt)
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: reply }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    const sessionId = options.sessionId === undefined ? 'anonymous' : String(options.sessionId)
    const session = await this.sessionFor(options.provider, sessionId, options.model, options.signal)
    const provider = options.provider
    const outcomes = new Map<string, ExternalToolOutcome>()
    this.toolResults.set(sessionId, outcomes)
    let nextIndex = 0
    let open: OpenBlock | undefined
    let emittedText = false
    let emittedReasoning = false
    let usage: TokenUsage | undefined
    let fallbackText = ''
    let fallbackReasoning = ''

    const closeOpen = function* (): Generator<StreamChunk> {
      if (open === undefined) return
      yield { type: 'block-end', index: open.index, block: { type: open.type, text: open.text } }
      open = undefined
    }

    const openBlock = function* (type: 'text' | 'reasoning'): Generator<StreamChunk> {
      if (open !== undefined && open.type === type) return
      yield* closeOpen()
      const index = nextIndex++
      open = { index, type, text: '' }
      yield { type: 'block-start', index, blockType: type }
    }

    try {
      for await (const event of session.send({ turnId: `native-${Date.now()}` as never, text: prompt, ...(options.signal === undefined ? {} : { signal: options.signal }) })) {
        if (event.type === 'message/delta') {
          const type = event.block === 'reasoning' ? 'reasoning' : 'text'
          yield* openBlock(type)
          if (open !== undefined) {
            open.text += event.delta
            if (type === 'reasoning') emittedReasoning = true
            else emittedText = true
            yield { type: type === 'reasoning' ? 'reasoning-delta' : 'text-delta', index: open.index, text: event.delta }
          }
        } else if (event.type === 'message/completed') {
          const text = event.content.filter(block => block.type === 'text').map(block => block.text).join('')
          const reasoning = event.content.filter(block => block.type === 'reasoning').map(block => block.text).join('')
          fallbackText = text
          fallbackReasoning = reasoning
        } else if (event.type === 'tool/call') {
          yield* closeOpen()
          const index = nextIndex++
          const argumentsText = JSON.stringify(event.input ?? {})
          const callId = brandString<ToolCallId>(String(event.callId))
          yield { type: 'block-start', index, blockType: 'tool-call' }
          yield { type: 'tool-call-delta', index, id: callId, name: event.name, argumentsDelta: argumentsText }
          yield { type: 'block-end', index, block: { type: 'tool-call', id: callId, name: event.name, arguments: argumentsText } }
        } else if (event.type === 'tool/result') {
          outcomes.set(String(event.callId), {
            callId: brandString<ToolCallId>(String(event.callId)),
            content: [{ type: 'text', text: event.content === '' ? '(no output)' : event.content }],
            ...(event.isError === true ? { isError: true } : {}),
          })
        } else if (event.type === 'title') {
          await this.onTitle?.(sessionId, event.title)
        } else if (event.type === 'commands') {
          await this.onCommands?.(sessionId, event.commands)
        } else if (event.type === 'usage') {
          usage = tokenUsage(event)
        } else if (event.type === 'approval-request') {
          const outcome = this.approval === undefined
            ? 'unavailable'
            : await this.approval(sessionId, {
              name: event.name,
              ...(event.callId === undefined ? {} : { callId: String(event.callId) }),
              input: event.input,
              ...(event.description === undefined ? {} : { description: event.description }),
              ...(options.signal === undefined ? {} : { signal: options.signal }),
              options: event.options,
            })
          const updatedInput = typeof outcome === 'object' ? outcome.updatedInput : undefined
          const wantAlways = outcome === 'allowed-always'
          const wantAllow = wantAlways || outcome === 'allowed-once' || (typeof outcome === 'object' && outcome.kind === 'allowed-once')
          const option = wantAlways
            ? event.options.find(candidate => candidate.kind === 'allow-always')
              ?? event.options.find(candidate => candidate.kind === 'allow')
            : wantAllow
              ? event.options.find(candidate => candidate.kind === 'allow')
                ?? event.options.find(candidate => candidate.kind === 'allow-always')
              : event.options.find(candidate => candidate.kind === 'deny')
          if (option !== undefined) {
            await session.approve({
              requestId: event.requestId,
              optionId: option.id,
              ...(updatedInput === undefined ? {} : { updatedInput }),
            })
          }
        } else if (event.type === 'error') {
          throw new Error(event.message)
        }
      }
      if (!emittedReasoning && fallbackReasoning !== '') {
        yield* openBlock('reasoning')
        if (open !== undefined) {
          open.text = fallbackReasoning
          yield { type: 'reasoning-delta', index: open.index, text: fallbackReasoning }
        }
      }
      yield* closeOpen()
      if (!emittedText && fallbackText !== '') {
        yield* openBlock('text')
        if (open !== undefined) {
          open.text = fallbackText
          yield { type: 'text-delta', index: open.index, text: fallbackText }
        }
      }
      yield* closeOpen()
      if (usage !== undefined) yield { type: 'usage', usage }
      await this.saveState(provider, sessionId, session.state)
      yield { type: 'finish', reason: { kind: 'stop' } }
    } catch (error) {
      yield* closeOpen()
      throw error
    }
  }
}
