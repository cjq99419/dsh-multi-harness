/**
 * Agent-harness chip on the New Session screen, beside the preset chip.
 *
 * Choosing a harness starts that session under the selected agent driver. The
 * choice is durable in the session header, so a resumed session routes back to
 * the same driver; this chip only initiates new sessions.
 */

import { useState, type CSSProperties, type ReactNode } from 'react'

/** Harnesses the dev build currently exposes; real drivers replace this list. */
const HARNESSES = [
  { id: 'standard', label: 'Standard (DSH)' },
  { id: 'claude-code', label: 'Claude Code' },
  { id: 'codex', label: 'Codex' },
  { id: 'echo', label: 'Echo (dev)' },
] as const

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
  /** Stage the harness for the next session and start one when a Workspace is available. */
  stage?: (harness: string) => void
  /** Start a fresh Session under the chosen harness (no-op without a Workspace). */
  start?: (harness: string | undefined) => void
}

/**
 * Render the harness selector for the next session.
 * @param props - injected start callback.
 * @returns the labeled select.
 */
export function HarnessChip({ stage, start }: HarnessChipInjected = {}): ReactNode {
  const [current, setCurrent] = useState<string>(() => localStorage.getItem('dsh.harness') ?? 'standard')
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
          setCurrent(next)
          localStorage.setItem('dsh.harness', next)
          stage?.(next)
          start?.(next === 'standard' ? undefined : next)
        }}
      >
        {HARNESSES.map(harness => <option key={harness.id} value={harness.id}>{harness.label}</option>)}
      </select>
    </label>
  )
}
