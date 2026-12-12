/**
 * Generic harness protocol.
 *
 * The DSH frontend, the session kernel, and every harness driver speak only
 * this contract. A driver owns its native agent loop, prompt/context, tools,
 * approvals, permissions, models, commands, title policy, and durable state.
 * The kernel owns session identity, persistence, transport, cancellation, and
 * the durable event log. Neither side reads the other's implementation.
 *
 * The protocol is deliberately transport-neutral: a driver may wrap an
 * in-process SDK, a CLI, an ACP server, or a remote service. Events are the
 * only behavior the frontend renders.
 *
 * @packageDocumentation
 */

/** Version of the wire/event contract. Bump on incompatible event changes. */
export const HARNESS_PROTOCOL_VERSION = 1

/** Deterministic fallback title a driver may use before its harness supplies one. */
export function fallbackHarnessTitle(text: string): string {
  const line = text.split('\n').map(part => part.trim()).find(part => part !== '')
  if (line === undefined) return 'New session'
  return line.length > 32 ? `${line.slice(0, 31)}…` : line
}

/** Stable driver identity stored on a session (for example `standard`, `claude-code`, `codex`). */
export type HarnessId = string

/** Driver-owned session identity. Opaque to the kernel and frontend. */
export type HarnessSessionId = string

/** Identity of one pending approval request. */
export type HarnessRequestId = string

/** Identity of one tool call inside a turn. */
export type HarnessToolCallId = string

/** Identity of one turn. */
export type HarnessTurnId = string

/** Capabilities a driver advertises to the frontend and kernel. */
export interface HarnessCapabilities {
  /** The driver owns and applies its own system prompt and context; the host injects none. */
  readonly prompt: boolean
  /** The driver executes and reports its own tool calls. */
  readonly tools: boolean
  /** The driver can pause a turn for an approval decision. */
  readonly approvals: boolean
  /** The driver has its own permission model and exposes selectable modes. */
  readonly permissions: boolean
  /** The driver owns its model catalog and selection. */
  readonly models: boolean
  /** The driver exposes native commands (for example slash commands). */
  readonly commands: boolean
  /** The driver exposes native skills, if it has a skill surface. */
  readonly skills: boolean
  /** The driver owns session title generation. */
  readonly title: boolean
  /** The driver reports reasoning/thinking content. */
  readonly reasoning: boolean
  /** The driver reports token usage. */
  readonly usage: boolean
  /** The driver persists enough state to resume a session. */
  readonly resume: boolean
  /** The driver streams partial message deltas rather than one completed message. */
  readonly partialMessages: boolean
  /** The driver exposes MCP servers or MCP tooling. */
  readonly mcp: boolean
  /** The driver exposes subagents/teammates. */
  readonly subagents: boolean
}

/** One selectable model owned by a driver. */
export interface HarnessModel {
  /** Driver-local model id passed back to the driver. */
  readonly id: string
  /** Human-readable name for the selector. */
  readonly name: string
  /** Optional explanation shown beside the name. */
  readonly description?: string
  /** Whether this is the driver's default model. */
  readonly default?: boolean
  /** Driver-owned context capacity, when advertised. */
  readonly contextWindow?: number
  /** Selectable reasoning efforts, when the model supports them. */
  readonly reasoning?: {
    readonly efforts: readonly {
      readonly id: string
      readonly name: string
      readonly description?: string
    }[]
    readonly defaultEffort?: string
  }
}

/** One driver-owned model selection. The kernel stores it opaquely. */
export interface HarnessModelSelection {
  /** Driver-local model id. */
  readonly model: string
  /** Driver-local reasoning effort id, when applicable. */
  readonly reasoningEffort?: string
}

/** Driver-owned model catalog. */
export interface HarnessModelCatalog {
  readonly models: readonly HarnessModel[]
  /** Selection used when a new session does not name one. */
  readonly default?: HarnessModelSelection
}

