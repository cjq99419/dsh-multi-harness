/**
 * Independent AgentFactory implementation for a single external HarnessDriver.
 *
 * Manages SessionPreparation, SessionPersistence create/open/repair/close,
 * publication ordering, rollback, and teardown without delegating to AgentLoop.
 *
 * @module @deepseek-ai/dsh-harness-runtime/driver-agent-factory
 */

import { type Context, FiberState } from '@deepseek-ai/cordis'
import type {
  AgentFactory,
  AgentHandle,
  AgentOptions,
  AgentSetup,
  CreateAgentOptions,
  InboxState,
  ModelSelectionProjectionState,
  ResumeAgentOptions,
  SessionStartSource,
} from '@deepseek-ai/dsh-agent'
import type { HarnessDriver } from '@deepseek-ai/dsh-harness-interface'
import { interruptedTurnClosers, SessionLogOffset, SessionPreparation, type Session, type SessionId } from '@deepseek-ai/dsh-session'
import type { SessionHandle } from '@deepseek-ai/dsh-session-persistence'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import { DriverAgent } from './driver-agent.ts'
import type { HarnessSessionStore } from './store.ts'
import type { SessionLaunchContext } from './types.ts'

const INACTIVE_STATES: ReadonlySet<FiberState> = new Set([
  FiberState.UNLOADING,
  FiberState.DISPOSED,
  FiberState.FAILED,
])

function throwCollectedFailures(failures: readonly unknown[], message: string): void {
  if (failures.length === 1) throw failures[0]
  if (failures.length > 1) throw new AggregateError(failures, message)
}

async function raceAbort<T>(operation: PromiseLike<T> | T, signal: AbortSignal, id: SessionId): Promise<T> {
  const toAbortError = (): Error => signal.reason instanceof Error
    ? signal.reason
    : new Error(`agent "${id}" creation aborted`, { cause: signal.reason })
  if (signal.aborted) throw toAbortError()
  const aborted = Promise.withResolvers<never>()
  const listener = (): void => { aborted.reject(toAbortError()) }
  signal.addEventListener('abort', listener, { once: true })
  try {
    return await Promise.race([Promise.resolve(operation), aborted.promise])
  } finally {
    signal.removeEventListener('abort', listener)
  }
}

async function raceAbortCall<T>(
  operation: () => PromiseLike<T> | T,
  signal: AbortSignal,
  id: SessionId,
  releaseAbandoned?: (value: T) => void,
): Promise<T> {
  const isAborted = (): boolean => signal.aborted
  if (isAborted()) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new Error(`agent "${id}" creation aborted`, { cause: signal.reason })
  }
  const pending = Promise.resolve().then(operation)
  try {
    return await raceAbort(pending, signal, id)
  } catch (error: unknown) {
    if (isAborted() && releaseAbandoned !== undefined) {
      void pending.then(releaseAbandoned, () => undefined)
    }
    throw error
  }
}

interface StoredSession {
  readonly handle: SessionHandle
  storedCount: number
}

interface InitializeDriverAgentOptions {
  readonly session: Session
  readonly agentOptions: AgentOptions
  readonly source: SessionStartSource
  readonly stored?: StoredSession | undefined
  readonly initialDriverSessionId?: string | undefined
  readonly setup?: AgentSetup | undefined
  readonly signal?: AbortSignal | undefined
}

/** Independent {@link AgentFactory} for one external {@link HarnessDriver}. */
export class DriverAgentFactory implements AgentFactory {
  private accepting = true
  private readonly teardownAbort = new AbortController()
  private readonly liveAgents = new Set<() => Promise<void>>()
  private readonly liveDriverAgents = new Map<SessionId, DriverAgent>()
  private readonly pendingCreations = new Set<Promise<void>>()

  constructor(
    private readonly hostCtx: Context,
    readonly driver: HarnessDriver,
    private readonly store: HarnessSessionStore,
    private readonly modelProjection: ProjectionHandle<ModelSelectionProjectionState>,
    private readonly inboxProjection: ProjectionHandle<InboxState>,
    private readonly resolveLaunchContext?: (
      sessionId: SessionId,
      harness: string,
      cwd: string,
    ) => SessionLaunchContext | undefined,
  ) {}

  private isActive(): boolean {
    return this.accepting && !INACTIVE_STATES.has(this.hostCtx.fiber.state)
  }

  private trackAgent(dispose: () => Promise<void>): () => void {
    this.liveAgents.add(dispose)
    return () => { this.liveAgents.delete(dispose) }
  }

