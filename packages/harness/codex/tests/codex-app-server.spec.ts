/**
 * Deterministic stdio JSON-RPC integration tests for CodexDriver (`codex app-server`).
 *
 * Uses a self-contained fake `codex` Node script to verify persistent process
 * reuse, model discovery, attachment forwarding, streaming deltas, tool
 * lifecycles, interactive approvals, user-input bridging, cold resume, and
 * turn interruption without requiring live OpenAI credentials.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { HarnessEvent } from '@deepseek-ai/dsh-harness-interface'
import { afterEach, describe, expect, it } from 'vitest'
import { CodexDriver } from '../src/index.ts'

const FAKE_CODEX_SCRIPT = `
import { createInterface } from 'node:readline'

const args = process.argv.slice(2)
if (args[0] !== 'app-server') {
  process.stderr.write('unexpected args: ' + args.join(' '))
  process.exit(2)
}

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
let initCount = 0
let threadStartCount = 0
let threadResumeCount = 0
let turnSeq = 0
let activeThreadId = 'thr-1'
let pendingApproval = null
let pendingQuestion = null
let pendingTurnId = null

const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)

  // Client response to server request (approval / user input)
  if (msg.id !== undefined && msg.method === undefined) {
    if (pendingApproval && msg.id === pendingApproval.id) {
      const decision = msg.result?.decision ?? 'decline'
      const tId = pendingTurnId
      pendingApproval = null
      send({
        method: 'item/completed',
        params: {
          threadId: activeThreadId,
          turnId: tId,
          item: {
            id: 'cmd-1',
            type: 'commandExecution',
            command: 'echo hi',
            aggregatedOutput: 'decision=' + decision,
            exitCode: decision === 'decline' ? 1 : 0,
            status: decision === 'decline' ? 'declined' : 'completed',
          },
        },
      })
      send({
        method: 'item/agentMessage/delta',
        params: { threadId: activeThreadId, turnId: tId, itemId: 'msg-1', delta: 'Approved: ' + decision },
      })
      send({
        method: 'turn/completed',
        params: { threadId: activeThreadId, turn: { id: tId, status: 'completed', error: null } },
      })
      return
    }
    if (pendingQuestion && msg.id === pendingQuestion.id) {
      const answers = msg.result?.answers ?? {}
      const tId = pendingTurnId
      pendingQuestion = null
      send({
        method: 'item/agentMessage/delta',
        params: { threadId: activeThreadId, turnId: tId, itemId: 'msg-q', delta: 'Answers: ' + JSON.stringify(answers) },
      })
      send({
        method: 'turn/completed',
        params: { threadId: activeThreadId, turn: { id: tId, status: 'completed', error: null } },
      })
      return
    }
    return
  }

  if (msg.method === 'initialize') {
    initCount += 1
    send({ id: msg.id, result: { userAgent: 'fake-codex/1.0' } })
    return
  }
  if (msg.method === 'initialized') return

  if (msg.method === 'model/list') {
    send({
      id: msg.id,
      result: {
        data: [
          {
            id: 'gpt-test-pro',
            model: 'gpt-test-pro',
            displayName: 'GPT Test Pro',
            description: 'Test flagship model',
            hidden: false,
            isDefault: true,
            defaultReasoningEffort: 'medium',
            supportedReasoningEfforts: [
              { reasoningEffort: 'low', description: 'Fast' },
              { reasoningEffort: 'medium', description: 'Balanced' },
              { reasoningEffort: 'high', description: 'Deep' },
            ],
          },
          {
            id: 'hidden-model',
            model: 'hidden-model',
            displayName: 'Hidden',
            description: 'Should be filtered',
            hidden: true,
            isDefault: false,
            defaultReasoningEffort: 'low',
            supportedReasoningEfforts: [],
          },
        ],
        nextCursor: null,
      },
    })
    return
  }

  if (msg.method === 'thread/start') {
    threadStartCount += 1
    activeThreadId = 'thr-created-' + threadStartCount
    send({ id: msg.id, result: { thread: { id: activeThreadId } } })
    return
  }

  if (msg.method === 'thread/resume') {
    threadResumeCount += 1
    activeThreadId = msg.params.threadId
    send({ id: msg.id, result: { thread: { id: activeThreadId } } })
    return
  }

  if (msg.method === 'turn/interrupt') {
    const tId = msg.params.turnId
    send({ id: msg.id, result: {} })
    send({
      method: 'turn/completed',
      params: { threadId: activeThreadId, turn: { id: tId, status: 'interrupted', error: null } },
    })
    return
  }

  if (msg.method === 'turn/start') {
    const tId = 'srv-turn-' + (++turnSeq)
    pendingTurnId = tId
    const inputs = msg.params.input ?? []
    const textInput = inputs.find(i => i.type === 'text')?.text ?? ''
    send({ id: msg.id, result: { turn: { id: tId, status: 'inProgress', error: null } } })

    if (textInput.includes('NEED_APPROVAL')) {
      send({
        method: 'item/started',
        params: {
          threadId: activeThreadId,
          turnId: tId,
          item: { id: 'cmd-1', type: 'commandExecution', command: 'echo hi', cwd: msg.params.cwd },
        },
      })
      pendingApproval = { id: 'srv-req-approval-1' }
      send({
        id: pendingApproval.id,
        method: 'item/commandExecution/requestApproval',
        params: {
          threadId: activeThreadId,
          turnId: tId,
          itemId: 'cmd-1',
          command: 'echo hi',
          cwd: msg.params.cwd,
          reason: 'Run shell echo',
        },
      })
      return
    }

    if (textInput.includes('NEED_QUESTION')) {
      pendingQuestion = { id: 'srv-req-question-1' }
      send({
        id: pendingQuestion.id,
        method: 'item/tool/requestUserInput',
        params: {
          threadId: activeThreadId,
          turnId: tId,
          itemId: 'q-item-1',
          questions: [
            {
              id: 'lang',
              header: 'Language',
              question: 'Pick a language',
              isOther: false,
              isSecret: false,
              options: [{ label: 'TypeScript', description: 'Typed JS' }],
            },
          ],
          isBlocking: true,
          autoResolutionMs: null,
        },
      })
      return
    }

    if (textInput.includes('WAIT_INTERRUPT')) {
      send({
        method: 'item/agentMessage/delta',
        params: { threadId: activeThreadId, turnId: tId, itemId: 'msg-int', delta: 'Working...' },
      })
      return
    }

    send({
      method: 'item/reasoning/summaryTextDelta',
      params: { threadId: activeThreadId, turnId: tId, itemId: 'rsn-1', delta: 'Thinking' },
    })
    const summary = JSON.stringify({
      initCount,
      threadStartCount,
      threadResumeCount,
      turnSeq,
      model: msg.params.model ?? null,
      effort: msg.params.effort ?? null,
      approvalPolicy: msg.params.approvalPolicy,
      inputTypes: inputs.map(i => i.type),
      imagePaths: inputs.filter(i => i.type === 'localImage').map(i => i.path),
      inlineImages: inputs.filter(i => i.type === 'image').map(i => i.url.slice(0, 22)),
    })
    send({
      method: 'item/agentMessage/delta',
      params: { threadId: activeThreadId, turnId: tId, itemId: 'msg-1', delta: summary },
    })
    send({
      method: 'thread/tokenUsage/updated',
      params: {
        threadId: activeThreadId,
        turnId: tId,
        tokenUsage: {
          last: { totalTokens: 150, inputTokens: 100, cachedInputTokens: 20, cacheWriteInputTokens: 0, outputTokens: 50, reasoningOutputTokens: 10 },
          total: { totalTokens: 150, inputTokens: 100, cachedInputTokens: 20, cacheWriteInputTokens: 0, outputTokens: 50, reasoningOutputTokens: 10 },
          modelContextWindow: 200000,
        },
      },
    })
    send({
      method: 'turn/completed',
      params: { threadId: activeThreadId, turn: { id: tId, status: 'completed', error: null } },
    })
  }
})
`

describe('CodexDriver (codex app-server)', () => {
  const tempDirs: string[] = []

  const makeFakeExecutable = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-codex-test-'))
    tempDirs.push(dir)
    const scriptPath = join(dir, 'fake-codex.mjs')
    writeFileSync(scriptPath, FAKE_CODEX_SCRIPT, 'utf8')
    return scriptPath
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('discovers models and reasoning efforts via model/list', async () => {
    const driver = new CodexDriver({ executable: makeFakeExecutable() })
    expect(driver.capabilities.approvals).toBe(true)

    const catalog = await driver.models()
    expect(catalog.default).toEqual({ model: 'default' })
    const pro = catalog.models.find(m => m.id === 'gpt-test-pro')
    expect(pro?.name).toBe('GPT Test Pro')
    expect(pro?.reasoning?.defaultEffort).toBe('medium')
    expect(pro?.reasoning?.efforts.map(e => e.id)).toEqual(['low', 'medium', 'high'])
    expect(catalog.models.find(m => m.id === 'hidden-model')).toBeUndefined()
  })

  it('reuses one persistent app-server across turns, forwards attachments, and supports cold resume', async () => {
    const fakeBin = makeFakeExecutable()
    const driver = new CodexDriver({ executable: fakeBin })
    const session = await driver.create({
      cwd: process.cwd(),
      model: { model: 'gpt-test-pro', reasoningEffort: 'high' },
      permissionMode: 'workspace-write',
    })

    const turn1Events: HarnessEvent[] = []
    for await (const ev of session.send({
      turnId: 't1',
      text: 'Inspect this image',
      attachments: [
        { kind: 'image', name: 'shot.png', mediaType: 'image/png', path: '/tmp/shot.png' },
        { kind: 'image', name: 'inline.png', mediaType: 'image/png', data: new Uint8Array([1, 2, 3]) },
        { kind: 'file', name: 'spec.txt', path: '/tmp/spec.txt' },
      ],
    })) {
      turn1Events.push(ev)
    }

    const msg1 = turn1Events.find(e => e.type === 'message/completed')
    expect(msg1?.type).toBe('message/completed')
    const text1 = msg1?.type === 'message/completed'
      ? msg1.content.find(c => c.type === 'text')?.text ?? ''
      : ''
    const payload1 = JSON.parse(text1) as Record<string, unknown>
    expect(payload1).toEqual({
      initCount: 1,
      threadStartCount: 1,
      threadResumeCount: 0,
      turnSeq: 1,
      model: 'gpt-test-pro',
      effort: 'high',
      approvalPolicy: 'on-request',
      inputTypes: ['text', 'localImage', 'image', 'mention'],
      imagePaths: ['/tmp/shot.png'],
      inlineImages: ['data:image/png;base64,'],
    })
    expect(session.state.driverSessionId).toBe('thr-created-1')
    expect(turn1Events.find(e => e.type === 'usage')).toMatchObject({
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 20,
    })

    // Second turn reuses the exact same persistent app-server process and thread.
    await session.setPermissionMode('danger-full-access')
    const turn2Events: HarnessEvent[] = []
    for await (const ev of session.send({ turnId: 't2', text: 'Second turn' })) {
      turn2Events.push(ev)
    }
    const msg2 = turn2Events.find(e => e.type === 'message/completed')
    const text2 = msg2?.type === 'message/completed'
      ? msg2.content.find(c => c.type === 'text')?.text ?? ''
      : ''
    const payload2 = JSON.parse(text2) as Record<string, unknown>
    expect(payload2).toMatchObject({
      initCount: 1,
      threadStartCount: 1,
      threadResumeCount: 0,
      turnSeq: 2,
      approvalPolicy: 'never',
    })
    await session.close()

    // Cold resume spawns a new app-server and calls thread/resume with the saved thread id.
    const resumed = await driver.resume({ state: session.state })
    const turn3Events: HarnessEvent[] = []
    for await (const ev of resumed.send({ turnId: 't3', text: 'Resumed turn' })) {
      turn3Events.push(ev)
    }
    const msg3 = turn3Events.find(e => e.type === 'message/completed')
    const text3 = msg3?.type === 'message/completed'
      ? msg3.content.find(c => c.type === 'text')?.text ?? ''
      : ''
    const payload3 = JSON.parse(text3) as Record<string, unknown>
    expect(payload3).toMatchObject({
      initCount: 1,
      threadStartCount: 0,
      threadResumeCount: 1,
      turnSeq: 1,
    })
    expect(resumed.state.driverSessionId).toBe('thr-created-1')
    await resumed.close()
  })

  it('bridges interactive command approval, user input questions, and turn/interrupt', async () => {
    const driver = new CodexDriver({ executable: makeFakeExecutable() })
    const session = await driver.create({ cwd: process.cwd(), permissionMode: 'workspace-write' })

    // 1. Command execution approval round-trip
    const approvalEvents: HarnessEvent[] = []
    for await (const ev of session.send({ turnId: 't-approve', text: 'NEED_APPROVAL' })) {
      approvalEvents.push(ev)
      if (ev.type === 'approval-request') {
        expect(ev.name).toBe('shell')
        expect(ev.input).toMatchObject({ command: 'echo hi' })
        await session.approve({ requestId: ev.requestId, optionId: 'accept' })
      }
    }
    const toolResult = approvalEvents.find(e => e.type === 'tool/result')
    expect(toolResult?.type === 'tool/result' && toolResult.content).toBe('decision=accept')
    expect(approvalEvents.find(e => e.type === 'turn/ended')).toMatchObject({ reason: 'completed' })

    // 2. Request user input round-trip
    const questionEvents: HarnessEvent[] = []
    for await (const ev of session.send({ turnId: 't-question', text: 'NEED_QUESTION' })) {
      questionEvents.push(ev)
      if (ev.type === 'approval-request') {
        expect(ev.name).toBe('AskUserQuestion')
        await session.approve({
          requestId: ev.requestId,
          optionId: 'allow',
          updatedInput: { answers: { 'Pick a language': 'TypeScript' } },
        })
      }
    }
    const qMsg = questionEvents.find(e => e.type === 'message/completed')
    const qText = qMsg?.type === 'message/completed' ? qMsg.content.find(c => c.type === 'text')?.text ?? '' : ''
    expect(qText).toContain('"lang":{"answers":["TypeScript"]}')

    // 3. Interrupt sends turn/interrupt and keeps persistent server alive for later turns
    const intEvents: HarnessEvent[] = []
    for await (const ev of session.send({ turnId: 't-int', text: 'WAIT_INTERRUPT' })) {
      intEvents.push(ev)
      if (ev.type === 'message/delta') {
        await session.interrupt()
      }
    }
    expect(intEvents.find(e => e.type === 'turn/ended')).toMatchObject({ reason: 'interrupted' })

    // Persistent server still responds cleanly on the next turn after an interrupt.
    const postIntEvents: HarnessEvent[] = []
    for await (const ev of session.send({ turnId: 't-after', text: 'Still alive' })) {
      postIntEvents.push(ev)
    }
    expect(postIntEvents.find(e => e.type === 'turn/ended')).toMatchObject({ reason: 'completed' })

    await session.close()
  })
})
