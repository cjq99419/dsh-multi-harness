/**
 * Standard DSH harness driver over the ACP stdio application.
 *
 * DSH remains the owner of its model, prompt/context, tools, approvals,
 * permissions, commands, and durable session. This driver only starts the
 * stdio ACP app, speaks the public ACP protocol, and maps its updates onto
 * generic HarnessEvents. It contains no DSH prompt/tool/model logic.
 */

import { spawn } from 'node:child_process'
import { Readable, Writable } from 'node:stream'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  client as createAcpClient,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionUpdate,
} from '@agentclientprotocol/sdk'
import type {
  HarnessApprovalDecision,
  HarnessApprovalOption,
  HarnessCapabilities,
  HarnessContentBlock,
  HarnessDriver,
  HarnessEvent,
  HarnessModel,
  HarnessModelCatalog,
  HarnessModelSelection,
  HarnessPermissionMode,
  HarnessSession,
  HarnessSessionCreate,
  HarnessSessionResume,
  HarnessSessionState,
  HarnessToolCallId,
  HarnessTurnId,
  HarnessTurnInput,
} from '@deepseek-ai/dsh-harness-interface'
import { HARNESS_PROTOCOL_VERSION, fallbackHarnessTitle } from '@deepseek-ai/dsh-harness-interface'

const CAPABILITIES: HarnessCapabilities = {
  prompt: true,
  tools: true,
  approvals: true,
  permissions: false,
  models: true,
  commands: true,
  skills: true,
  title: true,
  reasoning: true,
  usage: true,
  resume: true,
  partialMessages: false,
  mcp: true,
  subagents: true,
}
const DEFAULT_MODEL = '["deepseek-account","deepseek-flash"]'

function eventOf<T extends HarnessEvent['type']>(
  type: T,
  data: Omit<Extract<HarnessEvent, { type: T }>, 'type' | 'protocolVersion' | 'time'>,
): Extract<HarnessEvent, { type: T }> {
  return { type, protocolVersion: HARNESS_PROTOCOL_VERSION, time: Date.now(), ...data } as Extract<HarnessEvent, { type: T }>
}

interface ModelConfigOption {
  readonly id?: string
  readonly category?: string
  readonly currentValue?: string
  readonly options?: readonly {
    readonly group?: string
    readonly name?: string
    readonly options?: readonly { readonly value?: string; readonly name?: string; readonly description?: string }[]
  }[]
}

function modelsOf(configOptions: readonly ModelConfigOption[] | undefined): HarnessModelCatalog {
  const option = configOptions?.find(entry => entry.category === 'model' || entry.id === 'model')
  const models: HarnessModel[] = []
  for (const group of option?.options ?? []) {
    for (const entry of group.options ?? []) {
      if (typeof entry.value !== 'string' || typeof entry.name !== 'string') continue
      // Standard owns only DSH routes; harness-owned providers are separate drivers.
      if (entry.value.startsWith('["harness-')) continue
      models.push({
        id: entry.value,
        name: entry.name,
        ...(entry.description === undefined || entry.description === '' ? {} : { description: entry.description }),
        ...(entry.value === option?.currentValue ? { default: true } : {}),
      })
    }
  }
  const fallback = models.find(model => model.default === true) ?? models[0]
  return {
    models: models.length === 0 ? [{ id: DEFAULT_MODEL, name: 'Default', default: true }] : models,
    default: { model: fallback?.id ?? DEFAULT_MODEL },
  }
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (content !== null && typeof content === 'object') {
    const record = content as Record<string, unknown>
    if (typeof record['text'] === 'string') return record['text']
  }
  return ''
}

function permissionOptions(request: RequestPermissionRequest): readonly HarnessApprovalOption[] {
  return request.options.map(option => ({
    id: option.optionId,
    label: option.name,
    kind: option.kind.startsWith('allow') ? 'allow' : 'deny',
  }))
}