/** One attachment supplied with a user turn. */
export interface HarnessAttachment {
  readonly kind: 'image' | 'file'
  readonly name?: string
  readonly mediaType?: string
  /** Local path or driver-owned reference; drivers decide what they accept. */
  readonly path?: string
  /** Inline bytes when the driver supports it; prefer `path` for large files. */
  readonly data?: Uint8Array
}

/** Text content emitted by a driver. */
export interface HarnessTextContent {
  readonly type: 'text'
  readonly text: string
}

/** Reasoning/thinking content emitted by a driver. */
export interface HarnessReasoningContent {
  readonly type: 'reasoning'
  readonly text: string
  /** Driver-specific opaque signature, when it must be replayed. */
  readonly signature?: string
}

/** Content block inside one completed assistant message. */
export type HarnessContentBlock = HarnessTextContent | HarnessReasoningContent

/** Durable state a driver needs to resume a session. Opaque to the kernel. */
export interface HarnessSessionState {
  /** Driver-native session/thread id, when one exists. */
  readonly driverSessionId?: string
  /** Working directory the driver session owns. */
  readonly cwd: string
  /** Current model selection. */
  readonly model?: HarnessModelSelection
  /** Current driver-native permission mode. */
  readonly permissionMode?: string
  /** Driver-owned opaque metadata (never interpreted by the kernel). */
  readonly metadata?: Readonly<Record<string, unknown>>
}

/** Stdio MCP server configuration injected into a harness session. */
export interface HarnessMcpServerConfig {
  /** Executable path or command name spawned by the harness. */
  readonly command: string
  /** Optional command-line arguments passed to the MCP server executable. */
  readonly args?: readonly string[]
  /** Optional environment variables passed to the MCP server process. */
  readonly env?: Readonly<Record<string, string>>
  /** When true, drivers with interactive approval hooks may auto-approve calls to this server's tools. */
  readonly autoApprove?: boolean
}

/** Input for creating a fresh driver session. */
export interface HarnessSessionCreate {
  readonly cwd: string
  readonly model?: HarnessModelSelection
  readonly permissionMode?: string
  /** Optional per-session environment variables layered onto driver child processes. */
  readonly env?: Readonly<Record<string, string>>
  /** Optional stdio MCP servers exposed to the harness session outside tool sandboxes. */
  readonly mcpServers?: Readonly<Record<string, HarnessMcpServerConfig>>
  /** Optional short system instructions appended to the driver's native session prompt. */
  readonly instructionsAppend?: string
  readonly metadata?: Readonly<Record<string, unknown>>
  readonly signal?: AbortSignal
}

/** Input for resuming an existing driver session. */
export interface HarnessSessionResume {
  readonly state: HarnessSessionState
  readonly model?: HarnessModelSelection
  readonly permissionMode?: string
  /** Optional per-session environment variables layered onto driver child processes. */
  readonly env?: Readonly<Record<string, string>>
  /** Optional stdio MCP servers exposed to the harness session outside tool sandboxes. */
  readonly mcpServers?: Readonly<Record<string, HarnessMcpServerConfig>>
  /** Optional short system instructions appended to the driver's native session prompt. */
  readonly instructionsAppend?: string
  readonly signal?: AbortSignal
}

/**
 * Merge per-session environment overrides onto a driver's base environment.
 * Prepends `PATH` entries cleanly without dropping existing directories.
 *
 * @param baseEnv - Driver-computed base environment map.
 * @param sessionEnv - Optional per-session environment additions/overrides.
 * @returns Merged environment record for child process spawning.
 */
