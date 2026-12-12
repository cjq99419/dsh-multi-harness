/**
 * Client-side state store for the multi-harness plugin.
 *
 * Tracks available harnesses, staged preference, per-session harness ownership,
 * per-harness model catalogs, and automatic promotion of freshly opened blank
 * sessions when an external harness is staged.
 *
 * @module @deepseek-ai/dsh-harness-runtime/client/store
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-api-workspace-controller/client'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import type {} from '@deepseek-ai/dsh-harness-runtime/remote'
import type {
  HarnessDescriptor,
  HarnessModelCatalogResult,
  HarnessSessionInfo,
} from '../types.ts'

export const STAGED_HARNESS_STORAGE_KEY = 'dsh.harness'

/** One external harness model catalog load state. */
export interface HarnessCatalogEntry {
  readonly status: 'idle' | 'loading' | 'ready' | 'error'
  readonly data?: HarnessModelCatalogResult
  readonly error?: string
}

/** Reactive client store snapshot for multi-harness controls. */
export interface HarnessClientState {
  harnesses: readonly HarnessDescriptor[]
  stagedHarness: string
  sessionHarness: Readonly<Record<string, HarnessSessionInfo>>
  sessionHarnessMap: Readonly<Record<string, string>>
  sessionHarnessMapLoaded: boolean
  catalogs: Readonly<Record<string, HarnessCatalogEntry>>
  switching: boolean
  error: string | null
}

function readStoredHarness(): string {
  try {
    const raw = globalThis.localStorage.getItem(STAGED_HARNESS_STORAGE_KEY)
    return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : 'standard'
  } catch {
    return 'standard'
  }
}

function writeStoredHarness(harness: string): void {
  try {
    globalThis.localStorage.setItem(STAGED_HARNESS_STORAGE_KEY, harness)
  } catch {
    // Private browsing or unavailable localStorage falls back to in-memory state.
  }
}

/** Coordinates harness metadata, model catalogs, and blank-session switching on the Client. */
export class HarnessClientStore {
  readonly store: SnapshotStore<HarnessClientState>
  private readonly sessionInflight = new Map<string, Promise<HarnessSessionInfo | undefined>>()
  private readonly catalogInflight = new Map<string, Promise<HarnessModelCatalogResult | undefined>>()
  private readonly promotedBlanks = new Set<string>()
  private harnessesInflight: Promise<void> | undefined
  private sessionMapInflight: Promise<void> | undefined
  private disposed = false

  constructor(private readonly ctx: ClientContext) {
    this.store = createSnapshotStore<HarnessClientState>({
      harnesses: [{ id: 'standard', name: 'DSH (Standard)', supportsPresets: true }],
      stagedHarness: readStoredHarness(),
      sessionHarness: {},
      sessionHarnessMap: {},
      sessionHarnessMapLoaded: false,
      catalogs: {},
      switching: false,
      error: null,
    })
  }

  /** Stop further background updates on plugin disposal. */
  dispose(): void {
    this.disposed = true
  }

  private isDisposed(): boolean {
    return this.disposed
  }

  /** Fetch the Host's registered harness list. */
  async loadHarnesses(): Promise<void> {
    if (this.disposed) return
    if (this.harnessesInflight !== undefined) return this.harnessesInflight
    const op = (async () => {
      const res = await this.ctx.remote.harness.listHarnesses()
      if (this.disposed || !res.ok) return
      const harnesses = res.value
      const currentStaged = this.store.getSnapshot().stagedHarness
      const validStaged = harnesses.some(h => h.id === currentStaged) ? currentStaged : (harnesses[0]?.id ?? 'standard')
      if (validStaged !== currentStaged) writeStoredHarness(validStaged)
      this.store.update((draft) => {
        draft.harnesses = [...harnesses]
        draft.stagedHarness = validStaged
      })
    })().finally(() => {
      this.harnessesInflight = undefined
    })
    this.harnessesInflight = op
    return op
  }

