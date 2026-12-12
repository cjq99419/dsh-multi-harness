/**
 * Independent Agent implementation backed directly by a generic HarnessDriver.
 *
 * Implements `@deepseek-ai/dsh-agent`'s `Agent` contract without delegating to
 * `ReactLoopAgent`, `ctx.llm`, `ctx.tools`, or `ctx.systemPrompt`.
 *
 * @module @deepseek-ai/dsh-harness-runtime/driver-agent
 */

import type { Context } from '@deepseek-ai/cordis'
import type {
  Agent,
  AgentCancelCause,
  AgentEventDispatch,
  AgentOptions,
  AgentStatus,
  CancelOptions,
  InboxState,
  InboxTarget,
  ModelSelectionProjectionState,
} from '@deepseek-ai/dsh-agent'
import { AgentModel, agentEvents } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type {
  HarnessApprovalDecision,
  HarnessApprovalRequest,
  HarnessAttachment,
  HarnessDriver,
  HarnessEvent,
  HarnessSession,
  HarnessTurnId,
} from '@deepseek-ai/dsh-harness-interface'
import {
  createAssistantMessage,
  createToolResultMessage,
  errorChain,
  type ContentBlock,
  type TextBlock,
  type TokenUsage,
  type ToolCallBlock,
  type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-permission-presets'
import { createScope, type Scope } from '@deepseek-ai/dsh-scope'
import type { Session, SessionId, TurnEndReason, UserMessage } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-title'
import type {} from '@deepseek-ai/dsh-user-approval'
import type {} from '@deepseek-ai/dsh-user-questions'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import { randomUUID } from 'node:crypto'
import { DriverInbox } from './driver-inbox.ts'
import { DriverStreamAttempt } from './driver-stream.ts'
import {
  buildClaudeAskUserAnswers,
  formatHarnessApprovalReason,
  parseClaudeAskUserQuestions,
  permissionModeFor,
} from './permissions.ts'
import type { HarnessSessionStore } from './store.ts'
import type { SessionLaunchContext } from './types.ts'

/** Projected state readers provided by {@link DriverAgentFactory}. */
export interface DriverAgentProjections {
  readonly modelSelection: () => ModelSelectionProjectionState
  readonly inbox: () => InboxState
}

type Phase =
  | { kind: 'idle'; lastTurn: number }
  | { kind: 'maintenance'; abort: AbortController; lastTurn: number; wakeRequested: boolean }
  | { kind: 'running'; abort: AbortController; turn: number; step: number; wakeRequested: boolean }

interface PendingToolResult {
  readonly callId: ToolCallId
  readonly content: string
  readonly isError: boolean
}

function abortedCancelCause(signal: AbortSignal): AgentCancelCause | undefined {
  if (!signal.aborted) return undefined
  const raw: unknown = signal.reason
  if (typeof raw !== 'object' || raw === null || !('kind' in raw)) {
    return { kind: 'user' }
  }
  const cause = raw as AgentCancelCause
  switch (cause.kind) {
    case 'user':
    case 'parent':
    case 'disposed':
      return { kind: cause.kind }
    case 'hook':
      return { kind: 'hook', reason: cause.reason }
    default:
      return assertNever(cause)
  }
}

function extractPromptText(messages: readonly UserMessage[]): string {
  const parts: string[] = []
  for (const message of messages) {
    const textBlocks: string[] = []
    for (const block of message.content) {
      if (block.type === 'text' && block.text !== '') {
        textBlocks.push(block.text)
      }
    }
    if (textBlocks.length > 0) parts.push(textBlocks.join('\n'))
  }
  return parts.join('\n\n')
}

function normalizeToolInput(input: unknown): Record<string, unknown> {
  if (typeof input === 'object' && input !== null && !Array.isArray(input)) {
    return input as Record<string, unknown>
  }
  if (input === undefined) return {}
  return { value: input }
}

/** Independent Agent driven directly by a {@link HarnessDriver}. */
export class DriverAgent implements Agent {
  readonly model: AgentModel
  readonly inbox: DriverInbox
  readonly scope: Scope
  readonly ctx: Context

  private phase: Phase
  private activityDone: Promise<void> = Promise.resolve()
  private readonly dispatch: AgentEventDispatch
  private assistantStreamRevision = 0
  private assistantAttemptCounter = 0
  private driverSession: HarnessSession | undefined
  private driverSessionId: string | undefined
  private activeModelId: string | undefined
  private activeReasoningEffort: string | undefined
  private activePermissionMode: string | undefined
  private readonly stopPermissionListener: () => void

  constructor(
    private readonly hostCtx: Context,
    private readonly driver: HarnessDriver,
    private readonly store: HarnessSessionStore,
    public readonly id: SessionId,
    public readonly options: AgentOptions,
    public readonly session: Session,
    projections: DriverAgentProjections,
    lastTurn: number,
    initialDriverSessionId: string | undefined,
    private readonly lifetimeSignal: AbortSignal,
    private readonly resolveLaunchContext?: (cwd: string) => SessionLaunchContext | undefined,
  ) {
    this.dispatch = agentEvents(hostCtx, this)
    this.scope = createScope(hostCtx, this)
    this.ctx = this.scope.ctx
    this.model = new AgentModel(projections.modelSelection, session, options)
    this.inbox = new DriverInbox(projections.inbox, session, this.dispatch)
    this.phase = { kind: 'idle', lastTurn }
    this.driverSessionId = initialDriverSessionId

    // Sync mid-session DSH permission preset changes directly into the live external driver.
    this.stopPermissionListener = hostCtx.on('session/event', (target, event) => {
      if (target !== this.session || event.type !== 'permission/preset') return
      const nextMode = permissionModeFor(this.driver.id, event.data.preset)
      this.activePermissionMode = nextMode
      const live = this.driverSession
      if (live?.setPermissionMode !== undefined) {
        void live.setPermissionMode(nextMode).catch((error: unknown) => {
          this.hostCtx.logger.warn(
            `harness "${this.driver.id}" (${this.id}): setPermissionMode(${nextMode}) failed: ${errorChain(error)}`,
          )
        })
      }
    })
  }

  get status(): AgentStatus {
    return this.phase.kind === 'idle' || this.phase.kind === 'maintenance' ? 'idle' : 'running'
  }

  private setPhase(next: Phase): void {
    const previousStatus = this.status
    this.phase = next
    const status = this.status
    if (status !== previousStatus) {
      this.dispatch.emit('agent/status', { status })
    }
  }

  send(message: UserMessage, target: InboxTarget, wakeup: boolean): void {
    const wakingAfterAbort = wakeup && this.phase.kind !== 'idle' && this.phase.abort.signal.aborted
    const resolvedTarget = wakingAfterAbort ? 'next-turn' : target
    this.inbox.splice(resolvedTarget, Infinity, 0, [message])
    if (wakeup) this.wakeDriver(wakingAfterAbort)
  }

  followup(input: UserMessage): void {
    this.send(input, 'next-turn', true)
  }

  steer(input: UserMessage): void {
    this.send(input, 'next-step', true)
  }

  inject(input: UserMessage): void {
    // External harnesses own their prompt, tool, and policy pipeline. Only user
    // or scheduled messages are queued; DSH-internal loop notices do not apply.
    const kind: string = input.source.kind
    if (kind !== 'user' && kind !== 'schedule') return
    this.send(input, 'next-step', false)
  }

  cancel(cause: AgentCancelCause, options: CancelOptions = {}): void {
    try {
      if (!options.keepInbox) this.inbox.clear()
    } finally {
      if (this.phase.kind !== 'idle') {
        if (!options.keepInbox) this.phase.wakeRequested = false
        this.phase.abort.abort(cause)
      }
      const live = this.driverSession
      if (live !== undefined) {
        void live.interrupt().catch(() => {
          // Interrupt errors on closing/idle driver sessions are non-fatal during cancel.
        })
      }
    }
  }

  runMaintenance<T>(job: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.phase.kind !== 'idle') throw new Error(`agent "${this.id}" already has active work`)
    const done = Promise.withResolvers<void>()
    const maintenance: Phase = {
      kind: 'maintenance',
      abort: new AbortController(),
      lastTurn: this.phase.lastTurn,
      wakeRequested: false,
    }
    this.setPhase(maintenance)
    this.activityDone = done.promise
    return (async () => {
      try {
        return await job(maintenance.abort.signal)
      } finally {
        this.setPhase({ kind: 'idle', lastTurn: maintenance.lastTurn })
        const cause = abortedCancelCause(maintenance.abort.signal)
        if (cause?.kind !== 'disposed' && maintenance.wakeRequested && this.inbox.hasPending) this.wakeDriver()
        done.resolve()
      }
    })()
  }

  async whenIdle(): Promise<void> {
    let activity: Promise<void>
    do {
      await (activity = this.activityDone)
    } while (activity !== this.activityDone)
  }

  /** Release the underlying external driver session while idle, preserving listeners and resume state. */
  async releaseDriver(): Promise<void> {
    if (this.phase.kind !== 'idle') return
    if (this.driverSessionId !== undefined && !this.driver.capabilities.resume) return
    const live = this.driverSession
    if (live === undefined) return
    this.driverSession = undefined
    await live.close()
  }

  /** Close the underlying external driver session and listeners during teardown. */
  async closeDriver(): Promise<void> {
    this.stopPermissionListener()
    const live = this.driverSession
    this.driverSession = undefined
    if (live !== undefined) {
      await live.close()
    }
  }

  private wakeDriver(wakeAfterAbort = false): void {
    if (this.lifetimeSignal.aborted) return
    if (this.phase.kind !== 'idle') {
      const reason = abortedCancelCause(this.phase.abort.signal)
      if (reason?.kind !== 'disposed' && (this.phase.kind === 'maintenance' || wakeAfterAbort)) {
        this.phase.wakeRequested = true
      }
      return
    }
    const driver = Promise.withResolvers<void>()
    this.activityDone = driver.promise
    this.setPhase({
      kind: 'running',
      abort: new AbortController(),
      turn: this.phase.lastTurn,
      step: 0,
      wakeRequested: false,
    })
    this.hostCtx.agents.withInitiator(this, () => this.kick()).then(driver.resolve, driver.reject)
  }

  private throwError(error: unknown): never {
    const turn = this.phase.kind === 'running' ? this.phase.turn : this.phase.lastTurn
    const step = this.phase.kind === 'running' ? this.phase.step : 0
    this.dispatch.emit('agent/error', { turn, step, error })
    throw error
  }

  private async kick(): Promise<void> {
    try {
      while (await this.runTurn()) {}
    } catch {
      // Reported failures and cancellation are contained at the driver boundary.
    } finally {
      if (this.phase.kind === 'running') {
        const { turn, wakeRequested } = this.phase
        this.setPhase({ kind: 'idle', lastTurn: turn })
        if (wakeRequested && this.inbox.hasPending) this.wakeDriver()
      }
    }
  }

  private currentPermissionPreset(): string | undefined {
    const presets = this.hostCtx.get('permissionPresets')
    if (presets === undefined) return undefined
    try {
      return presets.current(this.session)
    } catch {
      // Permission preset projection may be absent in minimal test contexts.
      return undefined
    }
  }

  private currentModelSelection(): { model?: string; reasoningEffort?: string } {
    const sel = this.model.current()
    if (sel === undefined) return {}
    if (sel.provider !== this.driver.id) return {}
    return {
      model: sel.model,
      ...(sel.reasoningEffort === undefined ? {} : { reasoningEffort: sel.reasoningEffort }),
    }
  }

  private async ensureDriverSession(signal: AbortSignal): Promise<HarnessSession> {
    const preset = this.currentPermissionPreset()
    const desiredMode = permissionModeFor(this.driver.id, preset)
    const desiredModel = this.currentModelSelection()

    if (this.driverSession !== undefined) {
      if (this.activePermissionMode !== desiredMode) {
        await this.driverSession.setPermissionMode(desiredMode)
        this.activePermissionMode = desiredMode
      }
      if (desiredModel.model !== undefined
        && (desiredModel.model !== this.activeModelId
          || desiredModel.reasoningEffort !== this.activeReasoningEffort)) {
        await this.driverSession.selectModel({
          model: desiredModel.model,
          ...(desiredModel.reasoningEffort === undefined ? {} : { reasoningEffort: desiredModel.reasoningEffort }),
        })
        this.activeModelId = desiredModel.model
        this.activeReasoningEffort = desiredModel.reasoningEffort
      }
      return this.driverSession
    }

    const cwd = this.session.header.cwd ?? process.cwd()
    const modelSelection = desiredModel.model === undefined
      ? undefined
      : {
        model: desiredModel.model,
        ...(desiredModel.reasoningEffort === undefined ? {} : { reasoningEffort: desiredModel.reasoningEffort }),
      }

    const launch = this.resolveLaunchContext?.(cwd)
    const env = launch?.env
    const mcpServers = launch?.mcpServers
    const instructionsAppend = launch?.instructionsAppend

    const created = this.driverSessionId !== undefined
      ? await this.driver.resume({
        state: {
          driverSessionId: this.driverSessionId,
          cwd,
          ...(modelSelection === undefined ? {} : { model: modelSelection }),
          permissionMode: desiredMode,
        },
        ...(modelSelection === undefined ? {} : { model: modelSelection }),
        permissionMode: desiredMode,
        ...(env === undefined ? {} : { env }),
        ...(mcpServers === undefined ? {} : { mcpServers }),
        ...(instructionsAppend === undefined ? {} : { instructionsAppend }),
        signal,
      })
      : await this.driver.create({
        cwd,
        ...(modelSelection === undefined ? {} : { model: modelSelection }),
        permissionMode: desiredMode,
        ...(env === undefined ? {} : { env }),
        ...(mcpServers === undefined ? {} : { mcpServers }),
        ...(instructionsAppend === undefined ? {} : { instructionsAppend }),
        signal,
      })

    this.driverSession = created
    this.activePermissionMode = desiredMode
    this.activeModelId = desiredModel.model
    this.activeReasoningEffort = desiredModel.reasoningEffort
    if (created.state.driverSessionId !== undefined) {
      this.driverSessionId = created.state.driverSessionId
      await this.store.updateDriverSessionId(this.id, this.driver.id, created.state.driverSessionId, cwd)
    }
    return created
  }

  private async handleApprovalRequest(
    liveSession: HarnessSession,
    request: HarnessApprovalRequest,
    signal: AbortSignal,
  ): Promise<void> {
    const allowOption = request.options.find(opt => opt.kind === 'allow' || opt.kind === 'allow-always') ?? request.options[0]
    const denyOption = request.options.find(opt => opt.kind === 'deny') ?? request.options[request.options.length - 1]
    const allowId = allowOption?.id ?? 'allow'
    const denyId = denyOption?.id ?? 'deny'

    if (request.name === 'AskUserQuestion') {
      const parsed = parseClaudeAskUserQuestions(request.input)
      const userQuestions = this.hostCtx.get('userQuestions')
      if (parsed === undefined || userQuestions === undefined) {
        await liveSession.approve({ requestId: request.requestId, optionId: denyId })
        return
      }
      try {
        const answer = await userQuestions.ask({
          agent: this,
          questions: parsed.items,
          signal,
        })
        const decision: HarnessApprovalDecision = {
          requestId: request.requestId,
          optionId: allowId,
          updatedInput: buildClaudeAskUserAnswers(parsed, answer),
        }
        await liveSession.approve(decision)
      } catch {
        // Cancelled or failed question denies cleanly so the external turn can settle.
        await liveSession.approve({ requestId: request.requestId, optionId: denyId })
      }
      return
    }

    if (this.currentPermissionPreset() === 'danger-full-access') {
      const allowAlways = request.options.find(opt => opt.kind === 'allow-always')?.id ?? allowId
      await liveSession.approve({ requestId: request.requestId, optionId: allowAlways })
      return
    }

    const approval = this.hostCtx.get('approval')
    if (approval === undefined) {
      await liveSession.approve({ requestId: request.requestId, optionId: denyId })
      return
    }

    const outcome = await approval.request({
      agent: this,
      toolName: request.name,
      ...(request.callId === undefined ? {} : { callId: brandString<ToolCallId>(request.callId) }),
      reason: formatHarnessApprovalReason(request),
      signal,
    })
    await liveSession.approve({
      requestId: request.requestId,
      optionId: outcome === 'allowed-once' ? allowId : denyId,
    })
  }

  private async extractAttachments(
    messages: readonly UserMessage[],
    signal: AbortSignal,
  ): Promise<HarnessAttachment[]> {
    const store = this.hostCtx.get('attachments')
    const result: HarnessAttachment[] = []

    for (const message of messages) {
      for (const block of message.content) {
        if (block.type === 'image') {
          let hostPath: string | undefined
          if (store !== undefined) {
            try {
              hostPath = store.imageHostPath(block.attachment)
            } catch (error: unknown) {
              this.hostCtx.logger.warn(
                `harness "${this.driver.id}" (${this.id}): imageHostPath failed: ${errorChain(error)}`,
              )
            }
          }
          let data: Uint8Array | undefined
          let mediaType: string = block.attachment.mediaType
          if (store !== undefined && block.offloaded !== true) {
            const stored = await store.readImage(block.attachment, signal)
            data = stored.data
            mediaType = stored.ref.mediaType
          }
          if (hostPath !== undefined || data !== undefined) {
            result.push({
              kind: 'image',
              mediaType,
              ...(block.attachment.name === undefined ? {} : { name: block.attachment.name }),
              ...(hostPath === undefined ? {} : { path: hostPath }),
              ...(data === undefined ? {} : { data }),
            })
          }
        } else if (block.type === 'file') {
          let hostPath: string | undefined
          if (store !== undefined) {
            try {
              hostPath = store.fileHostPath(block.attachment)
            } catch (error: unknown) {
              this.hostCtx.logger.warn(
                `harness "${this.driver.id}" (${this.id}): fileHostPath failed: ${errorChain(error)}`,
              )
            }
          }
          if (hostPath !== undefined) {
            result.push({
              kind: 'file',
              name: block.attachment.name,
              path: hostPath,
            })
          }
        }
      }
    }

    return result
  }

  private async runTurn(): Promise<boolean> {
    if (this.phase.kind !== 'running') {
      this.throwError(new Error(`agent "${this.id}": turn without driver reservation`))
    }
    const phase = this.phase
    const { signal } = phase.abort
    signal.throwIfAborted()

    const turn = phase.turn + 1
    try {
      this.session.append('turn/start', { turn })
    } catch (error: unknown) {
      this.throwError(error)
    }
    phase.turn = turn
    phase.step = 0

    let turnEnds: TurnEndReason = { kind: 'completed' }

    try {
      const claimed = this.inbox.claim('next-turn', turn)
      if (claimed.length === 0) {
        return false
      }
      signal.throwIfAborted()

      let step = 1
      phase.step = step
      const turnState = { stepOpen: true, stepHasToolCalls: false }
      this.session.append('step/start', { turn, step })

      for (const message of claimed) {
        this.session.append('user/message', message, { surfaceOp: 'append' })
      }

      const promptText = extractPromptText(claimed)
      const attachments = await this.extractAttachments(claimed, signal)
      const liveSession = await this.ensureDriverSession(signal)
      signal.throwIfAborted()

      const modelId = this.activeModelId ?? this.currentModelSelection().model ?? 'default'
      let live = this.openStreamAttempt(turn, step)
      let blockIndex = 0
      let openBlock: { type: 'text' | 'reasoning'; index: number; text: string } | undefined
      let streamedTextThisStep = false
      let streamedReasoningThisStep = false
      const pendingToolResults = new Map<ToolCallId, PendingToolResult>()
      const seenCallIds = new Set<ToolCallId>()
      let turnEndedReason: 'completed' | 'interrupted' | 'error' | undefined
      let turnEndedError: string | undefined

      const closeOpenTextBlock = (): void => {
        if (openBlock === undefined) return
        const block: ContentBlock = openBlock.type === 'text'
          ? { type: 'text', text: openBlock.text }
          : { type: 'reasoning', text: openBlock.text }
        live.push({ type: 'block-end', index: openBlock.index, block })
        openBlock = undefined
      }

      /**
       * Record the canonical V4 `tool/call` + `tool/result` pair for every
       * tool-call block advertised in the just-committed `assistant/message`.
       */
      const recordToolLifecycles = (committedBlocks: readonly ContentBlock[]): void => {
        for (const block of committedBlocks) {
          if (block.type !== 'tool-call') continue
          const callSeq = this.session.append('tool/call', {
            turn,
            step,
            callId: block.id,
            name: block.name,
            arguments: block.arguments,
          }).seq
          const matched = pendingToolResults.get(block.id)
          if (matched !== undefined) pendingToolResults.delete(block.id)
          const resultMessage = createToolResultMessage({
            callId: block.id,
            content: [{ type: 'text', text: matched?.content ?? '(no tool output recorded)' }],
            isError: matched === undefined ? true : matched.isError,
          })
          this.session.append(
            'tool/result',
            { turn, step, message: resultMessage },
            { surfaceOp: 'append', sourceEventSeqs: [callSeq] },
          )
        }
        pendingToolResults.clear()
      }

      const settleCurrentStep = (finishKind: 'stop' | 'tool-calls'): void => {
        closeOpenTextBlock()
        const blocks = live.blocks()
        let committedBlocks: readonly ContentBlock[] = []
        if (blocks.length > 0 || live.isStarted) {
          live.push({ type: 'finish', reason: { kind: finishKind } })
          committedBlocks = blocks.length > 0 ? blocks : [{ type: 'text', text: '' }]
          const message = createAssistantMessage({
            content: committedBlocks,
            source: { provider: this.driver.id, model: modelId },
          })
          live.settle('assistant/message', () => this.session.append('assistant/message', {
            turn,
            step,
            message,
            ...(live.usage === undefined ? {} : { usage: live.usage }),
            stream: live.stream,
          }, { surfaceOp: 'append' }).seq)
        }
        recordToolLifecycles(committedBlocks)
        if (turnState.stepOpen) {
          this.session.append('step/end', { turn, step })
          turnState.stepOpen = false
        }
      }

      const advanceStepIfNeeded = (): void => {
        if (pendingToolResults.size === 0) return
        settleCurrentStep('tool-calls')
        step += 1
        phase.step = step
        this.session.append('step/start', { turn, step })
        turnState.stepOpen = true
        live = this.openStreamAttempt(turn, step)
        blockIndex = 0
        openBlock = undefined
        streamedTextThisStep = false
        streamedReasoningThisStep = false
        turnState.stepHasToolCalls = false
      }

      const pushTextDelta = (kind: 'text' | 'reasoning', delta: string): void => {
        if (delta === '') return
        advanceStepIfNeeded()
        if (openBlock !== undefined && openBlock.type !== kind) {
          closeOpenTextBlock()
        }
        if (openBlock === undefined) {
          const index = blockIndex++
          openBlock = { type: kind, index, text: '' }
          live.push({ type: 'block-start', index, blockType: kind })
        }
        openBlock.text += delta
        if (kind === 'text') {
          streamedTextThisStep = true
          live.push({ type: 'text-delta', index: openBlock.index, text: delta })
        } else {
          streamedReasoningThisStep = true
          live.push({ type: 'reasoning-delta', index: openBlock.index, text: delta })
        }
      }

      const turnId: HarnessTurnId = randomUUID()
      const handleEvent = async (event: HarnessEvent): Promise<void> => {
        switch (event.type) {
          case 'session/opened':
          case 'session/state': {
            const nativeId = event.state.driverSessionId
            if (nativeId !== undefined && nativeId !== this.driverSessionId) {
              this.driverSessionId = nativeId
              await this.store.updateDriverSessionId(this.id, this.driver.id, nativeId, event.state.cwd)
            }
            break
          }
          case 'message/delta': {
            pushTextDelta(event.block, event.delta)
            break
          }
          case 'message/completed': {
            for (const block of event.content) {
              if (block.type === 'text' && !streamedTextThisStep && block.text !== '') {
                pushTextDelta('text', block.text)
              } else if (block.type === 'reasoning' && !streamedReasoningThisStep && block.text !== '') {
                pushTextDelta('reasoning', block.text)
              }
            }
            break
          }
          case 'tool/call': {
            advanceStepIfNeeded()
            closeOpenTextBlock()
            const callId = brandString<ToolCallId>(event.callId)
            if (seenCallIds.has(callId)) break
            seenCallIds.add(callId)
            const input = normalizeToolInput(event.input)
            const serialized = JSON.stringify(input)
            const index = blockIndex++
            const block: ToolCallBlock = { type: 'tool-call', id: callId, name: event.name, arguments: serialized }
            live.push({ type: 'block-start', index, blockType: 'tool-call' })
            live.push({ type: 'tool-call-delta', index, id: callId, name: event.name, argumentsDelta: serialized })
            live.push({ type: 'block-end', index, block })
            turnState.stepHasToolCalls = true
            break
          }
          case 'tool/result': {
            const callId = brandString<ToolCallId>(event.callId)
            pendingToolResults.set(callId, {
              callId,
              content: event.content,
              isError: event.isError === true,
            })
            break
          }
          case 'approval-request': {
            await this.handleApprovalRequest(liveSession, event, signal)
            break
          }
          case 'usage': {
            const usage: TokenUsage = {
              inputTokens: event.inputTokens ?? 0,
              outputTokens: event.outputTokens ?? 0,
              ...(event.cacheReadTokens === undefined ? {} : { cacheReadTokens: event.cacheReadTokens }),
              ...(event.cacheWriteTokens === undefined ? {} : { cacheCreationTokens: event.cacheWriteTokens }),
            }
            live.push({ type: 'usage', usage })
            break
          }
          case 'title': {
            const titles = this.hostCtx.get('sessionTitle')
            if (titles !== undefined && event.title.trim() !== '') {
              try {
                titles.rename(this.session, event.title.trim())
              } catch {
                // Invalid or duplicate title updates from external drivers are non-fatal.
              }
            }
            break
          }
          case 'turn/ended': {
            turnEndedReason = event.reason
            turnEndedError = event.error
            break
          }
          case 'error': {
            turnEndedError ??= event.message
            break
          }
          default:
            break
        }
      }

      try {
        for await (const event of liveSession.send({
          turnId,
          text: promptText,
          ...(attachments.length > 0 ? { attachments } : {}),
          signal,
        })) {
          signal.throwIfAborted()
          await handleEvent(event)
        }
        signal.throwIfAborted()
      } catch (error: unknown) {
        let committedInterrupted: readonly ContentBlock[] = []
        if (live.isStarted && !live.ended) {
          closeOpenTextBlock()
          const interrupted = signal.aborted ? live.interruptedBlocks() : []
          if (interrupted.length > 0) {
            committedInterrupted = interrupted
            live.settle('assistant/message', () => this.session.append('assistant/message', {
              turn,
              step,
              message: createAssistantMessage({
                content: interrupted,
                source: { provider: this.driver.id, model: modelId },
              }),
              interrupted: true,
              ...(live.usage === undefined ? {} : { usage: live.usage }),
              stream: live.stream,
            }, { surfaceOp: 'append' }).seq)
          } else {
            live.settle('assistant/attempt', () => this.session.append('assistant/attempt', {
              turn,
              step,
              stream: live.stream,
            }).seq)
          }
        }
        recordToolLifecycles(committedInterrupted)
        if (turnState.stepOpen) {
          this.session.append('step/end', { turn, step })
          turnState.stepOpen = false
        }
        throw error
      }

      if (turnEndedReason === 'error') {
        const messageText = turnEndedError ?? `${this.driver.displayName} turn failed`
        if (live.isStarted && !live.ended) {
          live.settle('assistant/attempt', () => this.session.append('assistant/attempt', {
            turn,
            step,
            stream: live.stream,
          }).seq)
        }
        pendingToolResults.clear()
        if (turnState.stepOpen) {
          this.session.append('step/end', { turn, step })
          turnState.stepOpen = false
        }
        throw new Error(messageText)
      }

      if (turnEndedReason === 'interrupted') {
        closeOpenTextBlock()
        const interrupted = live.interruptedBlocks()
        let committedInterrupted: readonly ContentBlock[] = []
        if (interrupted.length > 0) {
          committedInterrupted = interrupted
          live.settle('assistant/message', () => this.session.append('assistant/message', {
            turn,
            step,
            message: createAssistantMessage({
              content: interrupted,
              source: { provider: this.driver.id, model: modelId },
            }),
            interrupted: true,
            ...(live.usage === undefined ? {} : { usage: live.usage }),
            stream: live.stream,
          }, { surfaceOp: 'append' }).seq)
        } else if (live.isStarted && !live.ended) {
          live.settle('assistant/attempt', () => this.session.append('assistant/attempt', {
            turn,
            step,
            stream: live.stream,
          }).seq)
        }
        recordToolLifecycles(committedInterrupted)
        if (turnState.stepOpen) {
          this.session.append('step/end', { turn, step })
          turnState.stepOpen = false
        }
        turnEnds = { kind: 'aborted', reason: { kind: 'user' } }
        return false
      }

      // Normal completion: settle final step and record remaining tool results.
      if (!live.isStarted && pendingToolResults.size === 0) {
        const fallbackBlock: TextBlock = { type: 'text', text: '' }
        live.start()
        live.push({ type: 'block-start', index: 0, blockType: 'text' })
        live.push({ type: 'block-end', index: 0, block: fallbackBlock })
      }
      settleCurrentStep(turnState.stepHasToolCalls && pendingToolResults.size > 0 ? 'tool-calls' : 'stop')
      turnEnds = { kind: 'completed' }
    } catch (error: unknown) {
      const cause = abortedCancelCause(signal)
      if (cause !== undefined) {
        turnEnds = { kind: 'aborted', reason: cause }
        throw error
      }
      turnEnds = {
        kind: 'error',
        error: { message: errorChain(error), code: 'UNKNOWN' },
      }
      this.throwError(error)
    } finally {
      try {
        this.session.append('turn/end', { turn, reason: turnEnds })
      } catch (error: unknown) {
        this.throwError(error)
      }
    }

    if (!this.inbox.hasPending) return false
    phase.abort = new AbortController()
    phase.wakeRequested = false
    phase.step = 0
    return true
  }

  private openStreamAttempt(turn: number, step: number): DriverStreamAttempt {
    return new DriverStreamAttempt(
      this.session.id,
      ++this.assistantAttemptCounter,
      () => ++this.assistantStreamRevision,
      turn,
      step,
      (frame) => { this.dispatch.emit('agent/assistant-stream', { frame }) },
    )
  }
}
