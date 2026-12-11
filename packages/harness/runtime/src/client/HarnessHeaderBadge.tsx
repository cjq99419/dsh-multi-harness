/**
 * Session-header badge replacing the `agent-preset` cell (`priority: -10`) on
 * `conversation.session.header.actions`.
 *
 * - For external harness Sessions (`claude-code`, `codex`, `antigravity`),
 *   renders ONLY the external harness name so upstream `Standard mode` never
 *   appears beside it.
 * - For Standard Sessions, renders the localized DSH agent-preset name when
 *   one is recorded on the Session.
 *
 * @module @deepseek-ai/dsh-harness-runtime/client/HarnessHeaderBadge
 */

import { useEffect, useState } from 'react'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import { IconAgentPresetOutlineRegular, IconLayersOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { StandardPresetChoice } from './HarnessHeroControls.tsx'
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

export type HarnessHeaderBadgeProps =
  PropsRuntime<'conversation.session.header.actions'>
  & PropsLocale<'harnessRuntime'>
  & InjectFace<HarnessHeaderBadgeInjected>

/** Render the external harness name (or DSH preset label for Standard sessions) beside the session title. */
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
        <IconLayersOutlineRegular size={13} />
        {info.name}
      </span>
    )
  }

  if (presetId === undefined) return null
  const option = presets.find(entry => entry.id === presetId)
  return (
    <span className={css.badge} title={option?.description ?? t('header.hint')} data-standard-header-preset={presetId}>
      <IconAgentPresetOutlineRegular size={13} />
      {option?.name ?? presetId}
    </span>
  )
}
