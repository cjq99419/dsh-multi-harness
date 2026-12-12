/**
 * Unit and integration tests for independent DriverAgentFactory, DriverAgent,
 * permission bridging, chronological multi-step tool streaming, and cold resume.
 */

import { Context } from '@deepseek-ai/cordis'
import { AgentRegistry, modelSelectionProjectionDefinition } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  HARNESS_PROTOCOL_VERSION,
  type HarnessApprovalDecision,
  type HarnessDiagnostics,
  type HarnessDriver,
  type HarnessDriverConfig,
  type HarnessEvent,
  type HarnessModelCatalog,
  type HarnessSession,
  type HarnessSessionCreate,
  type HarnessSessionResume,
  type HarnessSessionState,
  type HarnessTurnInput,
} from '@deepseek-ai/dsh-harness-interface'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionStore, type SessionId } from '@deepseek-ai/dsh-session'
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import { describe, expect, it } from 'vitest'
import {
  assertReleasedV4Header,
  assertReleasedV4Relationships,
} from '../../../session/session-format-v3-to-v4/src/index.ts'
import { DriverAgentFactory } from '../src/driver-agent-factory.ts'
import { driverInboxProjectionDefinition } from '../src/driver-inbox.ts'
import { HarnessRuntimeService } from '../src/index.ts'
import {
  buildClaudeAskUserAnswers,
  formatHarnessApprovalReason,
  parseClaudeAskUserQuestions,
  permissionModeFor,
} from '../src/permissions.ts'
import { HarnessSessionStore } from '../src/store.ts'

function makeFakeDriver(options: {
  id?: string
  displayName?: string
  diagnose?: () => Promise<HarnessDiagnostics>
  configure?: (config: HarnessDriverConfig) => void
  models?: (signal?: AbortSignal) => Promise<HarnessModelCatalog>
  eventsPerTurn: (input: HarnessTurnInput, session: FakeSession) => AsyncIterable<HarnessEvent>
}): {
  driver: HarnessDriver
  created: HarnessSessionCreate[]
  resumed: HarnessSessionResume[]
  permissionChanges: string[]
  modelChanges: string[]
  approvals: HarnessApprovalDecision[]
} {
  const created: HarnessSessionCreate[] = []
  const resumed: HarnessSessionResume[] = []
  const permissionChanges: string[] = []
  const modelChanges: string[] = []
  const approvals: HarnessApprovalDecision[] = []

  const makeSession = (initialState: HarnessSessionState): FakeSession => {
    const session: FakeSession = {
      sessionId: initialState.driverSessionId ?? 'native-1',
      state: initialState,
      send: input => options.eventsPerTurn(input, session),
      approve: async (decision) => { approvals.push(decision) },
      selectModel: async (sel) => { modelChanges.push(sel.model) },
      setPermissionMode: async (mode) => { permissionChanges.push(mode) },
      interrupt: async () => {},
      close: async () => {},
    }
    return session
  }

  const driver: HarnessDriver = {
    id: options.id ?? 'fake-harness',
    displayName: options.displayName ?? 'Fake Harness',
    capabilities: {
      prompt: true,
      tools: true,
      approvals: true,
      permissions: true,
      models: true,
      commands: false,
      skills: false,
      title: false,
      reasoning: true,
      usage: true,
      resume: true,
      partialMessages: true,
      mcp: false,
      subagents: false,
    },
    models: async (signal): Promise<HarnessModelCatalog> => (
      options.models !== undefined
        ? options.models(signal)
        : {
          models: [{ id: 'fake-model-1', name: 'Fake Model 1', default: true }],
          default: { model: 'fake-model-1' },
        }
    ),
    create: async (input) => {
      created.push(input)
      return makeSession({
        driverSessionId: 'native-session-xyz',
        cwd: input.cwd,
        ...(input.model === undefined ? {} : { model: input.model }),
        ...(input.permissionMode === undefined ? {} : { permissionMode: input.permissionMode }),
      })
    },
    resume: async (input) => {
      resumed.push(input)
      return makeSession(input.state)
    },
    ...(options.diagnose === undefined ? {} : { diagnose: options.diagnose }),
    ...(options.configure === undefined ? {} : { configure: options.configure }),
  }

  return { driver, created, resumed, permissionChanges, modelChanges, approvals }
}