export function mergeHarnessEnv(
  baseEnv: Readonly<Record<string, string>>,
  sessionEnv?: Readonly<Record<string, string>>,
): Record<string, string> {
  const merged: Record<string, string> = { ...baseEnv }
  if (sessionEnv === undefined) return merged
  const sep = typeof process !== 'undefined' && process.platform === 'win32' ? ';' : ':'
  for (const [rawKey, value] of Object.entries(sessionEnv)) {
    const key = rawKey.trim()
    if (key === '' || value === '') continue
    if (key === 'PATH') {
      const incoming = value.split(sep).filter(Boolean)
      const existing = (merged['PATH'] ?? '').split(sep).filter(Boolean)
      const combined = [...incoming, ...existing.filter(entry => !incoming.includes(entry))]
      if (combined.length > 0) {
        merged['PATH'] = combined.join(sep)
      }
      continue
    }
    merged[key] = value
  }
  return merged
}

/** One user turn handed to a driver. */
export interface HarnessTurnInput {
  readonly turnId: HarnessTurnId
  readonly text: string
  readonly attachments?: readonly HarnessAttachment[]
  readonly signal?: AbortSignal
}

/** One driver-native permission mode the frontend may offer. */
export interface HarnessPermissionMode {
  readonly id: string
  readonly name: string
  readonly description?: string
}

/** One selectable approval action. */
export interface HarnessApprovalOption {
  readonly id: string
  readonly label: string
  readonly kind?: 'allow' | 'deny' | 'allow-always'
}

/** A driver request for a user decision. The turn stays open until resolved. */
export interface HarnessApprovalRequest {
  readonly type: 'approval-request'
  readonly protocolVersion: typeof HARNESS_PROTOCOL_VERSION
  readonly time: number
  readonly requestId: HarnessRequestId
  readonly turnId: HarnessTurnId
  readonly callId?: HarnessToolCallId
  readonly name: string
  readonly input: unknown
  /** Optional human-readable prompt or explanation supplied by the driver. */
  readonly description?: string
  readonly options: readonly HarnessApprovalOption[]
}

/** A decision supplied by the frontend for one approval request. */
export interface HarnessApprovalDecision {
  readonly requestId: HarnessRequestId
  /** Option id the user selected. */
  readonly optionId: string
  /** Optional updated tool input supplied by an interactive decision (for example AskUserQuestion answers). */
  readonly updatedInput?: Readonly<Record<string, unknown>>
}

/** One command advertised by a driver. */
export interface HarnessCommand {
  readonly name: string
  readonly description?: string
  /** Driver-defined grouping, when advertised. */
  readonly source?: string
}

/** Base fields every driver event carries. */
interface HarnessEventBase {
  readonly protocolVersion: typeof HARNESS_PROTOCOL_VERSION
  readonly time: number
}

/** Driver session opened/resumed; carries the state the kernel persists. */
export interface HarnessSessionOpenedEvent extends HarnessEventBase {
  readonly type: 'session/opened'
  readonly state: HarnessSessionState
}

/** One user turn admitted to the durable log by the kernel. */
export interface HarnessUserMessageEvent extends HarnessEventBase {
  readonly type: 'user/message'
  readonly turnId: HarnessTurnId
  readonly text: string
  readonly attachments?: readonly HarnessAttachment[]
}

/** A turn started; the frontend may show it as running. */
export interface HarnessTurnStartedEvent extends HarnessEventBase {
  readonly type: 'turn/started'
  readonly turnId: HarnessTurnId
}

/** Incremental assistant text or reasoning. */
export interface HarnessMessageDeltaEvent extends HarnessEventBase {
  readonly type: 'message/delta'
  readonly turnId: HarnessTurnId
  readonly messageId: string
  readonly block: 'text' | 'reasoning'
  readonly delta: string
}

/** One completed assistant message. */
export interface HarnessMessageCompletedEvent extends HarnessEventBase {
  readonly type: 'message/completed'
  readonly turnId: HarnessTurnId
  readonly messageId: string
  readonly content: readonly HarnessContentBlock[]
}

/** Driver requests one tool execution/report. */
export interface HarnessToolCallEvent extends HarnessEventBase {
  readonly type: 'tool/call'
  readonly turnId: HarnessTurnId
  readonly callId: HarnessToolCallId
  readonly name: string
  readonly input: unknown
}

