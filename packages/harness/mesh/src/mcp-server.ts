/**
 * Zero-dependency stdio MCP server (`dshm mcp`) bridging sandboxed external
 * harness workers and coordinators to the Host's authenticated Mesh IPC socket.
 *
 * Spawned directly by external drivers (e.g. `codex app-server` outside macOS
 * Seatbelt, or Claude Agent SDK with `autoApprove: true`) so `read-only` and
 * `workspace-write` workers can orchestrate and report completion without
 * hitting sandbox `connect EPERM` errors or repetitive shell approvals.
 *
 * @module @deepseek-ai/dsh-harness-mesh/mcp-server
 */

import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { sendIpc } from './ipc-client.ts'
import type {
  MeshIpcCommand,
  MeshPermissionLevel,
  MeshWakeupPolicy,
} from './types.ts'

interface McpToolDescriptor {
  readonly name: string
  readonly description: string
  readonly inputSchema: Readonly<Record<string, unknown>>
  readonly annotations: {
    readonly readOnlyHint: boolean
    readonly destructiveHint: boolean
    readonly openWorldHint: boolean
  }
}

const MCP_PROTOCOL_VERSION = '2024-11-05'

function toolDef(
  name: string,
  description: string,
  properties: Readonly<Record<string, unknown>>,
  required: readonly string[] = [],
  readOnlyHint = false,
): McpToolDescriptor {
  return {
    name,
    description,
    inputSchema: {
      type: 'object',
      properties,
      ...(required.length > 0 ? { required } : {}),
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint,
      destructiveHint: false,
      openWorldHint: false,
    },
  }
}

