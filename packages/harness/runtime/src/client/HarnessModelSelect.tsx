/**
 * Composer model selector registered on `conversation.input.model` (priority -10).
 *
 * - For external harness Sessions (Claude Code, Codex, Antigravity), fetches
 *   models from `ctx.remote.harness.listModels(harness)` and submits selections
 *   through `ctx.remote.harness.selectModel(...)` without touching `ctx.llm`.
 * - For Standard Sessions, delegates to `ctx.modelDirectories.directoryFor(sessionId)`
 *   from `@deepseek-ai/dsh-client-ui-model-selection/client`.
 *
 * @module @deepseek-ai/dsh-harness-runtime/client/HarnessModelSelect
 */

import { useEffect, useState, useSyncExternalStore } from 'react'
import type { ModelSelection } from '@deepseek-ai/dsh-api-session-controller/types'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { ModelDirectoryState } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import { IconChevronDownOutlineRegular, Menu } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { HarnessClientState } from './store.ts'
import css from './HarnessUi.module.css'

/** Registration-side business face for the unified composer model selector. */
export interface HarnessModelSelectInjected {
  hooks: {
    harnessState: SnapshotStore<HarnessClientState>
  }
  available: boolean
  standardDirectory: SnapshotStore<ModelDirectoryState>
  loadStandard: () => void
  selectStandard: (selection: ModelSelection) => Promise<unknown>
  ensureSessionHarness: (sessionId: SessionId) => Promise<void>
  loadExternalModels: (harness: string, force?: boolean) => Promise<void>
  selectExternalModel: (sessionId: SessionId, model: string) => Promise<boolean>
}

export type HarnessModelSelectProps =
  PropsRuntime<'conversation.input.model'>
  & PropsLocale<'harnessRuntime'>
  & InjectFace<HarnessModelSelectInjected>

const STANDARD_SEPARATOR = '\0'

