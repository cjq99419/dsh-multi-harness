// @vitest-environment jsdom
/**
 * Unit and interaction tests for generic collapsible parent-child session hierarchy in ui-workspace.
 */
import type { SessionListState, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceId, WorkspaceSnapshot, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { allowAllAccess, bindSnapshotSelector, contextMenuHook, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { GlobalStandardProps } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkspaceActionRequest, WorkspaceBrowserProps } from '../src/client/contract/slots.ts'
import { zh } from '../src/client/locales.ts'
import type { SessionHierarchySnapshot } from '../src/client/navigation.ts'
import { WorkspaceBrowser } from '../src/client/rows/WorkspaceBrowser.tsx'
import { createWorkspaceShortcutControls } from '../src/client/shortcuts.ts'
import { createWorkspaceViewStore } from '../src/client/stores.ts'
import {
  deriveFlat,
  deriveGroups,
  nestFlatSessions,
  nestSessionGroups,
  type SessionRowState,
  UNGROUPED_KEY,
} from '../src/client/tree.ts'
import { renderMenuButton } from './menu-button.tsx'

const useResource = (() => ({ status: 'none' as const, value: undefined, failure: undefined, reload: () => {} })) as GlobalStandardProps['useResource']
const usePanelInfo: GlobalStandardProps['usePanelInfo'] = selector => selector({ activePanelId: null })
const t: WorkspaceBrowserProps['t'] = makeTranslate(zh, commonZh)

afterEach(cleanup)

beforeEach(() => {
  localStorage.clear()
  createWorkspaceViewStore().create().actions.setOrderBy('manual', {})
  Element.prototype.scrollIntoView = vi.fn()
})

const sid = (id: string) => id as SessionId
const wid = (id: string) => id as WorkspaceId

function summary(id: string, updatedAt: number, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: sid(id),
    title: overrides.displayTitle ?? id,
    displayTitle: id,
    running: false,
    blank: false,
    updatedAt,
    ...overrides,
    retainedBy: overrides.retainedBy ?? {},
  }
}

function sessionState(items: readonly SessionSummary[], main?: SessionId): SessionListState {
  const base: SessionListState = {
    ids: items.map(item => item.id),
    byId: Object.fromEntries(items.map(item => [item.id, item])),
    phase: 'ready',
    projectionsBySession: {},
  }
  if (main === undefined) return base
  const row = base.byId[main]
  if (row === undefined) return base
  return {
    ...base,
    byId: { ...base.byId, [main]: { ...row, retainedBy: { ...row.retainedBy, mainView: 1 } } },
  }
}

function workspaceView(id: string, sessionIds: readonly string[], title = id): WorkspaceView {
  return {
    workspaceId: wid(id),
    path: `/projects/${id}`,
    title,
    sessionIds: sessionIds.map(sid),
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }
}

function workspaceSnapshot(items: readonly WorkspaceView[]): WorkspaceSnapshot {
  return {
    items,
    archivedSessionIds: [],
    pinnedSessionIds: [],
    state: 'idle',
    phase: 'ready',
    error: null,
  }
}

function hook<T>(snapshot: T) {
  return function select<S>(selector: (state: T) => S): S {
    return selector(snapshot)
  }
}

