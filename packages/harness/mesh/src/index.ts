/**
 * DSH Mesh Host plugin (`@deepseek-ai/dsh-harness-mesh`).
 *
 * Provides Orca-style cross-harness multi-agent delegation, reactive wakeup,
 * bidirectional `ask`/`reply`/`send`/`done`, Git worktree isolation, bounded
 * V4 transcript reading, watchdog escalation, and the `mesh` Typert Remote.
 *
 * Requires DSH Mesh (`ctx.agents.registerFactory` + `ctx.harnessRuntime`)
 * and modifies zero upstream DSH core packages.
 *
 * @module @deepseek-ai/dsh-harness-mesh
 */

import { Context, Service } from '@deepseek-ai/cordis'
import { DEFAULT_AGENT_FACTORY, type Agent, type AgentHandle } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type {} from '@deepseek-ai/dsh-harness-runtime'
import { createUserMessage, errorChain } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-storage-domain'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-user-approval'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import type {} from '@deepseek-ai/dsh-workspace'
import { randomUUID } from 'node:crypto'
import { mkdir, realpath } from 'node:fs/promises'
import {
  buildMeshCapabilityCard,
  buildMeshGuide,
  formatDispatchPreamble,
  formatMailEnvelope,
} from './guide.ts'
import {
  meshTranscriptProjectionDefinition,
  readWorkerTranscript,
  type MeshTranscriptState,
} from './reader.ts'
import { MeshIpcServer } from './socket-server.ts'
import { registerStandardMeshTools } from './standard-tools.ts'
import { ACTIVE_DISPATCH_STATUSES, MeshStore } from './store.ts'
import type {
  MeshAskResult,
  MeshConfig,
  MeshConfigUpdate,
  MeshDispatch,
  MeshDispatchDetails,
  MeshDispatchReceipt,
  MeshDoneResult,
  MeshEngineInfo,
  MeshHandoffResult,
  MeshIpcCommand,
  MeshMessage,
  MeshPermissionLevel,
  MeshRun,
  MeshSendResult,
  MeshSessionOverview,
  MeshSidebarEdge,
  MeshSidebarTopology,
  MeshTask,
  MeshWakeupPolicy,
  MeshWorktreeInfo,
} from './types.ts'
import { createChildWorktree } from './worktree.ts'

export {
  buildMeshCapabilityCard,
  buildMeshGuide,
  formatDispatchPreamble,
  formatMailEnvelope,
} from './guide.ts'
export {
  meshTranscriptProjectionDefinition,
  readWorkerTranscript,
  toTranscriptEntry,
} from './reader.ts'
export { MeshIpcServer } from './socket-server.ts'
export { ACTIVE_DISPATCH_STATUSES, DEFAULT_MESH_CONFIG, MeshStore } from './store.ts'
export { createChildWorktree, sanitizeWorktreeSlug } from './worktree.ts'
export type * from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** DSH Mesh cross-harness orchestration service and `mesh` Remote. */
    harnessMesh: MeshService
  }
}

const CIRCUIT_BREAKER_LIMIT = 3

const PERMISSION_RANK: Readonly<Record<MeshPermissionLevel, number>> = {
  'read-only': 0,
  'workspace-write': 1,
  'danger-full-access': 2,
}

function normalizePermissionLevel(preset: string | undefined): MeshPermissionLevel | undefined {
  switch (preset) {
    case 'read-only':
    case 'plan':
      return 'read-only'
    case 'workspace-write':
    case 'acceptEdits':
    case 'accept-edits':
    case 'default':
    case 'auto':
      return 'workspace-write'
    case 'danger-full-access':
    case 'bypassPermissions':
    case 'yolo':
      return 'danger-full-access'
    default:
      return undefined
  }
}

function parseJsonUnknown(raw: string): unknown {
  const parsed: unknown = JSON.parse(raw)
  return parsed
}