const MESH_MCP_TOOLS: readonly McpToolDescriptor[] = [
  toolDef(
    'mesh_guide',
    'Load the full DSH Mesh multi-agent orchestration manual, engines, and reactive coordination rules.',
    {},
    [],
    true,
  ),
  toolDef(
    'mesh_engines',
    'List installed/ready harness engines (claude-code, codex, antigravity, standard) and default models.',
    {},
    [],
    true,
  ),
  toolDef(
    'mesh_run_create',
    'Create a named multi-task collaboration Run owned by the current coordinator Session.',
    {
      objective: { type: 'string', description: 'High-level collaboration objective.' },
      requestId: { type: 'string', description: 'Optional caller idempotency key.' },
    },
  ),
  toolDef(
    'mesh_task_create',
    'Create a DAG Task with optional dependency task IDs inside the active or specified Run.',
    {
      spec: { type: 'string', description: 'Complete task specification for the assigned worker.' },
      title: { type: 'string', description: 'Concise short display title.' },
      runId: { type: 'string', description: 'Optional owning Run identifier.' },
      deps: { type: 'array', items: { type: 'string' }, description: 'Upstream Task IDs that must complete first.' },
      requestId: { type: 'string', description: 'Optional caller idempotency key.' },
    },
    ['spec'],
  ),
  toolDef(
    'mesh_task_list',
    'List Tasks in the active or specified Run (optionally filtering to unblocked ready tasks).',
    {
      runId: { type: 'string', description: 'Optional Run identifier filter.' },
      readyOnly: { type: 'boolean', description: 'When true, list only unblocked ready tasks.' },
    },
    [],
    true,
  ),
  toolDef(
    'mesh_dispatch',
    'Delegate work to a first-class worker Session on any engine. End your turn after dispatching to wait reactively.',
    {
      harness: { type: 'string', description: 'Target harness id (codex, claude-code, antigravity, standard).' },
      model: { type: 'string', description: 'Optional model override.' },
      taskId: { type: 'string', description: 'Existing ready Task id to execute.' },
      runId: { type: 'string', description: 'Optional owning Run identifier.' },
      title: { type: 'string', description: 'Short display title for the task.' },
      spec: { type: 'string', description: 'Complete task specification for the worker.' },
      deps: { type: 'array', items: { type: 'string' }, description: 'Upstream Task dependencies.' },
      worktree: { type: 'string', enum: ['current', 'new-child'], description: 'Checkout isolation mode.' },
      worktreeName: { type: 'string', description: 'Optional branch/directory slug for new-child worktree.' },
      baseRef: { type: 'string', description: 'Optional base Git ref when creating a worktree.' },
      sessionId: { type: 'string', description: 'Reuse or continue an existing Session id.' },
      permission: {
        type: 'string',
        enum: ['read-only', 'workspace-write', 'danger-full-access'],
        description: 'Optional permission ceiling (cannot escalate above coordinator).',
      },
      wakeup: {
        type: 'string',
        enum: ['queue', 'interrupt'],
        description: 'Wakeup policy when worker reports back (default queue).',
      },
      retryOf: { type: 'string', description: 'Prior Dispatch id when retrying a task (fences prior attempt).' },
      requestId: { type: 'string', description: 'Optional caller idempotency key.' },
    },
  ),
  toolDef(
    'mesh_done',
    'Report final worker task completion (succeeded or failed) to the coordinator before ending your turn.',
    {
      outcome: { type: 'string', enum: ['succeeded', 'failed'], description: 'Final settlement outcome.' },
      body: { type: 'string', description: 'Detailed findings, changes, and verification report.' },
      summary: { type: 'string', description: 'Optional one-line task summary.' },
      filesModified: { type: 'array', items: { type: 'string' }, description: 'Paths modified by this worker.' },
      dispatchId: { type: 'string', description: 'Optional explicit Dispatch id (inferred automatically).' },
      requestId: { type: 'string', description: 'Optional caller idempotency key.' },
    },
    ['outcome', 'body'],
  ),
  toolDef(
    'mesh_ask',
    'Ask your coordinator a blocking clarification question, then end your turn to wait for the reply.',
    {
      question: { type: 'string', description: 'Specific question or decision needed from coordinator.' },
      dispatchId: { type: 'string', description: 'Optional explicit Dispatch id.' },
      requestId: { type: 'string', description: 'Optional caller idempotency key.' },
    },
    ['question'],
  ),
  toolDef(
    'mesh_reply',
    'Reply to a worker question Message and wake that worker in its existing Session context.',
    {
      messageId: { type: 'string', description: 'Question Message id (msg_...) to reply to.' },
      body: { type: 'string', description: 'Answer or instruction delivered to the worker.' },
      interrupt: { type: 'boolean', description: 'Interrupt worker if currently busy.' },
      requestId: { type: 'string', description: 'Optional caller idempotency key.' },
    },
    ['messageId', 'body'],
  ),
  toolDef(
    'mesh_send',
    'Send follow-up instructions or a nudge to a worker Dispatch or Session (waking cold sessions if needed).',
    {
      to: { type: 'string', description: 'Target Dispatch id (disp_...) or Session id.' },
      body: { type: 'string', description: 'Follow-up message body.' },
      subject: { type: 'string', description: 'Optional short subject line.' },
      interrupt: { type: 'boolean', description: 'Interrupt target if currently running a turn.' },
      requestId: { type: 'string', description: 'Optional caller idempotency key.' },
    },
    ['to', 'body'],
  ),
  toolDef(
    'mesh_handoff',
    'Hand work off one-way to another engine/Session without waiting for worker completion reports.',
    {
      body: { type: 'string', description: 'Handoff brief delivered to the target Session.' },
      harness: { type: 'string', description: 'Target harness id.' },
      model: { type: 'string', description: 'Optional model override.' },
      sessionId: { type: 'string', description: 'Optional existing Session id to hand off to.' },
      title: { type: 'string', description: 'Short session title.' },
      worktree: { type: 'string', enum: ['current', 'new-child'], description: 'Workspace placement.' },
      worktreeName: { type: 'string', description: 'Optional branch slug for new-child worktree.' },
      permission: {
        type: 'string',
        enum: ['read-only', 'workspace-write', 'danger-full-access'],
        description: 'Optional permission ceiling.',
      },
      requestId: { type: 'string', description: 'Optional caller idempotency key.' },
    },
    ['body'],
  ),
  toolDef(
    'mesh_list',
    'List Mesh Dispatches coordinated by this Session (use sparingly; prefer reactive wakeup).',
    {
      runId: { type: 'string', description: 'Optional Run identifier filter.' },
      activeOnly: { type: 'boolean', description: 'When true, show only unsettled Dispatches.' },
    },
    [],
    true,
  ),
  toolDef(
    'mesh_show',
    'Inspect full state, Task spec, report, and messages for one Dispatch.',
    {
      dispatchId: { type: 'string', description: 'Target Dispatch identifier.' },
    },
    ['dispatchId'],
    true,
  ),
  toolDef(
    'mesh_read',
    'Read bounded incremental output from a worker Session starting after cursor seq.',
    {
      dispatchId: { type: 'string', description: 'Target Dispatch identifier.' },
      cursor: { type: 'number', description: 'Optional sequence cursor (default 0).' },
      limit: { type: 'number', description: 'Maximum entries to return (default 40, max 200).' },
    },
    ['dispatchId'],
    true,
  ),
  toolDef(
    'mesh_inbox',
    'List recent incoming or outgoing Mesh Messages for the current Session.',
    {
      limit: { type: 'number', description: 'Maximum messages to return (default 30).' },
    },
    [],
    true,
  ),
  toolDef(
    'mesh_stop',
    'Stop and fence an active worker Dispatch so stale late messages are rejected.',
    {
      dispatchId: { type: 'string', description: 'Dispatch identifier to stop.' },
      reason: { type: 'string', description: 'Optional human-readable stop reason.' },
      requestId: { type: 'string', description: 'Optional caller idempotency key.' },
    },
    ['dispatchId'],
  ),
]

