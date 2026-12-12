/**
 * Model-facing instructions, capability card, `dshm guide` manual, and message
 * envelopes for DSH Mesh.
 *
 * Keeps idle sessions at minimal token overhead (~70 tokens) while giving
 * dispatched workers self-contained execution/reporting contracts and giving
 * coordinators structured reactive wakeups.
 *
 * @module @deepseek-ai/dsh-harness-mesh/guide
 */

import type {
  MeshDispatch,
  MeshEngineInfo,
  MeshMessage,
  MeshPermissionLevel,
  MeshTask,
  MeshWakeupPolicy,
} from './types.ts'

/**
 * Compact 3-line capability card injected into external sessions when Mesh is enabled.
 * @param engines - Current harness engine readiness list.
 * @returns Short prompt addendum pointing models to `dshm guide`.
 */
export function buildMeshCapabilityCard(engines: readonly MeshEngineInfo[]): string {
  const ready = engines.filter(e => e.status === 'ready').map(e => e.id)
  const engineLine = ready.length > 0
    ? `Ready engines: ${ready.join(', ')}.`
    : 'Call `mesh_engines` (or run `dshm engines`) to inspect available engines.'
  return [
    '[DSH Mesh] Cross-engine orchestration active via `mesh_*` MCP tools (`mesh_guide`, `mesh_dispatch`, `mesh_done`) or `dshm` CLI.',
    engineLine,
    'Only when delegating or collaborating across agents, call `mesh_guide` (or `dshm guide`) first.',
  ].join('\n')
}

/**
 * Full on-demand orchestration manual returned by `dshm guide` (and `mesh_guide`).
 * @param engines - Current harness engine readiness list.
 * @returns Version-matched Mesh CLI usage and reactive coordination discipline.
 */
export function buildMeshGuide(engines: readonly MeshEngineInfo[]): string {
  const engineRows = engines
    .map(e => `- ${e.id} (${e.name}): ${e.status}${e.detail ? ` — ${e.detail}` : ''}`)
    .join('\n')

  return `# DSH Mesh Orchestration Guide

All agents in DSH Mesh are first-class Workspace Sessions. Identity is injected automatically via your session environment — never pass your own session ID manually.

## Available Engines
${engineRows || '(none discovered)'}

## Core Coordinator Pattern (Reactive Wakeup — NEVER Poll)
Prefer the native \`mesh_*\` MCP tools (\`mesh_guide\`, \`mesh_engines\`, \`mesh_dispatch\`, \`mesh_reply\`, \`mesh_send\`, \`mesh_read\`, \`mesh_done\`, \`mesh_ask\`, etc.) whenever available — they run cleanly outside shell sandboxes without approval prompts. Fall back to the equivalent \`dshm\` shell CLI commands only if MCP tools are unavailable in your harness.

1. Dispatch one or more workers in parallel using \`mesh_dispatch\` (or \`dshm dispatch\`).
   - Use \`--worktree current\` (default) for read-only analysis, reviews, or sequential edits.
   - Use \`--worktree new-child --name <slug>\` when parallel workers modify overlapping files.
   - Use \`--permission read-only\` for safe read-only reviewers (cannot escalate above your own permission).
   - Use \`--wakeup queue\` (default) or \`--wakeup interrupt\` (only for urgent stop-loss sentinel tasks).
   - Pass long specs via \`mesh_dispatch\` \`spec\` argument (or \`--spec-file <path>\` / \`-\` in CLI) to avoid shell quoting bugs.
2. **End your turn immediately after dispatching.** Do NOT run \`sleep\` or poll \`dshm list\` in a loop.
   The Host automatically wakes you with a \`[Mesh Mail]\` envelope when a worker reports \`done\`, asks a question (\`ask\`), or fails (\`escalation\`).
3. Inspect incremental worker output anytime with \`mesh_read\` / \`dshm read --dispatch <id> [--cursor <seq>]\`.
4. Send follow-up instructions to a worker (even after it settled) with \`mesh_send\` / \`dshm send --to <dispatchId> --body-file <path> [--interrupt]\`.
5. Answer a worker's question with \`mesh_reply\` / \`dshm reply --id <messageId> --body "..."\`, which wakes the worker in its existing context.

## Task DAGs (Optional Multi-Stage Dependencies)
- \`dshm run create --objective "..."\`
- \`dshm task create --title "..." --deps '["task_1"]' --spec-file spec.md\`
- \`dshm task list --ready\`
- \`dshm dispatch --task <taskId> --harness <engine> ...\`
- When a dependency completes, \`newlyReadyTasks\` lists newly unblocked downstream tasks.

## Worker Protocol (When You Receive a [Mesh Dispatch])
- Do the requested work carefully in the assigned working directory.
- Use \`mesh_ask\` (preferred if MCP tools are available) or \`dshm ask --question "..."\` when blocked by an ambiguity requiring coordinator input, then **end your turn immediately**.
- When finished, ALWAYS report via \`mesh_done\` (preferred MCP tool) or \`dshm done --outcome succeeded --body-file report.md [--files path1,path2]\` before ending your turn.
  (Use \`outcome: "succeeded"\` whenever you completed the investigation/task, even if tests found bugs — list findings in the report. Use \`outcome: "failed"\` only when environment/access prevented completing the work.)

## Key Commands
- \`dshm engines\` — check engine readiness and default models
- \`dshm dispatch --harness <id> [--model <m>] [--worktree current|new-child] [--name <slug>] [--permission read-only|workspace-write] [--wakeup queue|interrupt] [--task <taskId> | --spec <text> | --spec-file <path>]\`
- \`dshm handoff --harness <id> --body-file brief.md\` — one-way handoff to a new/existing session without waiting for completion
- \`dshm list [--active]\` | \`dshm show --dispatch <id>\` | \`dshm read --dispatch <id> [--cursor <n>]\` | \`dshm inbox\`
- \`dshm send --to <dispatchId|sessionId> --body <text> [--body-file <path>] [--interrupt]\`
- \`dshm ask --question "..."\` | \`dshm reply --id <messageId> --body "..."\`
- \`dshm done --outcome succeeded|failed --body <text> [--body-file <path>] [--files a,b]\`
- \`dshm stop --dispatch <id> [--reason "..."]\`
`
}