/** Driver reports one tool result. */
export interface HarnessToolResultEvent extends HarnessEventBase {
  readonly type: 'tool/result'
  readonly turnId: HarnessTurnId
  readonly callId: HarnessToolCallId
  readonly content: string
  readonly isError?: boolean
}

/** Driver resolved an approval request (echoed after the frontend decision). */
export interface HarnessApprovalResolvedEvent extends HarnessEventBase {
  readonly type: 'approval/resolved'
  readonly requestId: HarnessRequestId
  readonly optionId: string
}

/** Driver permission mode changed. */
export interface HarnessPermissionModeEvent extends HarnessEventBase {
  readonly type: 'permission/mode'
  readonly mode: string
}

/** Driver-reported token usage for one turn or session. */
export interface HarnessUsageEvent extends HarnessEventBase {
  readonly type: 'usage'
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly cacheReadTokens?: number
  readonly cacheWriteTokens?: number
  readonly totalTokens?: number
}

/** One turn ended. */
export interface HarnessTurnEndedEvent extends HarnessEventBase {
  readonly type: 'turn/ended'
  readonly turnId: HarnessTurnId
  readonly reason: 'completed' | 'interrupted' | 'error'
  readonly error?: string
}

/** Driver-persisted state changed (for example a new native thread id). */
export interface HarnessSessionStateEvent extends HarnessEventBase {
  readonly type: 'session/state'
  readonly state: HarnessSessionState
}

/** Driver-generated session title. */
export interface HarnessTitleEvent extends HarnessEventBase {
  readonly type: 'title'
  readonly title: string
  readonly source?: string
}

/** Driver command catalog changed. */
export interface HarnessCommandCatalogEvent extends HarnessEventBase {
  readonly type: 'commands'
  readonly commands: readonly HarnessCommand[]
}

/** Driver-owned error that did not terminate the session. */
export interface HarnessErrorEvent extends HarnessEventBase {
  readonly type: 'error'
  readonly message: string
  readonly code?: string
}

/** Driver session closed. */
export interface HarnessSessionClosedEvent extends HarnessEventBase {
  readonly type: 'session/closed'
}

/** Every event a driver may emit. */
export type HarnessEvent =
  | HarnessSessionOpenedEvent
  | HarnessUserMessageEvent
  | HarnessTurnStartedEvent
  | HarnessMessageDeltaEvent
  | HarnessMessageCompletedEvent
  | HarnessToolCallEvent
  | HarnessToolResultEvent
  | HarnessApprovalRequest
  | HarnessApprovalResolvedEvent
  | HarnessPermissionModeEvent
  | HarnessUsageEvent
  | HarnessTurnEndedEvent
  | HarnessSessionStateEvent
  | HarnessTitleEvent
  | HarnessCommandCatalogEvent
  | HarnessErrorEvent
  | HarnessSessionClosedEvent

/** One live driver session; turns are serialized by the driver. */
export interface HarnessSession {
  /** Driver-owned session id. */
  readonly sessionId: HarnessSessionId
  /** Current durable state. */
  readonly state: HarnessSessionState
  /** Execute one user turn and stream its events. */
  send(input: HarnessTurnInput): AsyncIterable<HarnessEvent>
  /** Answer one pending approval request. */
  approve(decision: HarnessApprovalDecision): Promise<void>
  /** Select a driver-owned model for the next turn. */
  selectModel(selection: HarnessModelSelection): Promise<void>
  /** Set the driver-native permission mode for the next turn. */
  setPermissionMode(mode: string): Promise<void>
  /** Cancel the current turn. */
  interrupt(): Promise<void>
  /** Close the driver session and release its resources. */
  close(): Promise<void>
}

