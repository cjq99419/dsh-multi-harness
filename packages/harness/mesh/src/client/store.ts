/**
 * Reactive Client store managing per-session Mesh overview streams and actions.
 *
 * @module @deepseek-ai/dsh-harness-mesh/client/store
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SessionHierarchySnapshot } from '@deepseek-ai/dsh-client-ui-workspace/client'
import type {} from '@deepseek-ai/dsh-harness-mesh/remote'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { MeshSessionOverview, MeshSidebarTopology } from '../types.ts'

/** Reactive Client state mapping SessionId to its latest Mesh overview. */
export interface MeshClientState {
  readonly overviews: Readonly<Record<string, MeshSessionOverview>>
  readonly actionError: string | null
}

interface SessionSubscription {
  refs: number
  abort: AbortController
}

/** Manages live Typert overview streams and user controls for Mesh sessions. */
export class MeshClientStore {
  /** Reactive client snapshot store holding watched session overviews and action errors. */
  readonly store: SnapshotStore<MeshClientState>
  /** Reactive parent-child hierarchy snapshot consumed by `uiWorkspace.registerSessionHierarchy`. */
  readonly hierarchyStore: SnapshotStore<SessionHierarchySnapshot>
  private readonly subscriptions = new Map<SessionId, SessionSubscription>()
  private topologyAbort: AbortController | null = null
  private disposed = false

  constructor(private readonly ctx: ClientContext) {
    this.store = createSnapshotStore<MeshClientState>({
      overviews: {},
      actionError: null,
    })
    this.hierarchyStore = createSnapshotStore<SessionHierarchySnapshot>({
      enabled: false,
      parentByChild: {},
    })
  }

  /** Tear down all active streams when the Client plugin unmounts. */
  dispose(): void {
    this.disposed = true
    this.topologyAbort?.abort()
    this.topologyAbort = null
    for (const sub of this.subscriptions.values()) {
      sub.abort.abort()
    }
    this.subscriptions.clear()
  }

  /**
   * Stream live sidebar layout configuration and parent-child edges into `hierarchyStore`.
   * @returns Stop callback cancelling the stream and reconnect loop.
   */
  startTopologyWatch(): () => void {
    this.topologyAbort?.abort()
    const abort = new AbortController()
    this.topologyAbort = abort
    void this.runTopologyLoop(abort.signal)
    return () => {
      abort.abort()
      if (this.topologyAbort === abort) {
        this.topologyAbort = null
      }
    }
  }

  /** Clear any displayed action error message. */
  clearActionError(): void {
    this.setActionError(null)
  }

  /**
   * Record a client-initiated Mesh UI action failure in the dock banner.
   * @param message - Human-readable error message to surface in the dock.
   */
  reportActionError(message: string): void {
    this.setActionError(message)
  }

  /**
   * Reference-counted subscription starting `observeOverview` for a rendered Session.
   * @param sessionId - Target Session identity.
   * @returns Unsubscribe callback invoked on component unmount.
   */
  watchSession(sessionId: SessionId): () => void {
    const existing = this.subscriptions.get(sessionId)
    if (existing !== undefined) {
      existing.refs += 1
      return () => { this.releaseSession(sessionId) }
    }

    const abort = new AbortController()
    const sub: SessionSubscription = { refs: 1, abort }
    this.subscriptions.set(sessionId, sub)
    void this.runObservationLoop(sessionId, abort.signal)
    return () => { this.releaseSession(sessionId) }
  }

  /**
   * Stop and fence an active Dispatch from the coordinator dock.
   * @param dispatchId - Dispatch identifier to stop.
   */
  async stopDispatch(dispatchId: string): Promise<void> {
    this.clearActionError()
    const res = await this.ctx.remote.mesh.stopDispatch(dispatchId)
    if (!res.ok) {
      this.setActionError(res.error.message)
    }
  }

  /**
   * Detach a worker Session from its coordinator.
   * @param dispatchId - Dispatch identifier whose worker is detaching.
   */
  async detachDispatch(dispatchId: string): Promise<void> {
    this.clearActionError()
    const res = await this.ctx.remote.mesh.detachDispatch(dispatchId)
    if (!res.ok) {
      this.setActionError(res.error.message)
    }
  }

  private setActionError(message: string | null): void {
    const prev = this.store.getSnapshot()
    if (prev.actionError === message) return
    this.store.set({ ...prev, actionError: message })
  }

  private releaseSession(sessionId: SessionId): void {
    const sub = this.subscriptions.get(sessionId)
    if (sub === undefined) return
    sub.refs -= 1
    if (sub.refs <= 0) {
      sub.abort.abort()
      this.subscriptions.delete(sessionId)
    }
  }

  private isLoopStopped(signal: AbortSignal): boolean {
    return this.disposed || signal.aborted
  }

  private async consumeOverviewStream(sessionId: SessionId, signal: AbortSignal): Promise<void> {
    const stream = this.ctx.remote.mesh.observeOverview(sessionId, signal)
    for await (const overview of stream) {
      if (this.isLoopStopped(signal)) break
      const prev = this.store.getSnapshot()
      this.store.set({
        ...prev,
        overviews: {
          ...prev.overviews,
          [sessionId]: overview,
        },
      })
    }
  }

  private applyTopology(topology: MeshSidebarTopology): void {
    const parentByChild: Record<string, SessionId> = {}
    for (const edge of topology.edges) {
      parentByChild[edge.childSessionId] = edge.parentSessionId
    }
    this.hierarchyStore.set({
      enabled: topology.enabled,
      parentByChild,
    })
  }

  private async consumeTopologyStream(signal: AbortSignal): Promise<void> {
    const stream = this.ctx.remote.mesh.observeSidebarTopology(signal)
    for await (const topology of stream) {
      if (this.isLoopStopped(signal)) break
      this.applyTopology(topology)
    }
  }

  private async runRetryLoop(signal: AbortSignal, consume: () => Promise<void>): Promise<void> {
    while (!this.isLoopStopped(signal)) {
      try {
        await consume()
      } catch (_streamEnded: unknown) {
        // Reconnect briefly after transient stream errors while the subscription stays active.
      }

      if (this.isLoopStopped(signal)) break
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1500)
        signal.addEventListener('abort', () => {
          clearTimeout(timer)
          resolve()
        }, { once: true })
      })
    }
  }

  private async runObservationLoop(sessionId: SessionId, signal: AbortSignal): Promise<void> {
    await this.runRetryLoop(signal, () => this.consumeOverviewStream(sessionId, signal))
  }

  private async runTopologyLoop(signal: AbortSignal): Promise<void> {
    await this.runRetryLoop(signal, () => this.consumeTopologyStream(signal))
  }
}