function asObject(value: unknown): Readonly<Record<string, unknown>> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  return value as Readonly<Record<string, unknown>>
}

function readOptionalString(args: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const val = args[key]
  if (typeof val !== 'string') return undefined
  return val
}

function readRequiredString(args: Readonly<Record<string, unknown>>, key: string): string {
  const val = args[key]
  if (typeof val !== 'string' || val.trim() === '') {
    throw new Error(`missing required string argument "${key}"`)
  }
  return val
}

function readOptionalBoolean(args: Readonly<Record<string, unknown>>, key: string): boolean | undefined {
  const val = args[key]
  return typeof val === 'boolean' ? val : undefined
}

function readOptionalNumber(args: Readonly<Record<string, unknown>>, key: string): number | undefined {
  const val = args[key]
  return typeof val === 'number' && Number.isFinite(val) ? val : undefined
}

function readOptionalStringArray(args: Readonly<Record<string, unknown>>, key: string): readonly string[] | undefined {
  const val = args[key]
  if (!Array.isArray(val)) return undefined
  const items: string[] = []
  for (const item of val) {
    if (typeof item !== 'string') {
      throw new Error(`argument "${key}" must be an array of strings`)
    }
    const trimmed = item.trim()
    if (trimmed !== '') items.push(trimmed)
  }
  return items
}

function readOptionalWorktree(
  args: Readonly<Record<string, unknown>>,
): 'current' | 'new-child' | undefined {
  const raw = readOptionalString(args, 'worktree')
  if (raw === undefined) return undefined
  if (raw !== 'current' && raw !== 'new-child') {
    throw new Error(`invalid "worktree" value "${raw}" (expected current | new-child)`)
  }
  return raw
}

function readOptionalPermission(
  args: Readonly<Record<string, unknown>>,
): MeshPermissionLevel | undefined {
  const raw = readOptionalString(args, 'permission')
  if (raw === undefined) return undefined
  if (raw !== 'read-only' && raw !== 'workspace-write' && raw !== 'danger-full-access') {
    throw new Error(`invalid "permission" value "${raw}"`)
  }
  return raw
}

