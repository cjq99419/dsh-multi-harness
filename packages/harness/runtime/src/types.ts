/**
 * Shared Host/Client wire types for the independent multi-harness plugin runtime.
 *
 * @module @deepseek-ai/dsh-harness-runtime/types
 */

import type { HarnessMcpServerConfig } from '@deepseek-ai/dsh-harness-interface'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'

/** One registered agent harness exposed to the UI. */
export interface HarnessDescriptor {
  /** Stable factory identifier (`standard`, `claude-code`, `codex`, `antigravity`). */
  readonly id: string
  /** Display name rendered in selectors and session headers. */
  readonly name: string
  /** Whether DSH agent presets apply to sessions created by this harness. */
  readonly supportsPresets: boolean
}

/** One selectable model exposed by an external harness driver. */
export interface HarnessModelOption {
  /** Driver-local model identifier. */
  readonly id: string
  /** Human-readable model name. */
  readonly name: string
  /** Optional model description shown in the menu. */
  readonly description?: string
  /** Whether this model is the driver's default. */
  readonly default?: boolean
  /** Optional advertised context window in tokens. */
  readonly contextWindow?: number
}

/** Model catalog returned by an external harness driver. */
export interface HarnessModelCatalogResult {
  /** Factory identifier owning these models. */
  readonly harness: string
  /** Selectable models advertised by the driver. */
  readonly models: readonly HarnessModelOption[]
  /** Driver default model id when advertised. */
  readonly defaultModel?: string
  /** Non-fatal discovery error message when listing failed. */
  readonly error?: string
}

/** Harness identity owning one Session. */
export interface HarnessSessionInfo {
  /** Target Session identity. */
  readonly sessionId: SessionId
  /** Owning factory identifier (`standard` when not owned by an external driver). */
  readonly harness: string
  /** Display name of the owning harness. */
  readonly name: string
  /** Whether DSH agent presets apply to this Session. */
  readonly supportsPresets: boolean
}

/** Request to create a fresh external-harness Session or replace a blank placeholder Session. */
export interface HarnessSwitchRequest {
  /** Target factory identifier (must be an external driver registered by this plugin). */
  readonly harness: string
  /** Optional workspace receiving the created Session. */
  readonly workspaceId?: WorkspaceId
  /** Optional blank Session to detach from the workspace after replacement. */
  readonly replaceSessionId?: SessionId
  /** Optional working directory when no workspace is provided. */
  readonly cwd?: string
}

/** Result of creating or replacing a blank Session with an external harness. */
export interface HarnessSwitchResult {
  /** Newly created live Session identity. */
  readonly sessionId: SessionId
  /** Owning factory identifier. */
  readonly harness: string
}

/** Request to select a model on an external-harness Session. */
export interface HarnessSelectModelRequest {
  /** Target Session identity. */
  readonly sessionId: SessionId
  /** Driver-local model identifier. */
  readonly model: string
  /** Optional reasoning effort identifier. */
  readonly reasoningEffort?: string
}

/** Confirmed model selection recorded on an external-harness Session. */
export interface HarnessSelectModelResult {
  /** Provider route recorded in the Session's model selection (`harness`). */
  readonly provider: string
  /** Selected model identifier. */
  readonly model: string
  /** Optional reasoning effort identifier. */
  readonly reasoningEffort?: string
}

/** Persisted binding linking one DSH Session to an external driver and native session id. */
export interface HarnessSessionBinding {
  /** Owning factory identifier. */
  readonly harness: string
  /** Native session/thread/conversation id owned by the external driver. */
  readonly driverSessionId?: string
  /** Canonical working directory captured at creation. */
  readonly cwd?: string
}

/** Wire-safe view of a user's stored configuration for one harness (never carries plaintext secrets). */
export interface HarnessConfigView {
  /** Custom CLI executable path overriding PATH / auto-discovery. */
  readonly executablePath?: string
  /** Whether an API key override is currently stored for this harness. */
  readonly hasApiKey: boolean
  /** Masked preview of the stored API key (for example `sk-••••1234`), when stored. */
  readonly apiKeyPreview?: string
  /** Custom API base URL override, when configured. */
  readonly baseUrl?: string
  /** Custom default model id override, when configured. */
  readonly defaultModel?: string
  /** Additional user-configured environment variables passed to the harness CLI. */
  readonly extraEnv?: Readonly<Record<string, string>>
}

/** Per-session environment and instruction additions supplied by Host extension plugins. */
export interface SessionLaunchContext {
  /** Additional environment variables merged into driver child processes. */
  readonly env?: Readonly<Record<string, string>>
  /** Optional stdio MCP servers injected into the harness session. */
  readonly mcpServers?: Readonly<Record<string, HarnessMcpServerConfig>>
  /** Short session-scoped system instructions appended to the driver prompt. */
  readonly instructionsAppend?: string
}

/** Callback supplying per-session launch context for external harness sessions. */
export type SessionLaunchContextProvider = (info: {
  readonly sessionId: SessionId
  readonly harness: string
  readonly cwd: string
}) => SessionLaunchContext | undefined

/** Partial configuration update submitted from Settings or the setup wizard. */
export interface HarnessConfigUpdate {
  /** Target harness identifier (`claude-code`, `codex`, `antigravity`, `standard`). */
  readonly harness: string
  /** Custom CLI executable path (empty string clears override). */
  readonly executablePath?: string
  /** New API key to store (omitted leaves existing key untouched). */
  readonly apiKey?: string
  /** When true, removes any stored API key override. */
  readonly clearApiKey?: boolean
  /** Custom API base URL (empty string clears override). */
  readonly baseUrl?: string
  /** Custom default model id (empty string clears override). */
  readonly defaultModel?: string
  /** Full replacement map of custom environment variables. */
  readonly extraEnv?: Readonly<Record<string, string>>
}

/** First-run multi-agent onboarding completion status. */
export interface HarnessOnboardingState {
  /** Whether the user has already completed or skipped the setup wizard. */
  readonly completed: boolean
}

/** Local environment & authentication diagnostics for one harness in Settings. */
export interface HarnessEnvironmentStatus {
  /** Stable factory identifier (`standard`, `claude-code`, `codex`, `antigravity`). */
  readonly id: string
  /** Display name of the harness. */
  readonly name: string
  /** Readiness state detected on the Host machine. */
  readonly status: 'ready' | 'needs-auth' | 'missing' | 'error'
  /** Resolved CLI executable path, when applicable. */
  readonly executablePath?: string
  /** Detected CLI/runtime version string, when available. */
  readonly version?: string
  /** Whether local authentication or API credentials were detected. */
  readonly authenticated: boolean
  /** Short human-readable summary of detected environment or auth state. */
  readonly detail?: string
  /** Actionable install/login guidance when status is not `'ready'`. */
  readonly hint?: string
  /** Single copyable terminal command for installing or signing in, when applicable. */
  readonly commandHint?: string
  /** Optional raw technical stderr/error detail shown only inside a collapsed disclosure. */
  readonly rawError?: string
  /** Current saved user configuration (secrets redacted). */
  readonly config?: HarnessConfigView
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    'harness/not-found': { readonly harness: string }
    'harness/not-external': { readonly sessionId: SessionId }
    'harness/session-started': { readonly sessionId: SessionId }
  }
}
