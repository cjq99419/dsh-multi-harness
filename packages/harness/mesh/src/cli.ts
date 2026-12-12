/**
 * Dependency-free control CLI (`dshm`) invoked by external and Standard agents.
 *
 * Reads `DSH_MESH_SOCKET` and `DSH_MESH_TOKEN` inherited from the parent
 * session environment, sends a single NDJSON command over the local socket,
 * formats human-readable or `--json` output, and exits immediately.
 *
 * Intentionally omits a `#!` header so `verify-application-entrypoints` keeps
 * `apps/cli` as the sole application entrypoint; the Host generates a thin
 * runtime shim in `<runtimeDir>/bin/dshm` that launches this module via Node.
 *
 * @module @deepseek-ai/dsh-harness-mesh/cli
 */

import { randomUUID } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { sendIpc } from './ipc-client.ts'
import { runMcpServer } from './mcp-server.ts'
import type {
  MeshAskResult,
  MeshDispatch,
  MeshDispatchDetails,
  MeshDispatchReceipt,
  MeshDoneResult,
  MeshEngineInfo,
  MeshHandoffResult,
  MeshIpcCommand,
  MeshMessage,
  MeshPermissionLevel,
  MeshRun,
  MeshSendResult,
  MeshTask,
  MeshTaskStatus,
  MeshTranscriptPage,
  MeshWakeupPolicy,
} from './types.ts'

interface ParsedArgs {
  readonly positionals: readonly string[]
  readonly flags: ReadonlyMap<string, string | true>
}

function parseArgv(argv: readonly string[]): ParsedArgs {
  const positionals: string[] = []
  const flags = new Map<string, string | true>()
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === undefined) continue
    if (token === '--') {
      positionals.push(...argv.slice(i + 1))
      break
    }
    if (token.startsWith('--')) {
      const eq = token.indexOf('=')
      if (eq > 2) {
        flags.set(token.slice(2, eq), token.slice(eq + 1))
        continue
      }
      const name = token.slice(2)
      const next = argv[i + 1]
      if (next !== undefined && !next.startsWith('--')) {
        flags.set(name, next)
        i += 1
      } else {
        flags.set(name, true)
      }
      continue
    }
    positionals.push(token)
  }
  return { positionals, flags }
}

function stringFlag(flags: ReadonlyMap<string, string | true>, name: string): string | undefined {
  const val = flags.get(name)
  return typeof val === 'string' ? val : undefined
}

function booleanFlag(flags: ReadonlyMap<string, string | true>, name: string): boolean {
  const val = flags.get(name)
  return val === true || val === 'true'
}

function readTextSource(
  flags: ReadonlyMap<string, string | true>,
  inlineKey: string,
  fileKey: string,
): string | undefined {
  const filePath = stringFlag(flags, fileKey)
  if (filePath !== undefined) {
    if (filePath === '-') {
      return readFileSync(0, 'utf8')
    }
    return readFileSync(filePath, 'utf8')
  }
  return stringFlag(flags, inlineKey)
}

function parseDeps(raw: string | undefined): readonly string[] | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  const trimmed = raw.trim()
  if (trimmed.startsWith('[')) {
    const parsed: unknown = JSON.parse(trimmed)
    if (!Array.isArray(parsed) || parsed.some(item => typeof item !== 'string')) {
      throw new Error('--deps JSON must be an array of task id strings')
    }
    return parsed as string[]
  }
  return trimmed.split(',').map(s => s.trim()).filter(Boolean)
}

function parseCsv(raw: string | undefined): readonly string[] | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  return raw.split(',').map(s => s.trim()).filter(Boolean)
}

function parseIntFlag(flags: ReadonlyMap<string, string | true>, name: string): number | undefined {
  const raw = stringFlag(flags, name)
  if (raw === undefined) return undefined
  const num = Number(raw)
  if (!Number.isSafeInteger(num)) {
    throw new Error(`--${name} must be an integer, got "${raw}"`)
  }
  return num
}

function parsePermissionFlag(raw: string | undefined): MeshPermissionLevel | undefined {
  if (raw === undefined) return undefined
  if (raw === 'read-only' || raw === 'workspace-write' || raw === 'danger-full-access') {
    return raw
  }
  throw new Error(`invalid --permission "${raw}" (expected read-only | workspace-write | danger-full-access)`)
}

function parseWakeupFlag(raw: string | undefined): MeshWakeupPolicy | undefined {
  if (raw === undefined) return undefined
  if (raw === 'queue' || raw === 'interrupt') return raw
  throw new Error(`invalid --wakeup "${raw}" (expected queue | interrupt)`)
}

