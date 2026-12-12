/**
 * Shared Host/Client and CLI wire types for DSH Mesh (`@deepseek-ai/dsh-harness-mesh`).
 *
 * Every interface exposed over Typert `@Remote` uses strictly plain, JSON-safe
 * structures (no `unknown`, `Map`, `Set`, or arbitrary records) so Typert
 * contract generation models both Host and Client faces cleanly.
 *
 * @module @deepseek-ai/dsh-harness-mesh/types
 */

import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** Delivery behavior when a dispatched worker wakes its coordinator. */
export type MeshWakeupPolicy = 'queue' | 'interrupt'

/** Sidebar presentation preference for Mesh sessions. */
export type MeshSidebarLayout = 'flat' | 'nested'

/** Unified permission tier enforced across harnesses (never allows privilege escalation). */
export type MeshPermissionLevel = 'read-only' | 'workspace-write' | 'danger-full-access'

/** Overall lifecycle state of a Mesh collaboration Run. */
export type MeshRunStatus = 'active' | 'completed' | 'canceled'

/** Lifecycle state of a single Task node inside a Run DAG. */
export type MeshTaskStatus = 'pending' | 'ready' | 'in_progress' | 'completed' | 'failed'

/** Execution state of one worker Dispatch attempt for a Task. */
export type MeshDispatchStatus =
  | 'starting'
  | 'running'
  | 'waiting_approval'
  | 'asking'
  | 'settled'
  | 'escalated'
  | 'stopped'

/** Category of an inter-agent Mesh mailbox message. */
export type MeshMessageType =
  | 'dispatch'
  | 'question'
  | 'reply'
  | 'worker_done'
  | 'send'
  | 'handoff'
  | 'escalation'

/** Delivery state of a Mesh mailbox message. */
export type MeshMessageStatus = 'queued' | 'delivered' | 'answered'

/** Isolated Git worktree attached to a dispatched worker Session. */
export interface MeshWorktreeInfo {
  /** Absolute path of the isolated checkout directory. */
  readonly path: string
  /** Branch created for this worker checkout (for example `dshm/auth-api`). */
  readonly branch: string
  /** Canonical root directory of the source Git repository. */
  readonly repoRoot: string
}

/** Pending tool approval summary bubbled from a background worker to its coordinator. */
export interface MeshPendingApproval {
  /** Session-local approval request id. */
  readonly id: string
  /** Tool name awaiting user approval. */
  readonly toolName: string
  /** Human-readable approval prompt summary. */
  readonly reason: string
  /** Epoch milliseconds when the approval was requested. */
  readonly askedAt: number
}

/** A collaboration Run coordinating one or more Tasks under a coordinator Session. */
export interface MeshRun {
  /** Unique Run identifier (`run_...`). */
  readonly id: string
  /** High-level objective describing the collaboration Run. */
  readonly objective: string
  /** Session acting as the coordinator for this Run. */
  readonly coordinatorSessionId: SessionId
  /** Current Run status. */
  readonly status: MeshRunStatus
  /** Creation timestamp (epoch ms). */
  readonly createdAt: number
  /** Last update timestamp (epoch ms). */
  readonly updatedAt: number
}

/** One Tracked unit of work inside a Run DAG (may span retries across Dispatches). */
export interface MeshTask {
  /** Unique Task identifier (`task_...`). */
  readonly id: string
  /** Owning Run identifier. */
  readonly runId: string
  /** Concise short title displayed in lists and UI. */
  readonly title: string
  /** Full task specification handed to the assigned worker. */
  readonly spec: string
  /** Upstream Task ids that must reach `completed` before this Task becomes `ready`. */
  readonly deps: readonly string[]
  /** Current Task lifecycle state. */
  readonly status: MeshTaskStatus
  /** Optional progress or handoff note recorded via `task update`. */
  readonly note?: string
  /** Final outcome summary from the settled Dispatch. */
  readonly summary?: string
  /** Consecutive failure/escalation count used by the 3-strike circuit breaker. */
  readonly consecutiveFailures: number
  /** Currently active or latest Dispatch id assigned to this Task. */
  readonly activeDispatchId?: string
  /** Creation timestamp (epoch ms). */
  readonly createdAt: number
  /** Last update timestamp (epoch ms). */
  readonly updatedAt: number
}