function mountBrowser(
  hierarchyStore: ReturnType<typeof createSnapshotStore<SessionHierarchySnapshot>>,
  overrides: Partial<WorkspaceBrowserProps> = {},
) {
  const controls = createWorkspaceShortcutControls()
  const request = createSnapshotStore<WorkspaceActionRequest | null>(null)
  const store = createWorkspaceViewStore().create()
  const props: WorkspaceBrowserProps = {
    useWorkspaceActionRequest: bindSnapshotSelector(request),
    settleWorkspaceAction: () => { request.set(null) },
    useContextMenuTarget: selector => selector(null),
    useShortcuts: select => select([]),
    useWorkspaceShortcuts: bindSnapshotSelector(controls.state),
    requestSearch: controls.search,
    requestAddWorkspace: controls.add,
    closeAddWorkspace: controls.closeAdd,
    setDirectoryBusy: controls.directoryBusy,
    requestSessionRename: controls.rename,
    wide: true,
    expandSidebar: vi.fn(),
    useSessions: hook(sessionState([])),
    useSessionStatus: hook<SessionStatusSnapshot>(new Map()),
    useSessionRetainInfo: () => undefined,
    usePanelInfo,
    useContextMenu: contextMenuHook(),
    useResource,
    useWorkspaces: hook(workspaceSnapshot([])),
    ...allowAllAccess,
    useStore: bindSnapshotSelector(store),
    actions: store.actions,
    startSession: vi.fn(),
    open: vi.fn(),
    searchSessions: vi.fn(async () => ({ items: [], hasMore: false })),
    searchResultLimit: 20,
    useSectionScroller: () => ({ bindScrollerRef: () => {} }),
    notifyArchivedNotOpenable: vi.fn(),
    renameWorkspace: vi.fn(async () => {}),
    deleteWorkspace: vi.fn(async () => {}),
    unarchiveSession: vi.fn(async () => {}),
    insertWorkspaceBefore: vi.fn(async () => {}),
    createWorkspace: vi.fn(async () => workspaceView('created', [])),
    useDirectoryFlow: bindSnapshotSelector({ getSnapshot: () => true, subscribe: () => () => {} }),
    useHostInfo: selector => selector({ home: undefined, isLoopback: true }),
    renderSlot: () => null,
    renderFactorySlot: renderMenuButton,
    sessionHierarchy: hierarchyStore,
    t,
    ...overrides,
  }
  const view = render(<WorkspaceBrowser {...props} />)
  return {
    view,
    props,
    rerender: (nextOverrides: Partial<WorkspaceBrowserProps>) => {
      Object.assign(props, nextOverrides)
      view.rerender(<WorkspaceBrowser {...props} />)
    },
  }
}

describe('nestSessionGroups & nestFlatSessions', () => {
  const rowState: SessionRowState = {
    archivedSessionIds: [],
    pinnedSessionIds: [],
    archivedFilter: 'default',
  }
  const emptyStatuses: SessionStatusSnapshot = new Map()

  it('nests multi-depth descendants, adopts cross-group ungrouped children, and drops empty Ungrouped', () => {
    const parent = summary('parent', 300)
    const child = summary('child-wt', 200)
    const grandchild = summary('grandchild', 100)
    const list = sessionState([parent, child, grandchild], grandchild.id)
    const ws = workspaceView('ws-1', [parent.id], 'Main Project')

    const groups = deriveGroups(list, [ws], rowState, emptyStatuses, {
      expandedGroups: [ws.workspaceId, UNGROUPED_KEY],
      ungroupedOrder: [child.id, grandchild.id],
    })
    expect(groups.map(g => g.key)).toEqual([ws.workspaceId, UNGROUPED_KEY])

    const nested = nestSessionGroups(groups, {
      [child.id]: parent.id,
      [grandchild.id]: child.id,
    }, grandchild.id)

    expect(nested.groups.map(g => g.key)).toEqual([ws.workspaceId])
    expect(nested.groups[0]?.sessions.map(s => s.id)).toEqual([parent.id])
    expect(nested.groups[0]?.sessionCount).toBe(3)
    expect(nested.groups[0]?.containsCurrent).toBe(true)
    expect(nested.childrenByParent.get(parent.id)?.map(s => s.id)).toEqual([child.id])
    expect(nested.childrenByParent.get(child.id)?.map(s => s.id)).toEqual([grandchild.id])
    expect(nested.rootOf.get(grandchild.id)).toBe(parent.id)
  })

  it('ignores cyclic parent links cleanly in both grouped and flat helpers', () => {
    const a = summary('a', 300)
    const b = summary('b', 200)
    const selfLoop = summary('c', 100)
    const list = sessionState([a, b, selfLoop])
    const flat = deriveFlat(list, [a.id, b.id, selfLoop.id], rowState, emptyStatuses)

    const nestedFlat = nestFlatSessions(flat, {
      [a.id]: b.id,
      [b.id]: a.id,
      [selfLoop.id]: selfLoop.id,
    })

    expect(nestedFlat.roots.map(r => r.id)).toEqual([a.id, b.id, selfLoop.id])
    expect(nestedFlat.childrenByParent.size).toBe(0)
  })
})