function parseTaskStatusFlag(raw: string | undefined): MeshTaskStatus | undefined {
  if (raw === undefined) return undefined
  if (raw === 'pending' || raw === 'ready' || raw === 'in_progress' || raw === 'completed' || raw === 'failed') {
    return raw
  }
  throw new Error(`invalid --status "${raw}"`)
}

function buildCommand(parsed: ParsedArgs, env: NodeJS.ProcessEnv): MeshIpcCommand {
  const [verb, subverb] = parsed.positionals
  const { flags } = parsed
  const requestId = stringFlag(flags, 'request-id') ?? randomUUID()
  const envDispatchId = env['DSH_MESH_DISPATCH_ID']?.trim() || undefined

  if (verb === undefined || verb === 'guide' || verb === 'help') {
    return { action: 'guide' }
  }
  if (verb === 'engines') {
    return { action: 'engines' }
  }

  if (verb === 'run') {
    switch (subverb) {
      case 'create': {
        const objective = readTextSource(flags, 'objective', 'objective-file') ?? ''
        return { action: 'run-create', objective, requestId }
      }
      case 'list':
        return { action: 'run-list' }
      case 'show': {
        const runId = stringFlag(flags, 'run')
        return { action: 'run-show', ...(runId === undefined ? {} : { runId }) }
      }
      default:
        throw new Error('usage: dshm run <create|list|show> [options]')
    }
  }

  if (verb === 'task') {
    switch (subverb) {
      case 'create': {
        const spec = readTextSource(flags, 'spec', 'spec-file')
        if (spec === undefined || spec.trim() === '') {
          throw new Error('task create requires --spec <text> or --spec-file <path|->')
        }
        const runId = stringFlag(flags, 'run')
        const title = stringFlag(flags, 'title')
        const deps = parseDeps(stringFlag(flags, 'deps'))
        return {
          action: 'task-create',
          spec,
          requestId,
          ...(runId === undefined ? {} : { runId }),
          ...(title === undefined ? {} : { title }),
          ...(deps === undefined ? {} : { deps }),
        }
      }
      case 'list': {
        const runId = stringFlag(flags, 'run')
        const readyOnly = booleanFlag(flags, 'ready')
        return {
          action: 'task-list',
          ...(runId === undefined ? {} : { runId }),
          ...(readyOnly ? { readyOnly: true } : {}),
        }
      }
      case 'update': {
        const taskId = stringFlag(flags, 'task') ?? stringFlag(flags, 'id')
        if (taskId === undefined || taskId === '') throw new Error('task update requires --task <taskId>')
        const status = parseTaskStatusFlag(stringFlag(flags, 'status'))
        const note = readTextSource(flags, 'note', 'note-file')
        return {
          action: 'task-update',
          taskId,
          requestId,
          ...(status === undefined ? {} : { status }),
          ...(note === undefined ? {} : { note }),
        }
      }
      default:
        throw new Error('usage: dshm task <create|list|update> [options]')
    }
  }

  if (verb === 'dispatch') {
    const harness = stringFlag(flags, 'harness')
    const model = stringFlag(flags, 'model')
    const taskId = stringFlag(flags, 'task')
    const runId = stringFlag(flags, 'run')
    const title = stringFlag(flags, 'title')
    const spec = readTextSource(flags, 'spec', 'spec-file')
    const deps = parseDeps(stringFlag(flags, 'deps'))
    const rawWorktree = stringFlag(flags, 'worktree')
    if (rawWorktree !== undefined && rawWorktree !== 'current' && rawWorktree !== 'new-child') {
      throw new Error(`invalid --worktree "${rawWorktree}" (expected current | new-child)`)
    }
    const worktreeName = stringFlag(flags, 'name')
    const baseRef = stringFlag(flags, 'base')
    const sessionId = stringFlag(flags, 'session')
    const permission = parsePermissionFlag(stringFlag(flags, 'permission'))
    const wakeup = parseWakeupFlag(stringFlag(flags, 'wakeup'))
    const retryOf = stringFlag(flags, 'retry-of')
    if (taskId === undefined && (spec === undefined || spec.trim() === '')) {
      throw new Error('dispatch requires --task <taskId>, --spec <text>, or --spec-file <path|->')
    }
    return {
      action: 'dispatch',
      requestId,
      ...(harness === undefined ? {} : { harness }),
      ...(model === undefined ? {} : { model }),
      ...(taskId === undefined ? {} : { taskId }),
      ...(runId === undefined ? {} : { runId }),
      ...(title === undefined ? {} : { title }),
      ...(spec === undefined ? {} : { spec }),
      ...(deps === undefined ? {} : { deps }),
      ...(rawWorktree === undefined ? {} : { worktree: rawWorktree }),
      ...(worktreeName === undefined ? {} : { worktreeName }),
      ...(baseRef === undefined ? {} : { baseRef }),
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(permission === undefined ? {} : { permission }),
      ...(wakeup === undefined ? {} : { wakeup }),
      ...(retryOf === undefined ? {} : { retryOf }),
    }
  }

  if (verb === 'done') {
    const rawOutcome = stringFlag(flags, 'outcome') ?? 'succeeded'
    if (rawOutcome !== 'succeeded' && rawOutcome !== 'failed') {
      throw new Error(`invalid --outcome "${rawOutcome}" (expected succeeded | failed)`)
    }
    const body = readTextSource(flags, 'body', 'body-file')
    const summary = stringFlag(flags, 'summary')
    const resolvedBody = body ?? summary
    if (resolvedBody === undefined || resolvedBody.trim() === '') {
      throw new Error('done requires --body <text> or --body-file <path|->')
    }
    const dispatchId = stringFlag(flags, 'dispatch') ?? envDispatchId
    const filesModified = parseCsv(stringFlag(flags, 'files'))
    return {
      action: 'done',
      outcome: rawOutcome,
      body: resolvedBody,
      requestId,
      ...(dispatchId === undefined ? {} : { dispatchId }),
      ...(summary === undefined ? {} : { summary }),
      ...(filesModified === undefined ? {} : { filesModified }),
    }
  }

  if (verb === 'ask') {
    const question = readTextSource(flags, 'question', 'question-file')
    if (question === undefined || question.trim() === '') {
      throw new Error('ask requires --question <text> or --question-file <path|->')
    }
    const dispatchId = stringFlag(flags, 'dispatch') ?? envDispatchId
    return {
      action: 'ask',
      question,
      requestId,
      ...(dispatchId === undefined ? {} : { dispatchId }),
    }
  }

  if (verb === 'reply') {
    const messageId = stringFlag(flags, 'id') ?? stringFlag(flags, 'message')
    if (messageId === undefined || messageId === '') {
      throw new Error('reply requires --id <messageId>')
    }
    const body = readTextSource(flags, 'body', 'body-file')
    if (body === undefined || body.trim() === '') {
      throw new Error('reply requires --body <text> or --body-file <path|->')
    }
    const interrupt = booleanFlag(flags, 'interrupt')
    return {
      action: 'reply',
      messageId,
      body,
      requestId,
      ...(interrupt ? { interrupt: true } : {}),
    }
  }

  if (verb === 'send') {
    const to = stringFlag(flags, 'to')
    if (to === undefined || to === '') throw new Error('send requires --to <dispatchId|sessionId>')
    const body = readTextSource(flags, 'body', 'body-file')
    if (body === undefined || body.trim() === '') {
      throw new Error('send requires --body <text> or --body-file <path|->')
    }
    const subject = stringFlag(flags, 'subject')
    const interrupt = booleanFlag(flags, 'interrupt')
    return {
      action: 'send',
      to,
      body,
      requestId,
      ...(subject === undefined ? {} : { subject }),
      ...(interrupt ? { interrupt: true } : {}),
    }
  }

  if (verb === 'handoff') {
    const body = readTextSource(flags, 'body', 'body-file')
    if (body === undefined || body.trim() === '') {
      throw new Error('handoff requires --body <text> or --body-file <path|->')
    }
    const harness = stringFlag(flags, 'harness')
    const model = stringFlag(flags, 'model')
    const sessionId = stringFlag(flags, 'session')
    const title = stringFlag(flags, 'title')
    const rawWorktree = stringFlag(flags, 'worktree')
    if (rawWorktree !== undefined && rawWorktree !== 'current' && rawWorktree !== 'new-child') {
      throw new Error(`invalid --worktree "${rawWorktree}" (expected current | new-child)`)
    }
    const worktreeName = stringFlag(flags, 'name')
    const permission = parsePermissionFlag(stringFlag(flags, 'permission'))
    return {
      action: 'handoff',
      body,
      requestId,
      ...(harness === undefined ? {} : { harness }),
      ...(model === undefined ? {} : { model }),
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(title === undefined ? {} : { title }),
      ...(rawWorktree === undefined ? {} : { worktree: rawWorktree }),
      ...(worktreeName === undefined ? {} : { worktreeName }),
      ...(permission === undefined ? {} : { permission }),
    }
  }

  if (verb === 'list') {
    const runId = stringFlag(flags, 'run')
    const activeOnly = booleanFlag(flags, 'active')
    return {
      action: 'list',
      ...(runId === undefined ? {} : { runId }),
      ...(activeOnly ? { activeOnly: true } : {}),
    }
  }

  if (verb === 'show') {
    const dispatchId = stringFlag(flags, 'dispatch') ?? subverb
    if (dispatchId === undefined || dispatchId === '') throw new Error('show requires --dispatch <dispatchId>')
    return { action: 'show', dispatchId }
  }

  if (verb === 'read') {
    const dispatchId = stringFlag(flags, 'dispatch') ?? subverb
    if (dispatchId === undefined || dispatchId === '') throw new Error('read requires --dispatch <dispatchId>')
    const cursor = parseIntFlag(flags, 'cursor')
    const limit = parseIntFlag(flags, 'limit')
    return {
      action: 'read',
      dispatchId,
      ...(cursor === undefined ? {} : { cursor }),
      ...(limit === undefined ? {} : { limit }),
    }
  }

  if (verb === 'inbox') {
    const limit = parseIntFlag(flags, 'limit')
    return { action: 'inbox', ...(limit === undefined ? {} : { limit }) }
  }

  if (verb === 'stop') {
    const dispatchId = stringFlag(flags, 'dispatch') ?? subverb
    if (dispatchId === undefined || dispatchId === '') throw new Error('stop requires --dispatch <dispatchId>')
    const reason = stringFlag(flags, 'reason')
    return {
      action: 'stop',
      dispatchId,
      requestId,
      ...(reason === undefined ? {} : { reason }),
    }
  }

  throw new Error(`unknown command "${verb}"; run \`dshm guide\` for usage`)
}