/** One concrete execution attempt assigning a Task to a first-class worker Session. */
export interface MeshDispatch {
  /** Unique Dispatch identifier (`disp_...`). */
  readonly id: string
  /** Owning Run identifier. */
  readonly runId: string
  /** Target Task identifier. */
  readonly taskId: string
  /** Coordinator Session expecting reports/questions from this Dispatch. */
  readonly coordinatorSessionId: SessionId
  /** First-class Workspace Session executing the work. */
  readonly workerSessionId: SessionId
  /** Harness factory id (`claude-code`, `codex`, `antigravity`, `standard`, ...). */
  readonly harness: string
  /** Optional model override chosen at dispatch time. */
  readonly model?: string
  /** Concise task title for display. */
  readonly title: string
  /** Effective working directory of the worker Session. */
  readonly cwd: string
  /** Present when `--worktree new-child` provisioned an isolated Git checkout. */
  readonly worktree?: MeshWorktreeInfo
  /** Enforced permission preset ceiling when specified. */
  readonly permission?: MeshPermissionLevel
  /** Whether worker completion/question wakes the coordinator via queue or interrupt. */
  readonly wakeupPolicy: MeshWakeupPolicy
  /** Delegation depth (`1` for direct child of root). */
  readonly depth: number
  /** Prior Dispatch id when created via `--retry-of`. */
  readonly retryOf?: string
  /** Current Dispatch lifecycle state. */
  readonly status: MeshDispatchStatus
  /** Final outcome reported by `dshm done`. */
  readonly outcome?: 'succeeded' | 'failed'
  /** Diagnostic stop reason recorded by `dshm stop` or Watchdog escalation. */
  readonly stopReason?: string
  /** Final summary report submitted via `dshm done`. */
  readonly report?: string
  /** Files reported modified by the worker on settlement. */
  readonly filesModified?: readonly string[]
  /** Active approval request when `status === 'waiting_approval'`. */
  readonly pendingApproval?: MeshPendingApproval
  /** Whether stale reports/questions from this Dispatch are rejected by the Host. */
  readonly fenced: boolean
  /** When true, human user detached this session from parent reporting. */
  readonly detached: boolean
  /** Creation timestamp (epoch ms). */
  readonly createdAt: number
  /** Last state change timestamp (epoch ms). */
  readonly updatedAt: number
  /** Settlement timestamp (epoch ms). */
  readonly settledAt?: number
}

/** One durable inter-agent mailbox message routed through MeshService. */
export interface MeshMessage {
  /** Unique message identifier (`msg_...`). */
  readonly id: string
  /** Associated Run identifier. */
  readonly runId: string
  /** Associated Dispatch identifier, when applicable. */
  readonly dispatchId?: string
  /** Associated Task identifier, when applicable. */
  readonly taskId?: string
  /** Semantic category of the message. */
  readonly type: MeshMessageType
  /** Sending Session identity. */
  readonly fromSessionId: SessionId
  /** Sending Dispatch id when sent by a worker. */
  readonly fromDispatchId?: string
  /** Receiving Session identity. */
  readonly toSessionId: SessionId
  /** Concise one-line subject. */
  readonly subject: string
  /** Full body delivered inside the envelope. */
  readonly body: string
  /** Parent question message id when `type === 'reply'`. */
  readonly inReplyTo?: string
  /** Delivery and answer status. */
  readonly status: MeshMessageStatus
  /** Outcome attached to `worker_done` messages. */
  readonly outcome?: 'succeeded' | 'failed'
  /** Modified file paths attached to `worker_done` messages. */
  readonly filesModified?: readonly string[]
  /** Dependent Task ids that became `ready` upon completion. */
  readonly newlyReadyTasks?: readonly string[]
  /** Creation timestamp (epoch ms). */
  readonly createdAt: number
  /** Delivery timestamp (epoch ms). */
  readonly deliveredAt?: number
  /** Answer timestamp (epoch ms) for questions. */
  readonly answeredAt?: number
}

/** Idempotency record preventing duplicate side effects on retried CLI requests. */
export interface MeshMutationReceipt {
  /** Composite lookup key `${callerSessionId}:${action}:${requestId}`. */
  readonly key: string
  /** Caller-supplied request identifier. */
  readonly requestId: string
  /** Calling Session identity. */
  readonly callerSessionId: SessionId
  /** Mutating action verb. */
  readonly action: string
  /** Serialized JSON result replayed on duplicate requests. */
  readonly resultJson: string
  /** Creation timestamp (epoch ms). */
  readonly createdAt: number
}

/** Persisted configuration controlling DSH Mesh behavior. */
export interface MeshConfig {
  /** Master switch enabling per-session identity/instruction injection and orchestration tools. */
  readonly enabled: boolean
  /** Maximum active (`starting`, `running`, `waiting_approval`, `asking`) workers per coordinator tree. */
  readonly maxActiveWorkers: number
  /** Maximum recursive delegation depth (`1` permits direct children only). */
  readonly maxDepth: number
  /** Idle seconds before settled external worker driver processes are released (`0` disables auto-release). */
  readonly idleReleaseSeconds: number
  /** Sidebar presentation layout (`flat` default; `nested` reserved for tree grouping). */
  readonly sidebarLayout: MeshSidebarLayout
}