type FakeSession = HarnessSession

describe('DriverAgentFactory and DriverAgent (independent of AgentLoop and LlmRuntime)', () => {
  it('runs a multi-step streaming turn with tool call/result, usage, and ignores internal inject notices', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)

    const modelProj = await ctx.sessionProjections.register(modelSelectionProjectionDefinition)
    const inboxProj = await ctx.sessionProjections.register(driverInboxProjectionDefinition)
    const store = new HarnessSessionStore()

    const fake = makeFakeDriver({
      id: 'claude-code',
      displayName: 'Claude Code',
      async *eventsPerTurn(input) {
        const now = Date.now()
        yield {
          type: 'message/delta',
          protocolVersion: HARNESS_PROTOCOL_VERSION,
          time: now,
          turnId: input.turnId,
          messageId: 'm1',
          block: 'reasoning',
          delta: 'Checking workspace...',
        }
        yield {
          type: 'tool/call',
          protocolVersion: HARNESS_PROTOCOL_VERSION,
          time: now,
          turnId: input.turnId,
          callId: 'call-1',
          name: 'Bash',
          input: { command: 'echo ok' },
        }
        yield {
          type: 'tool/result',
          protocolVersion: HARNESS_PROTOCOL_VERSION,
          time: now,
          turnId: input.turnId,
          callId: 'call-1',
          content: 'ok',
        }
        yield {
          type: 'message/delta',
          protocolVersion: HARNESS_PROTOCOL_VERSION,
          time: now,
          turnId: input.turnId,
          messageId: 'm2',
          block: 'text',
          delta: 'All done!',
        }
        yield {
          type: 'usage',
          protocolVersion: HARNESS_PROTOCOL_VERSION,
          time: now,
          inputTokens: 120,
          outputTokens: 30,
        }
        yield {
          type: 'turn/ended',
          protocolVersion: HARNESS_PROTOCOL_VERSION,
          time: now,
          turnId: input.turnId,
          reason: 'completed',
        }
      },
    })

    const factory = new DriverAgentFactory(ctx, fake.driver, store, modelProj, inboxProj)
    ctx.agents.registerFactory('claude-code', {
      factory,
      ownsSession: sessionId => factory.ownsSession(sessionId),
    })

    const sessionId = brandString<SessionId>('session-driver-1')
    const handle = await ctx.agents.create({
      sessionId,
      factory: 'claude-code',
      meta: { cwd: process.cwd(), agentPreset: 'standard' },
      agentOptions: { provider: 'claude-code', model: 'fake-model-1' },
    })

    // External harness factory strips DSH agentPreset so upstream AgentPresetLabel stays hidden.
    expect(handle.agent.session.header.agentPreset).toBeUndefined()

    // Internal DSH notices injected into DriverAgent are ignored (never trigger spurious work).
    handle.agent.inject(createUserMessage({
      content: [{ type: 'text', text: 'internal approval policy notice' }],
      source: { kind: 'system' } as never,
    }))
    expect(handle.agent.inbox.nextStep).toHaveLength(0)

    const streamFrames: string[] = []
    ctx.on('agent/assistant-stream', ({ frame }) => {
      streamFrames.push(frame.type)
    })

    handle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'Run echo ok' }],
      source: { kind: 'user' },
    }))
    await handle.agent.whenIdle()

    // Verify chronological two-step transcript AND strict V4 format reload compatibility
    // (including canonical tool/call -> tool/result lifecycle with sourceEventSeqs).
    const events = handle.agent.session.snapshotEvents()
    const types = events.map(e => e.type)
    expect(types).toContain('turn/start')
    expect(types).toContain('user/message')
    expect(types).toContain('tool/call')
    expect(types).toContain('tool/result')
    expect(types).toContain('turn/end')
    expect(events.filter(e => e.type === 'assistant/message')).toHaveLength(2)
    expect(events.filter(e => e.type === 'step/start')).toHaveLength(2)
    expect(streamFrames).toContain('start')
    expect(streamFrames).toContain('chunk')
    expect(streamFrames).toContain('end')

    // Must pass strict released V4 header & relationship validation (prevents SessionFormatError on disk reload).
    const v4Header = {
      delegationDepth: 0,
      ...handle.agent.session.header,
    }
    expect(() => { assertReleasedV4Header(v4Header) }).not.toThrow()
    expect(() => {
      assertReleasedV4Relationships(
        { header: v4Header, events, inheritedEventCount: 0 } as never,
        new Set(types),
      )
    }).not.toThrow()

    // Native driver session id was persisted in HarnessSessionStore for cold resume.
    const stored = store.get(sessionId)
    expect(stored?.harness).toBe('claude-code')
    expect(stored?.driverSessionId).toBe('native-session-xyz')
    expect(factory.ownsSession(sessionId)).toBe(true)

    await handle.dispose()
    await factory.dispose()
  })

  it('translates permission presets, approval reasons, and Claude AskUserQuestion cleanly', () => {
    expect(permissionModeFor('claude-code', 'danger-full-access')).toBe('bypassPermissions')
    expect(permissionModeFor('claude-code', 'read-only')).toBe('plan')
    expect(permissionModeFor('claude-code', 'workspace-write')).toBe('acceptEdits')
    expect(permissionModeFor('codex', 'read-only')).toBe('read-only')
    expect(permissionModeFor('codex', 'danger-full-access')).toBe('danger-full-access')
    expect(permissionModeFor('antigravity', 'danger-full-access')).toBe('yolo')
    expect(permissionModeFor('antigravity', 'read-only')).toBe('plan')
    expect(permissionModeFor('antigravity', 'workspace-write')).toBe('auto-edit')

    const reason = formatHarnessApprovalReason({
      type: 'approval-request',
      protocolVersion: HARNESS_PROTOCOL_VERSION,
      time: Date.now(),
      requestId: 'r1',
      turnId: 't1',
      name: 'Bash',
      input: { command: 'rm -rf ./tmp' },
      options: [],
    })
    expect(reason).toContain('Command: rm -rf ./tmp')

    const parsed = parseClaudeAskUserQuestions({
      questions: [
        {
          question: 'Pick a language',
          header: 'Language',
          options: [{ label: 'TypeScript', description: 'Typed JS' }, { label: 'Python' }],
          multiSelect: false,
        },
      ],
    })
    expect(parsed?.items).toHaveLength(1)
    expect(parsed?.items[0]?.question).toBe('Pick a language')
    const updated = buildClaudeAskUserAnswers(parsed!, {
      answers: [{ id: 'q_0', selected: ['TypeScript'] }],
    })
    expect(updated['answers']).toEqual({ 'Pick a language': 'TypeScript' })
  })

  it('probes all mounted drivers and DSH Standard in parallel via checkEnvironments()', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    ctx.provide('typert', {
      register: () => () => {},
      registerMethod: () => () => {},
      registerService: () => () => {},
    } as never)

    const readyDriver = makeFakeDriver({
      id: 'fake-ready',
      displayName: 'Fake Ready',
      diagnose: async () => ({
        status: 'ready',
        executablePath: '/usr/local/bin/fake',
        version: '1.2.3',
        authenticated: true,
        detail: 'Signed in via OAuth',
      }),
      eventsPerTurn: async function* () {},
    })
    const authDriver = makeFakeDriver({
      id: 'fake-auth',
      displayName: 'Fake Needs Auth',
      diagnose: async () => ({
        status: 'needs-auth',
        executablePath: '/usr/local/bin/fake-auth',
        authenticated: false,
        detail: 'Not logged in',
        hint: 'Run `fake-auth login`',
      }),
      eventsPerTurn: async function* () {},
    })
    const failingDriver = makeFakeDriver({
      id: 'fake-err',
      displayName: 'Fake Error',
      diagnose: async () => {
        throw new Error('probe timed out')
      },
      eventsPerTurn: async function* () {},
    })
    const fallbackDriver = makeFakeDriver({
      id: 'fake-basic',
      displayName: 'Fake Basic',
      eventsPerTurn: async function* () {},
    })

    await ctx.plugin(HarnessRuntimeService, [
      readyDriver.driver,
      authDriver.driver,
      failingDriver.driver,
      fallbackDriver.driver,
    ])

    const results = await ctx.harnessRuntime.checkEnvironments()
    expect(results).toEqual([
      {
        id: 'fake-ready',
        name: 'Fake Ready',
        status: 'ready',
        executablePath: '/usr/local/bin/fake',
        version: '1.2.3',
        authenticated: true,
        detail: 'Signed in via OAuth',
        config: { hasApiKey: false },
      },
      {
        id: 'fake-auth',
        name: 'Fake Needs Auth',
        status: 'needs-auth',
        executablePath: '/usr/local/bin/fake-auth',
        authenticated: false,
        detail: 'Not logged in',
        hint: 'Run `fake-auth login`',
        config: { hasApiKey: false },
      },
      {
        id: 'fake-err',
        name: 'Fake Error',
        status: 'error',
        authenticated: false,
        detail: 'probe timed out',
        rawError: 'probe timed out',
        config: { hasApiKey: false },
      },
      {
        id: 'fake-basic',
        name: 'Fake Basic',
        status: 'ready',
        authenticated: true,
        detail: 'Driver mounted',
        config: { hasApiKey: false },
      },
    ])
  })

  it('saves, redacts, resets driver config live, and tracks onboarding completion', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    ctx.provide('typert', {
      registerRemote: () => () => {},
    } as never)

    let activeConfig: HarnessDriverConfig = {}
    const configurableDriver = makeFakeDriver({
      id: 'fake-configurable',
      displayName: 'Fake Configurable',
      configure: (cfg) => { activeConfig = cfg },
      diagnose: async () => ({
        status: activeConfig.apiKey ? 'ready' : 'needs-auth',
        executablePath: activeConfig.executablePath ?? '/usr/bin/fake',
        authenticated: Boolean(activeConfig.apiKey),
        detail: activeConfig.apiKey ? 'Authenticated via API key' : 'Sign in required',
      }),
      eventsPerTurn: async function* () {},
    })

    await ctx.plugin(HarnessRuntimeService, [configurableDriver.driver])

    expect(await ctx.harnessRuntime.getOnboardingState()).toEqual({ completed: false })
    expect(await ctx.harnessRuntime.completeOnboarding()).toEqual({ completed: true })
    expect(await ctx.harnessRuntime.getOnboardingState()).toEqual({ completed: true })

    const updated = await ctx.harnessRuntime.saveConfig({
      harness: 'fake-configurable',
      executablePath: '/opt/custom/fake',
      apiKey: 'sk-ant-secret-9876',
      baseUrl: 'https://proxy.example.com',
      defaultModel: 'custom-model',
      extraEnv: { HTTP_PROXY: 'http://127.0.0.1:7890' },
    })

    expect(activeConfig).toEqual({
      executablePath: '/opt/custom/fake',
      apiKey: 'sk-ant-secret-9876',
      baseUrl: 'https://proxy.example.com',
      defaultModel: 'custom-model',
      extraEnv: { HTTP_PROXY: 'http://127.0.0.1:7890' },
    })
    expect(updated.status).toBe('ready')
    expect(updated.config).toEqual({
      executablePath: '/opt/custom/fake',
      hasApiKey: true,
      apiKeyPreview: 'sk-••••9876',
      baseUrl: 'https://proxy.example.com',
      defaultModel: 'custom-model',
      extraEnv: { HTTP_PROXY: 'http://127.0.0.1:7890' },
    })

    const reset = await ctx.harnessRuntime.resetConfig('fake-configurable')
    expect(activeConfig).toEqual({})
    expect(reset.status).toBe('needs-auth')
    expect(reset.config).toEqual({ hasApiKey: false })
  })

  it('forwards image and file attachments from ctx.attachments and bridges approval requests', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)

    const imgBytes = new Uint8Array([137, 80, 78, 71])
    ctx.provide('attachments', {
      imageHostPath: () => '/tmp/dsh-att/img-1.png',
      fileHostPath: () => '/tmp/dsh-att/notes.md',
      readImage: async (ref: { mediaType: string }) => ({
        ref,
        data: imgBytes,
      }),
    } as never)

    const approvalRequests: Array<{ toolName: string; reason: string }> = []
    ctx.provide('approval', {
      request: async (req: { toolName: string; reason: string }) => {
        approvalRequests.push({ toolName: req.toolName, reason: req.reason })
        return 'allowed-once'
      },
    } as never)

    const modelProj = await ctx.sessionProjections.register(modelSelectionProjectionDefinition)
    const inboxProj = await ctx.sessionProjections.register(driverInboxProjectionDefinition)
    const store = new HarnessSessionStore()

    let receivedInput: HarnessTurnInput | undefined
    const fake = makeFakeDriver({
      id: 'codex',
      displayName: 'Codex',
      async *eventsPerTurn(input) {
        receivedInput = input
        const now = Date.now()
        yield {
          type: 'approval-request',
          protocolVersion: HARNESS_PROTOCOL_VERSION,
          time: now,
          requestId: 'codex-req-1',
          turnId: input.turnId,
          callId: 'call-shell-1',
          name: 'shell',
          input: { command: 'ls -la' },
          description: 'List directory',
          options: [
            { id: 'accept', label: '允许', kind: 'allow' },
            { id: 'decline', label: '拒绝', kind: 'deny' },
          ],
        }
        yield {
          type: 'message/delta',
          protocolVersion: HARNESS_PROTOCOL_VERSION,
          time: now,
          turnId: input.turnId,
          messageId: 'm1',
          block: 'text',
          delta: 'Got attachments',
        }
        yield {
          type: 'turn/ended',
          protocolVersion: HARNESS_PROTOCOL_VERSION,
          time: now,
          turnId: input.turnId,
          reason: 'completed',
        }
      },
    })

    const factory = new DriverAgentFactory(ctx, fake.driver, store, modelProj, inboxProj)
    ctx.agents.registerFactory('codex', {
      factory,
      ownsSession: sessionId => factory.ownsSession(sessionId),
    })

    const sessionId = brandString<SessionId>('session-att-1')
    const handle = await ctx.agents.create({
      sessionId,
      factory: 'codex',
      meta: { cwd: process.cwd() },
      agentOptions: { provider: 'codex', model: 'default' },
    })

    handle.agent.followup(createUserMessage({
      content: [
        { type: 'text', text: 'Check these' },
        {
          type: 'image',
          attachment: {
            attachmentId: brandString('att-img-1') as never,
            mediaType: 'image/png',
            bytes: imgBytes.byteLength,
            width: 10,
            height: 10,
            name: 'screenshot.png',
          },
        },
        {
          type: 'file',
          attachment: {
            attachmentId: brandString('att-file-1') as never,
            bytes: 42,
            name: 'notes.md',
          },
        },
      ],
      source: { kind: 'user' },
    }))
    await handle.agent.whenIdle()

    expect(receivedInput?.text).toBe('Check these')
    expect(receivedInput?.attachments).toEqual([
      {
        kind: 'image',
        mediaType: 'image/png',
        name: 'screenshot.png',
        path: '/tmp/dsh-att/img-1.png',
        data: imgBytes,
      },
      {
        kind: 'file',
        name: 'notes.md',
        path: '/tmp/dsh-att/notes.md',
      },
    ])
    expect(approvalRequests).toEqual([
      { toolName: 'shell', reason: 'List directory\nCommand: ls -la' },
    ])
    expect(fake.approvals).toEqual([
      { requestId: 'codex-req-1', optionId: 'accept' },
    ])

    await handle.dispose()
    await factory.dispose()
  })

  it('injects per-session launch context and releases idle driver sessions for transparent cold resume', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    ctx.provide('typert', {
      register: () => () => {},
      registerMethod: () => () => {},
      registerService: () => () => {},
    } as never)

    let closeCalls = 0
    const created: HarnessSessionCreate[] = []
    const resumed: HarnessSessionResume[] = []
    const makeSession = (state: HarnessSessionState): FakeSession => ({
      sessionId: state.driverSessionId ?? 'native-ctx-1',
      state,
      async *send(input) {
        yield {
          type: 'turn/ended',
          protocolVersion: HARNESS_PROTOCOL_VERSION,
          time: Date.now(),
          turnId: input.turnId,
          reason: 'completed',
        }
      },
      approve: async () => {},
      selectModel: async () => {},
      setPermissionMode: async () => {},
      interrupt: async () => {},
      close: async () => { closeCalls += 1 },
    })

    const driver: HarnessDriver = {
      id: 'fake-ctx',
      displayName: 'Fake Ctx',
      capabilities: {
        prompt: true,
        tools: true,
        approvals: false,
        permissions: true,
        models: true,
        commands: false,
        skills: false,
        title: false,
        reasoning: false,
        usage: false,
        resume: true,
        partialMessages: false,
        mcp: false,
        subagents: false,
      },
      models: async () => ({
        models: [{ id: 'm1', name: 'M1', default: true }],
        default: { model: 'm1' },
      }),
      create: async (input) => {
        created.push(input)
        return makeSession({ driverSessionId: 'native-ctx-1', cwd: input.cwd })
      },
      resume: async (input) => {
        resumed.push(input)
        return makeSession(input.state)
      },
    }

    await ctx.plugin(HarnessRuntimeService, [driver])

    let tokenCounter = 0
    const unregister = ctx.harnessRuntime.registerSessionContextProvider(({ sessionId }) => ({
      env: {
        PATH: '/tmp/mesh-bin',
        DSH_SESSION_ID: sessionId,
        DSH_MESH_TOKEN: `tok-${String(++tokenCounter)}`,
      },
      mcpServers: {
        dshm: {
          command: '/usr/local/bin/node',
          args: ['/tmp/mesh-cli.js', 'mcp'],
          env: { DSH_SESSION_ID: sessionId, DSH_MESH_TOKEN: `tok-${String(tokenCounter)}` },
          autoApprove: true,
        },
      },
      instructionsAppend: '[Mesh] Use dshm guide when delegating.',
    }))

    const sessionId = brandString<SessionId>('session-ctx-1')
    const handle = await ctx.agents.create({
      sessionId,
      factory: 'fake-ctx',
      meta: { cwd: process.cwd() },
    })

    handle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'First turn' }],
      source: { kind: 'user' },
    }))
    await handle.agent.whenIdle()

    expect(created).toHaveLength(1)
    expect(created[0]?.env).toEqual({
      PATH: '/tmp/mesh-bin',
      DSH_SESSION_ID: sessionId,
      DSH_MESH_TOKEN: 'tok-1',
    })
    expect(created[0]?.mcpServers).toEqual({
      dshm: {
        command: '/usr/local/bin/node',
        args: ['/tmp/mesh-cli.js', 'mcp'],
        env: { DSH_SESSION_ID: sessionId, DSH_MESH_TOKEN: 'tok-1' },
        autoApprove: true,
      },
    })
    expect(created[0]?.instructionsAppend).toBe('[Mesh] Use dshm guide when delegating.')

    await ctx.harnessRuntime.closeDriverSession(sessionId)
    expect(closeCalls).toBe(1)

    handle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'Second turn after dormant release' }],
      source: { kind: 'user' },
    }))
    await handle.agent.whenIdle()

    expect(resumed).toHaveLength(1)
    expect(resumed[0]?.env?.['DSH_MESH_TOKEN']).toBe('tok-2')
    expect(resumed[0]?.mcpServers?.['dshm']?.env?.['DSH_MESH_TOKEN']).toBe('tok-2')

    unregister()
    await ctx.harnessRuntime.closeDriverSession(sessionId)
    handle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'Third turn after unregister' }],
      source: { kind: 'user' },
    }))
    await handle.agent.whenIdle()

    expect(resumed).toHaveLength(2)
    expect(resumed[1]?.env).toBeUndefined()
    expect(resumed[1]?.mcpServers).toBeUndefined()
    expect(resumed[1]?.instructionsAppend).toBeUndefined()

    await handle.dispose()
    await ctx.fiber.dispose()
  })

  it('listSessionHarnesses returns external session bindings and omits standard sessions', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    ctx.provide('typert', {
      register: () => () => {},
      registerMethod: () => () => {},
      registerService: () => () => {},
    } as never)

    const fake = makeFakeDriver({
      eventsPerTurn: async function* (input) {
        yield {
          type: 'turn/ended',
          protocolVersion: HARNESS_PROTOCOL_VERSION,
          time: Date.now(),
          turnId: input.turnId,
          reason: 'completed',
        }
      },
    })

    await ctx.plugin(HarnessRuntimeService, [fake.driver])

    const stdSession = ctx.sessions.create(brandString<SessionId>('session-std-list-1'))
    const extId = brandString<SessionId>('session-ext-list-1')
    const extHandle = await ctx.agents.create({
      sessionId: extId,
      factory: 'fake-harness',
      meta: { cwd: process.cwd() },
    })

    const map = await ctx.harnessRuntime.listSessionHarnesses()
    expect(map[extId]).toBe('fake-harness')
    expect(map[stdSession.id]).toBeUndefined()

    await extHandle.dispose()
    await ctx.fiber.dispose()
  })

  it('listModels deduplicates concurrent model discovery probes via modelInflight', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    ctx.provide('typert', {
      register: () => () => {},
      registerMethod: () => () => {},
      registerService: () => () => {},
    } as never)

    let calls = 0
    let release!: (catalog: HarnessModelCatalog) => void
    const gate = new Promise<HarnessModelCatalog>((resolve) => {
      release = resolve
    })
    const fake = makeFakeDriver({
      models: async () => {
        calls += 1
        return gate
      },
      eventsPerTurn: async function* (input) {
        yield {
          type: 'turn/ended',
          protocolVersion: HARNESS_PROTOCOL_VERSION,
          time: Date.now(),
          turnId: input.turnId,
          reason: 'completed',
        }
      },
    })

    await ctx.plugin(HarnessRuntimeService, [fake.driver])

    const pending = Promise.all([
      ctx.harnessRuntime.listModels('fake-harness'),
      ctx.harnessRuntime.listModels('fake-harness'),
    ])
    expect(calls).toBe(1)

    release({
      models: [{ id: 'm-fast', name: 'Fast Model', default: true }],
      default: { model: 'm-fast' },
    })
    const [first, second] = await pending
    expect(first.models.map(m => m.id)).toEqual(['m-fast'])
    expect(second.models.map(m => m.id)).toEqual(['m-fast'])

    const cached = await ctx.harnessRuntime.listModels('fake-harness')
    expect(cached.defaultModel).toBe('m-fast')
    expect(calls).toBe(1)

    await ctx.fiber.dispose()
  })

  it('switchBlankSession returns without waiting for slow model discovery', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    ctx.provide('typert', {
      register: () => () => {},
      registerMethod: () => () => {},
      registerService: () => () => {},
    } as never)

    let release!: (catalog: HarnessModelCatalog) => void
    let modelsSettled = false
    const fake = makeFakeDriver({
      models: () => new Promise<HarnessModelCatalog>((resolve) => {
        release = (catalog) => {
          modelsSettled = true
          resolve(catalog)
        }
      }),
      eventsPerTurn: async function* (input) {
        yield {
          type: 'turn/ended',
          protocolVersion: HARNESS_PROTOCOL_VERSION,
          time: Date.now(),
          turnId: input.turnId,
          reason: 'completed',
        }
      },
    })

    await ctx.plugin(HarnessRuntimeService, [fake.driver])

    const switched = await ctx.harnessRuntime.switchBlankSession({
      harness: 'fake-harness',
      cwd: process.cwd(),
    })
    expect(switched.harness).toBe('fake-harness')
    expect(modelsSettled).toBe(false)

    release({
      models: [{ id: 'm-late', name: 'Late Model', default: true }],
      default: { model: 'm-late' },
    })
    await ctx.fiber.dispose()
  })
})