function formatHumanOutput(action: MeshIpcCommand['action'], result: unknown): string {
  switch (action) {
    case 'guide':
      return typeof result === 'string' ? result : JSON.stringify(result, null, 2)
    case 'engines': {
      const list = result as readonly MeshEngineInfo[]
      if (list.length === 0) return 'No engines discovered.'
      return list.map(e => `${e.id}\t${e.status}\t${e.name}${e.detail ? `\t${e.detail}` : ''}`).join('\n')
    }
    case 'dispatch': {
      const r = result as MeshDispatchReceipt
      return [
        `Dispatched ${r.dispatchId} (${r.harness} -> ${r.workerSessionId})`,
        `Task: ${r.taskId} | Run: ${r.runId} | Status: ${r.status} | Wakeup: ${r.wakeupPolicy}`,
        `CWD: ${r.cwd}${r.worktree ? ` (branch: ${r.worktree.branch})` : ''}`,
        'End your turn now to receive reactive wakeup mail when this worker completes or asks a question.',
      ].join('\n')
    }
    case 'done': {
      const r = result as MeshDoneResult
      const lines = [
        `Settled ${r.dispatch.id} (${r.dispatch.outcome ?? 'succeeded'}) -> notified ${r.message.toSessionId}`,
      ]
      if (r.newlyReadyTasks.length > 0) {
        lines.push(`Newly unblocked tasks: ${r.newlyReadyTasks.map(t => t.id).join(', ')}`)
      }
      return lines.join('\n')
    }
    case 'ask': {
      const r = result as MeshAskResult
      return `Question ${r.message.id} sent to ${r.message.toSessionId}. End your turn now; the Host will wake you with the reply.`
    }
    case 'reply':
    case 'send': {
      const r = result as MeshSendResult
      return `Sent ${r.message.id} to ${r.targetSessionId}${r.interrupted ? ' (interrupted active turn)' : ''}${r.resumedFromCold ? ' (resumed session)' : ''}`
    }
    case 'handoff': {
      const r = result as MeshHandoffResult
      return `Handed off to ${r.targetSessionId} (${r.harness}), message ${r.message.id}`
    }
    case 'list': {
      const list = result as readonly MeshDispatch[]
      if (list.length === 0) return 'No dispatches.'
      return list.map((d) => {
        const approvalNote = d.pendingApproval !== undefined ? ` [approval: ${d.pendingApproval.toolName}]` : ''
        return `${d.id}\t${d.status}\t${d.harness}\t${d.workerSessionId}\t${d.title}${approvalNote}`
      }).join('\n')
    }
    case 'read': {
      const page = result as MeshTranscriptPage
      const header = `Dispatch ${page.dispatchId} | status: ${page.status} | live: ${page.liveAgentStatus} | nextCursor: ${page.nextCursor} | hasMore: ${page.hasMore}`
      const rows = page.entries.map((entry) => {
        const prefix = entry.kind === 'tool_call'
          ? `[${entry.seq}] tool_call(${entry.toolName ?? 'tool'})`
          : `[${entry.seq}] ${entry.kind}${entry.isError ? '(error)' : ''}`
        return `${prefix}: ${entry.text}`
      })
      return rows.length === 0 ? `${header}\n(no entries at or after cursor)` : `${header}\n${rows.join('\n')}`
    }
    case 'run-create':
    case 'run-show': {
      const run = result as MeshRun
      return `${run.id}\t${run.status}\t${run.objective}`
    }
    case 'run-list': {
      const runs = result as readonly MeshRun[]
      return runs.length === 0
        ? 'No runs.'
        : runs.map(r => `${r.id}\t${r.status}\t${r.objective}`).join('\n')
    }
    case 'task-create':
    case 'task-update': {
      const task = result as MeshTask
      return `${task.id}\t${task.status}\t${task.title}`
    }
    case 'task-list': {
      const tasks = result as readonly MeshTask[]
      return tasks.length === 0
        ? 'No tasks.'
        : tasks.map(t => `${t.id}\t${t.status}\tdeps=[${t.deps.join(',')}]\t${t.title}`).join('\n')
    }
    case 'show': {
      const details = result as MeshDispatchDetails
      return JSON.stringify(details, null, 2)
    }
    case 'inbox': {
      const msgs = result as readonly MeshMessage[]
      if (msgs.length === 0) return 'No messages.'
      return msgs.map(m => `${m.id}\t${m.type}\t${m.status}\tfrom:${m.fromSessionId}\tto:${m.toSessionId}\t${m.subject}`).join('\n')
    }
    case 'stop': {
      const d = result as MeshDispatch
      return `${d.id}\t${d.status}\tfenced=${String(d.fenced)}`
    }
  }
}