  /**
   * Batch-load all persisted external SessionId-to-harness mappings for sidebar icons.
   * @returns Promise settling once the map is populated or if the RPC fails.
   */
  async loadAllSessionHarnesses(): Promise<void> {
    if (this.disposed) return
    if (this.sessionMapInflight !== undefined) return this.sessionMapInflight
    const op = (async () => {
      const res = await this.ctx.remote.harness.listSessionHarnesses()
      if (this.disposed) return
      if (!res.ok) {
        this.store.update((draft) => {
          draft.sessionHarnessMapLoaded = true
        })
        return
      }
      this.store.update((draft) => {
        draft.sessionHarnessMap = { ...res.value, ...draft.sessionHarnessMap }
        draft.sessionHarnessMapLoaded = true
      })
    })().finally(() => {
      this.sessionMapInflight = undefined
    })
    this.sessionMapInflight = op
    return op
  }

  /**
   * Watch `ctx.sessions.list` additions after initial hydration so newly
   * created or dispatched sessions resolve their harness icon right away.
   * @returns Disposer stopping the session-list subscription.
   */
  watchNewSessions(): () => void {
    const initial = this.ctx.sessions.list.getSnapshot()
    let seeded = initial.phase === 'ready'
    const known = new Set<SessionId>(initial.ids)
    return this.ctx.sessions.list.subscribe(() => {
      if (this.disposed) return
      const snap = this.ctx.sessions.list.getSnapshot()
      if (!seeded) {
        if (snap.phase === 'ready') {
          for (const id of snap.ids) known.add(id)
          seeded = true
        }
        return
      }
      for (const id of snap.ids) {
        if (known.has(id)) continue
        known.add(id)
        const state = this.store.getSnapshot()
        if (state.sessionHarness[id] === undefined && state.sessionHarnessMap[id] === undefined) {
          void this.ensureSessionHarness(id)
        }
      }
    })
  }

  /** Resolve and cache which harness owns `sessionId`. */
  async ensureSessionHarness(sessionId: SessionId): Promise<HarnessSessionInfo | undefined> {
    if (this.disposed) return undefined
    const cached = this.store.getSnapshot().sessionHarness[sessionId]
    if (cached !== undefined) return cached
    const inflight = this.sessionInflight.get(sessionId)
    if (inflight !== undefined) return inflight
    const op = (async (): Promise<HarnessSessionInfo | undefined> => {
      const res = await this.ctx.remote.harness.sessionHarness(sessionId)
      if (this.disposed || !res.ok) return undefined
      const info = res.value
      this.store.update((draft) => {
        draft.sessionHarness = { ...draft.sessionHarness, [sessionId]: info }
        draft.sessionHarnessMap = { ...draft.sessionHarnessMap, [sessionId]: info.harness }
      })
      return info
    })().finally(() => {
      this.sessionInflight.delete(sessionId)
    })
    this.sessionInflight.set(sessionId, op)
    return op
  }

  /** Load or refresh the model catalog for one external harness. */
  async loadModels(harness: string, force = false): Promise<HarnessModelCatalogResult | undefined> {
    if (this.disposed || harness === 'standard') return undefined
    const existing = this.store.getSnapshot().catalogs[harness]
    if (!force && existing?.status === 'ready' && existing.data !== undefined && existing.data.models.length > 0) {
      return existing.data
    }
    const inflight = this.catalogInflight.get(harness)
    if (inflight !== undefined) return inflight
    this.store.update((draft) => {
      draft.catalogs = { ...draft.catalogs, [harness]: { status: 'loading' } }
    })
    const op = (async (): Promise<HarnessModelCatalogResult | undefined> => {
      const res = await this.ctx.remote.harness.listModels(harness)
      if (this.disposed) return undefined
      if (!res.ok) {
        this.store.update((draft) => {
          draft.catalogs = { ...draft.catalogs, [harness]: { status: 'error', error: res.error.message } }
        })
        return undefined
      }
      const data = res.value
      this.store.update((draft) => {
        draft.catalogs = {
          ...draft.catalogs,
          [harness]: data.error !== undefined && data.models.length === 0
            ? { status: 'error', data, error: data.error }
            : { status: 'ready', data },
        }
      })
      return data
    })().finally(() => {
      this.catalogInflight.delete(harness)
    })
    this.catalogInflight.set(harness, op)
    return op
  }