/** Partial settings update submitted from Settings -> DSH Mesh. */
export interface MeshConfigUpdate {
  readonly enabled?: boolean
  readonly maxActiveWorkers?: number
  readonly maxDepth?: number
  readonly idleReleaseSeconds?: number
  readonly sidebarLayout?: MeshSidebarLayout
}

/** Readiness description of one available harness engine for orchestration. */
export interface MeshEngineInfo {
  /** Factory identifier (`standard`, `claude-code`, `codex`, `antigravity`, ...). */
  readonly id: string
  /** Display name of the engine. */
  readonly name: string
  /** Local availability status. */
  readonly status: 'ready' | 'needs-auth' | 'missing' | 'error'
  /** Optional diagnostic summary. */
  readonly detail?: string
  /** Optional default model id. */
  readonly defaultModel?: string
}

/** Live Mesh overview projected to the Conversation UI for one Session. */
export interface MeshSessionOverview {
  /** Target Session identity observed by the UI. */
  readonly sessionId: SessionId
  /** Whether Mesh orchestration is enabled globally. */
  readonly enabled: boolean
  /** Configured sidebar layout preference. */
  readonly sidebarLayout: MeshSidebarLayout
  /** Most recent active Run led by this Session, when any. */
  readonly activeRun?: MeshRun
  /** Dispatches owned by this Session as coordinator, newest last. */
  readonly workers: readonly MeshDispatch[]
  /** Tasks belonging to `activeRun`, when any. */
  readonly tasks: readonly MeshTask[]
  /** Most recent Dispatch assigning work TO this Session, when acting as a worker. */
  readonly inbound?: MeshDispatch
  /** Optional display hint for the coordinator session. */
  readonly coordinatorTitle?: string
  /** Number of unanswered questions waiting on this coordinator Session. */
  readonly pendingQuestionsCount: number
  /** Snapshot emission timestamp (epoch ms). */
  readonly updatedAt: number
}

/** Parent-child edge linking a delegated Mesh worker Session to its coordinator Session. */
export interface MeshSidebarEdge {
  /** Child worker Session identity. */
  readonly childSessionId: SessionId
  /** Owning coordinator parent Session identity. */
  readonly parentSessionId: SessionId
}

/** Live sidebar nesting configuration and active coordinator-worker edges. */
export interface MeshSidebarTopology {
  /** Whether nested sidebar presentation is active (`enabled && sidebarLayout === 'nested'`). */
  readonly enabled: boolean
  /** Configured sidebar layout preference. */
  readonly sidebarLayout: MeshSidebarLayout
  /** Direct parent-child edges for non-detached worker Sessions. */
  readonly edges: readonly MeshSidebarEdge[]
}

/** One compact bounded transcript row extracted from a Session V4 log. */
export interface MeshTranscriptEntry {
  /** Zero-based V4 Session event sequence number. */
  readonly seq: number
  /** Event timestamp (epoch ms). */
  readonly time: number
  /** Entry role/category. */
  readonly kind: 'user' | 'assistant' | 'tool_call' | 'tool_result'
  /** Human-readable text summary or message content. */
  readonly text: string
  /** Tool name when `kind === 'tool_call'`. */
  readonly toolName?: string
  /** Whether a `tool_result` failed. */
  readonly isError?: boolean
}

/** Paginated V4 transcript slice returned by `dshm read`. */
export interface MeshTranscriptPage {
  /** Inspected Dispatch identifier. */
  readonly dispatchId: string
  /** Target worker Session identity. */
  readonly sessionId: SessionId
  /** Current Dispatch status. */
  readonly status: MeshDispatchStatus
  /** Live agent state (`offline` when not currently mounted in memory). */
  readonly liveAgentStatus: 'idle' | 'running' | 'offline'
  /** Transcript entries starting at or after the requested cursor. */
  readonly entries: readonly MeshTranscriptEntry[]
  /** Next sequence offset cursor to pass on subsequent incremental reads. */
  readonly nextCursor: number
  /** Whether additional entries remain after this page. */
  readonly hasMore: boolean
}

/** Result returned to the caller immediately on `dshm dispatch`. */
export interface MeshDispatchReceipt {
  readonly runId: string
  readonly taskId: string
  readonly dispatchId: string
  readonly workerSessionId: SessionId
  readonly harness: string
  readonly status: MeshDispatchStatus
  readonly cwd: string
  readonly worktree?: MeshWorktreeInfo
  readonly wakeupPolicy: MeshWakeupPolicy
  readonly reusedSession: boolean
}