  private trackPending(job: Promise<unknown>): void {
    const tracked = job.then(() => undefined, () => undefined)
    this.pendingCreations.add(tracked)
    const forget = (): void => { this.pendingCreations.delete(tracked) }
    void tracked.then(forget, forget)
  }

  /** Stop and drain every live DriverAgent owned by this factory. */
  async dispose(): Promise<void> {
    this.accepting = false
    this.teardownAbort.abort(new Error(`harness factory "${this.driver.id}" is not active`))
    const settlements = await Promise.allSettled([
      ...[...this.liveAgents].map(dispose => dispose()),
      ...this.pendingCreations,
    ])
    const failures: unknown[] = []
    for (const result of settlements) {
      if (result.status === 'rejected') failures.push(result.reason)
    }
    throwCollectedFailures(failures, `harness factory "${this.driver.id}" disposal failed`)
  }

  /** Check whether this factory owns a persisted Session. */
  ownsSession(sessionId: SessionId): boolean {
    const binding = this.store.get(sessionId)
    return binding?.harness === this.driver.id
  }

  /**
   * Release the underlying external driver process of an idle live Session without disposing its DSH Agent.
   * @param sessionId - Session whose idle driver subprocess should be closed.
   */
  async closeDriverSession(sessionId: SessionId): Promise<void> {
    const agent = this.liveDriverAgents.get(sessionId)
    if (agent === undefined || agent.status !== 'idle') return
    await agent.releaseDriver()
  }

  async createAgent(ownerCtx: Context, options: CreateAgentOptions): Promise<AgentHandle> {
    // Strip DSH agentPreset from external harness sessions so native preset labels never claim them.
    const meta = options.meta === undefined
      ? undefined
      : {
        ...(options.meta.cwd === undefined ? {} : { cwd: options.meta.cwd }),
        ...(options.meta.parentSession === undefined ? {} : { parentSession: options.meta.parentSession }),
        ...(options.meta.isSeeded === undefined ? {} : { isSeeded: options.meta.isSeeded }),
        ...(options.meta.origin === undefined ? {} : { origin: options.meta.origin }),
        ...(options.meta.delegationDepth === undefined ? {} : { delegationDepth: options.meta.delegationDepth }),
      }

    const preparation = SessionPreparation.create(this.hostCtx.sessions.prepare(options.sessionId, {
      ...(options.seed === undefined ? {} : { seed: options.seed }),
      ...(meta === undefined ? {} : { meta }),
      ...(options.inheritedEventCount === undefined ? {} : { inheritedEventCount: options.inheritedEventCount }),
    }))

    const published = (async () => {
      using ownedPreparation = preparation
      const stored = options.signal === undefined
        ? await this.createStoredSession(ownedPreparation.session, undefined, options.parentSource)
        : await raceAbortCall(
          () => this.createStoredSession(ownedPreparation.session, options.signal, options.parentSource),
          options.signal,
          options.sessionId,
          (abandoned) => { void abandoned?.handle.close().catch(() => {}) },
        )
      await this.store.set(options.sessionId, {
        harness: this.driver.id,
        ...(ownedPreparation.session.header.cwd === undefined ? {} : { cwd: ownedPreparation.session.header.cwd }),
      })
      try {
        return await this.initializeAgent(ownerCtx, {
          session: ownedPreparation.session,
          stored,
          agentOptions: options.agentOptions ?? {},
          setup: options.setup,
          signal: options.signal,
          source: 'startup',
        })
      } catch (error: unknown) {
        await this.store.delete(options.sessionId).catch(() => {})
        throw error
      }
    })()

    this.trackPending(published)
    return published
  }

