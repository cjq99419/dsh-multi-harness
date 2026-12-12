/**
 * Localized UI copy for the DSH Mesh browser plugin.
 *
 * @module @deepseek-ai/dsh-harness-mesh/client/locales
 */

export const MESH_LOCALE_NS = 'harnessMesh'

/** English localization dictionary for DSH Mesh UI copy. */
export const en = {
  'dock.regionLabel': 'Mesh multi-agent collaboration',
  'dock.title': 'Mesh',
  'dock.runningCount': '{count} running',
  'dock.waitingApprovalCount': '{count} awaiting approval',
  'dock.askingCount': '{count} asking',
  'dock.settledCount': '{count} settled',
  'dock.escalatedCount': '{count} escalated',
  'dock.status.starting': 'Starting',
  'dock.status.running': 'Running',
  'dock.status.waiting_approval': 'Needs approval',
  'dock.status.asking': 'Waiting for reply',
  'dock.status.settled': 'Done',
  'dock.status.escalated': 'Escalated',
  'dock.status.stopped': 'Stopped',
  'dock.approvalDetail': 'Approval: {tool}',
  'dock.action.open': 'Open',
  'dock.action.stop': 'Stop',
  'dock.workerBanner': 'Assigned by {coordinator}',
  'dock.action.backToCoordinator': 'Open coordinator',
  'dock.action.restoreAndOpenCoordinator': 'Restore & open parent',
  'dock.action.restoreAndOpen': 'Restore & open',
  'dock.action.archiveFinished': 'Archive finished ({count})',
  'dock.action.detach': 'Detach',
  'dock.detachedTag': 'Detached',
  'dock.archivedTag': 'Archived',
  'dock.actionFailed': 'Action failed: {reason}',
  'settings.nav': 'DSH Mesh',
  'settings.title': 'DSH Mesh orchestration',
  'settings.intro': 'Configure cross-engine delegation, recursion limits, idle process cleanup, and sidebar presentation.',
  'settings.enabledLabel': 'Enable Mesh collaboration',
  'settings.enabledHelp': 'Inject session identity and the dshm orchestration CLI into all engines.',
  'settings.maxActiveLabel': 'Max active workers per tree',
  'settings.maxActiveHelp': 'Limits concurrently running workers in a single collaboration tree (1–64).',
  'settings.maxDepthLabel': 'Max delegation depth',
  'settings.maxDepthHelp': 'Maximum nested delegation depth (1 allows direct children only; 0 disables spawning).',
  'settings.idleReleaseLabel': 'Idle driver release (seconds)',
  'settings.idleReleaseHelp': 'Close dormant external CLI processes after settlement while keeping sessions resumable (0 disables).',
  'settings.sidebarLayoutLabel': 'Sidebar session layout',
  'settings.sidebarLayoutHelp': 'Choose how delegated worker sessions appear in the sidebar list.',
  'settings.layoutFlat': 'Flat (default)',
  'settings.layoutNested': 'Nested under parent',
  'settings.save': 'Save',
  'settings.saving': 'Saving…',
  'settings.saved': 'Settings saved',
  'settings.loading': 'Loading Mesh settings…',
  'settings.attribution': 'Based on DeepSeek Harness (Copyright © 2026 DeepSeek, MIT License).',
} as const

/** Union of all localized UI copy keys defined by DSH Mesh. */
export type MeshLocaleKey = keyof typeof en

/** Simplified Chinese localization dictionary for DSH Mesh UI copy. */
export const zh: Record<MeshLocaleKey, string> = {
  'dock.regionLabel': 'Mesh 多智能体调度',
  'dock.title': 'Mesh 调度',
  'dock.runningCount': '{count} 运行中',
  'dock.waitingApprovalCount': '{count} 待审批',
  'dock.askingCount': '{count} 待回复',
  'dock.settledCount': '{count} 已完成',
  'dock.escalatedCount': '{count} 异常中止',
  'dock.status.starting': '启动中',
  'dock.status.running': '运行中',
  'dock.status.waiting_approval': '待审批',
  'dock.status.asking': '等待回复',
  'dock.status.settled': '已完成',
  'dock.status.escalated': '已升级异常',
  'dock.status.stopped': '已停止',
  'dock.approvalDetail': '待批工具: {tool}',
  'dock.action.open': '打开会话',
  'dock.action.stop': '停止',
  'dock.workerBanner': '委派自 {coordinator}',
  'dock.action.backToCoordinator': '返回父会话',
  'dock.action.restoreAndOpenCoordinator': '恢复并打开父会话',
  'dock.action.restoreAndOpen': '恢复并打开',
  'dock.action.archiveFinished': '归档已结束子会话 ({count})',
  'dock.action.detach': '脱离父会话',
  'dock.detachedTag': '已脱离',
  'dock.archivedTag': '已归档',
  'dock.actionFailed': '操作失败: {reason}',
  'settings.nav': 'DSH Mesh 调度',
  'settings.title': 'DSH Mesh 多引擎调度',
  'settings.intro': '配置跨引擎委派、嵌套深度上限、空闲子进程释放时间与侧边栏展示方式。',
  'settings.enabledLabel': '启用 Mesh 多智能体调度',
  'settings.enabledHelp': '自动向各引擎会话注入物理身份与 dshm 调度能力。',
  'settings.maxActiveLabel': '单委派树最大并发 Worker 数',
  'settings.maxActiveHelp': '限制同一委派树中同时处于活跃状态的 Worker 上限（1–64）。',
  'settings.maxDepthLabel': '最大委派嵌套深度',
  'settings.maxDepthHelp': '允许的最大父子委派层级（1 表示仅允许直属子 Agent，0 表示禁止派发）。',
  'settings.idleReleaseLabel': '空闲子进程自动休眠（秒）',
  'settings.idleReleaseHelp': 'Worker 结项空闲后自动释放底层 CLI 进程，会话仍可随时无感冷恢复（0 表示不回收）。',
  'settings.sidebarLayoutLabel': '侧边栏会话展示方式',
  'settings.sidebarLayoutHelp': '选择被委派的一等公民 Worker 会话在侧边栏的呈现形式。',
  'settings.layoutFlat': '平铺展示（默认）',
  'settings.layoutNested': '按父子折叠嵌套',
  'settings.save': '保存设置',
  'settings.saving': '保存中…',
  'settings.saved': '已保存',
  'settings.loading': '正在加载 Mesh 设置…',
  'settings.attribution': '基于 DeepSeek Harness（Copyright © 2026 DeepSeek，MIT 协议）构建。',
}

/** Japanese localization dictionary for DSH Mesh UI copy. */
export const ja: Record<MeshLocaleKey, string> = { ...en }
/** Spanish localization dictionary for DSH Mesh UI copy. */
export const es: Record<MeshLocaleKey, string> = { ...en }
/** French localization dictionary for DSH Mesh UI copy. */
export const fr: Record<MeshLocaleKey, string> = { ...en }
/** German localization dictionary for DSH Mesh UI copy. */
export const de: Record<MeshLocaleKey, string> = { ...en }
/** Russian localization dictionary for DSH Mesh UI copy. */
export const ru: Record<MeshLocaleKey, string> = { ...en }
/** Portuguese localization dictionary for DSH Mesh UI copy. */
export const pt: Record<MeshLocaleKey, string> = { ...en }

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    harnessMesh: MeshLocaleKey
  }
}