/** User-supplied runtime overrides applied to an external harness driver. */
export interface HarnessDriverConfig {
  /** Custom CLI executable path overriding PATH / auto-discovery. */
  readonly executablePath?: string
  /** Optional API key injected into the driver's native environment variable. */
  readonly apiKey?: string
  /** Optional custom API base URL injected into the driver's native environment variable. */
  readonly baseUrl?: string
  /** Optional default model id override. */
  readonly defaultModel?: string
  /** Additional user-configured environment variables passed to the driver subprocess. */
  readonly extraEnv?: Readonly<Record<string, string>>
}

/** Health and local environment status reported by a driver. */
export interface HarnessDiagnostics {
  /** Overall readiness of this harness on the current host. */
  readonly status: 'ready' | 'needs-auth' | 'missing' | 'error'
  /** Resolved local CLI executable path, when applicable. */
  readonly executablePath?: string
  /** Detected CLI or runtime version string, when available. */
  readonly version?: string
  /** Whether local authentication or API credentials were detected. */
  readonly authenticated?: boolean
  /** Short, single-line summary of the detected auth/environment state (never raw stack traces). */
  readonly detail?: string
  /** Actionable setup or sign-in guidance when status is not `'ready'`. */
  readonly hint?: string
  /** Optional single terminal command the user can copy to install or sign in. */
  readonly commandHint?: string
  /** Optional raw technical stderr/exception output shown only on explicit expansion. */
  readonly rawError?: string
}

/** A harness implementation: the only surface the host needs. */
export interface HarnessDriver {
  readonly id: HarnessId
  readonly displayName: string
  readonly description?: string
  readonly capabilities: HarnessCapabilities
  /** Apply user-configured runtime overrides (executable path, API key, base URL, env) live. */
  configure?(config: HarnessDriverConfig): void
  /** Driver-owned model catalog. */
  models(signal?: AbortSignal): Promise<HarnessModelCatalog>
  /** Driver-native permission modes, when the driver exposes a permission surface. */
  permissionModes?(): readonly HarnessPermissionMode[]
  /** Probe local CLI/runtime installation and authentication status. */
  diagnose?(signal?: AbortSignal): Promise<HarnessDiagnostics>
  /** Create a fresh session. */
  create(input: HarnessSessionCreate): Promise<HarnessSession>
  /** Resume a persisted session. */
  resume(input: HarnessSessionResume): Promise<HarnessSession>
}

/**
 * UI capability manifest. The frontend renders only controls a driver
 * advertises; unsupported DSH controls are hidden instead of faked.
 */
export interface HarnessUiManifest {
  readonly driverId: HarnessId
  readonly displayName: string
  readonly capabilities: HarnessCapabilities
  readonly modelCatalog?: HarnessModelCatalog
  readonly permissionModes?: readonly HarnessPermissionMode[]
}

/** One kernel-owned session identity. */
export interface KernelSession {
  readonly sessionId: string
  readonly harnessId: HarnessId
  readonly cwd: string
  readonly createdAt: number
}

/**
 * Minimal shared session kernel.
 *
 * It owns identity, durable event storage, transport subscription, and close.
 * It must not own prompt assembly, tools, models, permissions, approvals,
 * presets, commands, titles, or skills — those belong to the driver.
 */
export interface SessionKernel {
  /** Create or register the session identity. */
  create(input: {
    readonly sessionId: string
    readonly harnessId: HarnessId
    readonly cwd: string
    readonly metadata?: Readonly<Record<string, unknown>>
  }): Promise<KernelSession>
  /** Append driver events to the durable session log. */
  append(sessionId: string, events: readonly HarnessEvent[]): Promise<void>
  /** Follow live events for one session. */
  subscribe(sessionId: string, listener: (event: HarnessEvent) => void): () => void
  /** Read the retained event log, newest page first when requested. */
  read(sessionId: string, options?: { readonly limit?: number }): Promise<readonly HarnessEvent[]>
  /** Close the session and release its resources. */
  close(sessionId: string): Promise<void>
}
