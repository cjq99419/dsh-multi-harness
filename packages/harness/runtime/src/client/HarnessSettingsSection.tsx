/**
 * Settings section (`settings.section`, id: `'harnesses'`) providing a graphical
 * table and inline forms for configuring local Claude Code, Codex, Antigravity,
 * and DSH Standard environments.
 *
 * @module @deepseek-ai/dsh-harness-runtime/client/HarnessSettingsSection
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { IconRefreshOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type { HarnessConfigUpdate, HarnessEnvironmentStatus } from '../types.ts'
import { HarnessConfigTable } from './HarnessConfigTable.tsx'
import css from './HarnessSettingsSection.module.css'

/** Registration-side business face for the Settings -> Harnesses section. */
export interface HarnessSettingsSectionInjected {
  checkEnvironments: () => Promise<readonly HarnessEnvironmentStatus[]>
  saveConfig: (update: HarnessConfigUpdate) => Promise<HarnessEnvironmentStatus>
  resetConfig: (harness: string) => Promise<HarnessEnvironmentStatus>
}

export type HarnessSettingsSectionProps =
  PropsRuntime<'settings.section'>
  & PropsLocale<'harnessRuntime'>
  & InjectFace<HarnessSettingsSectionInjected>

/**
 * Render the graphical agent harness configuration table and live environment probes.
 *
 * @param props - Slot runtime, locale translator, and host config/probe callbacks.
 * @returns Settings section element.
 */
export function HarnessSettingsSection({
  checkEnvironments,
  saveConfig,
  resetConfig,
  t,
}: HarnessSettingsSectionProps) {
  const [items, setItems] = useState<readonly HarnessEnvironmentStatus[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const requestSeqRef = useRef(0)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const runCheck = useCallback(async () => {
    const seq = ++requestSeqRef.current
    setLoading(true)
    setError(null)
    try {
      const result = await checkEnvironments()
      if (!mountedRef.current || requestSeqRef.current !== seq) return
      setItems(result)
    } catch (err: unknown) {
      if (!mountedRef.current || requestSeqRef.current !== seq) return
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (mountedRef.current && requestSeqRef.current === seq) {
        setLoading(false)
      }
    }
  }, [checkEnvironments])

  useEffect(() => {
    void runCheck()
  }, [runCheck])

  const readyCount = items.filter(item => item.status === 'ready').length

  return (
    <section className={css.section} data-harness-settings-section="">
      <div className={css.header}>
        <div className={css.headingGroup}>
          <div className={css.titleRow}>
            <h2 className={css.title}>{t('settings.title')}</h2>
            {items.length > 0 ? (
              <span className={css.summaryBadge}>
                {t('settings.readySummary')
                  .replace('{ready}', String(readyCount))
                  .replace('{total}', String(items.length))}
              </span>
            ) : null}
          </div>
          <p className={css.intro}>{t('settings.intro')}</p>
        </div>
        <button
          type="button"
          className={css.refreshBtn}
          disabled={loading}
          data-harness-env-recheck=""
          onClick={() => { void runCheck() }}
        >
          <IconRefreshOutlineRegular size={14} />
          <span>{loading ? t('settings.checking') : t('settings.recheck')}</span>
        </button>
      </div>

      {error !== null ? <div className={css.errorBox}>{error}</div> : null}

      {loading && items.length === 0 ? (
        <div className={css.loading}>{t('settings.checking')}</div>
      ) : (
        <HarnessConfigTable
          items={items}
          saveConfig={saveConfig}
          resetConfig={resetConfig}
          onItemUpdated={(updated) => {
            setItems(prev => prev.map(row => (row.id === updated.id ? updated : row)))
          }}
          t={t}
        />
      )}
    </section>
  )
}
