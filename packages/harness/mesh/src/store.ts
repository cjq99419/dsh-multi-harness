/**
 * Durable single-writer store for DSH Mesh orchestration state.
 *
 * Persists Runs, Tasks, Dispatches, Messages, MutationReceipts, and MeshConfig
 * via `ctx.storageDomain` when available, with an automatic in-memory fallback
 * for minimal test contexts. All mutations execute inside `withLock()`.
 *
 * @module @deepseek-ai/dsh-harness-mesh/store
 */

import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { defineDomain, domainTable, type Domain, type KvTable } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'
import type {
  MeshConfig,
  MeshConfigUpdate,
  MeshDispatch,
  MeshMessage,
  MeshMutationReceipt,
  MeshRun,
  MeshTask,
} from './types.ts'

const CONFIG_KEY = 'mesh'
const MAX_STORED_RECEIPTS = 500

/** Default Mesh configuration before user overrides are saved. */
export const DEFAULT_MESH_CONFIG: MeshConfig = {
  enabled: true,
  maxActiveWorkers: 6,
  maxDepth: 2,
  idleReleaseSeconds: 60,
  sidebarLayout: 'flat',
}

const sessionIdSchema = z.custom<SessionId>(value => typeof value === 'string' && value.length > 0)

const runSchema: z.ZodType<MeshRun> = z.object({
  id: z.string().min(1),
  objective: z.string(),
  coordinatorSessionId: sessionIdSchema,
  status: z.enum(['active', 'completed', 'canceled']),
  createdAt: z.number(),
  updatedAt: z.number(),
})

const taskSchema: z.ZodType<MeshTask> = z.object({
  id: z.string().min(1),
  runId: z.string().min(1),
  title: z.string(),
  spec: z.string(),
  deps: z.array(z.string()).readonly(),
  status: z.enum(['pending', 'ready', 'in_progress', 'completed', 'failed']),
  note: z.string().exactOptional(),
  summary: z.string().exactOptional(),
  consecutiveFailures: z.number().int().nonnegative(),
  activeDispatchId: z.string().exactOptional(),
  createdAt: z.number(),
  updatedAt: z.number(),
})

const worktreeSchema = z.object({
  path: z.string().min(1),
  branch: z.string().min(1),
  repoRoot: z.string().min(1),
})

const pendingApprovalSchema = z.object({
  id: z.string().min(1),
  toolName: z.string(),
  reason: z.string(),
  askedAt: z.number(),
})

const dispatchSchema: z.ZodType<MeshDispatch> = z.object({
  id: z.string().min(1),
  runId: z.string().min(1),
  taskId: z.string().min(1),
  coordinatorSessionId: sessionIdSchema,
  workerSessionId: sessionIdSchema,
  harness: z.string().min(1),
  model: z.string().exactOptional(),
  title: z.string(),
  cwd: z.string(),
  worktree: worktreeSchema.exactOptional(),
  permission: z.enum(['read-only', 'workspace-write', 'danger-full-access']).exactOptional(),
  wakeupPolicy: z.enum(['queue', 'interrupt']),
  depth: z.number().int().nonnegative(),
  retryOf: z.string().exactOptional(),
  status: z.enum([
    'starting',
    'running',
    'waiting_approval',
    'asking',
    'settled',
    'escalated',
    'stopped',
  ]),
  outcome: z.enum(['succeeded', 'failed']).exactOptional(),
  stopReason: z.string().exactOptional(),
  report: z.string().exactOptional(),
  filesModified: z.array(z.string()).readonly().exactOptional(),
  pendingApproval: pendingApprovalSchema.exactOptional(),
  fenced: z.boolean(),
  detached: z.boolean(),
  createdAt: z.number(),
  updatedAt: z.number(),
  settledAt: z.number().exactOptional(),
})