  /** Select a model for an external-harness Session. */
  async selectModel(sessionId: SessionId, model: string, reasoningEffort?: string): Promise<boolean> {
    const res = await this.ctx.remote.harness.selectModel({
      sessionId,
      model,
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    })
    if (!res.ok) {
      this.store.update((draft) => {
        draft.error = res.error.message
      })
      return false
    }
    this.store.update((draft) => {
      draft.error = null
    })
    return true
  }

  /**
   * Stage a harness choice and, when currently viewing a blank Session, switch
   * that blank Session cleanly to the chosen harness.
   */
  async selectHarness(
    harness: string,
    currentSessionId: SessionId | undefined,
    workspaceId: WorkspaceId | undefined,
  ): Promise<void> {
    writeStoredHarness(harness)
    this.store.update((draft) => {
      draft.stagedHarness = harness
      draft.error = null
    })
    if (harness !== 'standard') {
      void this.loadModels(harness)
    }
    if (currentSessionId === undefined) return

    const snapshot = this.store.getSnapshot()
    const knownHarness = snapshot.sessionHarness[currentSessionId]?.harness
      ?? snapshot.sessionHarnessMap[currentSessionId]
      ?? (snapshot.sessionHarnessMapLoaded ? 'standard' : undefined)
    const currentHarness = knownHarness
      ?? (await this.ensureSessionHarness(currentSessionId))?.harness
    if (currentHarness === harness) return

    this.store.update((draft) => {
      draft.switching = true
      draft.error = null
    })
    try {
      if (harness === 'standard') {
        if (currentHarness !== undefined && currentHarness !== 'standard') {
          await this.ctx.remote.harness.detachBlankSession(currentSessionId, workspaceId)
        }
        this.ctx.uiWorkspace.startSession(workspaceId, { clearPreviousDraft: false })
        return
      }
      const res = await this.ctx.remote.harness.switchBlankSession({
        harness,
        ...(workspaceId === undefined ? {} : { workspaceId }),
        replaceSessionId: currentSessionId,
      })
      if (!res.ok) {
        this.store.update((draft) => {
          draft.error = res.error.message
        })
        return
      }
      const createdId = res.value.sessionId
      const descriptor = this.store.getSnapshot().harnesses.find(h => h.id === harness)
      this.store.update((draft) => {
        draft.sessionHarness = {
          ...draft.sessionHarness,
          [createdId]: {
            sessionId: createdId,
            harness,
            name: descriptor?.name ?? harness,
            supportsPresets: false,
          },
        }
        draft.sessionHarnessMap = { ...draft.sessionHarnessMap, [createdId]: harness }
      })
      this.ctx.uiWorkspace.openSession(createdId)
    } finally {
      if (!this.disposed) {
        this.store.update((draft) => {
          draft.switching = false
        })
      }
    }
  }

  /**
   * Automatically promote a newly created blank Standard Session when the user
   * has staged an external harness (for example before adding a workspace or
   * clicking "+ New Session" in the sidebar).
   */
  async maybePromoteBlankSession(
    sessionId: SessionId,
    workspaceId: WorkspaceId | undefined,
    isBlank: boolean,
  ): Promise<void> {
    if (this.disposed || !isBlank) return
    const { stagedHarness, switching } = this.store.getSnapshot()
    if (stagedHarness === 'standard' || switching) return
    if (this.promotedBlanks.has(sessionId)) return

    const info = await this.ensureSessionHarness(sessionId)
    if (this.isDisposed() || info === undefined || info.harness !== 'standard') return
    if (this.store.getSnapshot().stagedHarness !== stagedHarness) return

    this.promotedBlanks.add(sessionId)
    await this.selectHarness(stagedHarness, sessionId, workspaceId)
  }
}
