/**
 * Hero harness selector and conditional Standard preset selector registered on
 * `conversation.hero.agentPreset` (priority -10).
 *
 * Shows the HarnessChip on every new-session screen (including cold start
 * before a workspace exists). For Standard sessions, also renders the DSH
 * agent-preset picker beside it; for external harnesses (Claude Code, Codex,
 * Antigravity), hides the DSH preset picker completely.
 *
 * @module @deepseek-ai/dsh-harness-runtime/client/HarnessHeroControls
 */

import { useEffect, useState } from 'react'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import {
  IconAgentPresetOutlineRegular,
  IconChevronDownOutlineRegular,
  IconLayersOutlineRegular,
  Menu,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import type { HarnessClientState } from './store.ts'
import css from './HarnessUi.module.css'

/** One DSH preset choice offered when the Standard harness is active. */
export interface StandardPresetChoice {
  readonly id: string
  readonly name: string
  readonly description?: string
}

/** Registration-side business face for the hero harness + preset controls. */
export interface HarnessHeroInjected {
  hooks: {
    harnessState: SnapshotStore<HarnessClientState>
  }
  loadHarnesses: () => Promise<void>
  ensureSessionHarness: (sessionId: SessionId) => Promise<void>
  maybePromoteBlank: (sessionId: SessionId, workspaceId: WorkspaceId | undefined, isBlank: boolean) => Promise<void>
  selectHarness: (harness: string, sessionId: SessionId | undefined, workspaceId: WorkspaceId | undefined) => Promise<void>
  loadStandardPresets: () => Promise<readonly StandardPresetChoice[]>
  selectStandardPreset: (presetId: string, sessionId: SessionId | undefined, workspaceId: WorkspaceId | undefined) => Promise<void>
}

export type HarnessHeroProps =
  PropsRuntime<'conversation.hero.agentPreset'>
  & PropsLocale<'harnessRuntime'>
  & InjectFace<HarnessHeroInjected>

/** Render HarnessChip and (for Standard only) the DSH preset chip on the new-session hero row. */
export function HarnessHeroControls({
  sessionId,
  useSessions,
  useWorkspaces,
  useSessionRetainInfo,
  useHarnessState,
  loadHarnesses,
  ensureSessionHarness,
  maybePromoteBlank,
  selectHarness,
  loadStandardPresets,
  selectStandardPreset,
  t,
}: HarnessHeroProps) {
  const state = useHarnessState(snapshot => snapshot)
  const [harnessMenuOpen, setHarnessMenuOpen] = useState(false)
  const [presetMenuOpen, setPresetMenuOpen] = useState(false)
  const [presets, setPresets] = useState<readonly StandardPresetChoice[]>([])

  const main = useSessionRetainInfo(info => sessionId === undefined || (info?.retainedBy.mainView ?? 0) > 0)
  const sessionEntry = useSessions(snapshot => (sessionId === undefined ? undefined : snapshot.byId[sessionId]))
  const workspaceId = useWorkspaces((snapshot) => {
    if (sessionId === undefined) return undefined
    for (const ws of snapshot.items) {
      if (ws.sessionIds.includes(sessionId)) return ws.workspaceId
    }
    return undefined
  })

  const isBlank = sessionEntry !== undefined && sessionEntry.blank && !sessionEntry.running
  const currentPresetId = typeof sessionEntry?.projectionValues?.agentPreset === 'string'
    ? sessionEntry.projectionValues.agentPreset
    : undefined

  useEffect(() => {
    void loadHarnesses()
  }, [loadHarnesses])

  useEffect(() => {
    if (sessionId !== undefined) {
      void ensureSessionHarness(sessionId)
    }
  }, [sessionId, ensureSessionHarness])

  useEffect(() => {
    if (main && sessionId !== undefined && isBlank) {
      void maybePromoteBlank(sessionId, workspaceId, isBlank)
    }
  }, [main, sessionId, workspaceId, isBlank, maybePromoteBlank])

  const sessionInfo = sessionId === undefined ? undefined : state.sessionHarness[sessionId]
  const activeHarnessId = sessionInfo?.harness ?? state.stagedHarness
  const activeHarness = state.harnesses.find(h => h.id === activeHarnessId)
  const showStandardPresets = activeHarnessId === 'standard'

  useEffect(() => {
    if (!showStandardPresets) return
    let alive = true
    void loadStandardPresets().then((list) => {
      if (alive) setPresets(list)
    })
    return () => { alive = false }
  }, [showStandardPresets, loadStandardPresets])

  if (!main) return null

  const activePreset = presets.find(p => p.id === currentPresetId) ?? presets[0]

  return (
    <div className={css.row} data-harness-hero-controls="">
      <Menu
        open={harnessMenuOpen && state.harnesses.length > 0}
        onClose={() => { setHarnessMenuOpen(false) }}
        items={state.harnesses.map(h => ({
          id: h.id,
          label: h.name,
        }))}
        selectedId={activeHarnessId}
        onSelect={(id) => {
          setHarnessMenuOpen(false)
          void selectHarness(id, sessionId, workspaceId)
        }}
        align="start"
        portal
        anchor={(
          <button
            type="button"
            className={css.chip}
            disabled={state.switching}
            aria-haspopup="menu"
            aria-expanded={harnessMenuOpen}
            aria-label={t('chip.menuLabel')}
            title={t('chip.menuLabel')}
            data-harness-chip=""
            data-harness-id={activeHarnessId}
            onClick={() => { setHarnessMenuOpen(open => !open) }}
          >
            <IconLayersOutlineRegular size={14} />
            <span>{state.switching ? t('chip.switching') : (activeHarness?.name ?? activeHarnessId)}</span>
            <IconChevronDownOutlineRegular size={12} className={css.chevron} />
          </button>
        )}
      />
      {showStandardPresets && presets.length > 0 ? (
        <Menu
          open={presetMenuOpen}
          onClose={() => { setPresetMenuOpen(false) }}
          items={presets.map(p => ({
            id: p.id,
            label: p.name,
          }))}
          selectedId={currentPresetId ?? activePreset?.id}
          onSelect={(id) => {
            setPresetMenuOpen(false)
            void selectStandardPreset(id, sessionId, workspaceId)
          }}
          align="start"
          portal
          anchor={(
            <button
              type="button"
              className={css.chip}
              aria-haspopup="menu"
              aria-expanded={presetMenuOpen}
              aria-label={t('preset.menuLabel')}
              data-standard-preset-chip=""
              onClick={() => { setPresetMenuOpen(open => !open) }}
            >
              <IconAgentPresetOutlineRegular size={14} />
              <span>{activePreset?.name ?? currentPresetId ?? 'Standard'}</span>
              <IconChevronDownOutlineRegular size={12} className={css.chevron} />
            </button>
          )}
        />
      ) : null}
    </div>
  )
}
