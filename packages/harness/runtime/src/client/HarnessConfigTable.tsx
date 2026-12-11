/**
 * Shared graphical table and inline configuration form for all agent harnesses.
 *
 * Used by both Settings -> Agent harnesses and the first-run Multi-Agent Setup Wizard.
 *
 * @module @deepseek-ai/dsh-harness-runtime/client/HarnessConfigTable
 */

import { Fragment, useEffect, useState } from 'react'
import {
  Button,
  IconCheckOutlineRegular,
  IconChevronDownOutlineRegular,
  IconChevronUpOutlineRegular,
  IconCopyOutlineRegular,
  IconEyeOffOutlineRegular,
  IconEyeOutlineRegular,
  IconLayersOutlineRegular,
  IconPlusOutlineRegular,
  IconTrashOutlineRegular,
  writeClipboard,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { HarnessConfigUpdate, HarnessEnvironmentStatus } from '../types.ts'
import type { HarnessLocaleKey } from './locales.ts'
import css from './HarnessConfigTable.module.css'

interface EnvRow {
  readonly id: number
  key: string
  value: string
}

interface DraftState {
  executablePath: string
  apiKey: string
  clearApiKey: boolean
  baseUrl: string
  defaultModel: string
  envRows: readonly EnvRow[]
}

export interface HarnessConfigTableProps {
  readonly items: readonly HarnessEnvironmentStatus[]
  readonly defaultExpandedId?: string | null
  readonly saveConfig: (update: HarnessConfigUpdate) => Promise<HarnessEnvironmentStatus>
  readonly resetConfig: (harness: string) => Promise<HarnessEnvironmentStatus>
  readonly onItemUpdated: (updated: HarnessEnvironmentStatus) => void
  readonly onOpenModelsSettings?: () => void
  readonly t: (key: HarnessLocaleKey) => string
}

let envRowSeq = 1

function draftFromItem(item: HarnessEnvironmentStatus): DraftState {
  const cfg = item.config
  const envEntries = cfg?.extraEnv === undefined ? [] : Object.entries(cfg.extraEnv)
  return {
    executablePath: cfg?.executablePath ?? '',
    apiKey: '',
    clearApiKey: false,
    baseUrl: cfg?.baseUrl ?? '',
    defaultModel: cfg?.defaultModel ?? '',
    envRows: envEntries.map(([key, value]) => ({ id: envRowSeq++, key, value })),
  }
}

function baseUrlPlaceholderFor(id: string, fallback: string): string {
  switch (id) {
    case 'claude-code': return 'https://api.anthropic.com'
    case 'codex': return 'https://api.openai.com/v1'
    case 'antigravity': return 'https://generativelanguage.googleapis.com'
    default: return fallback
  }
}

function defaultModelPlaceholderFor(id: string, fallback: string): string {
  switch (id) {
    case 'claude-code': return 'claude-sonnet-4-6'
    case 'codex': return 'gpt-5.4'
    default: return fallback
  }
}

/**
 * Interactive agent harness configuration table with expandable per-agent form and env table.
 *
 * @param props - Current probe rows, save/reset callbacks, and locale translator.
 * @returns Table element.
 */
export function HarnessConfigTable({
  items,
  defaultExpandedId = null,
  saveConfig,
  resetConfig,
  onItemUpdated,
  onOpenModelsSettings,
  t,
}: HarnessConfigTableProps) {
  const [expandedId, setExpandedId] = useState<string | null>(defaultExpandedId)
  const [drafts, setDrafts] = useState<Record<string, DraftState>>({})
  const [showKey, setShowKey] = useState<Record<string, boolean>>({})
  const [savingId, setSavingId] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<Record<string, { tone: 'ok' | 'warn' | 'err'; text: string }>>({})
  const [copiedId, setCopiedId] = useState<string | null>(null)

  useEffect(() => {
    if (defaultExpandedId !== null && expandedId === null) {
      setExpandedId(defaultExpandedId)
    }
  }, [defaultExpandedId, expandedId])

  const getDraft = (item: HarnessEnvironmentStatus): DraftState => {
    return drafts[item.id] ?? draftFromItem(item)
  }

  const patchDraft = (item: HarnessEnvironmentStatus, updater: (prev: DraftState) => DraftState): void => {
    setDrafts(prev => ({
      ...prev,
      [item.id]: updater(prev[item.id] ?? draftFromItem(item)),
    }))
    setFeedback((prev) => {
      if (prev[item.id] === undefined) return prev
      return Object.fromEntries(Object.entries(prev).filter(([key]) => key !== item.id))
    })
  }

  const toggleRow = (item: HarnessEnvironmentStatus): void => {
    setExpandedId((prev) => {
      const next = prev === item.id ? null : item.id
      if (next === item.id && drafts[item.id] === undefined) {
        setDrafts(cur => ({ ...cur, [item.id]: draftFromItem(item) }))
      }
      return next
    })
  }

  const handleSave = async (item: HarnessEnvironmentStatus): Promise<void> => {
    const draft = getDraft(item)
    setSavingId(item.id)
    setFeedback(prev => Object.fromEntries(Object.entries(prev).filter(([key]) => key !== item.id)))
    try {
      const extraEnv: Record<string, string> = {}
      for (const row of draft.envRows) {
        const k = row.key.trim()
        if (k !== '' && row.value !== '') extraEnv[k] = row.value
      }
      const update: HarnessConfigUpdate = item.id === 'standard'
        ? {
          harness: item.id,
          ...(draft.apiKey.trim() !== '' ? { apiKey: draft.apiKey.trim() } : {}),
          ...(draft.clearApiKey ? { clearApiKey: true } : {}),
        }
        : {
          harness: item.id,
          executablePath: draft.executablePath.trim(),
          ...(draft.apiKey.trim() !== '' ? { apiKey: draft.apiKey.trim() } : {}),
          ...(draft.clearApiKey ? { clearApiKey: true } : {}),
          baseUrl: draft.baseUrl.trim(),
          defaultModel: draft.defaultModel.trim(),
          extraEnv,
        }
      const updated = await saveConfig(update)
      onItemUpdated(updated)
      setDrafts(prev => ({ ...prev, [item.id]: draftFromItem(updated) }))
      setFeedback(prev => ({
        ...prev,
        [item.id]: updated.status === 'ready'
          ? { tone: 'ok', text: t('form.savedOk') }
          : { tone: 'warn', text: t('form.savedNeedsAttention') },
      }))
    } catch (error: unknown) {
      setFeedback(prev => ({
        ...prev,
        [item.id]: { tone: 'err', text: error instanceof Error ? error.message : String(error) },
      }))
    } finally {
      setSavingId(null)
    }
  }

  const handleReset = async (item: HarnessEnvironmentStatus): Promise<void> => {
    setSavingId(item.id)
    try {
      const updated = await resetConfig(item.id)
      onItemUpdated(updated)
      setDrafts(prev => ({ ...prev, [item.id]: draftFromItem(updated) }))
      setFeedback(prev => ({
        ...prev,
        [item.id]: updated.status === 'ready'
          ? { tone: 'ok', text: t('form.savedOk') }
          : { tone: 'warn', text: t('form.savedNeedsAttention') },
      }))
    } catch (error: unknown) {
      setFeedback(prev => ({
        ...prev,
        [item.id]: { tone: 'err', text: error instanceof Error ? error.message : String(error) },
      }))
    } finally {
      setSavingId(null)
    }
  }

  const handleCopyCommand = (id: string, command: string): void => {
    void writeClipboard(command).then((ok) => {
      if (!ok) return
      setCopiedId(id)
      window.setTimeout(() => {
        setCopiedId(cur => (cur === id ? null : cur))
      }, 1800)
    })
  }

  const statusMeta = (
    status: HarnessEnvironmentStatus['status'],
  ): { label: string; pillClass: string | undefined; bannerClass: string | undefined } => {
    switch (status) {
      case 'ready':
        return { label: t('settings.status.ready'), pillClass: css.statusReady, bannerClass: css.diagBannerReady }
      case 'needs-auth':
        return { label: t('settings.status.needsAuth'), pillClass: css.statusWarn, bannerClass: css.diagBannerWarn }
      case 'missing':
        return { label: t('settings.status.missing'), pillClass: css.statusError, bannerClass: css.diagBannerError }
      case 'error':
        return { label: t('settings.status.error'), pillClass: css.statusError, bannerClass: css.diagBannerError }
    }
  }

  const hasCustomConfig = (item: HarnessEnvironmentStatus): boolean => {
    const cfg = item.config
    if (cfg === undefined) return false
    return Boolean(
      cfg.executablePath
      || cfg.hasApiKey
      || cfg.baseUrl
      || cfg.defaultModel
      || (cfg.extraEnv !== undefined && Object.keys(cfg.extraEnv).length > 0),
    )
  }

  return (
    <div className={css.wrapper}>
      <table className={css.table} data-harness-config-table="">
        <thead>
          <tr>
            <th className={css.colAgent}>{t('table.colAgent')}</th>
            <th className={css.colStatus}>{t('table.colStatus')}</th>
            <th className={css.colSummary}>{t('table.colSummary')}</th>
            <th className={css.colAction}>{t('table.colAction')}</th>
          </tr>
        </thead>
        <tbody>
          {items.map((item) => {
            const expanded = expandedId === item.id
            const badge = statusMeta(item.status)
            const draft = getDraft(item)
            const isSaving = savingId === item.id
            const isStandard = item.id === 'standard'
            const itemFeedback = feedback[item.id]
            const custom = hasCustomConfig(item)

            return (
              <Fragment key={item.id}>
                <tr
                  className={[css.row, expanded ? css.rowExpanded : undefined].filter(Boolean).join(' ')}
                  data-harness-env-card={item.id}
                  data-harness-env-status={item.status}
                  onClick={() => { toggleRow(item) }}
                >
                  <td>
                    <div className={css.agentCell}>
                      <div className={css.agentTitleRow}>
                        <span className={css.agentIcon}><IconLayersOutlineRegular size={15} /></span>
                        <span className={css.agentName}>{item.name}</span>
                      </div>
                      {item.version !== undefined ? (
                        <span className={css.versionSub} title={item.version}>{item.version}</span>
                      ) : null}
                    </div>
                  </td>
                  <td>
                    <span className={[css.statusPill, badge.pillClass].filter(Boolean).join(' ')}>
                      <span className={css.dot} />
                      {badge.label}
                    </span>
                  </td>
                  <td className={css.colSummary}>
                    <div className={css.summaryCell}>
                      {item.detail !== undefined ? (
                        <span className={css.summaryText} title={item.detail}>{item.detail}</span>
                      ) : null}
                      <div className={css.summaryMetaRow}>
                        {item.executablePath !== undefined ? (
                          <span className={css.pathPreview} title={item.executablePath}>{item.executablePath}</span>
                        ) : !isStandard ? (
                          <span className={css.pathPreview}>{t('table.autoDetected')}</span>
                        ) : null}
                        {item.config?.hasApiKey === true ? (
                          <span className={css.miniBadge}>{t('table.apiKeySet')}</span>
                        ) : null}
                        {custom && item.config?.hasApiKey !== true ? (
                          <span className={css.miniBadge}>{t('table.configuredBadge')}</span>
                        ) : null}
                      </div>
                    </div>
                  </td>
                  <td className={css.actionCell} onClick={(event) => { event.stopPropagation() }}>
                    <button
                      type="button"
                      className={css.expandBtn}
                      aria-expanded={expanded}
                      data-harness-configure={item.id}
                      onClick={() => { toggleRow(item) }}
                    >
                      <span>{expanded ? t('table.collapse') : t('table.configure')}</span>
                      {expanded
                        ? <IconChevronUpOutlineRegular size={13} />
                        : <IconChevronDownOutlineRegular size={13} />}
                    </button>
                  </td>
                </tr>

                {expanded ? (
                  <tr className={css.detailRow} data-harness-config-panel={item.id}>
                    <td colSpan={4}>
                      <div className={css.detailPanel}>
                        <div className={[css.diagBanner, badge.bannerClass].filter(Boolean).join(' ')}>
                          {item.detail !== undefined ? <p className={css.diagDetail}>{item.detail}</p> : null}
                          {item.hint !== undefined ? <p className={css.diagHint}>{item.hint}</p> : null}
                          {item.commandHint !== undefined ? (
                            <div className={css.commandRow}>
                              <code className={css.commandCode}>{item.commandHint}</code>
                              <button
                                type="button"
                                className={css.copyBtn}
                                onClick={() => {
                                  if (item.commandHint !== undefined) handleCopyCommand(item.id, item.commandHint)
                                }}
                              >
                                {copiedId === item.id
                                  ? <IconCheckOutlineRegular size={12} />
                                  : <IconCopyOutlineRegular size={12} />}
                                <span>{copiedId === item.id ? t('form.copied') : t('form.copyCommand')}</span>
                              </button>
                            </div>
                          ) : null}
                          {item.rawError !== undefined && item.rawError.trim() !== '' ? (
                            <details className={css.rawDetails}>
                              <summary>{t('form.technicalDetails')}</summary>
                              <pre className={css.rawPre}>{item.rawError}</pre>
                            </details>
                          ) : null}
                        </div>

                        {isStandard ? (
                          <div className={css.formGrid}>
                            <div className={[css.field, css.fieldFull].join(' ')}>
                              <div className={css.fieldHeader}>
                                <label className={css.label} htmlFor={`harness-key-${item.id}`}>
                                  {t('form.apiKeyStandardLabel')}
                                </label>
                                {item.config?.hasApiKey === true && !draft.clearApiKey ? (
                                  <span className={css.storedKeyRow}>
                                    <span>
                                      {t('form.apiKeyStored').replace('{preview}', item.config.apiKeyPreview ?? '••••••')}
                                    </span>
                                    <button
                                      type="button"
                                      className={css.clearKeyBtn}
                                      onClick={() => {
                                        patchDraft(item, prev => ({ ...prev, apiKey: '', clearApiKey: true }))
                                      }}
                                    >
                                      {t('form.apiKeyClear')}
                                    </button>
                                  </span>
                                ) : null}
                              </div>
                              <div className={css.inputWrap}>
                                <input
                                  id={`harness-key-${item.id}`}
                                  type={showKey[item.id] === true ? 'text' : 'password'}
                                  className={[css.input, css.inputMono, css.inputWithIcon].join(' ')}
                                  placeholder={t('form.apiKeyStandardPlaceholder')}
                                  value={draft.apiKey}
                                  autoComplete="off"
                                  spellCheck={false}
                                  disabled={isSaving}
                                  onChange={(event) => {
                                    patchDraft(item, prev => ({
                                      ...prev,
                                      apiKey: event.target.value,
                                      clearApiKey: false,
                                    }))
                                  }}
                                />
                                <button
                                  type="button"
                                  className={css.eyeBtn}
                                  aria-label={showKey[item.id] === true ? t('form.apiKeyHide') : t('form.apiKeyShow')}
                                  onClick={() => {
                                    setShowKey(prev => ({ ...prev, [item.id]: !(prev[item.id] === true) }))
                                  }}
                                >
                                  {showKey[item.id] === true
                                    ? <IconEyeOffOutlineRegular size={14} />
                                    : <IconEyeOutlineRegular size={14} />}
                                </button>
                              </div>
                            </div>
                          </div>
                        ) : (
                          <>
                            <div className={css.formGrid}>
                              <div className={[css.field, css.fieldFull].join(' ')}>
                                <label className={css.label} htmlFor={`harness-exe-${item.id}`}>
                                  {t('form.executableLabel')}
                                </label>
                                <input
                                  id={`harness-exe-${item.id}`}
                                  type="text"
                                  className={[css.input, css.inputMono].join(' ')}
                                  placeholder={item.executablePath ?? t('form.executablePlaceholderAuto')}
                                  value={draft.executablePath}
                                  spellCheck={false}
                                  disabled={isSaving}
                                  onChange={(event) => {
                                    patchDraft(item, prev => ({ ...prev, executablePath: event.target.value }))
                                  }}
                                />
                                <p className={css.fieldHelp}>{t('form.executableHelp')}</p>
                              </div>

                              <div className={css.field}>
                                <div className={css.fieldHeader}>
                                  <label className={css.label} htmlFor={`harness-key-${item.id}`}>
                                    {t('form.apiKeyLabel')}
                                  </label>
                                  {item.config?.hasApiKey === true && !draft.clearApiKey ? (
                                    <span className={css.storedKeyRow}>
                                      <span>
                                        {t('form.apiKeyStored').replace('{preview}', item.config.apiKeyPreview ?? '••••••')}
                                      </span>
                                      <button
                                        type="button"
                                        className={css.clearKeyBtn}
                                        onClick={() => {
                                          patchDraft(item, prev => ({ ...prev, apiKey: '', clearApiKey: true }))
                                        }}
                                      >
                                        {t('form.apiKeyClear')}
                                      </button>
                                    </span>
                                  ) : null}
                                </div>
                                <div className={css.inputWrap}>
                                  <input
                                    id={`harness-key-${item.id}`}
                                    type={showKey[item.id] === true ? 'text' : 'password'}
                                    className={[css.input, css.inputMono, css.inputWithIcon].join(' ')}
                                    placeholder={t('form.apiKeyPlaceholder')}
                                    value={draft.apiKey}
                                    autoComplete="off"
                                    spellCheck={false}
                                    disabled={isSaving}
                                    onChange={(event) => {
                                      patchDraft(item, prev => ({
                                        ...prev,
                                        apiKey: event.target.value,
                                        clearApiKey: false,
                                      }))
                                    }}
                                  />
                                  <button
                                    type="button"
                                    className={css.eyeBtn}
                                    aria-label={showKey[item.id] === true ? t('form.apiKeyHide') : t('form.apiKeyShow')}
                                    onClick={() => {
                                      setShowKey(prev => ({ ...prev, [item.id]: !(prev[item.id] === true) }))
                                    }}
                                  >
                                    {showKey[item.id] === true
                                      ? <IconEyeOffOutlineRegular size={14} />
                                      : <IconEyeOutlineRegular size={14} />}
                                  </button>
                                </div>
                              </div>

                              <div className={css.field}>
                                <label className={css.label} htmlFor={`harness-url-${item.id}`}>
                                  {t('form.baseUrlLabel')}
                                </label>
                                <input
                                  id={`harness-url-${item.id}`}
                                  type="text"
                                  className={[css.input, css.inputMono].join(' ')}
                                  placeholder={baseUrlPlaceholderFor(item.id, t('form.baseUrlPlaceholder'))}
                                  value={draft.baseUrl}
                                  spellCheck={false}
                                  disabled={isSaving}
                                  onChange={(event) => {
                                    patchDraft(item, prev => ({ ...prev, baseUrl: event.target.value }))
                                  }}
                                />
                              </div>

                              <div className={[css.field, css.fieldFull].join(' ')}>
                                <label className={css.label} htmlFor={`harness-model-${item.id}`}>
                                  {t('form.defaultModelLabel')}
                                </label>
                                <input
                                  id={`harness-model-${item.id}`}
                                  type="text"
                                  className={[css.input, css.inputMono].join(' ')}
                                  placeholder={defaultModelPlaceholderFor(item.id, t('form.defaultModelPlaceholder'))}
                                  value={draft.defaultModel}
                                  spellCheck={false}
                                  disabled={isSaving}
                                  onChange={(event) => {
                                    patchDraft(item, prev => ({ ...prev, defaultModel: event.target.value }))
                                  }}
                                />
                              </div>
                            </div>

                            <div className={css.envSection}>
                              <div className={css.envHeader}>
                                <span className={css.label}>{t('form.envTitle')}</span>
                                <button
                                  type="button"
                                  className={css.addEnvBtn}
                                  disabled={isSaving}
                                  onClick={() => {
                                    patchDraft(item, prev => ({
                                      ...prev,
                                      envRows: [...prev.envRows, { id: envRowSeq++, key: '', value: '' }],
                                    }))
                                  }}
                                >
                                  <IconPlusOutlineRegular size={12} />
                                  <span>{t('form.envAdd')}</span>
                                </button>
                              </div>
                              {draft.envRows.length === 0 ? (
                                <p className={css.envEmpty}>{t('form.envEmpty')}</p>
                              ) : (
                                <table className={css.envTable}>
                                  <tbody>
                                    {draft.envRows.map(row => (
                                      <tr key={row.id}>
                                        <td className={css.envKeyCol}>
                                          <input
                                            type="text"
                                            className={css.envInput}
                                            placeholder={t('form.envKeyPlaceholder')}
                                            value={row.key}
                                            spellCheck={false}
                                            disabled={isSaving}
                                            onChange={(event) => {
                                              const nextKey = event.target.value
                                              patchDraft(item, prev => ({
                                                ...prev,
                                                envRows: prev.envRows.map(r => (r.id === row.id ? { ...r, key: nextKey } : r)),
                                              }))
                                            }}
                                          />
                                        </td>
                                        <td className={css.envValCol}>
                                          <input
                                            type="text"
                                            className={css.envInput}
                                            placeholder={t('form.envValuePlaceholder')}
                                            value={row.value}
                                            spellCheck={false}
                                            disabled={isSaving}
                                            onChange={(event) => {
                                              const nextVal = event.target.value
                                              patchDraft(item, prev => ({
                                                ...prev,
                                                envRows: prev.envRows.map(r => (r.id === row.id ? { ...r, value: nextVal } : r)),
                                              }))
                                            }}
                                          />
                                        </td>
                                        <td className={css.envDelCol}>
                                          <button
                                            type="button"
                                            className={css.delBtn}
                                            aria-label={t('form.envRemove')}
                                            disabled={isSaving}
                                            onClick={() => {
                                              patchDraft(item, prev => ({
                                                ...prev,
                                                envRows: prev.envRows.filter(r => r.id !== row.id),
                                              }))
                                            }}
                                          >
                                            <IconTrashOutlineRegular size={13} />
                                          </button>
                                        </td>
                                      </tr>
                                    ))}
                                  </tbody>
                                </table>
                              )}
                            </div>
                          </>
                        )}

                        <div className={css.formFooter}>
                          <div className={css.footerLeft}>
                            {isStandard && onOpenModelsSettings !== undefined ? (
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                disabled={isSaving}
                                onClick={onOpenModelsSettings}
                              >
                                {t('form.openModelsSettings')}
                              </Button>
                            ) : null}
                            {custom ? (
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                disabled={isSaving}
                                onClick={() => { void handleReset(item) }}
                              >
                                {t('form.reset')}
                              </Button>
                            ) : null}
                            {itemFeedback !== undefined ? (
                              <span
                                className={
                                  itemFeedback.tone === 'ok'
                                    ? css.feedbackOk
                                    : itemFeedback.tone === 'warn'
                                      ? css.feedbackWarn
                                      : css.feedbackErr
                                }
                              >
                                {itemFeedback.text}
                              </span>
                            ) : null}
                          </div>
                          <div className={css.footerRight}>
                            <Button
                              type="button"
                              variant="primary"
                              size="sm"
                              disabled={isSaving}
                              data-harness-save={item.id}
                              onClick={() => { void handleSave(item) }}
                            >
                              {isSaving ? t('form.saving') : t('form.save')}
                            </Button>
                          </div>
                        </div>
                      </div>
                    </td>
                  </tr>
                ) : null}
              </Fragment>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}