/** Result returned on `dshm done`. */
export interface MeshDoneResult {
  readonly dispatch: MeshDispatch
  readonly task: MeshTask
  readonly newlyReadyTasks: readonly MeshTask[]
  readonly message: MeshMessage
}

/** Result returned on `dshm ask`. */
export interface MeshAskResult {
  readonly dispatch: MeshDispatch
  readonly message: MeshMessage
}

/** Result returned on `dshm reply` or `dshm send`. */
export interface MeshSendResult {
  readonly message: MeshMessage
  readonly targetSessionId: SessionId
  readonly interrupted: boolean
  readonly resumedFromCold: boolean
}

/** Result returned on `dshm handoff`. */
export interface MeshHandoffResult {
  readonly targetSessionId: SessionId
  readonly harness: string
  readonly message: MeshMessage
}

/** Result returned by `dshm show`. */
export interface MeshDispatchDetails {
  readonly dispatch: MeshDispatch
  readonly task?: MeshTask
  readonly run?: MeshRun
  readonly liveAgentStatus: 'idle' | 'running' | 'offline'
  readonly messages: readonly MeshMessage[]
}

/** Request payload accepted over the local Mesh IPC socket from `dshm` CLI. */
export type MeshIpcCommand =
  | { readonly action: 'guide' }
  | { readonly action: 'engines' }
  | { readonly action: 'run-create'; readonly objective: string; readonly requestId?: string }
  | { readonly action: 'run-list' }
  | { readonly action: 'run-show'; readonly runId?: string }
  | {
    readonly action: 'task-create'
    readonly runId?: string
    readonly title?: string
    readonly spec: string
    readonly deps?: readonly string[]
    readonly requestId?: string
  }
  | { readonly action: 'task-list'; readonly runId?: string; readonly readyOnly?: boolean }
  | {
    readonly action: 'task-update'
    readonly taskId: string
    readonly status?: MeshTaskStatus
    readonly note?: string
    readonly requestId?: string
  }
  | {
    readonly action: 'dispatch'
    readonly harness?: string
    readonly model?: string
    readonly taskId?: string
    readonly runId?: string
    readonly title?: string
    readonly spec?: string
    readonly deps?: readonly string[]
    readonly worktree?: 'current' | 'new-child'
    readonly worktreeName?: string
    readonly baseRef?: string
    readonly sessionId?: string
    readonly permission?: MeshPermissionLevel
    readonly wakeup?: MeshWakeupPolicy
    readonly retryOf?: string
    readonly requestId?: string
  }
  | {
    readonly action: 'done'
    readonly dispatchId?: string
    readonly outcome: 'succeeded' | 'failed'
    readonly summary?: string
    readonly body: string
    readonly filesModified?: readonly string[]
    readonly requestId?: string
  }
  | {
    readonly action: 'ask'
    readonly dispatchId?: string
    readonly question: string
    readonly requestId?: string
  }
  | {
    readonly action: 'reply'
    readonly messageId: string
    readonly body: string
    readonly interrupt?: boolean
    readonly requestId?: string
  }
  | {
    readonly action: 'send'
    readonly to: string
    readonly subject?: string
    readonly body: string
    readonly interrupt?: boolean
    readonly requestId?: string
  }
  | {
    readonly action: 'handoff'
    readonly harness?: string
    readonly model?: string
    readonly sessionId?: string
    readonly title?: string
    readonly body: string
    readonly worktree?: 'current' | 'new-child'
    readonly worktreeName?: string
    readonly permission?: MeshPermissionLevel
    readonly requestId?: string
  }
  | { readonly action: 'list'; readonly runId?: string; readonly activeOnly?: boolean }
  | { readonly action: 'show'; readonly dispatchId: string }
  | { readonly action: 'read'; readonly dispatchId: string; readonly cursor?: number; readonly limit?: number }
  | { readonly action: 'inbox'; readonly limit?: number }
  | { readonly action: 'stop'; readonly dispatchId: string; readonly reason?: string; readonly requestId?: string }

/** Authenticated envelope sent by `dshm` over the local Unix/Windows IPC channel. */
export interface MeshIpcEnvelope {
  readonly token: string
  readonly command: MeshIpcCommand
}

/** Response envelope returned over the local IPC channel. */
export type MeshIpcResponse =
  | { readonly ok: true; readonly result: unknown }
  | { readonly ok: false; readonly code: string; readonly message: string }

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    'mesh/disabled': { readonly reason: string }
    'mesh/not-found': { readonly entity: string; readonly id: string }
    'mesh/invalid-request': { readonly reason: string }
    'mesh/unauthorized': { readonly reason: string }
    'mesh/limit-reached': { readonly limit: number; readonly active: number }
    'mesh/conflict': { readonly reason: string }
  }
}