/** Render the composer model selector for both external harnesses and Standard sessions. */
export function HarnessModelSelect({
  sessionId,
  locked,
  available,
  standardDirectory,
  loadStandard,
  selectStandard,
  useSessions,
  useHarnessState,
  ensureSessionHarness,
  loadExternalModels,
  selectExternalModel,
  t,
}: HarnessModelSelectProps) {
  const [open, setOpen] = useState(false)
  const harnessState = useHarnessState(snapshot => snapshot)
  const standardState = useSyncExternalStore(
    fn => standardDirectory.subscribe(fn),
    () => standardDirectory.getSnapshot(),
  )

  const sessionModelProjection = useSessions((snapshot) => {
    const next = snapshot.byId[sessionId]?.projectionValues?.modelSelection?.next
    if (next === undefined || next === null) return undefined
    return { provider: next.provider, model: next.model }
  })

  useEffect(() => {
    void ensureSessionHarness(sessionId)
  }, [sessionId, ensureSessionHarness])

  const info = harnessState.sessionHarness[sessionId]
  const harnessId = info?.harness
  const isExternal = harnessId !== undefined && harnessId !== 'standard'

  useEffect(() => {
    if (isExternal) {
      void loadExternalModels(harnessId)
    } else if (harnessId === 'standard' && available) {
      loadStandard()
    }
  }, [isExternal, harnessId, available, loadExternalModels, loadStandard])

  if (!available) return null

  if (isExternal) {
    const catalog = harnessState.catalogs[harnessId]
    const models = catalog?.data?.models ?? []
    const nameCounts = new Map<string, number>()
    for (const m of models) {
      nameCounts.set(m.name, (nameCounts.get(m.name) ?? 0) + 1)
    }
    const formatModelName = (m: (typeof models)[number]): string => (
      (nameCounts.get(m.name) ?? 0) > 1 && m.id !== m.name ? `${m.name} (${m.id})` : m.name
    )
    const currentModelId = sessionModelProjection?.provider === harnessId
      ? sessionModelProjection.model
      : catalog?.data?.defaultModel ?? models[0]?.id
    const currentModel = models.find(m => m.id === currentModelId)
    const triggerLabel = catalog?.status === 'loading' && currentModel === undefined
      ? t('model.loading')
      : currentModel !== undefined
        ? formatModelName(currentModel)
        : currentModelId ?? t('model.empty')

    const items = models.map((m) => {
      const displayName = formatModelName(m)
      return {
        id: m.id,
        label: m.description !== undefined && m.description.trim() !== ''
          ? (
            <span className={css.modelItem}>
              <span className={css.modelItemName}>{displayName}</span>
              <span className={css.modelItemDesc}>{m.description}</span>
            </span>
          )
          : displayName,
      }
    })

    return (
      <Menu
        open={open}
        onClose={() => { setOpen(false) }}
        items={items.length > 0 ? items : [{
          id: '__empty__',
          label: (
            <span className={css.menuEmpty}>
              {catalog?.status === 'loading' ? t('model.loading') : t('model.empty')}
              {catalog?.status === 'error' ? (
                <button
                  type="button"
                  className={css.retryBtn}
                  onClick={(e) => {
                    e.stopPropagation()
                    void loadExternalModels(harnessId, true)
                  }}
                >
                  {t('model.retry')}
                </button>
              ) : null}
            </span>
          ),
          disabled: true,
        }]}
        selectedId={currentModelId}
        onSelect={(modelId) => {
          setOpen(false)
          if (modelId === '__empty__') return
          void selectExternalModel(sessionId, modelId)
        }}
        align="end"
        portal
        anchor={(
          <button
            type="button"
            className={css.modelTrigger}
            disabled={locked}
            aria-haspopup="menu"
            aria-expanded={open}
            aria-label={t('model.selectLabel')}
            data-harness-model-select={harnessId}
            onClick={() => {
              if (!open) void loadExternalModels(harnessId)
              setOpen(v => !v)
            }}
          >
            <span className={css.modelName}>{triggerLabel}</span>
            <IconChevronDownOutlineRegular size={12} className={css.chevron} />
          </button>
        )}
      />
    )
  }

  // Standard DSH session path: read directly from ui-model-selection's ModelDirectory.
  const standardItems: { id: string; label: string }[] = []
  let activeName: string | undefined
  const current = standardState.current
  for (const group of standardState.groups) {
    for (const model of group.models) {
      const id = `${group.id}${STANDARD_SEPARATOR}${model.id}`
      const name = typeof model.name === 'string' ? model.name : model.id
      standardItems.push({ id, label: name })
      if (current !== null && current.provider === group.id && current.model === model.id) {
        activeName = name
      }
    }
  }
  const selectedKey = current === null ? undefined : `${current.provider}${STANDARD_SEPARATOR}${current.model}`
  const standardLabel = standardState.status === 'loading' && activeName === undefined
    ? t('model.loading')
    : activeName ?? current?.model ?? t('model.empty')

  return (
    <Menu
      open={open}
      onClose={() => { setOpen(false) }}
      items={standardItems.length > 0 ? standardItems : [{
        id: '__empty__',
        label: <span className={css.menuEmpty}>{t('model.standardEmpty')}</span>,
        disabled: true,
      }]}
      selectedId={selectedKey}
      onSelect={(key) => {
        setOpen(false)
        if (key === '__empty__') return
        const sep = key.indexOf(STANDARD_SEPARATOR)
        if (sep === -1) return
        const provider = key.slice(0, sep)
        const model = key.slice(sep + 1)
        void selectStandard({ provider, model })
      }}
      align="end"
      portal
      anchor={(
        <button
          type="button"
          className={css.modelTrigger}
          disabled={locked}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label={t('model.selectLabel')}
          data-harness-model-select="standard"
          onClick={() => {
            if (!open) loadStandard()
            setOpen(v => !v)
          }}
        >
          <span className={css.modelName}>{standardLabel}</span>
          {current?.reasoningEffort !== undefined ? (
            <span className={css.effortCaption}>{current.reasoningEffort}</span>
          ) : null}
          <IconChevronDownOutlineRegular size={12} className={css.chevron} />
        </button>
      )}
    />
  )
}
