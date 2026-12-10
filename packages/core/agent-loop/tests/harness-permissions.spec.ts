/** Unit tests for external harness permission mapping, streaming, approvals, and inbox isolation. */
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LlmRuntime, { createUserMessage, type StreamChunk } from '@deepseek-ai/dsh-llm'
import SessionStore, { type SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  HARNESS_PROTOCOL_VERSION,
  type HarnessApprovalDecision,
  type HarnessCapabilities,
  type HarnessDriver,
  type HarnessEvent,
  type HarnessModelCatalog,
  type HarnessModelSelection,
  type HarnessPermissionMode,
  type HarnessSession,
  type HarnessSessionCreate,
  type HarnessSessionResume,
  type HarnessSessionState,
  type HarnessToolCallId,
  type HarnessTurnInput,
} from '@deepseek-ai/dsh-harness-interface'
import { parseAgyModelsOutput } from '@deepseek-ai/dsh-harness-antigravity'
import { NativeHarnessAdapter } from '../src/native-harness-adapter.ts'
import {
  antigravityPermissionModeFor,
  buildClaudeAskUserAnswers,
  claudePermissionModeFor,
  codexPermissionModeFor,
  formatHarnessApprovalReason,
  parseClaudeAskUserQuestions,
} from '../src/harness-permissions.ts'
import { MockAdapter, textResponse } from './mock-adapter.ts'

const FAKE_CAPABILITIES: HarnessCapabilities = {
  prompt: true,
  tools: true,
  approvals: true,
  permissions: true,
  models: true,
  commands: false,
  skills: false,
  title: false,
  reasoning: true,
  usage: false,
  resume: true,
  partialMessages: true,
  mcp: false,
  subagents: false,
}

class FakeHarnessSession implements HarnessSession {
  readonly sessionId = 'fake-session'
  readonly permissionHistory: string[] = []
  readonly decisions: HarnessApprovalDecision[] = []
  private current: HarnessSessionState
  private readonly emitEvents: (session: FakeHarnessSession, input: HarnessTurnInput) => AsyncIterable<HarnessEvent>

  constructor(
    state: HarnessSessionState,
    emitEvents: (session: FakeHarnessSession, input: HarnessTurnInput) => AsyncIterable<HarnessEvent>,
  ) {
    this.current = state
    if (state.permissionMode !== undefined) this.permissionHistory.push(state.permissionMode)
    this.emitEvents = emitEvents
  }

  get state(): HarnessSessionState {
    return this.current
  }

  send(input: HarnessTurnInput): AsyncIterable<HarnessEvent> {
    return this.emitEvents(this, input)
  }

  async approve(decision: HarnessApprovalDecision): Promise<void> {
    this.decisions.push(decision)
  }

  async selectModel(selection: HarnessModelSelection): Promise<void> {
    this.current = { ...this.current, model: selection }
  }

  async setPermissionMode(mode: string): Promise<void> {
    this.current = { ...this.current, permissionMode: mode }
    this.permissionHistory.push(mode)
  }

  async interrupt(): Promise<void> {}
  async close(): Promise<void> {}
}

class FakeHarnessDriver implements HarnessDriver {
  readonly id = 'fake'
  readonly displayName = 'Fake Harness'
  readonly description = 'Fake driver for unit tests'
  readonly capabilities = FAKE_CAPABILITIES
  lastSession: FakeHarnessSession | undefined
  private readonly emitEvents: (session: FakeHarnessSession, input: HarnessTurnInput) => AsyncIterable<HarnessEvent>

  constructor(emitEvents: (session: FakeHarnessSession, input: HarnessTurnInput) => AsyncIterable<HarnessEvent>) {
    this.emitEvents = emitEvents
  }

  permissionModes(): readonly HarnessPermissionMode[] {
    return [{ id: 'default', name: 'Default' }, { id: 'acceptEdits', name: 'Accept edits' }, { id: 'bypassPermissions', name: 'Bypass' }]
  }

  async models(): Promise<HarnessModelCatalog> {
    return { models: [{ id: 'default', name: 'Default', default: true }], default: { model: 'default' } }
  }

  async create(input: HarnessSessionCreate): Promise<HarnessSession> {
    const session = new FakeHarnessSession({
      driverSessionId: 'fake-driver-1',
      cwd: input.cwd,
      ...(input.model === undefined ? {} : { model: input.model }),
      ...(input.permissionMode === undefined ? {} : { permissionMode: input.permissionMode }),
    }, this.emitEvents)
    this.lastSession = session
    return session
  }

  async resume(input: HarnessSessionResume): Promise<HarnessSession> {
    const session = new FakeHarnessSession({
      ...input.state,
      ...(input.model === undefined ? {} : { model: input.model }),
      ...(input.permissionMode === undefined ? {} : { permissionMode: input.permissionMode }),
    }, this.emitEvents)
    this.lastSession = session
    return session
  }
}