class StandardSession implements HarnessSession {
  readonly sessionId: string
  private current: HarnessSessionState
  private running = false
  private titled = false
  private turnCounter = 0
  private readonly pending = new Map<string, { resolve: (optionId: string) => void }>()
  private readonly children: {
    requestPermission: (request: RequestPermissionRequest) => Promise<RequestPermissionResponse>
    prompt: (text: string, signal: AbortSignal) => Promise<{ stopReason: string }>
    cancel: () => Promise<void>
    close: () => Promise<void>
    setModel: (value: string) => Promise<void>
  }

  constructor(
    sessionId: string,
    state: HarnessSessionState,
    hooks: StandardSession['children'],
  ) {
    this.sessionId = sessionId
    this.current = state
    this.children = hooks
  }

  get state(): HarnessSessionState { return this.current }

  send(input: HarnessTurnInput): AsyncIterable<HarnessEvent> {
    if (this.running) throw new Error('standard session already has a running turn')
    this.running = true
    const turnId = `turn-${++this.turnCounter}` as HarnessTurnId
    const session = this
    async function* run(): AsyncIterable<HarnessEvent> {
      yield eventOf('session/opened', { state: session.current })
      if (!session.titled) {
        session.titled = true
        yield eventOf('title', { title: fallbackHarnessTitle(input.text) })
      }
      yield eventOf('turn/started', { turnId })
      const queue: HarnessEvent[] = []
      const controller = new AbortController()
      session.active = { turnId, queue, controller, text: '', reasoning: '' }
      try {
        const result = await session.children.prompt(input.text, controller.signal)
        const active = session.active
        while (queue.length > 0) yield queue.shift()!
        const text = active?.text ?? ''
        const reasoning = active?.reasoning ?? ''
        if (text !== '' || reasoning !== '') {
          const content: HarnessContentBlock[] = []
          if (reasoning !== '') content.push({ type: 'reasoning', text: reasoning })
          if (text !== '') content.push({ type: 'text', text })
          yield eventOf('message/completed', { turnId, messageId: `message-${turnId}`, content })
        }
        yield eventOf('turn/ended', {
          turnId,
          reason: result.stopReason === 'cancelled' ? 'interrupted' : result.stopReason === 'refusal' ? 'error' : 'completed',
          ...(result.stopReason === 'refusal' ? { error: 'refused' } : {}),
        })
      } finally {
        session.active = undefined
        session.running = false
      }
    }
    return run()
  }

  private active: { turnId: HarnessTurnId; queue: HarnessEvent[]; controller: AbortController; text: string; reasoning: string } | undefined

  handleUpdate(update: SessionUpdate): void {
    const active = this.active
    if (active === undefined) return
    if (update.sessionUpdate === 'agent_message_chunk') {
      const text = textOf(update.content)
      if (text !== '') { active.text += text; active.queue.push(eventOf('message/delta', { turnId: active.turnId, messageId: `message-${active.turnId}`, block: 'text', delta: text })) }
    } else if (update.sessionUpdate === 'agent_thought_chunk') {
      const text = textOf(update.content)
      if (text !== '') { active.reasoning += text; active.queue.push(eventOf('message/delta', { turnId: active.turnId, messageId: `message-${active.turnId}`, block: 'reasoning', delta: text })) }
    } else if (update.sessionUpdate === 'tool_call') {
      active.queue.push(eventOf('tool/call', {
        turnId: active.turnId,
        callId: update.toolCallId as HarnessToolCallId,
        name: update.title ?? update.kind ?? 'tool',
        input: update.rawInput ?? {},
      }))
    } else if (update.sessionUpdate === 'tool_call_update') {
      const output = update.content?.map(item => item.type === 'content' ? textOf(item.content) : item.type === 'diff' ? item.path : '').filter(Boolean).join('\n') ?? ''
      if (update.status === 'completed' || update.status === 'failed' || output !== '') {
        active.queue.push(eventOf('tool/result', {
          turnId: active.turnId,
          callId: update.toolCallId as HarnessToolCallId,
          content: output === '' ? update.status ?? 'completed' : output,
          ...(update.status === 'failed' ? { isError: true } : {}),
        }))
      }
    } else if (update.sessionUpdate === 'available_commands_update') {
      const commands = Array.isArray(update.availableCommands)
        ? update.availableCommands.map(command => ({
          name: String(command.name ?? ''),
          ...(command.description === undefined ? {} : { description: command.description }),
        })).filter(command => command.name !== '')
        : []
      if (commands.length > 0) active.queue.push(eventOf('commands', { commands }))
    } else if (update.sessionUpdate === 'usage_update') {
      active.queue.push(eventOf('usage', { totalTokens: update.used }))
    }
  }

