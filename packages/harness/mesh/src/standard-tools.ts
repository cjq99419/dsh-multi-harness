/**
 * Native DSH Standard (`ReactLoopAgent`) tool and prompt integration for Mesh.
 *
 * Registers `mesh_*` tools on `ctx.tools` and the compact capability card on
 * `ctx.systemPrompt` via `ctx.inject()` whenever those optional host services
 * are mounted, attributing every call directly through `ctx.agents.requireInitiator()`.
 *
 * @module @deepseek-ai/dsh-harness-mesh/standard-tools
 */

import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { MeshIpcCommand, MeshPermissionLevel, MeshWakeupPolicy } from './types.ts'

/** Minimal execution face required by Standard tools from {@link MeshService}. */
export interface MeshToolHost {
  isEnabled(): boolean
  capabilityCard(): string
  executeCommand(callerSessionId: SessionId, command: MeshIpcCommand): Promise<unknown>
}

function asPermission(value: string | undefined): MeshPermissionLevel | undefined {
  if (value === 'read-only' || value === 'workspace-write' || value === 'danger-full-access') {
    return value
  }
  return undefined
}

function asWakeup(value: string | undefined): MeshWakeupPolicy | undefined {
  if (value === 'queue' || value === 'interrupt') return value
  return undefined
}

/**
 * Register native `mesh_*` tools and the compact Mesh capability prompt section
 * for DSH Standard sessions when `tools` and `systemPrompt` are mounted.
 *
 * @param ctx - Mesh plugin context.
 * @param host - Live MeshService instance.
 * @returns Disposer unregistering both child injections.
 */
