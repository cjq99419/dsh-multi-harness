/**
 * Conversation input dock presenting DSH Mesh orchestration status.
 *
 * Mounted on `conversation.input.dock` (`id: 'mesh'`, `order: 10`). Renders
 * nothing on ordinary chats with no coordinator workers or inbound dispatch.
 *
 * @module @deepseek-ai/dsh-harness-mesh/client/MeshStatusDock
 */

import { useEffect, useState } from 'react'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import {
  IconChevronDownOutlineRegular,
  IconChevronUpOutlineRegular,
  StateDot,
  type StateDotState,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { ACTIVE_DISPATCH_STATUSES_CLIENT } from './status-helpers.ts'
import type { MeshClientState } from './store.ts'
import type { MeshDispatch, MeshDispatchStatus } from '../types.ts'
import css from './MeshStatusDock.module.css'

/** Registration-side business face injected into {@link MeshStatusDock}. */
export interface MeshStatusDockInjected {
  hooks: {
    meshState: SnapshotStore<MeshClientState>
  }
  watchSession: (sessionId: SessionId) => () => void
  openSession: (sessionId: SessionId) => void
  unarchiveAndOpenSession: (sessionId: SessionId) => Promise<void>
  archiveWorkerSessions: (sessionIds: readonly SessionId[]) => Promise<void>
  stopDispatch: (dispatchId: string) => Promise<void>
  detachDispatch: (dispatchId: string) => Promise<void>
}

/** Combined slot, locale, workspace, and injected props for {@link MeshStatusDock}. */
export type MeshStatusDockProps =
  PropsRuntime<'conversation.input.dock'>
  & PropsLocale<'harnessMesh'>
  & InjectFace<MeshStatusDockInjected>

function dotStateForDispatch(status: MeshDispatchStatus): StateDotState {
  switch (status) {
    case 'starting':
    case 'running':
      return 'ongoing'
    case 'waiting_approval':
    case 'asking':
      return 'idle'
    case 'settled':
      return 'done'
    case 'escalated':
    case 'stopped':
      return 'error'
  }
}

function statusText(status: MeshDispatchStatus, t: MeshStatusDockProps['t']): string {
  switch (status) {
    case 'starting': return t('dock.status.starting')
    case 'running': return t('dock.status.running')
    case 'waiting_approval': return t('dock.status.waiting_approval')
    case 'asking': return t('dock.status.asking')
    case 'settled': return t('dock.status.settled')
    case 'escalated': return t('dock.status.escalated')
    case 'stopped': return t('dock.status.stopped')
  }
}

function MeshGlyph() {
  return (
    <svg width={14} height={14} viewBox="0 0 16 16" fill="none" aria-hidden>
      <circle cx="4" cy="4" r="2" stroke="currentColor" strokeWidth="1.4" />
      <circle cx="12" cy="4" r="2" stroke="currentColor" strokeWidth="1.4" />
      <circle cx="8" cy="12" r="2" stroke="currentColor" strokeWidth="1.4" />
      <path d="M5.8 4.8L10.2 4.8M4.9 5.7L7.1 10.3M11.1 5.7L8.9 10.3" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  )
}

function buildCoordinatorSummary(workers: readonly MeshDispatch[], t: MeshStatusDockProps['t']): {
  readonly running: number
  readonly waitingApproval: number
  readonly asking: number
  readonly settled: number
  readonly escalated: number
  readonly plainParts: readonly string[]
} {
  let running = 0
  let waitingApproval = 0
  let asking = 0
  let settled = 0
  let escalated = 0
  for (const w of workers) {
    if (w.status === 'starting' || w.status === 'running') running += 1
    else if (w.status === 'waiting_approval') waitingApproval += 1
    else if (w.status === 'asking') asking += 1
    else if (w.status === 'settled') settled += 1
    else escalated += 1
  }
  const plainParts: string[] = []
  if (running > 0) plainParts.push(t('dock.runningCount').replace('{count}', String(running)))
  if (settled > 0) plainParts.push(t('dock.settledCount').replace('{count}', String(settled)))
  if (escalated > 0) plainParts.push(t('dock.escalatedCount').replace('{count}', String(escalated)))
  return { running, waitingApproval, asking, settled, escalated, plainParts }
}

/** Render coordinator worker tracking and worker-to-coordinator navigation above the composer. */
export function MeshStatusDock({
  session,
  useSessions,
  useWorkspaces,
  useMeshState,
  watchSession,
  openSession,
  unarchiveAndOpenSession,
  archiveWorkerSessions,
  stopDispatch,
  detachDispatch,
  t,
}: MeshStatusDockProps) {
  const [collapsed, setCollapsed] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)
  const overview = useMeshState(s => s.overviews[session.sessionId])
  const actionError = useMeshState(s => s.actionError)
  const archivedSessionIds = useWorkspaces(s => s.archivedSessionIds)
  const archivedSet = new Set(archivedSessionIds)

  const coordId = overview?.inbound?.coordinatorSessionId
  const coordLiveTitle = useSessions((snapshot) => {
    if (coordId === undefined) return undefined
    return snapshot.byId[coordId]?.title
  })

  useEffect(() => watchSession(session.sessionId), [session.sessionId, watchSession])

  if (overview === undefined || !overview.enabled) return null
  const { workers, inbound } = overview
  if (workers.length === 0 && inbound === undefined) return null

  const summary = buildCoordinatorSummary(workers, t)
  const coordDisplay = coordLiveTitle ?? overview.coordinatorTitle ?? inbound?.coordinatorSessionId ?? ''
  const coordArchived = inbound !== undefined && archivedSet.has(inbound.coordinatorSessionId)
  const activeWorkerSessionIds = new Set(
    workers
      .filter(worker => ACTIVE_DISPATCH_STATUSES_CLIENT.has(worker.status) && !worker.fenced)
      .map(worker => worker.workerSessionId),
  )
  const archivableWorkerIds = [...new Set(
    workers
      .filter(worker => !archivedSet.has(worker.workerSessionId) && !activeWorkerSessionIds.has(worker.workerSessionId))
      .map(worker => worker.workerSessionId),
  )]

  const runAction = async (id: string, fn: () => Promise<void>): Promise<void> => {
    setBusyId(id)
    try {
      await fn()
    } finally {
      setBusyId(null)
    }
  }

  return (
    <section className={css.root} data-mesh-status-dock="" aria-label={t('dock.regionLabel')}>
      <div className={css.body}>
        {inbound !== undefined ? (
          <div className={css.workerBanner}>
            <div className={css.workerInfo}>
              <span className={css.glyph} role="img" aria-label={statusText(inbound.status, t)}>
                <StateDot state={dotStateForDispatch(inbound.status)} />
              </span>
              <span className={css.workerText}>
                {t('dock.workerBanner').replace('{coordinator}', coordDisplay)}
                {` · ${inbound.title}`}
              </span>
              {inbound.detached ? <span className={css.harnessTag}>{t('dock.detachedTag')}</span> : null}
              {coordArchived ? <span className={css.archivedTag}>{t('dock.archivedTag')}</span> : null}
            </div>
            <div className={css.actions}>
              {coordArchived ? (
                <button
                  type="button"
                  className={css.actionBtn}
                  disabled={busyId === `restore:${inbound.coordinatorSessionId}`}
                  onClick={() => {
                    void runAction(`restore:${inbound.coordinatorSessionId}`, () =>
                      unarchiveAndOpenSession(inbound.coordinatorSessionId))
                  }}
                >
                  {t('dock.action.restoreAndOpenCoordinator')}
                </button>
              ) : (
                <button
                  type="button"
                  className={css.actionBtn}
                  onClick={() => { openSession(inbound.coordinatorSessionId) }}
                >
                  {t('dock.action.backToCoordinator')}
                </button>
              )}
              {!inbound.detached && ACTIVE_DISPATCH_STATUSES_CLIENT.has(inbound.status) ? (
                <button
                  type="button"
                  className={css.actionBtn}
                  disabled={busyId === inbound.id}
                  onClick={() => { void runAction(inbound.id, () => detachDispatch(inbound.id)) }}
                >
                  {t('dock.action.detach')}
                </button>
              ) : null}
            </div>
          </div>
        ) : null}

        {workers.length > 0 ? (
          <>
            <div className={css.headerRow}>
              <button
                type="button"
                className={css.header}
                aria-expanded={!collapsed}
                onClick={() => { setCollapsed(v => !v) }}
              >
                <span className={css.lead}><MeshGlyph /></span>
                <span className={css.title}>{t('dock.title')}</span>
                <span className={css.summary}>
                  {summary.waitingApproval > 0 ? (
                    <span className={css.approvalAlert}>
                      {t('dock.waitingApprovalCount').replace('{count}', String(summary.waitingApproval))}
                    </span>
                  ) : null}
                  {summary.asking > 0 ? (
                    <span className={css.askingBadge}>
                      {t('dock.askingCount').replace('{count}', String(summary.asking))}
                    </span>
                  ) : null}
                  {summary.plainParts.length > 0 ? <span>{summary.plainParts.join(' · ')}</span> : null}
                </span>
                <span className={css.chevron} aria-hidden>
                  {collapsed ? <IconChevronUpOutlineRegular /> : <IconChevronDownOutlineRegular />}
                </span>
              </button>
              {archivableWorkerIds.length > 0 ? (
                <button
                  type="button"
                  className={css.actionBtn}
                  disabled={busyId === 'archive-finished'}
                  onClick={() => {
                    void runAction('archive-finished', () => archiveWorkerSessions(archivableWorkerIds))
                  }}
                >
                  {t('dock.action.archiveFinished').replace('{count}', String(archivableWorkerIds.length))}
                </button>
              ) : null}
            </div>

            {!collapsed ? (
              <ul className={css.list}>
                {workers.map((worker) => {
                  const isActive = ACTIVE_DISPATCH_STATUSES_CLIENT.has(worker.status) && !worker.fenced
                  const isArchived = archivedSet.has(worker.workerSessionId)
                  return (
                    <li key={worker.id} className={css.item} data-mesh-worker={worker.id}>
                      <span className={css.glyph} role="img" aria-label={statusText(worker.status, t)}>
                        <StateDot state={dotStateForDispatch(worker.status)} />
                      </span>
                      <div className={css.itemMain}>
                        <div className={css.itemTop}>
                          <span className={css.harnessTag}>{worker.harness}</span>
                          <span className={css.itemTitle}>{worker.title}</span>
                        </div>
                        <div className={css.itemMeta}>
                          <span>{statusText(worker.status, t)}</span>
                          {isArchived ? <span className={css.archivedTag}>{t('dock.archivedTag')}</span> : null}
                          {worker.pendingApproval !== undefined ? (
                            <span className={css.approvalAlert}>
                              {t('dock.approvalDetail').replace('{tool}', worker.pendingApproval.toolName)}
                            </span>
                          ) : null}
                          {worker.worktree !== undefined ? (
                            <span className={css.branchChip}>{worker.worktree.branch}</span>
                          ) : null}
                        </div>
                      </div>
                      <div className={css.actions}>
                        {isArchived ? (
                          <button
                            type="button"
                            className={css.actionBtn}
                            disabled={busyId === `restore:${worker.id}`}
                            onClick={() => {
                              void runAction(
                                `restore:${worker.id}`,
                                () => unarchiveAndOpenSession(worker.workerSessionId),
                              )
                            }}
                          >
                            {t('dock.action.restoreAndOpen')}
                          </button>
                        ) : (
                          <button
                            type="button"
                            className={css.actionBtn}
                            onClick={() => { openSession(worker.workerSessionId) }}
                          >
                            {t('dock.action.open')}
                          </button>
                        )}
                        {isActive ? (
                          <button
                            type="button"
                            className={`${css.actionBtn} ${css.stopBtn}`}
                            disabled={busyId === worker.id}
                            onClick={() => { void runAction(worker.id, () => stopDispatch(worker.id)) }}
                          >
                            {t('dock.action.stop')}
                          </button>
                        ) : null}
                      </div>
                    </li>
                  )
                })}
              </ul>
            ) : null}
          </>
        ) : null}

        {actionError !== null ? (
          <div className={css.errorNote}>{t('dock.actionFailed').replace('{reason}', actionError)}</div>
        ) : null}
      </div>
    </section>
  )
}