  async resume(ownerCtx: Context, options: ResumeAgentOptions): Promise<AgentHandle> {
    const persistence = this.hostCtx.get('sessionPersistence')
    if (persistence === undefined) {
      throw new Error('cannot resume: session persistence is not configured (load a dsh-session-persistence backend)')
    }
    const id = options.resumeSessionId
    const published = (async () => {
      const ownerAbort = new AbortController()
      const unfollowOwner = ownerCtx.effect(() => () => {
        ownerAbort.abort(new Error(`agent "${id}" setup aborted: owner disposed during setup`))
      }, `driverFactory.resume-load(${id})`)
      const fused = AbortSignal.any([
        ...(options.signal === undefined ? [] : [options.signal]),
        ownerAbort.signal,
        this.teardownAbort.signal,
      ])
      let handle: SessionHandle | undefined
      let stored: StoredSession | undefined
      let preparation: SessionPreparation | undefined
      try {
        try {
          handle = await raceAbortCall(
            () => persistence.open(id, 'write', { signal: fused }),
            fused,
            id,
            (abandoned) => { void abandoned.close() },
          )
          const coldRead = await handle.read(0, undefined, { signal: fused })
          fused.throwIfAborted()
          const persisted = coldRead.events
          const closers = interruptedTurnClosers(persisted)
          if (closers.length > 0) await handle.append(closers)
          preparation = SessionPreparation.create(this.hostCtx.sessions.prepare(id, {
            seed: [...persisted, ...closers],
            meta: structuredClone(handle.header),
            inheritedEventCount: handle.inheritedEventCount,
            eventState: coldRead.eventState,
          }))
          stored = { handle, storedCount: persisted.length + closers.length }
          await this.appendUnstoredSuffix(stored, preparation.session)
        } finally {
          await unfollowOwner()
        }
        ownerCtx.fiber.assertActive()
        if (!this.isActive()) throw new Error(`harness factory "${this.driver.id}" is not active`)
        const owned = stored
        handle = undefined
        const binding = this.store.get(id)
        // External harness sessions own their own runtime and do not mount DSH presets
        // supplied by upstream session-controller's default resume setup.
        return await this.initializeAgent(ownerCtx, {
          session: preparation.session,
          stored: owned,
          agentOptions: options.agentOptions ?? {},
          initialDriverSessionId: binding?.driverSessionId,
          signal: options.signal,
          source: 'resume',
        })
      } finally {
        preparation?.[Symbol.dispose]()
        await handle?.close().catch(() => {})
      }
    })()

    this.trackPending(published)
    return published
  }

  private async createStoredSession(
    session: Session,
    signal?: AbortSignal,
    parentSource?: CreateAgentOptions['parentSource'],
  ): Promise<StoredSession | undefined> {
    const persistence = this.hostCtx.get('sessionPersistence')
    if (persistence === undefined) return undefined
    // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read for persistence creation.
    const stored = parentSource === undefined ? undefined : { ...parentSource, events: session.snapshotEvents() }
    const handle = await persistence.create(session.header, {
      inheritedEventCount: session.inheritedEventCount,
      ...(stored === undefined ? {} : { parentSource: stored }),
      ...(signal === undefined ? {} : { signal }),
    })
    return { handle, storedCount: stored?.events.length ?? 0 }
  }

  private async appendUnstoredSuffix(stored: StoredSession | undefined, session: Session): Promise<void> {
    if (stored === undefined) return
    // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read for persistence sync.
    const suffix = session.snapshotEvents(SessionLogOffset(stored.storedCount))
    if (suffix.length > 0) await stored.handle.append(suffix)
    stored.storedCount += suffix.length
  }