  handlePermission(request: RequestPermissionRequest): Promise<RequestPermissionResponse> {
    const requestId = `approval-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const active = this.active
    if (active === undefined) return Promise.resolve({ outcome: { outcome: 'cancelled' } })
    const options = permissionOptions(request)
    active.queue.push({
      type: 'approval-request',
      protocolVersion: HARNESS_PROTOCOL_VERSION,
      time: Date.now(),
      requestId,
      turnId: active.turnId,
      ...(typeof request.toolCall === 'object' && request.toolCall !== null ? { callId: String((request.toolCall as Record<string, unknown>)['toolCallId'] ?? '') as HarnessToolCallId } : {}),
      name: typeof request.toolCall === 'object' && request.toolCall !== null ? String((request.toolCall as Record<string, unknown>)['title'] ?? 'tool') : 'tool',
      input: request.toolCall,
      options,
    })
    return new Promise(resolve => {
      this.pending.set(requestId, { resolve: optionId => {
        this.pending.delete(requestId)
        resolve({ outcome: { outcome: 'selected', optionId } })
      } })
    })
  }

  async approve(decision: HarnessApprovalDecision): Promise<void> {
    const pending = this.pending.get(decision.requestId)
    if (pending === undefined) throw new Error(`unknown approval request ${decision.requestId}`)
    pending.resolve(decision.optionId)
  }

  async selectModel(selection: HarnessModelSelection): Promise<void> {
    if (this.running) throw new Error('cannot change model during a running turn')
    await this.children.setModel(selection.model)
    this.current = { ...this.current, model: selection }
  }

  async setPermissionMode(mode: string): Promise<void> { this.current = { ...this.current, permissionMode: mode } }

  async interrupt(): Promise<void> {
    await this.children.cancel()
    this.active?.controller.abort(new Error('interrupted'))
    for (const [id, pending] of this.pending) { this.pending.delete(id); pending.resolve('reject-once') }
  }

  async close(): Promise<void> {
    await this.children.close()
    await this.interrupt()
  }
}

export class StandardDriver implements HarnessDriver {
  readonly id = 'standard'
  readonly displayName = 'Standard (DSH)'
  readonly description = 'DSH native ACP agent'
  readonly capabilities = CAPABILITIES
  private connection: { agent: { request: (method: string, params: unknown, options?: unknown) => Promise<unknown>; notify: (method: string, params: unknown) => Promise<void> } } | undefined
  private readonly sessions = new Map<string, StandardSession>()
  private modelsCache: HarnessModelCatalog | undefined

  constructor(
    private readonly options: { readonly dshHome?: string; readonly checkout?: string; readonly profile?: string } = {},
  ) {}

  permissionModes(): readonly HarnessPermissionMode[] { return [] }

  async models(): Promise<HarnessModelCatalog> {
    if (this.modelsCache !== undefined) return this.modelsCache
    await this.ensureConnection()
    const created = await this.request(methods.agent.session.new, {
      cwd: homedir(), mcpServers: [],
    }) as { sessionId: string; configOptions?: ModelConfigOption[] }
    const catalog = modelsOf(created.configOptions)
    await this.request(methods.agent.session.close, { sessionId: created.sessionId }).catch(() => undefined)
    this.modelsCache = catalog
    return catalog
  }

  async create(input: HarnessSessionCreate): Promise<HarnessSession> {
    await this.ensureConnection()
    const created = await this.request(methods.agent.session.new, {
      cwd: input.cwd, mcpServers: [],
    }) as { sessionId: string; configOptions?: ModelConfigOption[] }
    const catalog = modelsOf(created.configOptions)
    const selection = input.model ?? catalog.default ?? { model: DEFAULT_MODEL }
    if (selection.model !== catalog.default?.model) {
      await this.request(methods.agent.session.setConfigOption, {
        sessionId: created.sessionId, configId: 'model', value: selection.model,
      }).catch(() => undefined)
    }
    return this.session(created.sessionId, {
      driverSessionId: created.sessionId,
      cwd: input.cwd,
      model: selection,
      ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
    })
  }

  async resume(input: HarnessSessionResume): Promise<HarnessSession> {
    await this.ensureConnection()
    const sessionId = input.state.driverSessionId
    if (sessionId === undefined) throw new Error('standard resume state has no driverSessionId')
    await this.request(methods.agent.session.resume, {
      sessionId, cwd: input.state.cwd, mcpServers: [],
    })
    return this.session(sessionId, {
      ...input.state,
      ...(input.model === undefined ? {} : { model: input.model }),
    })
  }

  private session(sessionId: string, state: HarnessSessionState): StandardSession {
    const hooks = {
      requestPermission: (request: RequestPermissionRequest): Promise<RequestPermissionResponse> => {
        const session = this.sessions.get(sessionId)
        return session === undefined ? Promise.resolve({ outcome: { outcome: 'cancelled' } }) : session.handlePermission(request)
      },
      prompt: async (text: string, signal: AbortSignal): Promise<{ stopReason: string }> => {
        void signal
        return await this.request(methods.agent.session.prompt, {
          sessionId, prompt: [{ type: 'text', text }],
        }) as { stopReason: string }
      },
      cancel: async (): Promise<void> => {
        await this.connection?.agent.notify(methods.agent.session.cancel, { sessionId })
      },
      close: async (): Promise<void> => {
        await this.request(methods.agent.session.close, { sessionId }).catch(() => undefined)
        this.sessions.delete(sessionId)
      },
      setModel: async (value: string): Promise<void> => {
        await this.request(methods.agent.session.setConfigOption, { sessionId, configId: 'model', value })
      },
    }
    const session = new StandardSession(sessionId, state, hooks)
    this.sessions.set(sessionId, session)
    return session
  }

  private async ensureConnection(): Promise<void> {
    if (this.connection !== undefined) return
    const dshHome = this.options.dshHome ?? process.env.DSH_HOME ?? join(homedir(), '.dsh-multi')
    const checkout = this.options.checkout ?? process.env.DSH_CHECKOUT ?? process.cwd()
    const profile = this.options.profile ?? 'acp'
    const child = spawn(process.execPath, ['--import', 'tsx', 'apps/cli/src/bin.ts', '--profile', profile], {
      cwd: checkout,
      env: { ...process.env, DSH_HOME: dshHome },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    child.stderr.on('data', (chunk: Buffer) => process.stderr.write(`[standard-driver] ${chunk.toString()}`))
    const stream = ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>)
    const app = createAcpClient({ name: 'dsh-harness-standard' })
      .onNotification(methods.client.session.update, ({ params }) => {
        this.sessions.get(params.sessionId)?.handleUpdate(params.update)
        return Promise.resolve()
      })
      .onRequest(methods.client.session.requestPermission, ({ params }) => {
        const session = this.sessions.get(params.sessionId)
        return session === undefined
          ? Promise.resolve({ outcome: { outcome: 'cancelled' } } as RequestPermissionResponse)
          : session.handlePermission(params)
      })
    const connection = app.connect(stream)
    await connection.agent.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    this.connection = connection as never
    child.once('close', () => {
      this.connection = undefined
      this.modelsCache = undefined
      this.sessions.clear()
    })
  }

  private async request(method: string, params: unknown): Promise<unknown> {
    await this.ensureConnection()
    if (this.connection === undefined) throw new Error('standard ACP connection is unavailable')
    return await this.connection.agent.request(method, params)
  }
}

export default StandardDriver