const messageSchema: z.ZodType<MeshMessage> = z.object({
  id: z.string().min(1),
  runId: z.string().min(1),
  dispatchId: z.string().exactOptional(),
  taskId: z.string().exactOptional(),
  type: z.enum(['dispatch', 'question', 'reply', 'worker_done', 'send', 'handoff', 'escalation']),
  fromSessionId: sessionIdSchema,
  fromDispatchId: z.string().exactOptional(),
  toSessionId: sessionIdSchema,
  subject: z.string(),
  body: z.string(),
  inReplyTo: z.string().exactOptional(),
  status: z.enum(['queued', 'delivered', 'answered']),
  outcome: z.enum(['succeeded', 'failed']).exactOptional(),
  filesModified: z.array(z.string()).readonly().exactOptional(),
  newlyReadyTasks: z.array(z.string()).readonly().exactOptional(),
  createdAt: z.number(),
  deliveredAt: z.number().exactOptional(),
  answeredAt: z.number().exactOptional(),
})

const receiptSchema: z.ZodType<MeshMutationReceipt> = z.object({
  key: z.string().min(1),
  requestId: z.string().min(1),
  callerSessionId: sessionIdSchema,
  action: z.string().min(1),
  resultJson: z.string(),
  createdAt: z.number(),
})

const configSchema: z.ZodType<MeshConfig> = z.object({
  enabled: z.boolean(),
  maxActiveWorkers: z.number().int().positive(),
  maxDepth: z.number().int().nonnegative(),
  idleReleaseSeconds: z.number().int().nonnegative(),
  sidebarLayout: z.enum(['flat', 'nested']),
})

const harnessMeshDomain = defineDomain({
  name: 'harness_mesh',
  version: 1,
  layout: 'per-record',
  invalidRecords: 'backup-and-skip',
  tables: {
    runs: domainTable<string, MeshRun>(runSchema),
    tasks: domainTable<string, MeshTask>(taskSchema),
    dispatches: domainTable<string, MeshDispatch>(dispatchSchema),
    messages: domainTable<string, MeshMessage>(messageSchema),
    receipts: domainTable<string, MeshMutationReceipt>(receiptSchema),
    config: domainTable<string, MeshConfig>(configSchema),
  },
})

/** Active Dispatch states whose underlying worker is considered currently occupying a slot. */
export const ACTIVE_DISPATCH_STATUSES = new Set<MeshDispatch['status']>([
  'starting',
  'running',
  'waiting_approval',
  'asking',
])

/** Backing table wrapper delegating writes to storageDomain when mounted. */
class TableMap<V> {
  private readonly items = new Map<string, V>()
  private backing: KvTable<string, V> | undefined

  bind(table: KvTable<string, V>): void {
    this.backing = table
    this.items.clear()
    for (const [key, value] of table.entries()) {
      this.items.set(key, value)
    }
  }

  unbind(): void {
    this.backing = undefined
    this.items.clear()
  }

  get(key: string): V | undefined {
    return this.items.get(key)
  }

  values(): IterableIterator<V> {
    return this.items.values()
  }

  get size(): number {
    return this.items.size
  }

  async put(key: string, value: V): Promise<void> {
    this.items.set(key, value)
    if (this.backing !== undefined) {
      await this.backing.put(key, value)
    }
  }

  async delete(key: string): Promise<void> {
    this.items.delete(key)
    if (this.backing !== undefined) {
      await this.backing.delete(key)
    }
  }
}

/** Durable single-writer persistence store for Mesh Runs, Tasks, Dispatches, Messages, Receipts, and Config. */
export class MeshStore {
  private domain: Domain<typeof harnessMeshDomain> | undefined
  private readonly runs = new TableMap<MeshRun>()
  private readonly tasks = new TableMap<MeshTask>()
  private readonly dispatches = new TableMap<MeshDispatch>()
  private readonly messages = new TableMap<MeshMessage>()
  private readonly receipts = new TableMap<MeshMutationReceipt>()
  private readonly configTable = new TableMap<MeshConfig>()
  private mutationQueue: Promise<void> = Promise.resolve()