describe('harness permission helpers', () => {
  it('maps DSH permission presets to Claude Code and Codex permission modes', () => {
    expect(claudePermissionModeFor('danger-full-access')).toBe('bypassPermissions')
    expect(claudePermissionModeFor('workspace-write')).toBe('acceptEdits')
    expect(claudePermissionModeFor('read-only')).toBe('plan')
    expect(claudePermissionModeFor('auto')).toBe('auto')
    expect(claudePermissionModeFor('custom')).toBe('default')
    expect(claudePermissionModeFor(undefined)).toBe('default')

    expect(codexPermissionModeFor('danger-full-access')).toBe('danger-full-access')
    expect(codexPermissionModeFor('read-only')).toBe('read-only')
    expect(codexPermissionModeFor('workspace-write')).toBe('workspace-write')
    expect(codexPermissionModeFor(undefined)).toBe('workspace-write')

    expect(antigravityPermissionModeFor('danger-full-access')).toBe('bypassPermissions')
    expect(antigravityPermissionModeFor('read-only')).toBe('plan')
    expect(antigravityPermissionModeFor('auto')).toBe('auto')
    expect(antigravityPermissionModeFor('workspace-write')).toBe('accept-edits')
    expect(antigravityPermissionModeFor(undefined)).toBe('accept-edits')

    expect(parseAgyModelsOutput('Fetching available models...\ngemini-4-neon-high\tGemini 4 Neon (High)\nclaude-opus-5-5-high\tClaude Opus 5.5 (High)\n')).toEqual([
      {
        id: 'default',
        name: 'Default (Antigravity)',
        description: 'Use the default model configured in Antigravity CLI',
        default: true,
      },
      { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
      { id: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' },
    ])
  })

  it('formats actionable approval reasons from tool inputs and driver descriptions', () => {
    expect(formatHarnessApprovalReason({
      name: 'Bash',
      input: { command: 'npm test', description: 'Run unit tests' },
      options: [],
    })).toBe('Claude Code · Bash: Run unit tests: npm test')

    expect(formatHarnessApprovalReason({
      name: 'Write',
      input: { file_path: '/Users/demo/index.html', content: '<html/>' },
      description: 'Claude wants to write a file',
      options: [],
    })).toBe('Claude wants to write a file (Write: /Users/demo/index.html)')

    expect(formatHarnessApprovalReason({
      name: 'WebFetch',
      input: { url: 'https://example.com' },
      options: [],
    })).toBe('Claude Code · WebFetch: https://example.com')

    expect(formatHarnessApprovalReason({
      name: 'CustomTool',
      input: {},
      options: [],
    })).toBe('Claude Code requests permission to run CustomTool')
  })

  it('parses Claude AskUserQuestion inputs and builds answer maps', () => {
    const parsed = parseClaudeAskUserQuestions({
      questions: [
        {
          question: 'Which framework should we use?',
          header: 'Framework',
          options: [
            { label: 'Vanilla JS', description: 'Zero dependencies' },
            { label: 'React', description: 'Component tree' },
          ],
          multiSelect: false,
        },
        {
          question: 'Which extras do you want?',
          header: 'Extras',
          options: [
            { label: 'Sound', description: 'WebAudio' },
            { label: 'Leaderboard', description: 'LocalStorage' },
          ],
          multiSelect: true,
        },
      ],
    })
    expect(parsed).toBeDefined()
    expect(parsed?.items).toEqual([
      {
        id: 'cc-q-1',
        question: 'Which framework should we use?',
        header: 'Framework',
        options: [
          { label: 'Vanilla JS', description: 'Zero dependencies' },
          { label: 'React', description: 'Component tree' },
        ],
      },
      {
        id: 'cc-q-2',
        question: 'Which extras do you want?',
        header: 'Extras',
        options: [
          { label: 'Sound', description: 'WebAudio' },
          { label: 'Leaderboard', description: 'LocalStorage' },
        ],
        multiSelect: true,
      },
    ])

    const updated = buildClaudeAskUserAnswers(parsed!, {
      answers: [
        { id: 'cc-q-1', selected: ['Vanilla JS'] },
        { id: 'cc-q-2', selected: ['Sound'], custom: 'Dark theme' },
      ],
    })
    expect(updated.answers).toEqual({
      'Which framework should we use?': 'Vanilla JS',
      'Which extras do you want?': 'Sound, Dark theme',
    })
    expect(parseClaudeAskUserQuestions({ questions: [] })).toBeUndefined()
  })
})

describe('NativeHarnessAdapter dynamic permissions, streaming, and interactive approvals', () => {
  it('syncs permission mode dynamically between turns and forwards updatedInput and allow-always decisions', async () => {
    let currentMode = 'acceptEdits'
    const driver = new FakeHarnessDriver(async function* (_session, input) {
      yield {
        type: 'message/delta',
        protocolVersion: HARNESS_PROTOCOL_VERSION,
        time: Date.now(),
        turnId: input.turnId,
        messageId: 'm-1',
        block: 'text',
        delta: 'Hel',
      }
      yield {
        type: 'message/delta',
        protocolVersion: HARNESS_PROTOCOL_VERSION,
        time: Date.now(),
        turnId: input.turnId,
        messageId: 'm-1',
        block: 'text',
        delta: 'lo',
      }
      yield {
        type: 'approval-request',
        protocolVersion: HARNESS_PROTOCOL_VERSION,
        time: Date.now(),
        requestId: 'req-ask',
        turnId: input.turnId,
        callId: 'call-1' as HarnessToolCallId,
        name: 'AskUserQuestion',
        input: { questions: [{ question: 'Continue?', options: [{ label: 'Yes' }] }] },
        options: [
          { id: 'allow', label: '允许', kind: 'allow' },
          { id: 'deny', label: '拒绝', kind: 'deny' },
        ],
      }
      yield {
        type: 'approval-request',
        protocolVersion: HARNESS_PROTOCOL_VERSION,
        time: Date.now(),
        requestId: 'req-bash',
        turnId: input.turnId,
        callId: 'call-2' as HarnessToolCallId,
        name: 'Bash',
        input: { command: 'ls' },
        options: [
          { id: 'allow', label: '允许', kind: 'allow' },
          { id: 'allow-always', label: '总是允许', kind: 'allow-always' },
          { id: 'deny', label: '拒绝', kind: 'deny' },
        ],
      }
      yield {
        type: 'message/completed',
        protocolVersion: HARNESS_PROTOCOL_VERSION,
        time: Date.now(),
        turnId: input.turnId,
        messageId: 'm-1',
        content: [{ type: 'text', text: 'Hello' }],
      }
      yield {
        type: 'turn/ended',
        protocolVersion: HARNESS_PROTOCOL_VERSION,
        time: Date.now(),
        turnId: input.turnId,
        reason: 'completed',
      }
    })

    const adapter = new NativeHarnessAdapter(
      driver,
      () => '/tmp',
      () => currentMode,
      async (_sessionId, request) => {
        if (request.name === 'AskUserQuestion') {
          return { kind: 'allowed-once', updatedInput: { answers: { 'Continue?': 'Yes' } } }
        }
        return 'allowed-always'
      },
    )

    const collect = async (text: string): Promise<StreamChunk[]> => {
      const chunks: StreamChunk[] = []
      for await (const chunk of adapter.stream({
        provider: 'harness-claude',
        model: 'default',
        sessionId: brandString<SessionId>('session-perm-test'),
        messages: [createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })],
      })) {
        chunks.push(chunk)
      }
      return chunks
    }

    const firstChunks = await collect('turn 1')
    const textDeltas = firstChunks
      .filter((chunk): chunk is Extract<StreamChunk, { type: 'text-delta' }> => chunk.type === 'text-delta')
      .map(chunk => chunk.text)
    expect(textDeltas).toEqual(['Hel', 'lo'])
    expect(driver.lastSession?.permissionHistory).toEqual(['acceptEdits'])
    expect(driver.lastSession?.decisions).toEqual([
      { requestId: 'req-ask', optionId: 'allow', updatedInput: { answers: { 'Continue?': 'Yes' } } },
      { requestId: 'req-bash', optionId: 'allow-always' },
    ])

    currentMode = 'bypassPermissions'
    await collect('turn 2')
    expect(driver.lastSession?.permissionHistory).toEqual(['acceptEdits', 'bypassPermissions'])
  })

  it('ignores DSH-internal approval policy injections for external harnesses (nativeContext: false)', async () => {
    const adapter = new MockAdapter([textResponse('first reply'), textResponse('should not run')])
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolExecutor)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(AgentLoop, { agents: [] })
    ctx.llm.registerAdapter(['mock'], adapter)
    ctx.agents.registerFactory('external', {
      createAgent: (ownerCtx, options) => ctx.agentLoop.createAgent(ownerCtx, {
        ...options,
        agentOptions: { provider: 'mock', model: 'mock' },
      }),
      resume: (ownerCtx, options) => ctx.agentLoop.resume(ownerCtx, {
        ...options,
        agentOptions: { provider: 'mock', model: 'mock' },
      }),
      capabilities: { nativeContext: false, modelProvider: 'mock' },
    })

    const handle = await ctx.agents.create({
      sessionId: brandString<SessionId>('external-no-spurious-step'),
      harness: 'external',
      meta: { cwd: '/tmp', harness: 'external' },
    })
    const agent = handle.agent
    agent.inject(createUserMessage({
      content: [{ type: 'text', text: 'The user changed the approval policy from "ask" to "never".' }],
      source: { kind: 'user-approval' } as never,
    }))
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'build snake game' }],
      source: { kind: 'user' },
    }))
    await agent.whenIdle()

    expect(adapter.requests).toHaveLength(1)
    expect(agent.session.snapshotEvents().filter(event => event.type === 'step/start')).toHaveLength(1)
  })
})
