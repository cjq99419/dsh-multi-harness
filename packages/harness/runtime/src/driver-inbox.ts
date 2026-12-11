/**
 * Independent durable Inbox projection and facade for DriverAgent.
 *
 * Uses the standard `'inbox'` projection key (`stateVersion: 1`) so
 * `ctx.sessionProjections` shares it cleanly with `dsh-agent-loop` via
 * reference counting, while remaining 100% self-contained when loaded alone.
 *
 * @module @deepseek-ai/dsh-harness-runtime/driver-inbox
 */

import type {
  AgentEventDispatch,
  Inbox as InboxContract,
  InboxState,
  InboxTarget,
  InboxWireState,
} from '@deepseek-ai/dsh-agent'
import type { MessageId } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEventMap, UserMessage } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { z } from 'zod'

const inboxProjectionSchema = z.object({
  'next-turn': z.array(z.custom<UserMessage>()).readonly(),
  'next-step': z.array(z.custom<UserMessage>()).readonly(),
}).readonly()

const inboxWireSchema: z.ZodType<InboxWireState> = z.object({
  'next-turn': z.array(z.json()).readonly(),
  'next-step': z.array(z.json()).readonly(),
}).readonly()

/** Standard durable inbox projection registered by DriverAgentFactory. */
export const driverInboxProjectionDefinition = {
  key: 'inbox',
  stateSchema: inboxProjectionSchema,
  init: (): InboxState => ({ 'next-turn': [], 'next-step': [] }),
  apply(state: InboxState, event) {
    if (event.type !== 'agent/inbox/spliced') return state
    const splice = event.data
    try {
      const inbox = state[splice.target]
      const removedCount = splice.removedCount ?? 0
      if (!Number.isSafeInteger(splice.start) || splice.start < 0 || splice.start > inbox.length
        || !Number.isSafeInteger(removedCount) || removedCount < 0
        || splice.start + removedCount > inbox.length) {
        throw new Error('invalid inbox splice')
      }
      const next = inbox.toSpliced(splice.start, removedCount, ...splice.inserted)
      const ids = new Set<string>()
      for (const message of splice.target === 'next-turn'
        ? [...next, ...state['next-step']]
        : [...state['next-turn'], ...next]) {
        if (ids.has(message.id)) throw new Error(`message "${message.id}" is already pending`)
        ids.add(message.id)
      }
      return splice.target === 'next-turn'
        ? { 'next-turn': next, 'next-step': state['next-step'] }
        : { 'next-turn': state['next-turn'], 'next-step': next }
    } catch (error: unknown) {
      throw new Error(`invalid persisted inbox splice at session seq ${event.seq}`, { cause: error })
    }
  },
  wire: {
    viewSchema: inboxWireSchema,
    view: (state: InboxState): InboxWireState => inboxWireSchema.parse(state),
  },
  stateVersion: 1,
} satisfies ProjectionDefinition<'inbox', InboxState>

/** Driver-owned durable Inbox facade for {@link DriverAgent}. */
export class DriverInbox implements InboxContract {
  constructor(
    private readonly readState: () => InboxState,
    private readonly session: Session,
    private readonly dispatch: AgentEventDispatch,
  ) {}

  get nextTurn(): readonly UserMessage[] {
    return this.readState()['next-turn']
  }

  get nextStep(): readonly UserMessage[] {
    return this.readState()['next-step']
  }

  /** Whether either pending queue holds messages. */
  get hasPending(): boolean {
    const state = this.readState()
    return state['next-turn'].length > 0 || state['next-step'].length > 0
  }

  clear(): void {
    this.splice('next-step', 0, this.nextStep.length, [])
    this.splice('next-turn', 0, this.nextTurn.length, [])
  }

  /**
   * Claim the next pending batch for a turn.
   * @param target - whether to consume one queued next-turn message in addition to next-step messages.
   * @param turn - turn number claiming these messages.
   * @returns claimed user messages in order.
   */
  claim(target: InboxTarget, turn: number): UserMessage[] {
    const claimed = this.mutate('next-step', 0, this.nextStep.length, [], false)
    if (target === 'next-turn') claimed.push(...this.mutate('next-turn', 0, 1, [], false))
    for (const message of claimed) this.dispatch.emit('agent/inbox/claimed', { message, turn })
    return claimed
  }

  append(target: InboxTarget, message: UserMessage): void {
    this.splice(target, Infinity, 0, [message])
  }

  prepend(target: InboxTarget, message: UserMessage): void {
    this.splice(target, 0, 0, [message])
  }

  replace(messageId: MessageId, newMessage: UserMessage): boolean {
    const found = this.locate(messageId)
    if (found === undefined) return false
    this.splice(found.target, found.index, 1, [newMessage])
    return true
  }

  remove(messageId: MessageId): boolean {
    const found = this.locate(messageId)
    if (found === undefined) return false
    this.splice(found.target, found.index, 1, [])
    return true
  }

  splice(
    target: InboxTarget,
    start: number,
    deleteCount: number,
    inserted: UserMessage[],
  ): UserMessage[] {
    return this.mutate(target, start, deleteCount, inserted, true)
  }

  private locate(messageId: MessageId): { target: InboxTarget; index: number } | undefined {
    const state = this.readState()
    const stepIndex = state['next-step'].findIndex(m => m.id === messageId)
    if (stepIndex !== -1) return { target: 'next-step', index: stepIndex }
    const turnIndex = state['next-turn'].findIndex(m => m.id === messageId)
    if (turnIndex !== -1) return { target: 'next-turn', index: turnIndex }
    return undefined
  }

  private mutate(
    target: InboxTarget,
    start: number,
    deleteCount: number,
    inserted: UserMessage[],
    canceled: boolean,
  ): UserMessage[] {
    const list = this.readState()[target]
    const len = list.length
    const normalizedStart = start < 0
      ? Math.max(len + Math.trunc(start), 0)
      : Math.min(Number.isFinite(start) ? Math.trunc(start) : len, len)
    const normalizedDelete = Math.min(Math.max(Math.trunc(deleteCount), 0), len - normalizedStart)
    if (normalizedDelete === 0 && inserted.length === 0) return []
    const removed = list.slice(normalizedStart, normalizedStart + normalizedDelete)
    const payload: SessionEventMap['agent/inbox/spliced'] = {
      target,
      start: normalizedStart,
      ...(normalizedDelete > 0 ? { removedCount: normalizedDelete } : {}),
      inserted,
      ...(canceled && normalizedDelete > 0 && inserted.length === 0 ? { outcome: 'canceled' } : {}),
    }
    this.session.append('agent/inbox/spliced', payload)
    if (canceled) {
      for (const message of removed) this.dispatch.emit('agent/inbox/discarded', { message })
    }
    for (const message of inserted) this.dispatch.emit('agent/inbox/inserted', { message })
    return removed
  }
}