/**
 * Execute the `dshm` CLI logic against an active Mesh IPC socket.
 * @param argv - Command-line arguments excluding `node` and script path.
 * @param env - Environment providing `DSH_MESH_SOCKET` and `DSH_MESH_TOKEN`.
 * @returns Exit code (`0` on success, `1` on validation or IPC failure) and text output.
 */
export async function runCli(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  try {
    const parsed = parseArgv(argv)
    const jsonOutput = booleanFlag(parsed.flags, 'json')
    const socketPath = env['DSH_MESH_SOCKET']?.trim()
    const token = env['DSH_MESH_TOKEN']?.trim()
    if (socketPath === undefined || socketPath === '' || token === undefined || token === '') {
      throw new Error('DSH_MESH_SOCKET / DSH_MESH_TOKEN are not set in this environment')
    }
    const command = buildCommand(parsed, env)
    const response = await sendIpc(socketPath, { token, command })
    if (!response.ok) {
      return {
        exitCode: 1,
        stdout: '',
        stderr: jsonOutput ? JSON.stringify(response) : `Error (${response.code}): ${response.message}`,
      }
    }
    const out = jsonOutput
      ? JSON.stringify(response.result, null, 2)
      : formatHumanOutput(command.action, response.result)
    return { exitCode: 0, stdout: out, stderr: '' }
  } catch (error: unknown) {
    return {
      exitCode: 1,
      stdout: '',
      stderr: `Error: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

function isDirectEntrypoint(): boolean {
  const entry = process.argv[1]
  if (entry === undefined) return false
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href
  } catch (_realpathFailed: unknown) {
    // Fall back to lexical resolution when the script path cannot be realpathed.
    return import.meta.url === pathToFileURL(resolve(entry)).href
  }
}

if (isDirectEntrypoint()) {
  if (process.argv[2] === 'mcp') {
    void runMcpServer(process.env).catch((error: unknown) => {
      const detail = error instanceof Error ? error.message : String(error)
      process.stderr.write(`dshm mcp error: ${detail}\n`)
      process.exitCode = 1
    })
  } else {
    void runCli(process.argv.slice(2), process.env).then((result) => {
      if (result.stdout !== '') process.stdout.write(`${result.stdout}\n`)
      if (result.stderr !== '') process.stderr.write(`${result.stderr}\n`)
      process.exitCode = result.exitCode
    })
  }
}