export function registerStandardMeshTools(ctx: Context, host: MeshToolHost): () => void {
  const unfollowTools = ctx.inject(['tools'], (toolCtx) => {
    const runForCaller = async (command: MeshIpcCommand): Promise<string> => {
      if (!host.isEnabled()) {
        throw new Error('DSH Mesh is currently disabled in Settings')
      }
      const caller = toolCtx.agents.requireInitiator().id
      const result = await host.executeCommand(caller, command)
      return typeof result === 'string' ? result : JSON.stringify(result, null, 2)
    }

    const definitions = [
      defineTool({
        name: 'mesh_guide',
        description: 'Load the full DSH Mesh multi-agent orchestration manual and available engines.',
        parameters: {},
        output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
        execute: () => runForCaller({ action: 'guide' }),
      }),
      defineTool({
        name: 'mesh_engines',
        description: 'List installed/ready harness engines available for cross-engine delegation.',
        parameters: {},
        output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
        execute: () => runForCaller({ action: 'engines' }),
      }),
      defineTool({
        name: 'mesh_dispatch',
        description: 'Delegate work to a first-class worker session on any harness (claude-code, codex, antigravity, standard). End your turn after dispatching to wait reactively.',
        parameters: {
          harness: { type: 'string', description: 'Target harness id (e.g. codex, claude-code, antigravity, standard).' },
          model: { type: 'string', description: 'Optional model override.' },
          taskId: { type: 'string', description: 'Existing ready Task id to dispatch.' },
          title: { type: 'string', description: 'Short display title for the task.' },
          spec: { type: 'string', description: 'Complete task specification for the worker.' },
          worktree: { type: 'string', enum: ['current', 'new-child'], description: 'Workspace placement (use new-child for parallel file edits).' },
          worktreeName: { type: 'string', description: 'Optional slug for the new worktree branch.' },
          permission: { type: 'string', enum: ['read-only', 'workspace-write', 'danger-full-access'], description: 'Optional permission ceiling (cannot exceed yours).' },
          wakeup: { type: 'string', enum: ['queue', 'interrupt'], description: 'Wakeup policy when worker reports back (default queue).' },
          retryOf: { type: 'string', description: 'Prior dispatch id being retried for the same Task.' },
        },
        output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
        execute: (args) => {
          const permission = asPermission(args.permission)
          const wakeup = asWakeup(args.wakeup)
          return runForCaller({
            action: 'dispatch',
            ...(args.harness === undefined ? {} : { harness: args.harness }),
            ...(args.model === undefined ? {} : { model: args.model }),
            ...(args.taskId === undefined ? {} : { taskId: args.taskId }),
            ...(args.title === undefined ? {} : { title: args.title }),
            ...(args.spec === undefined ? {} : { spec: args.spec }),
            ...(args.worktree === undefined ? {} : { worktree: args.worktree }),
            ...(args.worktreeName === undefined ? {} : { worktreeName: args.worktreeName }),
            ...(permission === undefined ? {} : { permission }),
            ...(wakeup === undefined ? {} : { wakeup }),
            ...(args.retryOf === undefined ? {} : { retryOf: args.retryOf }),
          })
        },
      }),
      defineTool({
        name: 'mesh_task',
        description: 'Create or list DAG Tasks with optional dependency IDs in the current Run.',
        parameters: {
          op: { type: 'string', required: true, enum: ['create', 'list'], description: 'Operation to perform.' },
          title: { type: 'string', description: 'Task title (for create).' },
          spec: { type: 'string', description: 'Task specification (for create).' },
          deps: { type: 'array', items: { type: 'string' }, description: 'Dependency task IDs (for create).' },
          readyOnly: { type: 'boolean', description: 'Only return ready tasks (for list).' },
        },
        output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
        execute: (args) => {
          if (args.op === 'list') {
            return runForCaller({
              action: 'task-list',
              ...(args.readyOnly === undefined ? {} : { readyOnly: args.readyOnly }),
            })
          }
          return runForCaller({
            action: 'task-create',
            spec: args.spec ?? '',
            ...(args.title === undefined ? {} : { title: args.title }),
            ...(args.deps === undefined ? {} : { deps: args.deps }),
          })
        },
      }),
      defineTool({
        name: 'mesh_done',
        description: 'Report completion of an assigned Mesh Dispatch back to the coordinator.',
        parameters: {
          dispatchId: { type: 'string', description: 'Optional explicit Dispatch id.' },
          outcome: { type: 'string', enum: ['succeeded', 'failed'], description: 'Completion outcome (default succeeded).' },
          body: { type: 'string', required: true, description: 'Structured completion report.' },
          filesModified: { type: 'array', items: { type: 'string' }, description: 'Modified file paths.' },
        },
        output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
        execute: args => runForCaller({
          action: 'done',
          outcome: args.outcome ?? 'succeeded',
          body: args.body,
          ...(args.dispatchId === undefined ? {} : { dispatchId: args.dispatchId }),
          ...(args.filesModified === undefined ? {} : { filesModified: args.filesModified }),
        }),
      }),
      defineTool({
        name: 'mesh_ask',
        description: 'Ask the coordinator a blocking question and end your turn to wait for the reply.',
        parameters: {
          dispatchId: { type: 'string', description: 'Optional explicit Dispatch id.' },
          question: { type: 'string', required: true, description: 'Question for the coordinator.' },
        },
        output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
        execute: args => runForCaller({
          action: 'ask',
          question: args.question,
          ...(args.dispatchId === undefined ? {} : { dispatchId: args.dispatchId }),
        }),
      }),
      defineTool({
        name: 'mesh_reply',
        description: 'Reply to a worker question message id, waking the worker in its existing context.',
        parameters: {
          messageId: { type: 'string', required: true, description: 'Question message id (`msg_...`).' },
          body: { type: 'string', required: true, description: 'Answer to deliver.' },
          interrupt: { type: 'boolean', description: 'Interrupt target if currently busy.' },
        },
        output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
        execute: args => runForCaller({
          action: 'reply',
          messageId: args.messageId,
          body: args.body,
          ...(args.interrupt === undefined ? {} : { interrupt: args.interrupt }),
        }),
      }),
      defineTool({
        name: 'mesh_send',
        description: 'Send a follow-up message to a worker dispatch or session (supports --interrupt).',
        parameters: {
          to: { type: 'string', required: true, description: 'Target dispatchId (`disp_...`) or sessionId.' },
          body: { type: 'string', required: true, description: 'Message content.' },
          subject: { type: 'string', description: 'Optional subject.' },
          interrupt: { type: 'boolean', description: 'Interrupt target if currently busy.' },
        },
        output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
        execute: args => runForCaller({
          action: 'send',
          to: args.to,
          body: args.body,
          ...(args.subject === undefined ? {} : { subject: args.subject }),
          ...(args.interrupt === undefined ? {} : { interrupt: args.interrupt }),
        }),
      }),
      defineTool({
        name: 'mesh_list',
        description: 'List dispatched Mesh workers and their current status.',
        parameters: {
          activeOnly: { type: 'boolean', description: 'Only list unsettled active workers.' },
        },
        output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
        execute: args => runForCaller({
          action: 'list',
          ...(args.activeOnly === undefined ? {} : { activeOnly: args.activeOnly }),
        }),
      }),
      defineTool({
        name: 'mesh_read',
        description: 'Read bounded V4 transcript entries from a worker dispatch starting after a cursor.',
        parameters: {
          dispatchId: { type: 'string', required: true, description: 'Target dispatchId (`disp_...`).' },
          cursor: { type: 'integer', description: 'Starting Session seq offset (default 0).' },
          limit: { type: 'integer', description: 'Max entries to return (default 40, max 100).' },
        },
        output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
        execute: args => runForCaller({
          action: 'read',
          dispatchId: args.dispatchId,
          ...(args.cursor === undefined ? {} : { cursor: args.cursor }),
          ...(args.limit === undefined ? {} : { limit: args.limit }),
        }),
      }),
      defineTool({
        name: 'mesh_stop',
        description: 'Stop and fence an active worker dispatch.',
        parameters: {
          dispatchId: { type: 'string', required: true, description: 'Target dispatchId (`disp_...`).' },
          reason: { type: 'string', description: 'Optional stop reason.' },
        },
        output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
        execute: args => runForCaller({
          action: 'stop',
          dispatchId: args.dispatchId,
          ...(args.reason === undefined ? {} : { reason: args.reason }),
        }),
      }),
    ]

    for (const def of definitions) {
      toolCtx.tools.register(def, {
        when: () => host.isEnabled(),
      })
    }
  })

  const unfollowPrompt = ctx.inject(['systemPrompt'], (promptCtx) => {
    promptCtx.systemPrompt.section({
      name: 'harness-mesh',
      order: 2850,
      interpolate: false,
      text: () => (host.isEnabled() ? host.capabilityCard() : ''),
    })
  })

  return () => {
    void unfollowTools.dispose()
    void unfollowPrompt.dispose()
  }
}
