/**
 * Browser entry of DSH Mesh (`@deepseek-ai/dsh-harness-mesh/client`).
 *
 * Mounts the generated `mesh` Remote contribution via `ctx.remote.$mount()`
 * and contributes:
 * - `conversation.input.dock` (`id: 'mesh'`, `order: 10`): live MeshStatusDock
 * - `settings.section` (`id: 'mesh'`, `order: 16`): MeshSettingsSection
 *
 * @module @deepseek-ai/dsh-harness-mesh/client
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import remote from '@deepseek-ai/dsh-harness-mesh/remote'
import type { MeshConfig, MeshConfigUpdate } from '../types.ts'
import { de, en, es, fr, ja, MESH_LOCALE_NS, pt, ru, zh } from './locales.ts'
import { MeshSettingsSection, type MeshSettingsSectionInjected } from './MeshSettingsSection.tsx'
import { MeshStatusDock, type MeshStatusDockInjected } from './MeshStatusDock.tsx'
import { MeshClientStore } from './store.ts'

export { MeshClientStore } from './store.ts'
export type { MeshClientState } from './store.ts'

/** Required Client services before mounting the `mesh` Remote contribution. */
export const inject = ['remote', 'slots', 'locale', 'uiWorkspace']

function registerUi(ctx: ClientContext): void {
  ctx.effect(
    () => ctx.locale.register(MESH_LOCALE_NS, { zh, en, ja, es, fr, de, ru, pt }),
    'harness-mesh: dictionaries',
  )

  const clientStore = new MeshClientStore(ctx)
  ctx.effect(() => () => { clientStore.dispose() }, 'harness-mesh: store')
  ctx.effect(() => clientStore.startTopologyWatch(), 'harness-mesh: topology stream')
  ctx.effect(
    () => ctx.uiWorkspace.registerSessionHierarchy(clientStore.hierarchyStore),
    'harness-mesh: sidebar hierarchy',
  )

  ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
    name: 'conversation.input.dock',
    id: 'mesh',
    order: 10,
    locale: MESH_LOCALE_NS,
    inject: (): MeshStatusDockInjected => ({
      hooks: { meshState: clientStore.store },
      watchSession: id => clientStore.watchSession(id),
      openSession: (id) => { ctx.uiWorkspace.openSession(id) },
      unarchiveAndOpenSession: async (id) => {
        clientStore.clearActionError()
        try {
          await ctx.uiWorkspace.unarchiveSession(id)
          ctx.uiWorkspace.openSession(id)
        } catch (error: unknown) {
          clientStore.reportActionError(error instanceof Error ? error.message : String(error))
        }
      },
      archiveWorkerSessions: async (ids) => {
        if (ids.length === 0) return
        clientStore.clearActionError()
        const settled = await Promise.allSettled(ids.map(id => ctx.uiWorkspace.archiveSession(id)))
        const rejected = settled.find((item): item is PromiseRejectedResult => item.status === 'rejected')
        if (rejected !== undefined) {
          const reason: unknown = rejected.reason
          clientStore.reportActionError(reason instanceof Error ? reason.message : String(reason))
        }
      },
      stopDispatch: id => clientStore.stopDispatch(id),
      detachDispatch: id => clientStore.detachDispatch(id),
    }),
  }, MeshStatusDock))

  const getConfig = async (): Promise<MeshConfig> => {
    const res = await ctx.remote.mesh.getConfig()
    if (!res.ok) throw new Error(res.error.message)
    return res.value
  }

  const saveConfig = async (update: MeshConfigUpdate): Promise<MeshConfig> => {
    const res = await ctx.remote.mesh.saveConfig(update)
    if (!res.ok) throw new Error(res.error.message)
    return res.value
  }

  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'mesh',
    order: 16,
    label: () => ctx.locale.bind(MESH_LOCALE_NS)('settings.nav'),
    locale: MESH_LOCALE_NS,
    inject: (): MeshSettingsSectionInjected => ({
      getConfig,
      saveConfig,
    }),
  }, MeshSettingsSection))
}

/**
 * Mount the generated `mesh` Remote contribution, then register the Mesh browser UI.
 * @param ctx - Client root context.
 * @returns Disposer tearing down UI slots before unmounting the Remote.
 */
export async function apply(ctx: ClientContext): Promise<() => Promise<void>> {
  const unmountRemote = await ctx.remote.$mount(remote)
  const ui = ctx.inject(['remote.mesh', 'slots', 'locale', 'uiWorkspace'], registerUi)
  try {
    await ui
  } catch (error) {
    await ui.dispose()
    await unmountRemote()
    throw error
  }
  return async () => {
    await ui.dispose()
    await unmountRemote()
  }
}
