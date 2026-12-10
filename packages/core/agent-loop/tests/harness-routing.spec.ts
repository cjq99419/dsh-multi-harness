/** External-harness routing: own tool lifecycle and own native context. */
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { createUserMessage, type ToolCallId } from '@deepseek-ai/dsh-llm'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import SessionStore, { type SessionId } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import { MockAdapter, textResponse, toolCallResponse } from './mock-adapter.ts'

async function harness(adapter: MockAdapter): Promise<Context> {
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
  return ctx
}

function prompt(agent: { followup: (message: ReturnType<typeof createUserMessage>) => void }, text: string): void {
  agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
}

describe('external harness routing', () => {
  it('records adapter-executed tools instead of dispatching the harness executor', async () => {
    const adapter = new MockAdapter([toolCallResponse('external-1', 'echo', { text: 'hi' })])
    adapter.toolExecution = 'adapter'
    adapter.externalToolResults = [{
      callId: brandString<ToolCallId>('external-1'),
      content: [{ type: 'text', text: 'external output' }],
    }]
    const ctx = await harness(adapter)
    let dispatched = 0
    ctx.tools.register(defineContentToolFixture({
      name: 'echo', description: 'echo', parameters: { text: { type: 'string', required: true } },
      async execute() { dispatched += 1; return [{ type: 'text', text: 'harness output' }] },
    }))
    const agent = await ctx.agentLoop.create(brandString<SessionId>('external-tools'), { provider: 'mock', model: 'mock' })

    prompt(agent, 'run echo')
    await agent.whenIdle()

    const events = agent.session.snapshotEvents()
    const assistantIndex = events.findIndex(event => event.type === 'assistant/message')
    const callIndex = events.findIndex(event => event.type === 'tool/call')
    const resultIndex = events.findIndex(event => event.type === 'tool/result')
    expect(assistantIndex).toBeGreaterThanOrEqual(0)
    expect(callIndex).toBeGreaterThan(assistantIndex)
    expect(resultIndex).toBeGreaterThan(callIndex)
    expect(dispatched).toBe(0)

    const assistant = events[assistantIndex]
    expect(assistant?.type === 'assistant/message'
      && assistant.data.message.content.some(block => block.type === 'tool-call' && block.id === 'external-1')).toBe(true)
    const result = events[resultIndex]
    expect(result?.type === 'tool/result' && result.data.message.content).toEqual([{ type: 'text', text: 'external output' }])
  })

  it('does not assemble or dispatch the native system prompt and tools for a harness-owned Session', async () => {
    const adapter = new MockAdapter([textResponse('ok')])
    const ctx = await harness(adapter)
    let admitted = 0
    ctx.tools.register(defineContentToolFixture({
      name: 'probe', description: 'probe', parameters: {},
      async execute() { return [{ type: 'text', text: 'probe' }] },
    }), { when: () => { admitted += 1; return true } })
    ctx.agents.registerFactory('external', {
      createAgent: (ownerCtx, options) => ctx.agentLoop.createAgent(ownerCtx, {
        ...options,
        agentOptions: { provider: 'mock', model: 'mock' },
      }),
      resume: (ownerCtx, options) => ctx.agentLoop.resume(ownerCtx, {
        ...options,
        agentOptions: { provider: 'mock', model: 'mock' },
      }),
    })
    const handle = await ctx.agents.create({
      sessionId: brandString<SessionId>('external-context'),
      harness: 'external',
      meta: { cwd: '/tmp', harness: 'external' },
    })
    const agent = handle.agent

    prompt(agent, 'hello')
    await agent.whenIdle()

    expect(admitted).toBe(0)
    expect(adapter.requests[0]?.tools ?? []).toEqual([])
    expect(adapter.requests[0]?.messages.some(message => message.role === 'system')).toBe(false)
    expect(agent.session.snapshotEvents().some(event => event.type === 'system/message')).toBe(false)
  })
})