describe('WorkspaceBrowser collapsible nested session hierarchy', () => {
  it('toggles flat vs nested live, collapses/expands child rows, and auto-expands on active child', () => {
    const parent = summary('coord', 200, { displayTitle: 'Coordinator' })
    const child = summary('worker', 100, { displayTitle: 'Worker' })
    const list = sessionState([parent, child], parent.id)
    const ws = workspaceView('ws-1', [parent.id, child.id], 'Alpha')
    const hierarchyStore = createSnapshotStore<SessionHierarchySnapshot>({
      enabled: false,
      parentByChild: { [child.id]: parent.id },
    })

    const mounted = mountBrowser(hierarchyStore, {
      useSessions: hook(list),
      useWorkspaces: hook(workspaceSnapshot([ws])),
    })

    // Flat mode: no child toggle button, both rendered at depth 0.
    expect(mounted.view.container.querySelector(`[data-session-children-toggle="${parent.id}"]`)).toBeNull()
    expect(mounted.view.container.querySelector(`[data-row-key="session:${parent.id}"]`)).not.toBeNull()
    expect(mounted.view.container.querySelector(`[data-row-key="session:${child.id}"]`)).not.toBeNull()

    // Flip hierarchy enabled live -> nested mode activates immediately.
    act(() => {
      hierarchyStore.set({ enabled: true, parentByChild: { [child.id]: parent.id } })
    })

    const toggle = mounted.view.container.querySelector(
      `[data-session-children-toggle="${parent.id}"]`,
    ) as HTMLButtonElement | null
    expect(toggle).not.toBeNull()
    expect(toggle?.getAttribute('aria-expanded')).toBe('true')
    expect(toggle?.textContent).toContain('1')

    const childRow = mounted.view.container.querySelector(
      `[data-row-key="session:${child.id}"]`,
    ) as HTMLElement | null
    expect(childRow).not.toBeNull()
    expect(childRow?.style.getPropertyValue('--dsh-session-nest-indent')).toBe('16px')

    // Click toggle -> collapses child row out of DOM while count pill stays visible.
    fireEvent.click(toggle!)
    expect(
      mounted.view.container.querySelector(`[data-session-children-toggle="${parent.id}"]`)?.getAttribute('aria-expanded'),
    ).toBe('false')
    expect(mounted.view.container.querySelector(`[data-row-key="session:${child.id}"]`)).toBeNull()

    // Click toggle again -> re-expands child row.
    fireEvent.click(
      mounted.view.container.querySelector(`[data-session-children-toggle="${parent.id}"]`)!,
    )
    expect(
      mounted.view.container.querySelector(`[data-session-children-toggle="${parent.id}"]`)?.getAttribute('aria-expanded'),
    ).toBe('true')
    expect(mounted.view.container.querySelector(`[data-row-key="session:${child.id}"]`)).not.toBeNull()

    // Collapse parent again, then open hidden child session -> ancestor auto-expands.
    fireEvent.click(
      mounted.view.container.querySelector(`[data-session-children-toggle="${parent.id}"]`)!,
    )
    expect(mounted.view.container.querySelector(`[data-row-key="session:${child.id}"]`)).toBeNull()

    mounted.rerender({
      useSessions: hook(sessionState([parent, child], child.id)),
    })
    expect(mounted.view.container.querySelector(`[data-row-key="session:${child.id}"]`)).not.toBeNull()
    expect(
      mounted.view.container.querySelector(`[data-session-children-toggle="${parent.id}"]`)?.getAttribute('aria-expanded'),
    ).toBe('true')
  })
})