function readOptionalWakeup(
  args: Readonly<Record<string, unknown>>,
): MeshWakeupPolicy | undefined {
  const raw = readOptionalString(args, 'wakeup')
  if (raw === undefined) return undefined
  if (raw !== 'queue' && raw !== 'interrupt') {
    throw new Error(`invalid "wakeup" value "${raw}" (expected queue | interrupt)`)
  }
  return raw
}

function mapToolCallToIpcCommand(
  toolName: string,
  args: Readonly<Record<string, unknown>>,
): MeshIpcCommand {
  const reqId = readOptionalString(args, 'requestId') ?? randomUUID()
  switch (toolName) {
    case 'mesh_guide':
      return { action: 'guide' }
    case 'mesh_engines':
      return { action: 'engines' }
    case 'mesh_run_create': {
      const objective = readOptionalString(args, 'objective') ?? ''
      return { action: 'run-create', objective, requestId: reqId }
    }
    case 'mesh_task_create': {
      const spec = readRequiredString(args, 'spec')
      const title = readOptionalString(args, 'title')
      const runId = readOptionalString(args, 'runId')
      const deps = readOptionalStringArray(args, 'deps')
      return {
        action: 'task-create',
        spec,
        requestId: reqId,
        ...(title === undefined ? {} : { title }),
        ...(runId === undefined ? {} : { runId }),
        ...(deps === undefined ? {} : { deps }),
      }
    }
    case 'mesh_task_list': {
      const runId = readOptionalString(args, 'runId')
      const readyOnly = readOptionalBoolean(args, 'readyOnly')
      return {
        action: 'task-list',
        ...(runId === undefined ? {} : { runId }),
        ...(readyOnly === undefined ? {} : { readyOnly }),
      }
    }
    case 'mesh_dispatch': {
      const harness = readOptionalString(args, 'harness')
      const model = readOptionalString(args, 'model')
      const taskId = readOptionalString(args, 'taskId')
      const runId = readOptionalString(args, 'runId')
      const title = readOptionalString(args, 'title')
      const spec = readOptionalString(args, 'spec')
      const deps = readOptionalStringArray(args, 'deps')
      const worktree = readOptionalWorktree(args)
      const worktreeName = readOptionalString(args, 'worktreeName')
      const baseRef = readOptionalString(args, 'baseRef')
      const sessionId = readOptionalString(args, 'sessionId')
      const permission = readOptionalPermission(args)
      const wakeup = readOptionalWakeup(args)
      const retryOf = readOptionalString(args, 'retryOf')
      return {
        action: 'dispatch',
        requestId: reqId,
        ...(harness === undefined ? {} : { harness }),
        ...(model === undefined ? {} : { model }),
        ...(taskId === undefined ? {} : { taskId }),
        ...(runId === undefined ? {} : { runId }),
        ...(title === undefined ? {} : { title }),
        ...(spec === undefined ? {} : { spec }),
        ...(deps === undefined ? {} : { deps }),
        ...(worktree === undefined ? {} : { worktree }),
        ...(worktreeName === undefined ? {} : { worktreeName }),
        ...(baseRef === undefined ? {} : { baseRef }),
        ...(sessionId === undefined ? {} : { sessionId }),
        ...(permission === undefined ? {} : { permission }),
        ...(wakeup === undefined ? {} : { wakeup }),
        ...(retryOf === undefined ? {} : { retryOf }),
      }
    }
    case 'mesh_done': {
      const outcome = readRequiredString(args, 'outcome')
      if (outcome !== 'succeeded' && outcome !== 'failed') {
        throw new Error(`invalid "outcome" value "${outcome}" (expected succeeded | failed)`)
      }
      const body = readRequiredString(args, 'body')
      const dispatchId = readOptionalString(args, 'dispatchId')
      const summary = readOptionalString(args, 'summary')
      const filesModified = readOptionalStringArray(args, 'filesModified')
      return {
        action: 'done',
        outcome,
        body,
        requestId: reqId,
        ...(dispatchId === undefined ? {} : { dispatchId }),
        ...(summary === undefined ? {} : { summary }),
        ...(filesModified === undefined ? {} : { filesModified }),
      }
    }
    case 'mesh_ask': {
      const question = readRequiredString(args, 'question')
      const dispatchId = readOptionalString(args, 'dispatchId')
      return {
        action: 'ask',
        question,
        requestId: reqId,
        ...(dispatchId === undefined ? {} : { dispatchId }),
      }
    }
    case 'mesh_reply': {
      const messageId = readRequiredString(args, 'messageId')
      const body = readRequiredString(args, 'body')
      const interrupt = readOptionalBoolean(args, 'interrupt')
      return {
        action: 'reply',
        messageId,
        body,
        requestId: reqId,
        ...(interrupt === undefined ? {} : { interrupt }),
      }
    }
    case 'mesh_send': {
      const to = readRequiredString(args, 'to')
      const body = readRequiredString(args, 'body')
      const subject = readOptionalString(args, 'subject')
      const interrupt = readOptionalBoolean(args, 'interrupt')
      return {
        action: 'send',
        to,
        body,
        requestId: reqId,
        ...(subject === undefined ? {} : { subject }),
        ...(interrupt === undefined ? {} : { interrupt }),
      }
    }
    case 'mesh_handoff': {
      const body = readRequiredString(args, 'body')
      const harness = readOptionalString(args, 'harness')
      const model = readOptionalString(args, 'model')
      const sessionId = readOptionalString(args, 'sessionId')
      const title = readOptionalString(args, 'title')
      const worktree = readOptionalWorktree(args)
      const worktreeName = readOptionalString(args, 'worktreeName')
      const permission = readOptionalPermission(args)
      return {
        action: 'handoff',
        body,
        requestId: reqId,
        ...(harness === undefined ? {} : { harness }),
        ...(model === undefined ? {} : { model }),
        ...(sessionId === undefined ? {} : { sessionId }),
        ...(title === undefined ? {} : { title }),
        ...(worktree === undefined ? {} : { worktree }),
        ...(worktreeName === undefined ? {} : { worktreeName }),
        ...(permission === undefined ? {} : { permission }),
      }
    }
    case 'mesh_list': {
      const runId = readOptionalString(args, 'runId')
      const activeOnly = readOptionalBoolean(args, 'activeOnly')
      return {
        action: 'list',
        ...(runId === undefined ? {} : { runId }),
        ...(activeOnly === undefined ? {} : { activeOnly }),
      }
    }
    case 'mesh_show':
      return { action: 'show', dispatchId: readRequiredString(args, 'dispatchId') }
    case 'mesh_read': {
      const dispatchId = readRequiredString(args, 'dispatchId')
      const cursor = readOptionalNumber(args, 'cursor')
      const limit = readOptionalNumber(args, 'limit')
      return {
        action: 'read',
        dispatchId,
        ...(cursor === undefined ? {} : { cursor }),
        ...(limit === undefined ? {} : { limit }),
      }
    }
    case 'mesh_inbox': {
      const limit = readOptionalNumber(args, 'limit')
      return { action: 'inbox', ...(limit === undefined ? {} : { limit }) }
    }
    case 'mesh_stop': {
      const dispatchId = readRequiredString(args, 'dispatchId')
      const reason = readOptionalString(args, 'reason')
      return {
        action: 'stop',
        dispatchId,
        requestId: reqId,
        ...(reason === undefined ? {} : { reason }),
      }
    }
    default:
      throw new Error(`unknown MCP tool "${toolName}"`)
  }
}

