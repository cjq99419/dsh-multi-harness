/**
 * Read-only external harness badge in the session header
 * (`conversation.session.header.actions`).
 *
 * Returns null for Standard sessions (where upstream AgentPresetLabel displays
 * the DSH preset name); renders the active external harness name for Claude
 * Code, Codex, Antigravity, etc.
 *
 * @module @deepseek-ai/dsh-harness-runtime/client/HarnessHeaderBadge
 */

import { useEffect } from 'react'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { HarnessClientState } from './store.ts'
import css from './HarnessUi.module.css'

/** Registration-side business face for the session header badge. */
export interface HarnessHeaderBadgeInjected {
  hooks: {
    harnessState: SnapshotStore<HarnessClientState>
  }
  ensureSessionHarness: (sessionId: SessionId) => Promise<void>
}

export type HarnessHeaderBadgeProps =
  PropsRuntime<'conversation.session.header.actions'>
  & PropsLocale<'harnessRuntime'>
  & InjectFace<HarnessHeaderBadgeInjected>

/** Render the external harness name beside the session title. */
export function HarnessHeaderBadge({
  sessionId,
  useHarnessState,
  ensureSessionHarness,
  t,
}: HarnessHeaderBadgeProps) {
  const info = useHarnessState(snapshot => snapshot.sessionHarness[sessionId])

  useEffect(() => {
    void ensureSessionHarness(sessionId)
  }, [sessionId, ensureSessionHarness])

  if (info === undefined || info.harness === 'standard') return null

  return (
    <span className={css.badge} title={t('header.hint')} data-harness-header-badge={info.harness}>
      {info.name}
    </span>
  )
}
