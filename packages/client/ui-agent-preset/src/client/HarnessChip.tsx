/**
 * Agent-harness chip on the New Session screen, beside the preset chip.
 *
 * Choosing a harness starts that session under the selected agent driver. The
 * choice is durable in the session header, so a resumed session routes back to
 * the same driver; this chip only initiates new sessions.
 */

import { useState, type CSSProperties, type ReactNode } from 'react'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** User-facing harnesses available on the New Session screen. */
export const HARNESSES = [
  { id: 'standard', label: 'Standard (DSH)' },
  { id: 'claude-code', label: 'Claude Code' },
  { id: 'codex', label: 'Codex' },
  { id: 'antigravity', label: 'Antigravity' },
] as const

const HARNESS_PROVIDER_LABELS: Readonly<Record<string, string>> = {
  'harness-claude': 'Claude Code',
  'harness-codex': 'Codex',
  'harness-antigravity': 'Antigravity',
}

const HARNESS_PROVIDER_IDS: Readonly<Record<string, string>> = {
  'harness-claude': 'claude-code',
  'harness-codex': 'codex',
  'harness-antigravity': 'antigravity',
}

/**
 * Resolve the user-facing harness name from a session's model provider id.
 * @param provider - Model provider recorded in the session's `modelSelection` projection.
 * @returns The external harness display name, or `undefined` for the standard DSH loop.
 */
export function harnessLabelFromProvider(provider: string | undefined): string | undefined {
  return provider === undefined ? undefined : HARNESS_PROVIDER_LABELS[provider]
}

/**
 * Resolve the harness identifier from a session's model provider id.
 * @param provider - Model provider recorded in the session's `modelSelection` projection.
 * @returns The external harness id, or `undefined` for the standard DSH loop.
 */
export function harnessIdFromProvider(provider: string | undefined): string | undefined {
  return provider === undefined ? undefined : HARNESS_PROVIDER_IDS[provider]
}

/**
 * Read a valid persisted harness selection from localStorage, falling back to `'standard'`.
 * @returns Normalized harness identifier.
 */
export function readStoredHarness(): string {
  try {
    const raw = localStorage.getItem('dsh.harness')
    if (raw !== null && HARNESSES.some(entry => entry.id === raw)) return raw
  } catch { /* storage unavailable in isolated test environments */ }
  return 'standard'
}

const CHIP: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 6,
  border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.35))',
  borderRadius: 8,
  padding: '2px 8px',
  height: 28,
  background: 'transparent',
  color: 'inherit',
  fontSize: 12,
}

/** Registration-side business face of the harness chip. */
export interface HarnessChipInjected {
  /** Active session id supplied by the `session-maybe` slot runtime, if bound. */
  sessionId?: SessionId
  /** Session list selector hook supplied by the slot runtime, if bound. */
  useSessions?: <T>(selector: (state: {
    readonly byId: Readonly<Record<string, { readonly projectionValues?: Readonly<Record<string, unknown>> } | undefined>>
  }) => T) => T
  hooks?: {
    /** Reactive selected-harness store shared with the DSH preset chip. */
    selectedHarness?: SnapshotStore<string>
  }
  /** Bound selector hook injected by the slot runtime. */
  useSelectedHarness?: <T>(selector: (value: string) => T) => T
  /** Stage the harness for the next session and start one when a Workspace is available. */
  stage?: (harness: string) => void
  /** Start a fresh Session under the chosen harness (no-op without a Workspace). */
  start?: (harness: string | undefined) => void
}

/**
 * Render the harness selector for the next session.
 * @param props - injected harness store and start callback.
 * @returns the labeled select.
 */
export function HarnessChip({ sessionId, useSessions, useSelectedHarness, stage, start }: HarnessChipInjected = {}): ReactNode {
  const [fallback, setFallback] = useState<string>(readStoredHarness)
  const shared = useSelectedHarness?.(value => value)
  const sessionHarness = useSessions?.((sessions) => {
    if (sessionId === undefined) return undefined
    const entry = sessions.byId[sessionId]
    if (entry === undefined) return undefined
    const modelSelection = entry.projectionValues?.modelSelection as
      { readonly next?: { readonly provider?: string } | null; readonly lastUsed?: { readonly provider?: string } | null } | undefined
    const provider = modelSelection?.next?.provider ?? modelSelection?.lastUsed?.provider
    const external = harnessIdFromProvider(provider)
    if (external !== undefined) return external
    return entry.projectionValues !== undefined ? 'standard' : undefined
  })
  const current = sessionHarness ?? shared ?? fallback
  return (
    <label style={CHIP} title="Agent harness for the next session">
      <span style={{ color: 'var(--dsw-alias-label-secondary, inherit)' }}>Harness</span>
      <select
        value={current}
        aria-label="Agent harness"
        style={{
          border: 'none',
          background: 'transparent',
          color: 'inherit',
          font: 'inherit',
          outline: 'none',
          cursor: 'pointer',
        }}
        onChange={(event) => {
          const next = event.target.value
          setFallback(next)
          try { localStorage.setItem('dsh.harness', next) } catch { /* ignore storage errors */ }
          stage?.(next)
          start?.(next === 'standard' ? undefined : next)
        }}
      >
        {HARNESSES.map(harness => <option key={harness.id} value={harness.id}>{harness.label}</option>)}
      </select>
    </label>
  )
}
