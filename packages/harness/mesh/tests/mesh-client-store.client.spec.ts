/**
 * Client-face tests for MeshClientStore SnapshotStore updates on live Typert streams.
 */

import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it } from 'vitest'
import { MeshClientStore } from '../src/client/store.ts'
import type { MeshSessionOverview, MeshSidebarTopology } from '../src/types.ts'

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  throw new Error(`waitFor timed out after ${String(timeoutMs)}ms`)
}

describe('MeshClientStore', () => {
  it('applies topology and overview streams into SnapshotStores via set()', async () => {
    const coordId = brandString<SessionId>('session-client-coord')
    const workerId = brandString<SessionId>('session-client-worker')
    let topologyAborted = false
    let overviewAborted = false
    let topologyNotifyCount = 0
    let overviewNotifyCount = 0

    const mockCtx = {
      remote: {
        mesh: {
          async *observeSidebarTopology(signal: AbortSignal): AsyncIterable<MeshSidebarTopology> {
            signal.addEventListener('abort', () => { topologyAborted = true }, { once: true })
            yield {
              enabled: true,
              sidebarLayout: 'nested',
              edges: [{ childSessionId: workerId, parentSessionId: coordId }],
            }
            await new Promise<void>((resolve) => {
              signal.addEventListener('abort', () => { resolve() }, { once: true })
            })
          },
          async *observeOverview(sessionId: SessionId, signal: AbortSignal): AsyncIterable<MeshSessionOverview> {
            signal.addEventListener('abort', () => { overviewAborted = true }, { once: true })
            yield {
              sessionId,
              enabled: true,
              sidebarLayout: 'nested',
              workers: [],
              tasks: [],
              pendingQuestionsCount: 0,
              updatedAt: 123,
            }
            await new Promise<void>((resolve) => {
              signal.addEventListener('abort', () => { resolve() }, { once: true })
            })
          },
        },
      },
    }

    const clientStore = new MeshClientStore(mockCtx as never)
    const unsubHierarchy = clientStore.hierarchyStore.subscribe(() => { topologyNotifyCount += 1 })
    const unsubOverview = clientStore.store.subscribe(() => { overviewNotifyCount += 1 })

    const stopTopology = clientStore.startTopologyWatch()
    const unwatchSession = clientStore.watchSession(coordId)

    await waitFor(() =>
      clientStore.hierarchyStore.getSnapshot().enabled
      && clientStore.store.getSnapshot().overviews[coordId]?.updatedAt === 123,
    )

    expect(topologyNotifyCount).toBeGreaterThanOrEqual(1)
    expect(overviewNotifyCount).toBeGreaterThanOrEqual(1)
    expect(clientStore.hierarchyStore.getSnapshot()).toEqual({
      enabled: true,
      parentByChild: { [workerId]: coordId },
    })

    unwatchSession()
    stopTopology()
    clientStore.dispose()
    unsubHierarchy()
    unsubOverview()

    await waitFor(() => topologyAborted && overviewAborted)

    clientStore.reportActionError('archive blocked')
    expect(clientStore.store.getSnapshot().actionError).toBe('archive blocked')
    clientStore.clearActionError()
    expect(clientStore.store.getSnapshot().actionError).toBeNull()
  })
})
