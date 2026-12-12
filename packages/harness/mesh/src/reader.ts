/**
 * Bounded V4 Session log cursor reader for `dshm read`.
 *
 * Uses a host-only `SessionProjection` (`meshTranscript`) for live Sessions and
 * falls back to read-only `SessionPersistence.open(..., 'read')` for cold or
 * already-closed worker Sessions so `dshm read` works identically after exit
 * without calling deprecated synchronous Session readers.
 *
 * @module @deepseek-ai/dsh-harness-mesh/reader
 */

import type { Context } from '@deepseek-ai/cordis'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition, ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-session-persistence'
import { z } from 'zod'
import type { MeshDispatch, MeshTranscriptEntry, MeshTranscriptPage } from './types.ts'

const MAX_READ_LIMIT = 100
const DEFAULT_READ_LIMIT = 40
const MAX_ENTRY_CHARS = 4_000

const transcriptEntrySchema: z.ZodType<MeshTranscriptEntry> = z.object({
  seq: z.number().int().nonnegative(),
  time: z.number(),
  kind: z.enum(['user', 'assistant', 'tool_call', 'tool_result']),
  text: z.string(),
  toolName: z.string().exactOptional(),
  isError: z.boolean().exactOptional(),
})

/** Host-only state folded from V4 transcript events. */
export interface MeshTranscriptState {
  readonly entries: readonly MeshTranscriptEntry[]
}

const transcriptStateSchema: z.ZodType<MeshTranscriptState> = z.object({
  entries: z.array(transcriptEntrySchema).readonly(),
})

function truncateText(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value
  return `${value.slice(0, maxChars - 1)}…`
}

function extractTextFromBlocks(blocks: readonly { readonly type: string; readonly text?: string }[]): string {
  const parts: string[] = []
  for (const block of blocks) {
    if (block.type === 'text' && typeof block.text === 'string' && block.text !== '') {
      parts.push(block.text)
    }
  }
  return parts.join('\n')
}

/**
 * Pure fold converting one V4 `SessionEvent` into a compact transcript entry if relevant.
 * @param event - Validated V4 SessionEvent.
 * @returns Compact transcript entry, or `undefined` for non-transcript events.
 */
export function toTranscriptEntry(event: SessionEvent): MeshTranscriptEntry | undefined {
  switch (event.type) {
    case 'user/message': {
      const text = extractTextFromBlocks(event.data.content)
      if (text === '') return undefined
      return {
        seq: event.seq,
        time: event.time,
        kind: 'user',
        text: truncateText(text, MAX_ENTRY_CHARS),
      }
    }
    case 'assistant/message': {
      const text = extractTextFromBlocks(event.data.message.content)
      if (text === '') return undefined
      return {
        seq: event.seq,
        time: event.time,
        kind: 'assistant',
        text: truncateText(text, MAX_ENTRY_CHARS),
      }
    }
    case 'tool/call': {
      return {
        seq: event.seq,
        time: event.time,
        kind: 'tool_call',
        toolName: event.data.name,
        text: truncateText(event.data.arguments, 600),
      }
    }
    case 'tool/result': {
      const text = extractTextFromBlocks(event.data.message.content)
      return {
        seq: event.seq,
        time: event.time,
        kind: 'tool_result',
        text: truncateText(text, 1_200),
        ...(event.data.message.isError === true ? { isError: true } : {}),
      }
    }
    default:
      return undefined
  }
}

/** Host-only SessionProjection definition tracking compact worker transcript entries. */
export const meshTranscriptProjectionDefinition: ProjectionDefinition<'meshTranscript', MeshTranscriptState> = {
  key: 'meshTranscript',
  stateSchema: transcriptStateSchema,
  init: (): MeshTranscriptState => ({ entries: [] }),
  apply(state: MeshTranscriptState, event: SessionEvent): MeshTranscriptState {
    const entry = toTranscriptEntry(event)
    if (entry === undefined) return state
    return { entries: [...state.entries, entry] }
  },
  stateVersion: 1,
}

/**
 * Read bounded transcript entries from a worker's V4 Session log starting at `cursor`.
 * Works transparently for live active Agents, idle Agents, and cold persisted Sessions.
 *
 * @param ctx - Host Cordis context.
 * @param projection - Registered host-only `meshTranscript` projection handle.
 * @param dispatch - Target Dispatch record.
 * @param cursor - Zero-based Session event `seq` lower bound (defaults to `0`).
 * @param limit - Maximum entries per page (clamped to `[1, 100]`, default `40`).
 * @returns Bounded transcript page with updated `nextCursor`.
 */
export async function readWorkerTranscript(
  ctx: Context,
  projection: ProjectionHandle<MeshTranscriptState>,
  dispatch: MeshDispatch,
  cursor = 0,
  limit = DEFAULT_READ_LIMIT,
): Promise<MeshTranscriptPage> {
  const safeCursor = Math.max(0, Math.trunc(cursor))
  const safeLimit = Math.min(Math.max(1, Math.trunc(limit)), MAX_READ_LIMIT)
  const sessionId: SessionId = dispatch.workerSessionId
  const liveAgent = ctx.agents.get(sessionId)
  const liveAgentStatus: MeshTranscriptPage['liveAgentStatus'] = liveAgent === undefined
    ? 'offline'
    : liveAgent.status

  const liveSession = ctx.sessions.get(sessionId)
  let allEntries: readonly MeshTranscriptEntry[] = []

  if (liveSession !== undefined) {
    allEntries = projection.stateOf(liveSession).entries.filter(entry => entry.seq >= safeCursor)
  } else {
    const persistence = ctx.get('sessionPersistence')
    if (persistence !== undefined) {
      const handle = await persistence.open(sessionId, 'read').catch(() => undefined)
      if (handle !== undefined) {
        try {
          const readResult = await handle.read(safeCursor)
          const collected: MeshTranscriptEntry[] = []
          for (const event of readResult.events) {
            const entry = toTranscriptEntry(event)
            if (entry !== undefined) collected.push(entry)
          }
          allEntries = collected
        } finally {
          await handle.close().catch(() => {})
        }
      }
    }
  }

  const pageEntries = allEntries.slice(0, safeLimit)
  const hasMore = allEntries.length > pageEntries.length
  const lastEntry = pageEntries.at(-1)
  const nextCursor = lastEntry === undefined ? safeCursor : lastEntry.seq + 1

  return {
    dispatchId: dispatch.id,
    sessionId,
    status: dispatch.status,
    liveAgentStatus,
    entries: pageEntries,
    nextCursor,
    hasMore,
  }
}