  /**
   * Open the underlying storage domain when `ctx.storageDomain` is mounted.
   * @param ctx - Host Cordis context.
   */
  async open(ctx: Context): Promise<void> {
    const storage = ctx.get('storageDomain')
    if (storage === undefined) return
    const domain = await storage.open(harnessMeshDomain)
    this.domain = domain
    this.runs.bind(domain.table('runs'))
    this.tasks.bind(domain.table('tasks'))
    this.dispatches.bind(domain.table('dispatches'))
    this.messages.bind(domain.table('messages'))
    this.receipts.bind(domain.table('receipts'))
    this.configTable.bind(domain.table('config'))
  }

  /** Close the storage domain and clear in-memory caches. */
  async close(): Promise<void> {
    const domain = this.domain
    this.domain = undefined
    this.runs.unbind()
    this.tasks.unbind()
    this.dispatches.unbind()
    this.messages.unbind()
    this.receipts.unbind()
    this.configTable.unbind()
    await domain?.close()
  }

  /**
   * Execute an asynchronous mutation step strictly serialized behind earlier mutations.
   * @param fn - Mutation callback to run atomically.
   * @returns Result resolved by `fn`.
   */
  withLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.mutationQueue.then(fn, fn)
    this.mutationQueue = next.then(() => undefined, () => undefined)
    return next
  }

  /**
   * Read the current Mesh configuration (defaulting safely when absent).
   * @returns Current persisted or default Mesh configuration.
   */
  getConfig(): MeshConfig {
    return this.configTable.get(CONFIG_KEY) ?? DEFAULT_MESH_CONFIG
  }

  /**
   * Validate, persist, and return updated Mesh configuration.
   * @param update - Partial Mesh configuration update fields.
   * @returns Validated persisted Mesh configuration.
   */
  async saveConfig(update: MeshConfigUpdate): Promise<MeshConfig> {
    const prev = this.getConfig()
    const next: MeshConfig = {
      enabled: update.enabled ?? prev.enabled,
      maxActiveWorkers: normalizeBoundedInt(update.maxActiveWorkers, prev.maxActiveWorkers, 1, 64),
      maxDepth: normalizeBoundedInt(update.maxDepth, prev.maxDepth, 0, 8),
      idleReleaseSeconds: normalizeBoundedInt(update.idleReleaseSeconds, prev.idleReleaseSeconds, 0, 3600),
      sidebarLayout: update.sidebarLayout ?? prev.sidebarLayout,
    }
    await this.configTable.put(CONFIG_KEY, next)
    return next
  }

  /**
   * Reconcile unsettled in-flight Dispatches after a Host restart.
   * Live subprocesses from a previous Host process no longer exist, so
   * unfinished active Dispatches become fenced/escalated and their Tasks roll
   * back to `ready` instead of stalling coordinators.
   * @returns Escalated Dispatches recovered during startup reconciliation.
   */
  async reconcileAfterRestart(): Promise<readonly MeshDispatch[]> {
    const now = Date.now()
    const escalated: MeshDispatch[] = []
    for (const dispatch of [...this.dispatches.values()]) {
      if (
        dispatch.status !== 'starting'
        && dispatch.status !== 'running'
        && dispatch.status !== 'waiting_approval'
      ) {
        continue
      }
      const nextDispatch: MeshDispatch = {
        ...dispatch,
        status: 'escalated',
        stopReason: 'host_restarted',
        fenced: true,
        updatedAt: now,
        settledAt: now,
      }
      await this.dispatches.put(nextDispatch.id, nextDispatch)
      escalated.push(nextDispatch)

      const task = this.tasks.get(dispatch.taskId)
      if (task !== undefined && task.status === 'in_progress' && task.activeDispatchId === dispatch.id) {
        const nextTask: MeshTask = {
          ...task,
          status: 'ready',
          updatedAt: now,
        }
        await this.tasks.put(nextTask.id, nextTask)
      }
    }
    return escalated
  }

  /**
   * Look up a Run by identifier.
   * @param runId - Run identifier.
   * @returns Matching Run when found.
   */
  getRun(runId: string): MeshRun | undefined {
    return this.runs.get(runId)
  }

  /**
   * List Runs, optionally filtered to one coordinator Session, oldest first.
   * @param coordinatorSessionId - Optional coordinator Session filter.
   * @returns Matching Runs ordered by creation time.
   */
  listRuns(coordinatorSessionId?: SessionId): readonly MeshRun[] {
    const all = [...this.runs.values()]
    const filtered = coordinatorSessionId === undefined
      ? all
      : all.filter(run => run.coordinatorSessionId === coordinatorSessionId)
    return filtered.sort((a, b) => a.createdAt - b.createdAt)
  }

  /**
   * Persist or update a Run record.
   * @param run - Run record to store.
   */
  async putRun(run: MeshRun): Promise<void> {
    await this.runs.put(run.id, run)
  }

  /**
   * Look up a Task by identifier.
   * @param taskId - Task identifier.
   * @returns Matching Task when found.
   */
  getTask(taskId: string): MeshTask | undefined {
    return this.tasks.get(taskId)
  }

  /**
   * List all Tasks belonging to a Run, oldest first.
   * @param runId - Owning Run identifier.
   * @returns Tasks in the Run ordered by creation time.
   */
  listTasksByRun(runId: string): readonly MeshTask[] {
    return [...this.tasks.values()]
      .filter(task => task.runId === runId)
      .sort((a, b) => a.createdAt - b.createdAt)
  }

  /**
   * Persist or update a Task record.
   * @param task - Task record to store.
   */
  async putTask(task: MeshTask): Promise<void> {
    await this.tasks.put(task.id, task)
  }

  /**
   * Look up a Dispatch by identifier.
   * @param dispatchId - Dispatch identifier.
   * @returns Matching Dispatch when found.
   */
  getDispatch(dispatchId: string): MeshDispatch | undefined {
    return this.dispatches.get(dispatchId)
  }

  /**
   * List every stored Dispatch ordered by creation time.
   * @returns All stored Dispatches.
   */
  listAllDispatches(): readonly MeshDispatch[] {
    return [...this.dispatches.values()].sort((a, b) => a.createdAt - b.createdAt)
  }

  /**
   * List all Dispatches belonging to a Run, oldest first.
   * @param runId - Owning Run identifier.
   * @returns Dispatches in the Run.
   */
  listDispatchesByRun(runId: string): readonly MeshDispatch[] {
    return [...this.dispatches.values()]
      .filter(d => d.runId === runId)
      .sort((a, b) => a.createdAt - b.createdAt)
  }

  /**
   * List Dispatches initiated by a coordinator Session, oldest first.
   * @param coordinatorSessionId - Coordinator Session identifier.
   * @returns Coordinator Dispatches ordered by creation time.
   */
  listDispatchesByCoordinator(coordinatorSessionId: SessionId): readonly MeshDispatch[] {
    return [...this.dispatches.values()]
      .filter(d => d.coordinatorSessionId === coordinatorSessionId)
      .sort((a, b) => a.createdAt - b.createdAt)
  }

  /**
   * List Dispatches targeting a worker Session, oldest first.
   * @param workerSessionId - Worker Session identifier.
   * @returns Worker Dispatches ordered by creation time.
   */
  listDispatchesForWorker(workerSessionId: SessionId): readonly MeshDispatch[] {
    return [...this.dispatches.values()]
      .filter(d => d.workerSessionId === workerSessionId)
      .sort((a, b) => a.createdAt - b.createdAt)
  }

  /**
   * Find the newest Dispatch for a worker Session, optionally restricted to active unfenced attempts.
   * @param workerSessionId - Worker Session identifier.
   * @param activeOnly - When true, skip settled or fenced attempts.
   * @returns Latest matching Dispatch when present.
   */
  findLatestDispatchForWorker(workerSessionId: SessionId, activeOnly = false): MeshDispatch | undefined {
    const list = this.listDispatchesForWorker(workerSessionId)
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const candidate = list[i]
      if (candidate === undefined) continue
      if (!activeOnly || (!candidate.fenced && ACTIVE_DISPATCH_STATUSES.has(candidate.status))) {
        return candidate
      }
    }
    return undefined
  }

  /**
   * Persist or update a Dispatch record.
   * @param dispatch - Dispatch record to store.
   */
  async putDispatch(dispatch: MeshDispatch): Promise<void> {
    await this.dispatches.put(dispatch.id, dispatch)
  }

  /**
   * Look up a Message by identifier.
   * @param messageId - Message identifier.
   * @returns Matching Message when found.
   */
  getMessage(messageId: string): MeshMessage | undefined {
    return this.messages.get(messageId)
  }

  /**
   * List Messages sent by or addressed to a Session, oldest first.
   * @param sessionId - Session identifier.
   * @returns Matching Messages ordered by creation time.
   */
  listMessagesForSession(sessionId: SessionId): readonly MeshMessage[] {
    return [...this.messages.values()]
      .filter(m => m.toSessionId === sessionId || m.fromSessionId === sessionId)
      .sort((a, b) => a.createdAt - b.createdAt)
  }

  /**
   * List Messages linked to a Dispatch, oldest first.
   * @param dispatchId - Dispatch identifier.
   * @returns Matching Messages ordered by creation time.
   */
  listMessagesForDispatch(dispatchId: string): readonly MeshMessage[] {
    return [...this.messages.values()]
      .filter(m => m.dispatchId === dispatchId || m.fromDispatchId === dispatchId)
      .sort((a, b) => a.createdAt - b.createdAt)
  }

  /**
   * Persist or update a Message record.
   * @param message - Message record to store.
   */
  async putMessage(message: MeshMessage): Promise<void> {
    await this.messages.put(message.id, message)
  }

  /**
   * Look up a cached idempotency receipt by caller, action, and request id.
   * @param callerSessionId - Calling Session identifier.
   * @param action - Mutating command action.
   * @param requestId - Caller-supplied idempotency key.
   * @returns Cached receipt when found.
   */
  getReceipt(callerSessionId: SessionId, action: string, requestId: string): MeshMutationReceipt | undefined {
    const key = receiptKey(callerSessionId, action, requestId)
    return this.receipts.get(key)
  }

  /**
   * Record a mutating command idempotency receipt, pruning the oldest entries beyond the cache limit.
   * @param callerSessionId - Calling Session identifier.
   * @param action - Mutating command action.
   * @param requestId - Caller-supplied idempotency key.
   * @param resultJson - Serialized JSON response payload.
   */
  async putReceipt(
    callerSessionId: SessionId,
    action: string,
    requestId: string,
    resultJson: string,
  ): Promise<void> {
    const key = receiptKey(callerSessionId, action, requestId)
    const entry: MeshMutationReceipt = {
      key,
      requestId,
      callerSessionId,
      action,
      resultJson,
      createdAt: Date.now(),
    }
    await this.receipts.put(key, entry)
    if (this.receipts.size > MAX_STORED_RECEIPTS) {
      const sorted = [...this.receipts.values()].sort((a, b) => a.createdAt - b.createdAt)
      const excess = sorted.length - MAX_STORED_RECEIPTS
      for (let i = 0; i < excess; i += 1) {
        const old = sorted[i]
        if (old !== undefined) await this.receipts.delete(old.key)
      }
    }
  }
}

function receiptKey(callerSessionId: SessionId, action: string, requestId: string): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([callerSessionId, action, requestId]))
    .digest('hex')
    .slice(0, 32)
  return `rcpt_${digest}`
}

function normalizeBoundedInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  const n = Math.trunc(value)
  if (n < min) return min
  if (n > max) return max
  return n
}
