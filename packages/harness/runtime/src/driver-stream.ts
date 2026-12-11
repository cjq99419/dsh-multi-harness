/**
 * Live assistant stream framing and durable stream compaction for DriverAgent.
 *
 * Emits standard `agent/assistant-stream` frames (`start` / `chunk` / `end`)
 * directly from external driver events without going through `ctx.llm`.
 *
 * @module @deepseek-ai/dsh-harness-runtime/driver-stream
 */

import type { AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  AssistantStreamAccumulator,
  BlockAssembler,
  type AssistantStreamRecord,
  type ContentBlock,
  type FinishReason,
  type LlmAttemptId,
  type StreamChunk,
  type TokenUsage,
} from '@deepseek-ai/dsh-llm'
import type { SessionEventMap, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'

/** Folds one external driver turn into live stream frames and durable assistant blocks. */
export class DriverStreamAttempt {
  private readonly accumulator = new AssistantStreamAccumulator()
  private readonly assembler = new BlockAssembler()
  private index = 0
  private started = false
  private terminal = false
  readonly attemptId: LlmAttemptId

  constructor(
    sessionId: SessionId,
    attempt: number,
    private readonly nextRevision: () => number,
    readonly turn: number,
    readonly step: number,
    private readonly emit: (frame: AssistantStreamFrame) => void,
  ) {
    this.attemptId = brandString<LlmAttemptId>(`${sessionId}:${attempt}`)
  }

  /** Whether `start()` has already published the opening frame. */
  get isStarted(): boolean {
    return this.started
  }

  /** Whether a terminal frame has already been published. */
  get ended(): boolean {
    return this.terminal
  }

  /** Publish the opening marker before the first delivered chunk. */
  start(): void {
    if (this.started) return
    this.started = true
    this.emit({
      type: 'start',
      attemptId: this.attemptId,
      revision: this.nextRevision(),
      turn: this.turn,
      step: this.step,
    })
  }

  /** Feed one chunk into compaction, assembly, and live UI publication. */
  push(chunk: StreamChunk): void {
    if (!this.started) this.start()
    const timed = this.accumulator.push({ time: Date.now(), chunk })
    this.assembler.push(timed.chunk)
    this.emit({
      type: 'chunk',
      attemptId: this.attemptId,
      revision: this.nextRevision(),
      index: this.index++,
      time: timed.time,
      chunk: timed.chunk,
    })
  }

  /**
   * Commit the durable event and emit the matching terminal stream frame.
   * @param eventType - durable event type recorded in the Session log.
   * @param append - callback committing the event and returning its sequence number.
   */
  settle(
    eventType: 'assistant/message' | 'assistant/attempt',
    append: () => SessionSeq,
  ): void {
    let seq: SessionSeq
    try {
      seq = append()
    } catch (error: unknown) {
      this.abandon()
      throw error
    }
    this.terminal = true
    this.emit({
      type: 'end',
      attemptId: this.attemptId,
      revision: this.nextRevision(),
      index: this.index,
      outcome: { kind: 'committed', eventType, seq },
    })
  }

  /** Publish abandonment when no durable settlement could be written. */
  abandon(): void {
    if (this.terminal) return
    this.terminal = true
    this.emit({
      type: 'end',
      attemptId: this.attemptId,
      revision: this.nextRevision(),
      index: this.index,
      outcome: { kind: 'abandoned' },
    })
  }

  /** Compact recorded stream for `assistant/message` or `assistant/attempt`. */
  get stream(): SessionEventMap['assistant/attempt']['stream'] {
    return [...this.accumulator.snapshot()] as AssistantStreamRecord[]
  }

  /** Completed content blocks assembled from streamed chunks. */
  blocks(): ContentBlock[] {
    return this.assembler.blocks()
  }

  /** Safe visible prefix when cancellation interrupts a streaming turn. */
  interruptedBlocks(): ContentBlock[] {
    return this.assembler.interruptedBlocks()
  }

  /** Latest token usage reported by the driver. */
  get usage(): TokenUsage | undefined {
    return this.assembler.usage
  }

  /** Terminal finish reason assembled from chunks. */
  get finish(): FinishReason {
    return this.assembler.finish
  }
}
