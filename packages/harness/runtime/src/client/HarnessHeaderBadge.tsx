/**
 * Session-header badge replacing the `agent-preset` cell (`priority: -10`) on
 * `conversation.session.header.actions`.
 *
 * - For external harness Sessions (`claude-code`, `codex`, `antigravity`),
 *   renders ONLY the external harness icon and name so upstream `Standard mode`
 *   never appears beside it.
 * - For Standard Sessions, renders `DSH (Standard)` with the DSH icon (plus the
 *   localized DSH agent-preset name when a custom preset is active).
 *
 * @module @deepseek-ai/dsh-harness-runtime/client/HarnessHeaderBadge
 */

import { useEffect, useState } from 'react'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { StandardPresetChoice } from './HarnessHeroControls.tsx'
import { HarnessIcon } from './HarnessIcon.tsx'
import type { HarnessClientState } from './store.ts'
import css from './HarnessUi.module.css'

/** Registration-side business face for the session header badge. */
export interface HarnessHeaderBadgeInjected {
  hooks: {
    harnessState: SnapshotStore<HarnessClientState>
  }
  ensureSessionHarness: (sessionId: SessionId) => Promise<void>
  loadStandardPresets: () => Promise<readonly StandardPresetChoice[]>
}

/** Props for {@link HarnessHeaderBadge} mounted on `conversation.session.header.actions`. */
export type HarnessHeaderBadgeProps =
  PropsRuntime<'conversation.session.header.actions'>
  & PropsLocale<'harnessRuntime'>
  & InjectFace<HarnessHeaderBadgeInjected>

/**
 * Render the active harness icon and label (plus custom preset for Standard sessions) beside the session title.
 * @param props - Session identity, reactive stores, and header slot helpers.
 * @returns Harness badge element, or `null` while session harness metadata is loading.
 */
export function HarnessHeaderBadge({
  sessionId,
  useSessions,
  useHarnessState,
  ensureSessionHarness,
  loadStandardPresets,
  t,
}: HarnessHeaderBadgeProps) {
  const info = useHarnessState(snapshot => snapshot.sessionHarness[sessionId])
  const presetId = useSessions((snapshot) => {
    const value = snapshot.byId[sessionId]?.projectionValues?.agentPreset
    return typeof value === 'string' ? value : undefined
  })
  const [presets, setPresets] = useState<readonly StandardPresetChoice[]>([])

  useEffect(() => {
    void ensureSessionHarness(sessionId)
  }, [sessionId, ensureSessionHarness])

  const isStandard = info?.harness === 'standard'
  useEffect(() => {
    if (!isStandard || presetId === undefined) return
    let alive = true
    void loadStandardPresets().then((list) => {
      if (alive) setPresets(list)
    })
    return () => { alive = false }
  }, [isStandard, presetId, loadStandardPresets])

  if (info === undefined) return null

  if (info.harness !== 'standard') {
    return (
      <span className={css.badge} title={t('header.hint')} data-harness-header-badge={info.harness}>
        <HarnessIcon harness={info.harness} size={13} />
        {info.name}
      </span>
    )
  }

  const hasCustomPreset = presetId !== undefined && presetId !== 'standard'
  const option = hasCustomPreset ? presets.find(entry => entry.id === presetId) : undefined
  const label = hasCustomPreset ? `${info.name} · ${option?.name ?? presetId}` : info.name
  return (
    <span
      className={css.badge}
      title={option?.description ?? t('header.hint')}
      data-harness-header-badge="standard"
      {...(presetId !== undefined ? { 'data-standard-header-preset': presetId } : {})}
    >
      <HarnessIcon harness="standard" size={13} />
      {label}
    </span>
  )
}