  private async initializeAgent(
    ownerCtx: Context,
    options: InitializeDriverAgentOptions,
  ): Promise<AgentHandle> {
    const { session, agentOptions, source, stored, initialDriverSessionId, setup, signal: callerSignal } = options
    const id = session.id
    const hostCtx = this.hostCtx

    const abort = new AbortController()
    const onCallerAbort = (): void => {
      abort.abort(callerSignal?.reason instanceof Error
        ? callerSignal.reason
        : new Error(`agent "${id}" creation aborted`, { cause: callerSignal?.reason }))
    }
    const onFactoryTeardown = (): void => { abort.abort(this.teardownAbort.signal.reason) }
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true })
    this.teardownAbort.signal.addEventListener('abort', onFactoryTeardown, { once: true })

    let machine: DriverAgent | undefined
    let detachSession: (() => void) | undefined
    let detachAgent: (() => void) | undefined
    let disposing: Promise<void> | undefined
    let publication: ReturnType<typeof Promise.withResolvers<void>> | undefined
    let ready = false
    const machineReady = Promise.withResolvers<void>()

    const teardown = (): Promise<void> => (disposing ??= (async () => {
      abort.abort(new Error(this.isActive()
        ? `agent "${id}" lifecycle disposed`
        : `harness factory "${this.driver.id}" is not active`))
      callerSignal?.removeEventListener('abort', onCallerAbort)
      this.teardownAbort.signal.removeEventListener('abort', onFactoryTeardown)
      const failures: unknown[] = []
      try {
        if (publication !== undefined) await publication.promise
        if (machine === undefined) await machineReady.promise
        if (machine !== undefined) {
          try {
            machine.cancel({ kind: 'disposed' }, { keepInbox: !ready })
          } catch (error: unknown) {
            failures.push(error)
          }
          await machine.whenIdle()
          try {
            await machine.closeDriver()
          } catch (error: unknown) {
            failures.push(error)
          }
        }
      } catch (error: unknown) {
        failures.push(error)
      }
      try {
        await machine?.scope.dispose()
      } catch (error: unknown) {
        failures.push(error)
      }
      try {
        await stored?.handle.close()
      } catch (error: unknown) {
        failures.push(error)
      }
      try {
        if (this.liveDriverAgents.get(id) === machine) {
          this.liveDriverAgents.delete(id)
        }
        detachAgent?.()
        detachSession?.()
      } finally {
        untrack()
      }
      throwCollectedFailures(failures, `agent "${id}" disposal failed`)
    })())

    let unfollowScope: (() => Promise<void> | void) | undefined
    let unfollowOwner: () => Promise<void> | void
    const dispose = async (): Promise<void> => {
      try {
        await teardown()
      } finally {
        await Promise.all([unfollowOwner(), unfollowScope?.()])
      }
    }
    const untrack = this.trackAgent(dispose)

    try {
      ownerCtx.fiber.assertActive()
      if (!this.isActive()) throw new Error(`harness factory "${this.driver.id}" is not active`)
      if (callerSignal?.aborted) {
        throw callerSignal.reason instanceof Error
          ? callerSignal.reason
          : new Error(`agent "${id}" creation aborted`, { cause: callerSignal.reason })
      }
      const lastTurn = hostCtx.agents.turnBoundaryOf(session).lastTurn
      const projections = {
        modelSelection: this.modelProjection.readerFor(session),
        inbox: this.inboxProjection.readerFor(session),
      }
      unfollowOwner = ownerCtx.effect(function* (this: DriverAgentFactory) {
        const created = machine = new DriverAgent(
          hostCtx,
          this.driver,
          this.store,
          id,
          agentOptions,
          session,
          projections,
          lastTurn,
          initialDriverSessionId,
          abort.signal,
          this.resolveLaunchContext === undefined
            ? undefined
            : cwd => this.resolveLaunchContext?.(id, this.driver.id, cwd),
        )
        this.liveDriverAgents.set(id, created)
        machineReady.resolve()
        if (!INACTIVE_STATES.has(hostCtx.fiber.state)) {
          unfollowScope = hostCtx.effect(function* () {
            yield created.scope.rawDispose
            yield () => teardown()
          }, `driverFactory.scope(${id})`)
        }
        yield async () => {
          abort.abort(new Error(`agent "${id}" setup aborted: owner disposed during setup`))
          try {
            await teardown()
          } finally {
            await unfollowScope?.()
          }
        }
      }.bind(this), `driverFactory.lifecycle(${id})`)
    } catch (error: unknown) {
      machineReady.resolve()
      untrack()
      callerSignal?.removeEventListener('abort', onCallerAbort)
      this.teardownAbort.signal.removeEventListener('abort', onFactoryTeardown)
      await stored?.handle.close().catch(() => {})
      throw error
    }

    const assertLive = (): void => {
      if (!abort.signal.aborted) return
      throw abort.signal.reason instanceof Error ? abort.signal.reason : new Error(String(abort.signal.reason))
    }

    try {
      if (machine === undefined) throw new Error(`agent "${id}" lifecycle did not construct its driver`)
      const agent = machine
      assertLive()

      return await agent.runMaintenance(async () => {
        publication = Promise.withResolvers<void>()
        try {
          assertLive()
          await this.appendUnstoredSuffix(stored, session)
          assertLive()
          detachSession = hostCtx.sessions.enter(session)
          hostCtx.sessions.announce(session)
          assertLive()
          const setupCommit = await raceAbort(setup?.(agent.ctx, agent), abort.signal, id)
          assertLive()
          setupCommit?.commit()
          assertLive()
          detachAgent = hostCtx.agents.enter(agent)
          await hostCtx.agents.announce(agent, source, abort.signal)
          assertLive()
          ready = true
          callerSignal?.removeEventListener('abort', onCallerAbort)
          return { agent, dispose }
        } catch (error: unknown) {
          agent.cancel({ kind: 'disposed' }, { keepInbox: true })
          throw error
        } finally {
          publication.resolve()
          publication = undefined
        }
      })
    } catch (error: unknown) {
      await dispose().catch(() => {})
      throw error
    }
  }
}