function summarizeTitle(text: string, fallback = 'Mesh task'): string {
  const line = text
    .split('\n')
    .map(s => s.replace(/^#+\s*/u, '').trim())
    .find(s => s !== '')
  if (line === undefined) return fallback
  return line.length > 64 ? `${line.slice(0, 63)}…` : line
}

type MutatingMeshCommand = Extract<
  MeshIpcCommand,
  {
    readonly action:
      | 'run-create'
      | 'task-create'
      | 'task-update'
      | 'dispatch'
      | 'done'
      | 'ask'
      | 'reply'
      | 'send'
      | 'handoff'
      | 'stop'
  }
>

function isMutatingCommand(command: MeshIpcCommand): command is MutatingMeshCommand {
  switch (command.action) {
    case 'run-create':
    case 'task-create':
    case 'task-update':
    case 'dispatch':
    case 'done':
    case 'ask':
    case 'reply':
    case 'send':
    case 'handoff':
    case 'stop':
      return true
    case 'guide':
    case 'engines':
    case 'run-list':
    case 'run-show':
    case 'task-list':
    case 'list':
    case 'show':
    case 'read':
    case 'inbox':
      return false
    default:
      return assertNever(command)
  }
}

interface StreamSubscriber<T> {
  readonly queue: T[]
  readonly waiters: Array<() => void>
  closed: boolean
}

interface OverviewSubscriber extends StreamSubscriber<MeshSessionOverview> {
  readonly sessionId: SessionId
}

async function* drainSubscriberStream<T, S extends StreamSubscriber<T>>(
  subscribers: Set<S>,
  sub: S,
  initial: T,
  signal: AbortSignal,
): AsyncIterable<T> {
  sub.queue.push(initial)
  subscribers.add(sub)
  const onAbort = (): void => {
    sub.closed = true
    for (const notify of sub.waiters.splice(0)) notify()
  }
  if (signal.aborted) {
    onAbort()
  } else {
    signal.addEventListener('abort', onAbort, { once: true })
  }

  try {
    while (!sub.closed || sub.queue.length > 0) {
      const next = sub.queue.shift()
      if (next !== undefined) {
        yield next
        continue
      }
      await new Promise<void>((resolve) => {
        sub.waiters.push(resolve)
      })
    }
  } finally {
    signal.removeEventListener('abort', onAbort)
    subscribers.delete(sub)
  }
}

function pushStreamValue<T>(sub: StreamSubscriber<T>, value: T): void {
  if (sub.closed) return
  sub.queue.push(value)
  for (const notify of sub.waiters.splice(0)) notify()
}

function closeSubscriberSet<T>(subscribers: Set<StreamSubscriber<T>>): void {
  for (const sub of subscribers) {
    sub.closed = true
    for (const notify of sub.waiters.splice(0)) notify()
  }
  subscribers.clear()
}

function topologySignature(topology: MeshSidebarTopology): string {
  const edgeKeys = topology.edges
    .map(edge => `${edge.childSessionId}>${edge.parentSessionId}`)
    .sort()
    .join('\0')
  return `${String(topology.enabled)}|${topology.sidebarLayout}|${edgeKeys}`
}

/** Host options for testing custom runtime/worktree directories. */
export interface MeshServiceOptions {
  /** Override runtime directory for local socket and `dshm` wrapper bin. */
  readonly runtimeDir?: string
  /** Override Git worktree pool root directory. */
  readonly worktreePoolDir?: string
}

/** Host Cordis service coordinating cross-harness delegation, wakeups, Watchdog, and `mesh` Remotes. */
export class MeshService extends TypertRemoteService {
  static inject = ['agents', 'sessions', 'sessionProjections', 'harnessRuntime', 'typert']

  private readonly store = new MeshStore()
  private readonly ownedHandles = new Map<SessionId, AgentHandle>()
  private readonly idleTimers = new Map<SessionId, ReturnType<typeof setTimeout>>()
  private readonly pendingArchiveCleanups = new Set<Promise<void>>()
  private readonly overviewSubscribers = new Set<OverviewSubscriber>()
  private readonly topologySubscribers = new Set<StreamSubscriber<MeshSidebarTopology>>()
  private lastTopologySignature: string | undefined
  private ipcServer!: MeshIpcServer
  private transcriptProjection!: ProjectionHandle<MeshTranscriptState>
  private readonly options: MeshServiceOptions

  constructor(ctx: Context, options: MeshServiceOptions = {}) {
    super(ctx, 'harnessMesh', { namespace: 'mesh' })
    this.options = options
  }

  /**
   * Whether Mesh orchestration is enabled in persisted settings.
   * @returns True when Mesh injection and commands are enabled.
   */
  isEnabled(): boolean {
    return this.store.getConfig().enabled
  }

  /** Return the local directory containing the generated `dshm` shim executable. */
  get cliBinDir(): string {
    return this.ipcServer.binDir
  }

  /** Return the bound local IPC socket path (or Windows named pipe). */
  get ipcSocketPath(): string {
    return this.ipcServer.socketPath
  }

  /**
   * Issue or return the per-session bearer token for IPC authentication.
   * @param sessionId - Target Session identity.
   * @returns Stable bearer token for this Host lifetime.
   */
  tokenForSession(sessionId: SessionId): string {
    return this.ipcServer.tokenForSession(sessionId)
  }

  /**
   * Format the compact ~70-token capability card for prompt injection.
   * @returns Prompt card listing `dshm` commands and live engine status.
   */
  capabilityCard(): string {
    return buildMeshCapabilityCard(this.listEngineDescriptorsSync())
  }

  protected async [Service.init](): Promise<void> {
    // Explicit DSH Mesh kernel seam guard: vanilla DSH lacks multi-factory AgentRegistry.
    if (typeof this.ctx.agents.registerFactory !== 'function') {
      throw new Error(
        'dsh-harness-mesh requires DSH Mesh kernel (ctx.agents.registerFactory is missing)',
      )
    }

    await this.store.open(this.ctx)
    await this.store.reconcileAfterRestart()

    this.transcriptProjection = await this.ctx.sessionProjections.register(meshTranscriptProjectionDefinition)

    this.ipcServer = new MeshIpcServer(
      (callerSessionId, command) => this.executeCommand(callerSessionId, command),
      this.options.runtimeDir === undefined ? {} : { runtimeDir: this.options.runtimeDir },
    )
    await this.ipcServer.start()

    const unregisterEnvProvider = this.ctx.harnessRuntime.registerSessionContextProvider(({ sessionId }) => {
      if (!this.isEnabled()) return undefined
      const activeDispatch = this.store.findLatestDispatchForWorker(sessionId, true)
      return {
        env: {
          PATH: this.ipcServer.binDir,
          DSH_MESH_SOCKET: this.ipcServer.socketPath,
          DSH_MESH_TOKEN: this.ipcServer.tokenForSession(sessionId),
          DSH_SESSION_ID: sessionId,
          ...(activeDispatch === undefined ? {} : { DSH_MESH_DISPATCH_ID: activeDispatch.id }),
        },
        mcpServers: {
          dshm: this.ipcServer.mcpServerLaunch(sessionId),
        },
        instructionsAppend: this.capabilityCard(),
      }
    })

    const disposeStandardTools = registerStandardMeshTools(this.ctx, this)
    const stopWatchdog = this.installWatchdog()

    this.ctx.effect(() => async () => {
      stopWatchdog()
      disposeStandardTools()
      unregisterEnvProvider()

      for (const timer of this.idleTimers.values()) {
        clearTimeout(timer)
      }
      this.idleTimers.clear()

      closeSubscriberSet(this.overviewSubscribers)
      closeSubscriberSet(this.topologySubscribers)

      const handles = [...this.ownedHandles.values()]
      this.ownedHandles.clear()
      await Promise.allSettled([...this.pendingArchiveCleanups])
      await Promise.allSettled(handles.map(h => h.dispose()))

      await this.ipcServer.close()
      await this.store.close()
    }, 'harnessMesh: dispose IPC, watchdog, handles, and store')
  }

  /**
   * Execute one Mesh command from either the `dshm` CLI socket or native Standard tools.
   * @param callerSessionId - Authenticated calling Session identity.
   * @param command - Parsed Mesh command payload.
   * @returns Command-specific structured result.
   */
  async executeCommand(callerSessionId: SessionId, command: MeshIpcCommand): Promise<unknown> {
    if (!this.isEnabled() && command.action !== 'guide' && command.action !== 'engines') {
      throw new RemoteError('mesh/disabled', 'DSH Mesh is disabled in Settings', {
        reason: 'Enable DSH Mesh in Settings to run orchestration commands.',
      })
    }

    if (isMutatingCommand(command)) {
      const requestId = command.requestId
      if (requestId !== undefined && requestId !== '') {
        const cached = this.store.getReceipt(callerSessionId, command.action, requestId)
        if (cached !== undefined) {
          return parseJsonUnknown(cached.resultJson)
        }
      }
      const result = await this.store.withLock(async () => {
        if (requestId !== undefined && requestId !== '') {
          const doubleChecked = this.store.getReceipt(callerSessionId, command.action, requestId)
          if (doubleChecked !== undefined) {
            return parseJsonUnknown(doubleChecked.resultJson)
          }
        }
        const computed = await this.dispatchCommandLocked(callerSessionId, command)
        if (requestId !== undefined && requestId !== '') {
          await this.store.putReceipt(callerSessionId, command.action, requestId, JSON.stringify(computed))
        }
        return computed
      })
      return result
    }

    return this.dispatchReadCommand(callerSessionId, command)
  }

  // ---- Typert @Remote surface (Web / Desktop UI) ----

  /**
   * Read the current Mesh overview snapshot for one Session (as coordinator and/or worker).
   * @param sessionId - Target Session identity.
   * @returns Current Mesh session overview.
   */
  @Remote
  getOverview(sessionId: SessionId): Promise<MeshSessionOverview> {
    return Promise.resolve(this.buildOverview(sessionId))
  }

  /**
   * Stream live Mesh overview updates for one Session whenever relevant state changes.
   * @param sessionId - Target Session identity.
   * @param signal - Stream cancellation signal.
   * @returns Async stream starting with the initial snapshot followed by incremental updates.
   */
  @Remote({ mode: 'stream' })
  async *observeOverview(sessionId: SessionId, signal: AbortSignal): AsyncIterable<MeshSessionOverview> {
    const sub: OverviewSubscriber = {
      sessionId,
      queue: [],
      waiters: [],
      closed: false,
    }
    yield* drainSubscriberStream(
      this.overviewSubscribers,
      sub,
      this.buildOverview(sessionId),
      signal,
    )
  }

  /**
   * Stop and fence an active worker Dispatch from the UI.
   * @param dispatchId - Dispatch identity to stop.
   * @param reason - Optional diagnostic stop reason.
   * @returns Updated Dispatch record.
   */
  @Remote
  async stopDispatch(dispatchId: string, reason?: string): Promise<MeshDispatch> {
    return this.store.withLock(() => this.stopDispatchLocked(dispatchId, reason ?? 'stopped_by_user'))
  }

  /**
   * Detach a worker Session from parent escalation/reporting so the user owns it standalone.
   * @param dispatchId - Target Dispatch identity.
   * @returns Updated Dispatch record.
   */
  @Remote
  async detachDispatch(dispatchId: string): Promise<MeshDispatch> {
    return this.store.withLock(async () => {
      const dispatch = this.store.getDispatch(dispatchId)
      if (dispatch === undefined) {
        throw new RemoteError('mesh/not-found', `dispatch "${dispatchId}" not found`, {
          entity: 'dispatch',
          id: dispatchId,
        })
      }
      const next: MeshDispatch = {
        ...dispatch,
        detached: true,
        updatedAt: Date.now(),
      }
      await this.store.putDispatch(next)
      this.clearIdleTimer(next.workerSessionId)
      this.notifyOverview(next.coordinatorSessionId, next.workerSessionId)
      return next
    })
  }

  /**
   * Read persisted Mesh configuration.
   * @returns Current persisted or default Mesh configuration.
   */
  @Remote
  getConfig(): Promise<MeshConfig> {
    return Promise.resolve(this.store.getConfig())
  }

  /**
   * Read the current Mesh sidebar hierarchy configuration and active parent-child edges.
   * @returns Current sidebar layout topology snapshot.
   */
  @Remote
  getSidebarTopology(): Promise<MeshSidebarTopology> {
    return Promise.resolve(this.buildSidebarTopology())
  }

  /**
   * Stream live Mesh sidebar topology updates whenever settings or non-detached dispatches change.
   * @param signal - Stream cancellation signal.
   * @returns Async stream starting with the current topology followed by structural changes.
   */
  @Remote({ mode: 'stream' })
  async *observeSidebarTopology(signal: AbortSignal): AsyncIterable<MeshSidebarTopology> {
    const initial = this.buildSidebarTopology()
    this.lastTopologySignature = topologySignature(initial)
    const sub: StreamSubscriber<MeshSidebarTopology> = {
      queue: [],
      waiters: [],
      closed: false,
    }
    yield* drainSubscriberStream(this.topologySubscribers, sub, initial, signal)
  }

  /**
   * Validate, persist, and apply Mesh configuration updates live.
   * @param update - Partial configuration fields to update.
   * @returns Updated Mesh configuration.
   */
  @Remote
  async saveConfig(update: MeshConfigUpdate): Promise<MeshConfig> {
    const next = await this.store.withLock(() => this.store.saveConfig(update))
    for (const sub of this.overviewSubscribers) {
      pushStreamValue(sub, this.buildOverview(sub.sessionId))
    }
    this.notifyTopology()
    return next
  }

  // ---- Internal Read / Write Dispatchers ----

  private async dispatchReadCommand(callerSessionId: SessionId, command: MeshIpcCommand): Promise<unknown> {
    switch (command.action) {
      case 'guide': {
        const engines = await this.listEnginesWithDiagnostics()
        return buildMeshGuide(engines)
      }
      case 'engines':
        return this.listEnginesWithDiagnostics()
      case 'run-list':
        return this.store.listRuns(callerSessionId)
      case 'run-show': {
        const run = command.runId !== undefined
          ? this.store.getRun(command.runId)
          : this.store.listRuns(callerSessionId).at(-1)
        if (run === undefined) {
          throw new RemoteError('mesh/not-found', 'no matching run found', {
            entity: 'run',
            id: command.runId ?? 'current',
          })
        }
        return run
      }
      case 'task-list': {
        const run = this.resolveRunForRead(callerSessionId, command.runId)
        if (run === undefined) return []
        const tasks = this.store.listTasksByRun(run.id)
        return command.readyOnly === true ? tasks.filter(t => t.status === 'ready') : tasks
      }
      case 'list': {
        const dispatches = command.runId !== undefined
          ? this.store.listDispatchesByRun(command.runId)
          : this.store.listDispatchesByCoordinator(callerSessionId)
        return command.activeOnly === true
          ? dispatches.filter(d => ACTIVE_DISPATCH_STATUSES.has(d.status))
          : dispatches
      }
      case 'show': {
        const dispatch = this.store.getDispatch(command.dispatchId)
        if (dispatch === undefined) {
          throw new RemoteError('mesh/not-found', `dispatch "${command.dispatchId}" not found`, {
            entity: 'dispatch',
            id: command.dispatchId,
          })
        }
        const live = this.ctx.agents.get(dispatch.workerSessionId)
        const task = this.store.getTask(dispatch.taskId)
        const run = this.store.getRun(dispatch.runId)
        const details: MeshDispatchDetails = {
          dispatch,
          ...(task === undefined ? {} : { task }),
          ...(run === undefined ? {} : { run }),
          liveAgentStatus: live === undefined ? 'offline' : live.status,
          messages: this.store.listMessagesForDispatch(dispatch.id),
        }
        return details
      }
      case 'read': {
        const dispatch = this.store.getDispatch(command.dispatchId)
        if (dispatch === undefined) {
          throw new RemoteError('mesh/not-found', `dispatch "${command.dispatchId}" not found`, {
            entity: 'dispatch',
            id: command.dispatchId,
          })
        }
        return readWorkerTranscript(this.ctx, this.transcriptProjection, dispatch, command.cursor, command.limit)
      }
      case 'inbox': {
        const all = this.store.listMessagesForSession(callerSessionId)
        const limit = command.limit !== undefined && command.limit > 0 ? Math.min(command.limit, 100) : 30
        return all.slice(-limit)
      }
      default:
        throw new RemoteError('mesh/invalid-request', `unsupported read command "${command.action}"`, {
          reason: `unsupported read command "${command.action}"`,
        })
    }
  }

  private async dispatchCommandLocked(callerSessionId: SessionId, command: MeshIpcCommand): Promise<unknown> {
    switch (command.action) {
      case 'run-create':
        return this.createRunLocked(callerSessionId, command.objective)
      case 'task-create':
        return this.createTaskLocked(callerSessionId, command)
      case 'task-update':
        return this.updateTaskLocked(callerSessionId, command)
      case 'dispatch':
        return this.dispatchWorkerLocked(callerSessionId, command)
      case 'done':
        return this.completeDispatchLocked(callerSessionId, command)
      case 'ask':
        return this.askCoordinatorLocked(callerSessionId, command)
      case 'reply':
        return this.replyMessageLocked(callerSessionId, command)
      case 'send':
        return this.sendMessageLocked(callerSessionId, command)
      case 'handoff':
        return this.handoffLocked(callerSessionId, command)
      case 'stop':
        return this.stopDispatchLocked(command.dispatchId, command.reason ?? 'stopped_by_coordinator', callerSessionId)
      default:
        throw new RemoteError('mesh/invalid-request', `unsupported write command "${command.action}"`, {
          reason: `unsupported write command "${command.action}"`,
        })
    }
  }

  private async createRunLocked(coordinatorSessionId: SessionId, objective: string): Promise<MeshRun> {
    const now = Date.now()
    const run: MeshRun = {
      id: `run_${randomUUID().slice(0, 8)}`,
      objective: objective.trim() || 'Mesh collaboration run',
      coordinatorSessionId,
      status: 'active',
      createdAt: now,
      updatedAt: now,
    }
    await this.store.putRun(run)
    this.notifyOverview(coordinatorSessionId)
    return run
  }

  private async ensureActiveRunLocked(
    coordinatorSessionId: SessionId,
    explicitRunId: string | undefined,
    objectiveSeed: string,
  ): Promise<MeshRun> {
    if (explicitRunId !== undefined) {
      const existing = this.store.getRun(explicitRunId)
      if (existing === undefined) {
        throw new RemoteError('mesh/not-found', `run "${explicitRunId}" not found`, {
          entity: 'run',
          id: explicitRunId,
        })
      }
      if (existing.coordinatorSessionId !== coordinatorSessionId) {
        throw new RemoteError('mesh/unauthorized', `run "${explicitRunId}" is owned by another session`, {
          reason: 'run owned by another coordinator',
        })
      }
      if (existing.status !== 'active') {
        const reopened: MeshRun = { ...existing, status: 'active', updatedAt: Date.now() }
        await this.store.putRun(reopened)
        return reopened
      }
      return existing
    }

    const latest = this.store.listRuns(coordinatorSessionId).findLast(r => r.status === 'active')
    if (latest !== undefined) return latest
    return this.createRunLocked(coordinatorSessionId, summarizeTitle(objectiveSeed, 'Mesh collaboration run'))
  }

  private resolveRunForRead(coordinatorSessionId: SessionId, runId: string | undefined): MeshRun | undefined {
    if (runId !== undefined) return this.store.getRun(runId)
    return this.store.listRuns(coordinatorSessionId).at(-1)
  }

  private async createTaskLocked(
    callerSessionId: SessionId,
    command: Extract<MeshIpcCommand, { action: 'task-create' }>,
  ): Promise<MeshTask> {
    const run = await this.ensureActiveRunLocked(callerSessionId, command.runId, command.title ?? command.spec)
    const deps = command.deps ?? []
    for (const depId of deps) {
      const depTask = this.store.getTask(depId)
      if (depTask === undefined || depTask.runId !== run.id) {
        throw new RemoteError('mesh/not-found', `dependency task "${depId}" not found in run "${run.id}"`, {
          entity: 'task',
          id: depId,
        })
      }
    }
    const ready = deps.every(depId => this.store.getTask(depId)?.status === 'completed')
    const now = Date.now()
    const task: MeshTask = {
      id: `task_${randomUUID().slice(0, 8)}`,
      runId: run.id,
      title: command.title?.trim() || summarizeTitle(command.spec),
      spec: command.spec,
      deps: [...new Set(deps)],
      status: ready ? 'ready' : 'pending',
      consecutiveFailures: 0,
      createdAt: now,
      updatedAt: now,
    }
    await this.store.putTask(task)
    this.notifyOverview(callerSessionId)
    return task
  }

  private async updateTaskLocked(
    callerSessionId: SessionId,
    command: Extract<MeshIpcCommand, { action: 'task-update' }>,
  ): Promise<MeshTask> {
    const task = this.store.getTask(command.taskId)
    if (task === undefined) {
      throw new RemoteError('mesh/not-found', `task "${command.taskId}" not found`, {
        entity: 'task',
        id: command.taskId,
      })
    }
    const run = this.store.getRun(task.runId)
    const callerDispatch = this.store.findLatestDispatchForWorker(callerSessionId, true)
    const authorized = run?.coordinatorSessionId === callerSessionId || callerDispatch?.taskId === task.id
    if (!authorized) {
      throw new RemoteError('mesh/unauthorized', `session "${callerSessionId}" cannot update task "${task.id}"`, {
        reason: 'not coordinator or active worker for task',
      })
    }
    const next: MeshTask = {
      ...task,
      ...(command.status === undefined ? {} : { status: command.status }),
      ...(command.note === undefined ? {} : { note: command.note }),
      updatedAt: Date.now(),
    }
    await this.store.putTask(next)
    if (run !== undefined) this.notifyOverview(run.coordinatorSessionId)
    return next
  }

  private async dispatchWorkerLocked(
    coordinatorSessionId: SessionId,
    command: Extract<MeshIpcCommand, { action: 'dispatch' }>,
  ): Promise<MeshDispatchReceipt> {
    const config = this.store.getConfig()

    // 1. Validate recursion depth and active worker tree capacity.
    const inbound = this.store.findLatestDispatchForWorker(coordinatorSessionId, true)
      ?? this.store.findLatestDispatchForWorker(coordinatorSessionId, false)
    const depth = inbound !== undefined && !inbound.detached ? inbound.depth + 1 : 1
    if (depth > config.maxDepth) {
      throw new RemoteError(
        'mesh/limit-reached',
        `delegation depth ${depth} exceeds configured maxDepth (${config.maxDepth})`,
        { limit: config.maxDepth, active: depth },
      )
    }

    const activeCount = this.countActiveWorkersInTree(coordinatorSessionId)
    if (activeCount >= config.maxActiveWorkers) {
      throw new RemoteError(
        'mesh/limit-reached',
        `active worker limit reached (${activeCount}/${config.maxActiveWorkers}); wait for settled dispatches`,
        { limit: config.maxActiveWorkers, active: activeCount },
      )
    }

    // 2. Enforce single-direction permission ceiling (never allow privilege escalation).
    const coordPermission = this.resolveEffectivePermission(coordinatorSessionId)
    const requestedPerm = command.permission
    if (requestedPerm !== undefined && coordPermission !== undefined
      && PERMISSION_RANK[requestedPerm] > PERMISSION_RANK[coordPermission]) {
      throw new RemoteError(
        'mesh/unauthorized',
        `cannot grant "${requestedPerm}" above coordinator permission "${coordPermission}"`,
        { reason: 'permission escalation forbidden' },
      )
    }
    const effectivePermission = requestedPerm ?? coordPermission

    // 3. Resolve target harness and retry lineage.
    const retriedDispatch = command.retryOf !== undefined ? this.store.getDispatch(command.retryOf) : undefined
    if (command.retryOf !== undefined && retriedDispatch === undefined) {
      throw new RemoteError('mesh/not-found', `retry target dispatch "${command.retryOf}" not found`, {
        entity: 'dispatch',
        id: command.retryOf,
      })
    }

    const harness = command.harness
      ?? retriedDispatch?.harness
      ?? this.resolveSessionHarness(coordinatorSessionId)
    if (!this.ctx.agents.hasFactory(harness)) {
      throw new RemoteError('mesh/not-found', `harness "${harness}" is not mounted`, {
        entity: 'harness',
        id: harness,
      })
    }

    // 4. Resolve or create Task inside Run.
    let run: MeshRun
    let task: MeshTask
    if (command.taskId !== undefined) {
      const existingTask = this.store.getTask(command.taskId)
      if (existingTask === undefined) {
        throw new RemoteError('mesh/not-found', `task "${command.taskId}" not found`, {
          entity: 'task',
          id: command.taskId,
        })
      }
      const existingRun = this.store.getRun(existingTask.runId)
      if (existingRun === undefined || existingRun.coordinatorSessionId !== coordinatorSessionId) {
        throw new RemoteError('mesh/unauthorized', `task "${command.taskId}" is not owned by this coordinator`, {
          reason: 'task owned by another coordinator',
        })
      }
      if (existingTask.status === 'in_progress') {
        throw new RemoteError('mesh/conflict', `task "${existingTask.id}" is already in progress`, {
          reason: 'task already in progress',
        })
      }
      if (existingTask.status === 'pending') {
        throw new RemoteError('mesh/conflict', `task "${existingTask.id}" is blocked by incomplete dependencies`, {
          reason: 'task dependencies incomplete',
        })
      }
      if (existingTask.status === 'failed' && command.retryOf === undefined) {
        throw new RemoteError('mesh/conflict', `task "${existingTask.id}" failed; pass --retry-of to retry it`, {
          reason: 'task failed without retry-of',
        })
      }
      run = existingRun.status === 'active'
        ? existingRun
        : { ...existingRun, status: 'active', updatedAt: Date.now() }
      await this.store.putRun(run)
      task = existingTask
    } else {
      const spec = command.spec?.trim() ?? ''
      if (spec === '') {
        throw new RemoteError('mesh/invalid-request', 'dispatch requires --task or --spec', {
          reason: 'missing task or spec',
        })
      }
      run = await this.ensureActiveRunLocked(coordinatorSessionId, command.runId, command.title ?? spec)
      task = await this.createTaskLocked(coordinatorSessionId, {
        action: 'task-create',
        runId: run.id,
        spec,
        ...(command.title === undefined ? {} : { title: command.title }),
        ...(command.deps === undefined ? {} : { deps: command.deps }),
      })
      if (task.status !== 'ready') {
        throw new RemoteError('mesh/conflict', `task "${task.id}" has incomplete dependencies`, {
          reason: 'task dependencies incomplete',
        })
      }
    }

    // Fence old retried dispatch if still open.
    if (retriedDispatch !== undefined && !retriedDispatch.fenced) {
      await this.store.putDispatch({
        ...retriedDispatch,
        fenced: true,
        status: retriedDispatch.status === 'settled' ? 'settled' : 'stopped',
        stopReason: retriedDispatch.stopReason ?? 'superseded_by_retry',
        updatedAt: Date.now(),
      })
    }

    // 5. Resolve working directory (or provision isolated Git worktree).
    const coordCwd = await this.resolveSessionCwd(coordinatorSessionId)
    let workerCwd = coordCwd
    let worktreeInfo: MeshWorktreeInfo | undefined
    const worktreeMode = command.worktree ?? 'current'
    if (command.sessionId === undefined && worktreeMode === 'new-child') {
      worktreeInfo = await createChildWorktree({
        sourceCwd: coordCwd,
        ...(command.worktreeName === undefined ? {} : { name: command.worktreeName }),
        ...(command.baseRef === undefined ? {} : { baseRef: command.baseRef }),
        ...(this.options.worktreePoolDir === undefined ? {} : { poolRootDir: this.options.worktreePoolDir }),
      })
      workerCwd = worktreeInfo.path
    }

    // 6. Create or reuse a first-class Workspace Session (NEVER set origin: 'subagent').
    const wakeupPolicy: MeshWakeupPolicy = command.wakeup ?? 'queue'
    const dispatchId = `disp_${randomUUID().slice(0, 8)}`
    let workerSessionId: SessionId
    let workerAgent: Agent
    let reusedSession = false

    if (command.sessionId !== undefined) {
      reusedSession = true
      workerSessionId = brandString<SessionId>(command.sessionId)
      workerAgent = await this.ensureLiveAgent(workerSessionId)
      workerCwd = workerAgent.session.header.cwd ?? workerCwd
    } else {
      workerSessionId = brandString<SessionId>(`session-${randomUUID()}`)
      const modelSelection = command.model !== undefined
        ? { provider: harness, model: command.model }
        : await this.resolveDefaultModelOptions(harness)

      const nowInit = Date.now()
      const pendingDispatch: MeshDispatch = {
        id: dispatchId,
        runId: run.id,
        taskId: task.id,
        coordinatorSessionId,
        workerSessionId,
        harness,
        ...(command.model === undefined ? {} : { model: command.model }),
        title: task.title,
        cwd: workerCwd,
        ...(worktreeInfo === undefined ? {} : { worktree: worktreeInfo }),
        ...(effectivePermission === undefined ? {} : { permission: effectivePermission }),
        wakeupPolicy,
        depth,
        ...(command.retryOf === undefined ? {} : { retryOf: command.retryOf }),
        status: 'starting',
        fenced: false,
        detached: false,
        createdAt: nowInit,
        updatedAt: nowInit,
      }
      // Record dispatch BEFORE agent creation so session launch context sees DSH_MESH_DISPATCH_ID.
      await this.store.putDispatch(pendingDispatch)

      try {
        const handle = await this.ctx.agents.create({
          sessionId: workerSessionId,
          factory: harness,
          meta: { cwd: workerCwd },
          ...(modelSelection === undefined ? {} : { agentOptions: modelSelection }),
        })
        this.trackHandle(handle)
        workerAgent = handle.agent
        if (modelSelection !== undefined) {
          workerAgent.model.select({
            provider: modelSelection.provider,
            model: modelSelection.model,
          })
        }
        await this.attachToWorkspaceIfCompatible(coordinatorSessionId, workerSessionId, workerCwd)
      } catch (error: unknown) {
        await this.store.putDispatch({
          ...pendingDispatch,
          status: 'escalated',
          stopReason: `startup_failed: ${errorChain(error)}`,
          fenced: true,
          updatedAt: Date.now(),
          settledAt: Date.now(),
        })
        throw error
      }
    }

    if (effectivePermission !== undefined) {
      this.applyPermissionPresetBestEffort(workerSessionId, effectivePermission)
    }

    // 7. Commit running Dispatch + in_progress Task and ignite worker turn.
    const now = Date.now()
    const existingRecord = this.store.getDispatch(dispatchId)
    const dispatch: MeshDispatch = existingRecord !== undefined
      ? {
        ...existingRecord,
        cwd: workerCwd,
        status: 'running',
        updatedAt: now,
      }
      : {
        id: dispatchId,
        runId: run.id,
        taskId: task.id,
        coordinatorSessionId,
        workerSessionId,
        harness,
        ...(command.model === undefined ? {} : { model: command.model }),
        title: task.title,
        cwd: workerCwd,
        ...(worktreeInfo === undefined ? {} : { worktree: worktreeInfo }),
        ...(effectivePermission === undefined ? {} : { permission: effectivePermission }),
        wakeupPolicy,
        depth,
        ...(command.retryOf === undefined ? {} : { retryOf: command.retryOf }),
        status: 'running',
        fenced: false,
        detached: false,
        createdAt: now,
        updatedAt: now,
      }

    await this.store.putDispatch(dispatch)
    await this.store.putTask({
      ...task,
      status: 'in_progress',
      activeDispatchId: dispatch.id,
      updatedAt: now,
    })

    const preamble = formatDispatchPreamble({
      dispatchId: dispatch.id,
      taskId: task.id,
      runId: run.id,
      coordinatorSessionId,
      title: task.title,
      spec: task.spec,
      cwd: workerCwd,
      ...(worktreeInfo === undefined ? {} : { branch: worktreeInfo.branch }),
      ...(effectivePermission === undefined ? {} : { permission: effectivePermission }),
      wakeupPolicy,
    })

    const msg: MeshMessage = {
      id: `msg_${randomUUID().slice(0, 8)}`,
      runId: run.id,
      dispatchId: dispatch.id,
      taskId: task.id,
      type: 'dispatch',
      fromSessionId: coordinatorSessionId,
      toSessionId: workerSessionId,
      subject: `Task: ${task.title}`,
      body: preamble,
      status: 'delivered',
      createdAt: now,
      deliveredAt: now,
    }
    await this.store.putMessage(msg)

    const userMsg = createUserMessage({
      content: [{ type: 'text', text: preamble }],
      source: { kind: 'user' },
    })
    workerAgent.followup(userMsg)

    this.notifyOverview(coordinatorSessionId, workerSessionId)

    return {
      runId: run.id,
      taskId: task.id,
      dispatchId: dispatch.id,
      workerSessionId,
      harness,
      status: dispatch.status,
      cwd: workerCwd,
      ...(worktreeInfo === undefined ? {} : { worktree: worktreeInfo }),
      wakeupPolicy,
      reusedSession,
    }
  }

  private async completeDispatchLocked(
    callerSessionId: SessionId,
    command: Extract<MeshIpcCommand, { action: 'done' }>,
  ): Promise<MeshDoneResult> {
    const dispatch = this.resolveWorkerDispatch(callerSessionId, command.dispatchId)
    if (dispatch.fenced || dispatch.status === 'stopped') {
      throw new RemoteError(
        'mesh/conflict',
        `dispatch "${dispatch.id}" is fenced or stopped and cannot report completion`,
        { reason: 'dispatch fenced' },
      )
    }
    if (dispatch.status === 'settled') {
      throw new RemoteError('mesh/conflict', `dispatch "${dispatch.id}" is already settled`, {
        reason: 'already settled',
      })
    }

    const now = Date.now()
    const { pendingApproval: _clearedApproval, ...dispatchBase } = dispatch
    const nextDispatch: MeshDispatch = {
      ...dispatchBase,
      status: 'settled',
      outcome: command.outcome,
      report: command.body,
      ...(command.filesModified === undefined ? {} : { filesModified: command.filesModified }),
      updatedAt: now,
      settledAt: now,
    }
    await this.store.putDispatch(nextDispatch)

    const task = this.store.getTask(dispatch.taskId)
    if (task === undefined) {
      throw new RemoteError('mesh/not-found', `task "${dispatch.taskId}" not found`, {
        entity: 'task',
        id: dispatch.taskId,
      })
    }
    const nextTask: MeshTask = {
      ...task,
      status: command.outcome === 'succeeded' ? 'completed' : 'failed',
      summary: command.summary ?? summarizeTitle(command.body, task.title),
      consecutiveFailures: command.outcome === 'succeeded' ? 0 : task.consecutiveFailures + 1,
      updatedAt: now,
    }
    await this.store.putTask(nextTask)

    // Unlock downstream DAG tasks if this task succeeded.
    const newlyReadyTasks: MeshTask[] = []
    if (nextTask.status === 'completed') {
      const runTasks = this.store.listTasksByRun(nextTask.runId)
      for (const candidate of runTasks) {
        if (candidate.status !== 'pending') continue
        const allMet = candidate.deps.every(depId => this.store.getTask(depId)?.status === 'completed')
        if (!allMet) continue
        const unlocked: MeshTask = { ...candidate, status: 'ready', updatedAt: now }
        await this.store.putTask(unlocked)
        newlyReadyTasks.push(unlocked)
      }
      const refreshedTasks = this.store.listTasksByRun(nextTask.runId)
      if (refreshedTasks.every(t => t.status === 'completed')) {
        const run = this.store.getRun(nextTask.runId)
        if (run !== undefined && run.status === 'active') {
          await this.store.putRun({ ...run, status: 'completed', updatedAt: now })
        }
      }
    }

    const message: MeshMessage = {
      id: `msg_${randomUUID().slice(0, 8)}`,
      runId: dispatch.runId,
      dispatchId: dispatch.id,
      taskId: nextTask.id,
      type: 'worker_done',
      fromSessionId: dispatch.workerSessionId,
      fromDispatchId: dispatch.id,
      toSessionId: dispatch.coordinatorSessionId,
      subject: `[${command.outcome}] ${dispatch.title}`,
      body: command.body,
      status: 'queued',
      outcome: command.outcome,
      ...(command.filesModified === undefined ? {} : { filesModified: command.filesModified }),
      ...(newlyReadyTasks.length === 0 ? {} : { newlyReadyTasks: newlyReadyTasks.map(t => t.id) }),
      createdAt: now,
    }
    await this.store.putMessage(message)

    if (!dispatch.detached) {
      const envelope = formatMailEnvelope({ message, dispatch: nextDispatch, newlyReadyTasks })
      const { delivered } = await this.deliverEnvelope(
        dispatch.coordinatorSessionId,
        envelope,
        dispatch.wakeupPolicy === 'interrupt',
      )
      if (delivered) {
        await this.store.putMessage({ ...message, status: 'delivered', deliveredAt: Date.now() })
      }
    }

    this.notifyOverview(dispatch.coordinatorSessionId, dispatch.workerSessionId)
    return {
      dispatch: nextDispatch,
      task: nextTask,
      newlyReadyTasks,
      message,
    }
  }

  private async askCoordinatorLocked(
    callerSessionId: SessionId,
    command: Extract<MeshIpcCommand, { action: 'ask' }>,
  ): Promise<MeshAskResult> {
    const dispatch = this.resolveWorkerDispatch(callerSessionId, command.dispatchId)
    if (dispatch.fenced || dispatch.status === 'stopped') {
      throw new RemoteError('mesh/conflict', `dispatch "${dispatch.id}" is fenced or stopped`, {
        reason: 'dispatch fenced',
      })
    }
    const now = Date.now()
    const nextDispatch: MeshDispatch = {
      ...dispatch,
      status: 'asking',
      updatedAt: now,
    }
    await this.store.putDispatch(nextDispatch)

    const message: MeshMessage = {
      id: `msg_${randomUUID().slice(0, 8)}`,
      runId: dispatch.runId,
      dispatchId: dispatch.id,
      taskId: dispatch.taskId,
      type: 'question',
      fromSessionId: dispatch.workerSessionId,
      fromDispatchId: dispatch.id,
      toSessionId: dispatch.coordinatorSessionId,
      subject: `Question from ${dispatch.harness} (${dispatch.title})`,
      body: command.question,
      status: 'queued',
      createdAt: now,
    }
    await this.store.putMessage(message)

    if (!dispatch.detached) {
      const envelope = formatMailEnvelope({ message, dispatch: nextDispatch })
      const { delivered } = await this.deliverEnvelope(
        dispatch.coordinatorSessionId,
        envelope,
        dispatch.wakeupPolicy === 'interrupt',
      )
      if (delivered) {
        await this.store.putMessage({ ...message, status: 'delivered', deliveredAt: Date.now() })
      }
    }

    this.notifyOverview(dispatch.coordinatorSessionId, dispatch.workerSessionId)
    return { dispatch: nextDispatch, message }
  }

  private async replyMessageLocked(
    callerSessionId: SessionId,
    command: Extract<MeshIpcCommand, { action: 'reply' }>,
  ): Promise<MeshSendResult> {
    const question = this.store.getMessage(command.messageId)
    if (question === undefined) {
      throw new RemoteError('mesh/not-found', `message "${command.messageId}" not found`, {
        entity: 'message',
        id: command.messageId,
      })
    }
    if (question.toSessionId !== callerSessionId) {
      throw new RemoteError('mesh/unauthorized', `message "${command.messageId}" belongs to another recipient`, {
        reason: 'not message recipient',
      })
    }

    const now = Date.now()
    await this.store.putMessage({
      ...question,
      status: 'answered',
      answeredAt: now,
    })

    const targetDispatch = question.dispatchId !== undefined
      ? this.store.getDispatch(question.dispatchId)
      : undefined
    if (targetDispatch !== undefined && targetDispatch.status === 'asking' && !targetDispatch.fenced) {
      await this.store.putDispatch({
        ...targetDispatch,
        status: 'running',
        updatedAt: now,
      })
    }

    const replyMessage: MeshMessage = {
      id: `msg_${randomUUID().slice(0, 8)}`,
      runId: question.runId,
      ...(question.dispatchId === undefined ? {} : { dispatchId: question.dispatchId }),
      ...(question.taskId === undefined ? {} : { taskId: question.taskId }),
      type: 'reply',
      fromSessionId: callerSessionId,
      toSessionId: question.fromSessionId,
      subject: `Re: ${question.subject}`,
      body: command.body,
      inReplyTo: question.id,
      status: 'queued',
      createdAt: now,
    }
    await this.store.putMessage(replyMessage)

    const envelope = formatMailEnvelope({
      message: replyMessage,
      ...(targetDispatch === undefined ? {} : { dispatch: targetDispatch }),
    })
    const { delivered: wasDelivered, resumedFromCold } = await this.deliverEnvelope(
      question.fromSessionId,
      envelope,
      command.interrupt === true,
    )
    const delivered: MeshMessage = wasDelivered
      ? { ...replyMessage, status: 'delivered', deliveredAt: Date.now() }
      : replyMessage
    if (wasDelivered) {
      await this.store.putMessage(delivered)
    }

    if (targetDispatch !== undefined) {
      this.notifyOverview(targetDispatch.coordinatorSessionId, targetDispatch.workerSessionId)
    } else {
      this.notifyOverview(callerSessionId, question.fromSessionId)
    }

    return {
      message: delivered,
      targetSessionId: question.fromSessionId,
      interrupted: command.interrupt === true,
      resumedFromCold,
    }
  }

  private async sendMessageLocked(
    callerSessionId: SessionId,
    command: Extract<MeshIpcCommand, { action: 'send' }>,
  ): Promise<MeshSendResult> {
    const dispatch = this.store.getDispatch(command.to)
    let targetSessionId: SessionId
    let runId = ''
    let taskId: string | undefined
    let dispatchId: string | undefined

    if (dispatch !== undefined) {
      targetSessionId = dispatch.workerSessionId
      runId = dispatch.runId
      taskId = dispatch.taskId
      dispatchId = dispatch.id
      if (dispatch.fenced) {
        throw new RemoteError('mesh/conflict', `dispatch "${dispatch.id}" is fenced`, {
          reason: 'dispatch fenced',
        })
      }
      // Reactivate settled/escalated/asking worker when coordinator sends a follow-up.
      if (dispatch.coordinatorSessionId === callerSessionId
        && (dispatch.status === 'settled' || dispatch.status === 'escalated' || dispatch.status === 'asking')) {
        const nowUpdate = Date.now()
        await this.store.putDispatch({
          ...dispatch,
          status: 'running',
          updatedAt: nowUpdate,
        })
        const existingTask = this.store.getTask(dispatch.taskId)
        if (existingTask !== undefined) {
          await this.store.putTask({
            ...existingTask,
            status: 'in_progress',
            activeDispatchId: dispatch.id,
            updatedAt: nowUpdate,
          })
        }
      }
    } else {
      targetSessionId = brandString<SessionId>(command.to)
      const activeRun = this.store.listRuns(callerSessionId).at(-1)
      runId = activeRun?.id ?? `run_${randomUUID().slice(0, 8)}`
    }

    const now = Date.now()
    const message: MeshMessage = {
      id: `msg_${randomUUID().slice(0, 8)}`,
      runId,
      ...(dispatchId === undefined ? {} : { dispatchId }),
      ...(taskId === undefined ? {} : { taskId }),
      type: 'send',
      fromSessionId: callerSessionId,
      toSessionId: targetSessionId,
      subject: command.subject ?? 'Coordinator message',
      body: command.body,
      status: 'queued',
      createdAt: now,
    }
    await this.store.putMessage(message)

    const envelope = formatMailEnvelope({
      message,
      ...(dispatch === undefined ? {} : { dispatch }),
    })
    const { delivered: wasDelivered, resumedFromCold } = await this.deliverEnvelope(
      targetSessionId,
      envelope,
      command.interrupt === true,
    )
    const delivered: MeshMessage = wasDelivered
      ? { ...message, status: 'delivered', deliveredAt: Date.now() }
      : message
    if (wasDelivered) {
      await this.store.putMessage(delivered)
    }

    if (dispatch !== undefined) {
      this.notifyOverview(dispatch.coordinatorSessionId, dispatch.workerSessionId)
    } else {
      this.notifyOverview(callerSessionId, targetSessionId)
    }

    return {
      message: delivered,
      targetSessionId,
      interrupted: command.interrupt === true,
      resumedFromCold,
    }
  }

  private async handoffLocked(
    callerSessionId: SessionId,
    command: Extract<MeshIpcCommand, { action: 'handoff' }>,
  ): Promise<MeshHandoffResult> {
    const coordPermission = this.resolveEffectivePermission(callerSessionId)
    if (command.permission !== undefined && coordPermission !== undefined
      && PERMISSION_RANK[command.permission] > PERMISSION_RANK[coordPermission]) {
      throw new RemoteError(
        'mesh/unauthorized',
        `cannot grant "${command.permission}" above caller permission "${coordPermission}"`,
        { reason: 'permission escalation forbidden' },
      )
    }
    const effectivePermission = command.permission ?? coordPermission
    const harness = command.harness ?? this.resolveSessionHarness(callerSessionId)
    if (command.sessionId === undefined && !this.ctx.agents.hasFactory(harness)) {
      throw new RemoteError('mesh/not-found', `harness "${harness}" is not mounted`, {
        entity: 'harness',
        id: harness,
      })
    }

    const coordCwd = await this.resolveSessionCwd(callerSessionId)
    let targetCwd = coordCwd
    if (command.sessionId === undefined && command.worktree === 'new-child') {
      const wt = await createChildWorktree({
        sourceCwd: coordCwd,
        ...(command.worktreeName === undefined ? {} : { name: command.worktreeName }),
        ...(this.options.worktreePoolDir === undefined ? {} : { poolRootDir: this.options.worktreePoolDir }),
      })
      targetCwd = wt.path
    }

    let targetSessionId: SessionId
    let targetAgent: Agent
    if (command.sessionId !== undefined) {
      targetSessionId = brandString<SessionId>(command.sessionId)
      targetAgent = await this.ensureLiveAgent(targetSessionId)
    } else {
      targetSessionId = brandString<SessionId>(`session-${randomUUID()}`)
      const modelSelection = command.model !== undefined
        ? { provider: harness, model: command.model }
        : await this.resolveDefaultModelOptions(harness)
      const handle = await this.ctx.agents.create({
        sessionId: targetSessionId,
        factory: harness,
        meta: { cwd: targetCwd },
        ...(modelSelection === undefined ? {} : { agentOptions: modelSelection }),
      })
      this.trackHandle(handle)
      targetAgent = handle.agent
      if (modelSelection !== undefined) {
        targetAgent.model.select({
          provider: modelSelection.provider,
          model: modelSelection.model,
        })
      }
      await this.attachToWorkspaceIfCompatible(callerSessionId, targetSessionId, targetCwd)
    }

    if (effectivePermission !== undefined) {
      this.applyPermissionPresetBestEffort(targetSessionId, effectivePermission)
    }

    const run = await this.ensureActiveRunLocked(callerSessionId, undefined, command.title ?? 'Handoff')
    const now = Date.now()
    const message: MeshMessage = {
      id: `msg_${randomUUID().slice(0, 8)}`,
      runId: run.id,
      type: 'handoff',
      fromSessionId: callerSessionId,
      toSessionId: targetSessionId,
      subject: command.title ?? `Handoff from ${callerSessionId}`,
      body: command.body,
      status: 'delivered',
      createdAt: now,
      deliveredAt: now,
    }
    await this.store.putMessage(message)

    const envelope = formatMailEnvelope({ message })
    const userMsg = createUserMessage({
      content: [{ type: 'text', text: envelope }],
      source: { kind: 'user' },
    })
    targetAgent.followup(userMsg)

    return {
      targetSessionId,
      harness: this.resolveSessionHarness(targetSessionId),
      message,
    }
  }

  private async stopDispatchLocked(
    dispatchId: string,
    reason: string,
    callerSessionId?: SessionId,
  ): Promise<MeshDispatch> {
    const dispatch = this.store.getDispatch(dispatchId)
    if (dispatch === undefined) {
      throw new RemoteError('mesh/not-found', `dispatch "${dispatchId}" not found`, {
        entity: 'dispatch',
        id: dispatchId,
      })
    }
    if (callerSessionId !== undefined && dispatch.coordinatorSessionId !== callerSessionId) {
      throw new RemoteError('mesh/unauthorized', `dispatch "${dispatchId}" belongs to another coordinator`, {
        reason: 'not coordinator',
      })
    }

    const now = Date.now()
    const { pendingApproval: _clearedApproval, ...dispatchBase } = dispatch
    const next: MeshDispatch = {
      ...dispatchBase,
      status: 'stopped',
      stopReason: reason,
      fenced: true,
      updatedAt: now,
      settledAt: dispatch.settledAt ?? now,
    }
    await this.store.putDispatch(next)

    const task = this.store.getTask(dispatch.taskId)
    if (task !== undefined && task.status === 'in_progress' && task.activeDispatchId === dispatch.id) {
      await this.store.putTask({
        ...task,
        status: 'ready',
        updatedAt: now,
      })
    }

    this.clearIdleTimer(dispatch.workerSessionId)
    const liveWorker = this.ctx.agents.get(dispatch.workerSessionId)
    if (liveWorker !== undefined && liveWorker.status === 'running') {
      liveWorker.cancel({ kind: 'parent' })
    }

    this.notifyOverview(next.coordinatorSessionId, next.workerSessionId)
    return next
  }

  // ---- Watchdog (Event-Driven Safeguards) ----

  private installWatchdog(): () => void {
    const stopStatus = this.ctx.on('agent/status', ({ agent, status }) => {
      if (status !== 'idle') {
        this.clearIdleTimer(agent.id)
        return
      }
      // Run after current synchronous kick() cleanup settles so interrupt-requeued turns stay 'running'.
      queueMicrotask(() => {
        void this.handleWorkerIdle(agent).catch((error: unknown) => {
          this.ctx.logger.warn(`harnessMesh: handleWorkerIdle failed: ${errorChain(error)}`)
        })
      })
    })

    const stopError = this.ctx.on('agent/error', ({ agent, error }) => {
      void this.handleWorkerError(agent.id, errorChain(error)).catch((err: unknown) => {
        this.ctx.logger.warn(`harnessMesh: handleWorkerError failed: ${errorChain(err)}`)
      })
    })

    const stopSessionEvent = this.ctx.on('session/event', (session: Session, event) => {
      switch (event.type) {
        case 'approval/asked': {
          void this.handleApprovalAsked(session.id, {
            id: event.data.id,
            toolName: event.data.toolName,
            reason: event.data.reason ?? '',
            askedAt: event.time,
          })
          break
        }
        case 'approval/decided': {
          void this.handleApprovalDecided(session.id, event.data.id)
          break
        }
        default:
          break
      }
    })

    const stopDisposed = this.ctx.on('agent/disposed', ({ agent }) => {
      this.clearIdleTimer(agent.id)
    })

    const stopArchived = this.ctx.on('workspace/session-archived', ({ sessionId }) => {
      this.scheduleArchiveCleanup(sessionId)
    })

    return () => {
      stopStatus()
      stopError()
      stopSessionEvent()
      stopDisposed()
      stopArchived()
    }
  }

  private async handleWorkerIdle(agent: Agent): Promise<void> {
    if (agent.status !== 'idle') return
    if (agent.inbox.nextTurn.length > 0 || agent.inbox.nextStep.length > 0) return

    await this.store.withLock(async () => {
      if (agent.status !== 'idle') return
      if (agent.inbox.nextTurn.length > 0 || agent.inbox.nextStep.length > 0) return

      const dispatch = this.store.findLatestDispatchForWorker(agent.id, false)
      if (dispatch === undefined || dispatch.fenced || dispatch.detached) return

      if (dispatch.status === 'settled') {
        this.armIdleReleaseTimer(dispatch)
        return
      }

      if (dispatch.status === 'running' || dispatch.status === 'starting' || dispatch.status === 'waiting_approval') {
        await this.escalateDispatchLocked(dispatch, 'turn_ended_without_report', false)
      }
    })
  }

  private async handleWorkerError(workerSessionId: SessionId, detail: string): Promise<void> {
    await this.store.withLock(async () => {
      const dispatch = this.store.findLatestDispatchForWorker(workerSessionId, true)
      if (dispatch === undefined || dispatch.fenced || dispatch.detached) return
      await this.escalateDispatchLocked(dispatch, `driver_error: ${detail}`, true)
    })
  }

  private async escalateDispatchLocked(
    dispatch: MeshDispatch,
    stopReason: string,
    fenceDispatch: boolean,
  ): Promise<void> {
    const now = Date.now()
    const { pendingApproval: _clearedApproval, ...dispatchBase } = dispatch
    const nextDispatch: MeshDispatch = {
      ...dispatchBase,
      status: 'escalated',
      stopReason,
      fenced: fenceDispatch ? true : dispatch.fenced,
      updatedAt: now,
      settledAt: now,
    }
    await this.store.putDispatch(nextDispatch)

    const task = this.store.getTask(dispatch.taskId)
    let circuitBroken = false
    if (task !== undefined && task.status === 'in_progress' && task.activeDispatchId === dispatch.id) {
      const failures = task.consecutiveFailures + 1
      circuitBroken = failures >= CIRCUIT_BREAKER_LIMIT
      await this.store.putTask({
        ...task,
        status: circuitBroken ? 'failed' : 'ready',
        consecutiveFailures: failures,
        updatedAt: now,
      })
    }

    const bodyLines = [
      `Worker dispatch ${dispatch.id} stopped without calling \`dshm done\` or \`dshm ask\`.`,
      `Reason: ${stopReason}`,
      ...(circuitBroken
        ? [`Circuit breaker tripped after ${CIRCUIT_BREAKER_LIMIT} consecutive failures; task ${dispatch.taskId} marked failed.`]
        : ['Check `dshm read` to inspect progress, `dshm send` to prompt it to finish, or `dshm dispatch --retry-of` to reassign.']),
    ]

    const message: MeshMessage = {
      id: `msg_${randomUUID().slice(0, 8)}`,
      runId: dispatch.runId,
      dispatchId: dispatch.id,
      taskId: dispatch.taskId,
      type: 'escalation',
      fromSessionId: dispatch.workerSessionId,
      fromDispatchId: dispatch.id,
      toSessionId: dispatch.coordinatorSessionId,
      subject: `Escalation: ${dispatch.title} (${stopReason})`,
      body: bodyLines.join('\n'),
      status: 'queued',
      createdAt: now,
    }
    await this.store.putMessage(message)

    const envelope = formatMailEnvelope({ message, dispatch: nextDispatch })
    const { delivered } = await this.deliverEnvelope(
      dispatch.coordinatorSessionId,
      envelope,
      dispatch.wakeupPolicy === 'interrupt',
    )
    if (delivered) {
      await this.store.putMessage({ ...message, status: 'delivered', deliveredAt: Date.now() })
    }
    this.notifyOverview(dispatch.coordinatorSessionId, dispatch.workerSessionId)
  }

  private async handleApprovalAsked(
    sessionId: SessionId,
    approval: NonNullable<MeshDispatch['pendingApproval']>,
  ): Promise<void> {
    await this.store.withLock(async () => {
      const dispatch = this.store.findLatestDispatchForWorker(sessionId, true)
      if (dispatch === undefined) return
      const next: MeshDispatch = {
        ...dispatch,
        status: 'waiting_approval',
        pendingApproval: approval,
        updatedAt: Date.now(),
      }
      await this.store.putDispatch(next)
      this.notifyOverview(next.coordinatorSessionId, next.workerSessionId)
    })
  }

  private async handleApprovalDecided(sessionId: SessionId, approvalId: string): Promise<void> {
    await this.store.withLock(async () => {
      const dispatch = this.store.findLatestDispatchForWorker(sessionId, true)
      if (dispatch === undefined || dispatch.pendingApproval?.id !== approvalId) return
      const { pendingApproval: _clearedApproval, ...dispatchBase } = dispatch
      const next: MeshDispatch = {
        ...dispatchBase,
        status: 'running',
        updatedAt: Date.now(),
      }
      await this.store.putDispatch(next)
      this.notifyOverview(next.coordinatorSessionId, next.workerSessionId)
    })
  }

  // ---- Delivery, Resume, Idle Release, and Helpers ----

  private isSessionArchived(sessionId: SessionId): boolean {
    const registry = this.ctx.get('workspaceRegistry')
    if (registry === undefined) return false
    return registry.archivedSessionIds.includes(sessionId)
  }

  private scheduleArchiveCleanup(sessionId: SessionId): void {
    this.clearIdleTimer(sessionId)
    const job = Promise.resolve().then(() =>
      this.cleanupArchivedSession(sessionId).catch((error: unknown) => {
        this.ctx.logger.warn(`harnessMesh: archive cleanup failed for "${sessionId}": ${errorChain(error)}`)
      }),
    ).finally(() => {
      this.pendingArchiveCleanups.delete(job)
    })
    this.pendingArchiveCleanups.add(job)
  }

  private async cleanupArchivedSession(sessionId: SessionId): Promise<void> {
    if (!this.isSessionArchived(sessionId)) return

    await this.store.withLock(async () => {
      if (!this.isSessionArchived(sessionId)) return
      const active = this.store.findLatestDispatchForWorker(sessionId, true)
      if (active !== undefined) {
        await this.stopDispatchLocked(active.id, 'session_archived')
      }
    })

    const owned = this.ownedHandles.get(sessionId)
    if (owned !== undefined) {
      this.ownedHandles.delete(sessionId)
      await owned.dispose().catch((error: unknown) => {
        this.ctx.logger.warn(`harnessMesh: archive handle dispose failed for "${sessionId}": ${errorChain(error)}`)
      })
    }

    await this.ctx.harnessRuntime.closeDriverSession(sessionId).catch((error: unknown) => {
      this.ctx.logger.warn(`harnessMesh: archive driver close failed for "${sessionId}": ${errorChain(error)}`)
    })
  }

  private async deliverEnvelope(
    targetSessionId: SessionId,
    text: string,
    interrupt: boolean,
  ): Promise<{ readonly delivered: boolean; readonly resumedFromCold: boolean }> {
    // Do not wake or cold-resume an archived session; keep the MeshMessage queued in store.
    if (this.isSessionArchived(targetSessionId)) {
      return { delivered: false, resumedFromCold: false }
    }
    const existing = this.ctx.agents.get(targetSessionId)
    const resumedFromCold = existing === undefined
    const targetAgent = existing ?? await this.ensureLiveAgent(targetSessionId)

    const userMsg = createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    })

    if (interrupt && targetAgent.status === 'running') {
      targetAgent.cancel({ kind: 'user' }, { keepInbox: true })
    }
    targetAgent.followup(userMsg)
    return { delivered: true, resumedFromCold }
  }

  private async ensureLiveAgent(sessionId: SessionId): Promise<Agent> {
    const live = this.ctx.agents.get(sessionId)
    if (live !== undefined) return live
    const handle = await this.ctx.agents.resume({ resumeSessionId: sessionId })
    this.trackHandle(handle)
    return handle.agent
  }

  private trackHandle(handle: AgentHandle): void {
    const id = handle.agent.id
    this.ownedHandles.set(id, handle)
    const stop = this.ctx.on('agent/disposed', ({ agent }) => {
      if (agent.id !== id) return
      stop()
      this.ownedHandles.delete(id)
    })
  }

  private armIdleReleaseTimer(dispatch: MeshDispatch): void {
    if (dispatch.detached) return
    const seconds = this.store.getConfig().idleReleaseSeconds
    if (seconds <= 0) return
    this.clearIdleTimer(dispatch.workerSessionId)
    const timer = setTimeout(() => {
      this.idleTimers.delete(dispatch.workerSessionId)
      const latest = this.store.findLatestDispatchForWorker(dispatch.workerSessionId, false)
      if (latest === undefined || latest.detached || latest.status !== 'settled') return
      const live = this.ctx.agents.get(dispatch.workerSessionId)
      if (live === undefined || live.status !== 'idle') return
      void this.ctx.harnessRuntime.closeDriverSession(dispatch.workerSessionId).catch((error: unknown) => {
        this.ctx.logger.warn(`harnessMesh: idle driver release failed: ${errorChain(error)}`)
      })
    }, seconds * 1000)
    timer.unref()
    this.idleTimers.set(dispatch.workerSessionId, timer)
  }

  private clearIdleTimer(sessionId: SessionId): void {
    const timer = this.idleTimers.get(sessionId)
    if (timer !== undefined) {
      clearTimeout(timer)
      this.idleTimers.delete(sessionId)
    }
  }

  private resolveWorkerDispatch(workerSessionId: SessionId, explicitDispatchId?: string): MeshDispatch {
    if (explicitDispatchId !== undefined && explicitDispatchId !== '') {
      const found = this.store.getDispatch(explicitDispatchId)
      if (found === undefined) {
        throw new RemoteError('mesh/not-found', `dispatch "${explicitDispatchId}" not found`, {
          entity: 'dispatch',
          id: explicitDispatchId,
        })
      }
      if (found.workerSessionId !== workerSessionId) {
        throw new RemoteError('mesh/unauthorized', `dispatch "${explicitDispatchId}" belongs to another worker session`, {
          reason: 'dispatch worker mismatch',
        })
      }
      return found
    }

    const active = this.store.findLatestDispatchForWorker(workerSessionId, true)
    if (active !== undefined) return active
    const latest = this.store.findLatestDispatchForWorker(workerSessionId, false)
    if (latest !== undefined) return latest
    throw new RemoteError(
      'mesh/not-found',
      `session "${workerSessionId}" has no active Mesh dispatch`,
      { entity: 'dispatch', id: workerSessionId },
    )
  }

  private resolveEffectivePermission(sessionId: SessionId): MeshPermissionLevel | undefined {
    const live = this.ctx.sessions.get(sessionId)
    const presets = this.ctx.get('permissionPresets')
    if (live !== undefined && presets !== undefined) {
      let rawPreset: string | undefined
      try {
        rawPreset = presets.current(live)
      } catch (_noPermissionProjection: unknown) {
        // Minimal test contexts may omit the permissions projection unit.
      }
      const mapped = rawPreset === undefined ? undefined : normalizePermissionLevel(rawPreset)
      if (mapped !== undefined) return mapped
    }
    const inbound = this.store.findLatestDispatchForWorker(sessionId, false)
    return inbound?.permission
  }

  private applyPermissionPresetBestEffort(sessionId: SessionId, level: MeshPermissionLevel): void {
    const presets = this.ctx.get('permissionPresets')
    if (presets === undefined) return
    if (!presets.names.includes(level)) return
    try {
      presets.setPreset({ sessionId, preset: level })
    } catch (_presetUnavailable: unknown) {
      // Driver uses default mode when permissionPresets cannot switch this session.
    }
  }

  private resolveSessionHarness(sessionId: SessionId): string {
    const asWorker = this.store.findLatestDispatchForWorker(sessionId, false)
    if (asWorker !== undefined && this.ctx.agents.hasFactory(asWorker.harness)) {
      return asWorker.harness
    }
    const liveAgent = this.ctx.agents.get(sessionId)
    const provider = liveAgent?.model.current()?.provider
    if (provider !== undefined && this.ctx.agents.hasFactory(provider)) {
      return provider
    }
    const factories = this.ctx.agents.listFactories()
    if (factories.includes(DEFAULT_AGENT_FACTORY)) return DEFAULT_AGENT_FACTORY
    return factories[0] ?? DEFAULT_AGENT_FACTORY
  }

  private async resolveSessionCwd(sessionId: SessionId): Promise<string> {
    const live = this.ctx.sessions.get(sessionId)
    const rawCwd = live?.header.cwd ?? process.cwd()
    await mkdir(rawCwd, { recursive: true })
    return realpath(rawCwd)
  }

  private async resolveDefaultModelOptions(harness: string): Promise<{ provider: string; model: string } | undefined> {
    if (harness === DEFAULT_AGENT_FACTORY) return undefined
    let catalog: Awaited<ReturnType<typeof this.ctx.harnessRuntime.listModels>> | undefined
    try {
      catalog = await this.ctx.harnessRuntime.listModels(harness)
    } catch (_catalogFailed: unknown) {
      // Proceed without explicit default model when driver discovery is unavailable.
    }
    if (catalog?.defaultModel !== undefined) {
      return { provider: harness, model: catalog.defaultModel }
    }
    return undefined
  }

  private async attachToWorkspaceIfCompatible(
    coordinatorSessionId: SessionId,
    workerSessionId: SessionId,
    workerCwd: string,
  ): Promise<void> {
    const workspaces = this.ctx.get('workspaceRegistry')
    if (workspaces === undefined) return
    const owner = workspaces.list().find(ws => ws.sessionIds.includes(coordinatorSessionId))
    if (owner === undefined || owner.path !== workerCwd) return
    try {
      await owner.attachSession(workerSessionId)
    } catch (_attachSkipped: unknown) {
      // Keep the worker session accessible via direct session open if workspace attach rejects.
    }
  }

  private countActiveWorkersInTree(sessionId: SessionId): number {
    // Walk up active/latest dispatches to the root coordinator of this collaboration tree.
    let root: SessionId = sessionId
    const visited = new Set<SessionId>([root])
    while (true) {
      const inbound = this.store.findLatestDispatchForWorker(root, false)
      if (inbound === undefined || inbound.detached || visited.has(inbound.coordinatorSessionId)) break
      root = inbound.coordinatorSessionId
      visited.add(root)
    }

    const dispatches = this.store.listAllDispatches()
    const treeSessions = new Set<SessionId>([root])
    let expanded = true
    while (expanded) {
      expanded = false
      for (const d of dispatches) {
        if (!d.detached && treeSessions.has(d.coordinatorSessionId) && !treeSessions.has(d.workerSessionId)) {
          treeSessions.add(d.workerSessionId)
          expanded = true
        }
      }
    }

    let count = 0
    for (const d of dispatches) {
      if (!d.detached && !d.fenced && treeSessions.has(d.coordinatorSessionId) && ACTIVE_DISPATCH_STATUSES.has(d.status)) {
        count += 1
      }
    }
    return count
  }

  private listEngineDescriptorsSync(): readonly MeshEngineInfo[] {
    return this.ctx.agents.listFactories().map(id => ({
      id,
      name: id,
      status: 'ready' as const,
    }))
  }

  private async listEnginesWithDiagnostics(): Promise<readonly MeshEngineInfo[]> {
    const statuses = await this.ctx.harnessRuntime.checkEnvironments()
    const byId = new Map<string, MeshEngineInfo>()
    for (const s of statuses) {
      byId.set(s.id, {
        id: s.id,
        name: s.name,
        status: s.status,
        ...(s.detail === undefined ? {} : { detail: s.detail }),
        ...(s.config?.defaultModel === undefined ? {} : { defaultModel: s.config.defaultModel }),
      })
    }
    for (const factoryId of this.ctx.agents.listFactories()) {
      if (!byId.has(factoryId)) {
        byId.set(factoryId, {
          id: factoryId,
          name: factoryId,
          status: 'ready',
        })
      }
    }
    return [...byId.values()]
  }

  private buildOverview(sessionId: SessionId): MeshSessionOverview {
    const config = this.store.getConfig()
    const activeRun = this.store.listRuns(sessionId).at(-1)
    const workers = this.store.listDispatchesByCoordinator(sessionId)
    const tasks = activeRun !== undefined ? this.store.listTasksByRun(activeRun.id) : []
    const inbound = this.store.findLatestDispatchForWorker(sessionId, false)
    const pendingQuestionsCount = this.store
      .listMessagesForSession(sessionId)
      .filter(m => m.toSessionId === sessionId && m.type === 'question' && m.status !== 'answered')
      .length

    const coordinatorTitle = inbound?.coordinatorSessionId

    return {
      sessionId,
      enabled: config.enabled,
      sidebarLayout: config.sidebarLayout,
      ...(activeRun === undefined ? {} : { activeRun }),
      workers,
      tasks,
      ...(inbound === undefined ? {} : { inbound }),
      ...(coordinatorTitle === undefined ? {} : { coordinatorTitle }),
      pendingQuestionsCount,
      updatedAt: Date.now(),
    }
  }

  private buildSidebarTopology(): MeshSidebarTopology {
    const config = this.store.getConfig()
    const parentByChild = new Map<SessionId, SessionId>()
    for (const dispatch of this.store.listAllDispatches()) {
      if (dispatch.detached) {
        parentByChild.delete(dispatch.workerSessionId)
      } else if (dispatch.coordinatorSessionId !== dispatch.workerSessionId) {
        parentByChild.set(dispatch.workerSessionId, dispatch.coordinatorSessionId)
      }
    }
    const edges: MeshSidebarEdge[] = []
    for (const [childSessionId, parentSessionId] of parentByChild) {
      edges.push({ childSessionId, parentSessionId })
    }
    return {
      enabled: config.enabled && config.sidebarLayout === 'nested',
      sidebarLayout: config.sidebarLayout,
      edges,
    }
  }

  private notifyOverview(...sessionIds: readonly SessionId[]): void {
    const targets = new Set<SessionId>(sessionIds)
    for (const sub of this.overviewSubscribers) {
      if (targets.has(sub.sessionId)) {
        pushStreamValue(sub, this.buildOverview(sub.sessionId))
      }
    }
    this.notifyTopology()
  }

  private notifyTopology(): void {
    if (this.topologySubscribers.size === 0) return
    const snapshot = this.buildSidebarTopology()
    const signature = topologySignature(snapshot)
    if (signature === this.lastTopologySignature) return
    this.lastTopologySignature = signature
    for (const sub of this.topologySubscribers) {
      pushStreamValue(sub, snapshot)
    }
  }
}

export default MeshService
