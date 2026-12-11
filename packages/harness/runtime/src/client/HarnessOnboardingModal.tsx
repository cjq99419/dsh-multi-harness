/**
 * First-run multi-agent setup wizard registered on `settings.onboarding`.
 *
 * Replaces the upstream DeepSeek-only initialization with a guided configuration
 * table for Claude Code, Codex, Antigravity, and DSH Standard.
 *
 * @module @deepseek-ai/dsh-harness-runtime/client/HarnessOnboardingModal
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Button,
  FishLogo,
  IconRefreshOutlineRegular,
  Modal,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type { HarnessConfigUpdate, HarnessEnvironmentStatus, HarnessOnboardingState } from '../types.ts'
import { HarnessConfigTable } from './HarnessConfigTable.tsx'
import css from './HarnessOnboardingModal.module.css'

const ignoreImplicitDismiss = (): void => {}

/** Registration-side business face for the multi-agent onboarding step. */
export interface HarnessOnboardingInjected {
  getOnboardingState: () => Promise<HarnessOnboardingState>
  completeOnboarding: () => Promise<HarnessOnboardingState>
  checkEnvironments: () => Promise<readonly HarnessEnvironmentStatus[]>
  saveConfig: (update: HarnessConfigUpdate) => Promise<HarnessEnvironmentStatus>
  resetConfig: (harness: string) => Promise<HarnessEnvironmentStatus>
}

export type HarnessOnboardingModalProps =
  PropsRuntime<'settings.onboarding'>
  & PropsLocale<'harnessRuntime'>
  & InjectFace<HarnessOnboardingInjected>

/**
 * Render the multi-agent setup wizard on first launch until the user finishes or skips.
 *
 * @param props - Settings onboarding runtime props, locale translator, and host callbacks.
 * @returns Onboarding modal or null while deciding / already completed.
 */
export function HarnessOnboardingModal({
  explicit,
  complete,
  openSection,
  getOnboardingState,
  completeOnboarding,
  checkEnvironments,
  saveConfig,
  resetConfig,
  t,
}: HarnessOnboardingModalProps) {
  const [phase, setPhase] = useState<'deciding' | 'visible' | 'done'>('deciding')
  const [items, setItems] = useState<readonly HarnessEnvironmentStatus[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const mountedRef = useRef(true)
  const finishedRef = useRef(false)
  const reqSeqRef = useRef(0)

  const finishStep = useCallback((): void => {
    if (finishedRef.current) return
    finishedRef.current = true
    setPhase('done')
    complete()
  }, [complete])

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  useEffect(() => {
    let cancelled = false
    if (explicit === true) {
      setPhase('visible')
      return
    }
    void getOnboardingState().then((state) => {
      if (cancelled || !mountedRef.current) return
      if (state.completed) {
        finishStep()
      } else {
        setPhase('visible')
      }
    }).catch(() => {
      if (!cancelled && mountedRef.current) {
        // Avoid blocking workspace entry if the onboarding check RPC is unavailable.
        finishStep()
      }
    })
    return () => { cancelled = true }
  }, [explicit, finishStep, getOnboardingState])

  const runProbe = useCallback(async () => {
    const seq = ++reqSeqRef.current
    setLoading(true)
    setError(null)
    try {
      const result = await checkEnvironments()
      if (!mountedRef.current || reqSeqRef.current !== seq) return
      setItems(result)
    } catch (err: unknown) {
      if (!mountedRef.current || reqSeqRef.current !== seq) return
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (mountedRef.current && reqSeqRef.current === seq) {
        setLoading(false)
      }
    }
  }, [checkEnvironments])

  useEffect(() => {
    if (phase !== 'visible') return
    void runProbe()
  }, [phase, runProbe])

  useEffect(() => {
    if (phase !== 'visible') return
    const appRoot = document.getElementById('root')
    if (appRoot === null) return
    const previous = appRoot.inert
    appRoot.inert = true
    return () => { appRoot.inert = previous }
  }, [phase])

  if (phase !== 'visible') return null

  const readyCount = items.filter(item => item.status === 'ready').length
  const defaultExpandedId = items.length > 0 && readyCount === 0
    ? (items.find(item => item.status !== 'ready')?.id ?? items[0]?.id ?? null)
    : null

  const handleFinish = async (openModels = false): Promise<void> => {
    if (submitting) return
    setSubmitting(true)
    try {
      await completeOnboarding()
    } catch (_persistFailed: unknown) {
      // Proceed into the workspace even if persisting the flag fails transiently.
    } finally {
      if (mountedRef.current) setSubmitting(false)
    }
    finishStep()
    if (openModels) openSection('models')
  }

  return (
    <Modal
      open
      title={t('onboarding.title')}
      onClose={ignoreImplicitDismiss}
      headless
      className={css.dialog as string}
    >
      <div className={css.content} data-harness-onboarding-modal="">
        <header className={css.header}>
          <div className={css.headerMain}>
            <span className={css.logoBox} aria-hidden="true">
              <FishLogo size={24} />
            </span>
            <div className={css.titleGroup}>
              <h2 className={css.title}>{t('onboarding.title')}</h2>
              <p className={css.subtitle}>{t('onboarding.subtitle')}</p>
            </div>
          </div>
          <div className={css.headerActions}>
            {items.length > 0 ? (
              <span className={css.summaryBadge}>
                {t('settings.readySummary')
                  .replace('{ready}', String(readyCount))
                  .replace('{total}', String(items.length))}
              </span>
            ) : null}
            <button
              type="button"
              className={css.recheckBtn}
              disabled={loading}
              onClick={() => { void runProbe() }}
            >
              <IconRefreshOutlineRegular size={13} />
              <span>{loading ? t('settings.checking') : t('settings.recheck')}</span>
            </button>
          </div>
        </header>

        <div className={css.body}>
          {error !== null ? <div className={css.errorBox}>{error}</div> : null}
          {loading && items.length === 0 ? (
            <div className={css.loading}>{t('settings.checking')}</div>
          ) : (
            <HarnessConfigTable
              items={items}
              defaultExpandedId={defaultExpandedId}
              saveConfig={saveConfig}
              resetConfig={resetConfig}
              onItemUpdated={(updated) => {
                setItems(prev => prev.map(row => (row.id === updated.id ? updated : row)))
              }}
              onOpenModelsSettings={() => { void handleFinish(true) }}
              t={t}
            />
          )}
        </div>

        <footer className={css.footer}>
          <Button
            type="button"
            variant="outline"
            disabled={submitting}
            data-harness-onboarding-skip=""
            onClick={() => { void handleFinish(false) }}
          >
            {t('onboarding.skip')}
          </Button>
          <Button
            type="button"
            variant="primary"
            disabled={submitting}
            data-harness-onboarding-done=""
            onClick={() => { void handleFinish(false) }}
          >
            {submitting ? t('onboarding.completing') : t('onboarding.done')}
          </Button>
        </footer>
      </div>
    </Modal>
  )
}
