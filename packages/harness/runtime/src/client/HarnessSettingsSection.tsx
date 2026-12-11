/**
 * Settings section (`settings.section`, id: `'harnesses'`) probing local
 * Claude Code, Codex, Antigravity, and DSH Standard environments.
 *
 * @module @deepseek-ai/dsh-harness-runtime/client/HarnessSettingsSection
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { IconLayersOutlineRegular, IconRefreshOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type { HarnessEnvironmentStatus } from '../types.ts'
import css from './HarnessSettingsSection.module.css'

/** Registration-side business face for the Settings -> Harnesses environment section. */
export interface HarnessSettingsSectionInjected {
  checkEnvironments: () => Promise<readonly HarnessEnvironmentStatus[]>
}

export type HarnessSettingsSectionProps =
  PropsRuntime<'settings.section'>
  & PropsLocale<'harnessRuntime'>
  & InjectFace<HarnessSettingsSectionInjected>

/**
 * Render local CLI installation, version, and authentication diagnostics for all harnesses.
 *
 * @param props - Slot runtime, locale translator, and host probe callback.
 * @returns Settings section element.
 */
export function HarnessSettingsSection({
  checkEnvironments,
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

  const statusMeta = (
    status: HarnessEnvironmentStatus['status'],
  ): { label: string; className: string | undefined } => {
    switch (status) {
      case 'ready':
        return { label: t('settings.status.ready'), className: css.statusReady }
      case 'needs-auth':
        return { label: t('settings.status.needsAuth'), className: css.statusWarn }
      case 'missing':
        return { label: t('settings.status.missing'), className: css.statusError }
      case 'error':
        return { label: t('settings.status.error'), className: css.statusError }
    }
  }

  return (
    <section className={css.section} data-harness-settings-section="">
      <div className={css.header}>
        <div className={css.headingGroup}>
          <h2 className={css.title}>{t('settings.title')}</h2>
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
        <ul className={css.cards}>
          {items.map((item) => {
            const badge = statusMeta(item.status)
            return (
              <li
                key={item.id}
                className={css.card}
                data-harness-env-card={item.id}
                data-harness-env-status={item.status}
              >
                <div className={css.cardTop}>
                  <div className={css.cardTitleRow}>
                    <IconLayersOutlineRegular size={15} />
                    <span className={css.cardTitle}>{item.name}</span>
                    {item.version !== undefined ? (
                      <span className={css.version}>{item.version}</span>
                    ) : null}
                  </div>
                  <span className={[css.statusPill, badge.className].filter(Boolean).join(' ')}>
                    <span className={css.dot} />
                    {badge.label}
                  </span>
                </div>

                <div className={css.meta}>
                  {item.detail !== undefined ? <span>{item.detail}</span> : null}
                  {item.executablePath !== undefined ? (
                    <div className={css.pathRow}>
                      <span>{t('settings.pathLabel')}</span>
                      <code className={css.pathCode}>{item.executablePath}</code>
                    </div>
                  ) : null}
                </div>

                {item.hint !== undefined ? <p className={css.hint}>{item.hint}</p> : null}
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
