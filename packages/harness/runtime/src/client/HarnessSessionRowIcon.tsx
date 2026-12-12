/**
 * Leading sidebar row icon and hover-card engine label identifying which agent
 * powers each workspace Session row (`standard`, `claude-code`, `codex`, `antigravity`).
 *
 * @module @deepseek-ai/dsh-harness-runtime/client/HarnessSessionRowIcon
 */

import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import { HarnessIcon } from './HarnessIcon.tsx'
import type { HarnessClientState } from './store.ts'
import css from './HarnessUi.module.css'

/** Registration-side store face injected into sidebar row and hover engine indicators. */
export interface HarnessSessionRowInjected {
  hooks: {
    harnessState: SnapshotStore<HarnessClientState>
  }
}

/** Props for {@link HarnessSessionRowIcon} mounted on `sidebar.session.row.identity`. */
export type HarnessSessionRowIconProps =
  PropsRuntime<'sidebar.session.row.identity'>
  & PropsLocale<'harnessRuntime'>
  & InjectFace<HarnessSessionRowInjected>

/** Props for {@link HarnessSessionHoverBadge} mounted on `sidebar.session.row.hover`. */
export type HarnessSessionHoverBadgeProps =
  PropsRuntime<'sidebar.session.row.hover'>
  & PropsLocale<'harnessRuntime'>
  & InjectFace<HarnessSessionRowInjected>

/**
 * Render the compact engine icon inside a sidebar session row's persistent identity cell.
 * @param props - Row session id and harness store selector hook.
 * @returns Identity engine icon element, or `null` while initial batch lookup is pending.
 */
export function HarnessSessionRowIcon({ sessionId, useHarnessState }: HarnessSessionRowIconProps) {
  const harnessId = useHarnessState((state) => {
    const detailed = state.sessionHarness[sessionId]?.harness
    const mapped = state.sessionHarnessMap[sessionId]
    return detailed ?? mapped ?? (state.sessionHarnessMapLoaded ? 'standard' : undefined)
  })
  const label = useHarnessState(state =>
    harnessId === undefined
      ? undefined
      : (state.harnesses.find(h => h.id === harnessId)?.name ?? harnessId))

  if (harnessId === undefined || label === undefined) return null
  return (
    <span
      className={css.sessionRowIcon}
      title={label}
      aria-label={label}
      data-session-harness-icon={harnessId}
    >
      <HarnessIcon harness={harnessId} size={14} />
    </span>
  )
}

/**
 * Render the engine icon and display name inside a sidebar session row's hover card.
 * @param props - Hovered session id and harness store selector hook.
 * @returns Compact hover-card engine row, or `null` while initial batch lookup is pending.
 */
export function HarnessSessionHoverBadge({ sessionId, useHarnessState }: HarnessSessionHoverBadgeProps) {
  const harnessId = useHarnessState((state) => {
    const detailed = state.sessionHarness[sessionId]?.harness
    const mapped = state.sessionHarnessMap[sessionId]
    return detailed ?? mapped ?? (state.sessionHarnessMapLoaded ? 'standard' : undefined)
  })
  const label = useHarnessState(state =>
    harnessId === undefined
      ? undefined
      : (state.harnesses.find(h => h.id === harnessId)?.name ?? harnessId))

  if (harnessId === undefined || label === undefined) return null
  return (
    <div className={css.hoverAgentRow} data-session-hover-harness={harnessId}>
      <HarnessIcon harness={harnessId} size={13} />
      <span>{label}</span>
    </div>
  )
}