/** Parameters used to render a Dispatch preamble prepended to a worker's task prompt. */
export interface DispatchPreambleInput {
  readonly dispatchId: string
  readonly taskId: string
  readonly runId: string
  readonly coordinatorSessionId: string
  readonly title: string
  readonly spec: string
  readonly cwd: string
  readonly branch?: string
  readonly permission?: MeshPermissionLevel
  readonly wakeupPolicy: MeshWakeupPolicy
}

/**
 * Format the structured `[Mesh Dispatch]` preamble delivered to a worker Session.
 * Gives the worker exact IDs and completion/question commands without requiring `dshm guide`.
 * @param input - Dispatch metadata and task specification fields.
 * @returns Formatted preamble prepended to the worker prompt.
 */
export function formatDispatchPreamble(input: DispatchPreambleInput): string {
  const lines = [
    `[Mesh] ${input.title}`,
    `Dispatch: ${input.dispatchId} | Task: ${input.taskId} | Run: ${input.runId} | Coordinator: ${input.coordinatorSessionId}`,
    `Working directory: ${input.cwd}${input.branch ? ` (branch: ${input.branch})` : ''}`,
    ...(input.permission ? [`Permission ceiling: ${input.permission}`] : []),
    `Wakeup mode: ${input.wakeupPolicy}`,
    '',
    'Obligations:',
    '1. If blocked by an ambiguity requiring coordinator input, call `mesh_ask` (or run `dshm ask --question "..."`) and END your turn immediately; you will be woken with the answer.',
    '2. When done, ALWAYS call `mesh_done` (preferred when `mesh_*` MCP tools are available) or run `dshm done --outcome succeeded --body "..."` before ending.',
    '',
    '--- Task Specification ---',
    input.spec.trim(),
  ]
  return lines.join('\n')
}

/**
 * Format an incoming `[Mesh Mail]` wakeup envelope delivered to an agent's Inbox.
 * @param input - Envelope metadata, optional Dispatch context, and unlocked tasks.
 * @returns Formatted mail text injected into the target agent's inbox.
 */
export function formatMailEnvelope(input: {
  readonly message: MeshMessage
  readonly dispatch?: MeshDispatch
  readonly newlyReadyTasks?: readonly MeshTask[]
}): string {
  const { message, dispatch, newlyReadyTasks } = input
  const headerParts = [
    `[Mesh Mail ${message.id} | type: ${message.type}]`,
    `From session: ${message.fromSessionId}`,
    ...(message.fromDispatchId ? [`From dispatch: ${message.fromDispatchId}`] : []),
    ...(dispatch ? [`Worker harness: ${dispatch.harness} | Task: ${dispatch.taskId}`] : []),
    ...(message.inReplyTo ? [`In reply to: ${message.inReplyTo}`] : []),
    ...(message.outcome ? [`Outcome: ${message.outcome}`] : []),
    ...(message.filesModified && message.filesModified.length > 0
      ? [`Files modified: ${message.filesModified.join(', ')}`]
      : []),
    `Subject: ${message.subject}`,
  ]

  const footerHints: string[] = []
  if (message.type === 'question') {
    footerHints.push(`Reply via MCP \`mesh_reply\` (messageId="${message.id}") or CLI: dshm reply --id ${message.id} --body "<your answer>"`)
  } else if (message.type === 'escalation' && message.fromDispatchId !== undefined) {
    footerHints.push(
      `Inspect output: \`mesh_read\` (dispatchId="${message.fromDispatchId}") / dshm read --dispatch ${message.fromDispatchId}`,
      `Nudge worker: \`mesh_send\` (to="${message.fromDispatchId}") / dshm send --to ${message.fromDispatchId} --body "..."`,
      `Or retry task: \`mesh_dispatch\` / dshm dispatch --task ${message.taskId ?? ''} --retry-of ${message.fromDispatchId} --harness ${dispatch?.harness ?? 'codex'}`,
    )
  }

  if (newlyReadyTasks !== undefined && newlyReadyTasks.length > 0) {
    footerHints.push(
      'Newly unblocked ready tasks:',
      ...newlyReadyTasks.map(t => `- ${t.id}: ${t.title} (use \`mesh_dispatch\` or \`dshm dispatch --task ${t.id} --harness <engine>\`)`),
    )
  }

  return [
    ...headerParts,
    '',
    message.body.trim(),
    ...(footerHints.length > 0 ? ['', '---', ...footerHints] : []),
  ].join('\n')
}