function jsonRpcError(
  id: unknown,
  code: number,
  message: string,
): Record<string, unknown> {
  return {
    jsonrpc: '2.0',
    id: id ?? null,
    error: { code, message },
  }
}

/**
 * Handle one parsed JSON-RPC 2.0 MCP message and return a response payload,
 * or `undefined` for notifications that expect no reply.
 * @param raw - Parsed JSON-RPC 2.0 request or notification object.
 * @param env - Process environment containing `DSH_MESH_SOCKET` and `DSH_MESH_TOKEN`.
 * @returns JSON-RPC response object, or `undefined` when handling a notification.
 */
export async function handleMcpMessage(
  raw: unknown,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Record<string, unknown> | undefined> {
  const msg = asObject(raw)
  if (msg === undefined) {
    return jsonRpcError(null, -32600, 'Invalid JSON-RPC request object')
  }

  const id = msg['id']
  const method = msg['method']
  if (typeof method !== 'string' || method === '') {
    return id === undefined ? undefined : jsonRpcError(id, -32600, 'Missing JSON-RPC method')
  }

  // Notifications carry no id and must not produce responses on stdio.
  if (id === undefined || id === null) {
    return undefined
  }

  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: 'dsh-harness-mesh', version: '0.2.3' },
      },
    }
  }

  if (method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} }
  }

  if (method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: { tools: MESH_MCP_TOOLS },
    }
  }

  if (method === 'tools/call') {
    const params = asObject(msg['params'])
    const toolName = params !== undefined ? readOptionalString(params, 'name') : undefined
    if (toolName === undefined || toolName === '') {
      return jsonRpcError(id, -32602, 'tools/call requires params.name')
    }
    const rawArgs = params?.['arguments']
    const args = rawArgs === undefined ? {} : asObject(rawArgs)
    if (args === undefined) {
      return jsonRpcError(id, -32602, 'tools/call params.arguments must be an object')
    }

    const socketPath = env['DSH_MESH_SOCKET']?.trim()
    const token = env['DSH_MESH_TOKEN']?.trim()
    if (socketPath === undefined || socketPath === '' || token === undefined || token === '') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: 'Error: DSH_MESH_SOCKET / DSH_MESH_TOKEN are not configured' }],
          isError: true,
        },
      }
    }

    try {
      const command = mapToolCallToIpcCommand(toolName, args)
      const response = await sendIpc(socketPath, { token, command })
      if (!response.ok) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: `Error (${response.code}): ${response.message}` }],
            isError: true,
          },
        }
      }
      const text = typeof response.result === 'string'
        ? response.result
        : JSON.stringify(response.result, null, 2)
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text }],
        },
      }
    } catch (error: unknown) {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: `Error: ${error instanceof Error ? error.message : String(error)}` }],
          isError: true,
        },
      }
    }
  }

  return jsonRpcError(id, -32601, `Method not found: ${method}`)
}

/**
 * Run the stdio JSON-RPC 2.0 MCP server loop until EOF on `input`.
 * @param env - Process environment carrying `DSH_MESH_SOCKET` and `DSH_MESH_TOKEN`.
 * @param input - Input stream carrying newline-delimited JSON-RPC messages (defaults to `process.stdin`).
 * @param output - Output stream receiving JSON-RPC responses (defaults to `process.stdout`).
 * @returns Promise resolving after EOF and all in-flight tool calls flush.
 */
export async function runMcpServer(
  env: NodeJS.ProcessEnv = process.env,
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
): Promise<void> {
  const rl = createInterface({ input })
  const pending = new Set<Promise<void>>()

  const processLine = async (line: string): Promise<void> => {
    const trimmed = line.trim()
    if (trimmed === '') return
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch (_badJson: unknown) {
      output.write(`${JSON.stringify(jsonRpcError(null, -32700, 'Parse error'))}\n`)
      return
    }
    const response = await handleMcpMessage(parsed, env)
    if (response !== undefined) {
      output.write(`${JSON.stringify(response)}\n`)
    }
  }

  await new Promise<void>((resolve) => {
    rl.on('line', (line) => {
      const task = processLine(line).finally(() => {
        pending.delete(task)
      })
      pending.add(task)
    })
    rl.once('close', () => {
      resolve()
    })
  })

  if (pending.size > 0) {
    await Promise.allSettled([...pending])
  }
}
