/**
 * End-to-end host, CLI, IPC, DAG, Watchdog, worktree, and stream tests for DSH Mesh.
 */

import { Context } from '@deepseek-ai/cordis'
import { AgentRegistry, type Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  HARNESS_PROTOCOL_VERSION,
  type HarnessDriver,
  type HarnessEvent,
  type HarnessSession,
  type HarnessSessionCreate,
  type HarnessSessionResume,
  type HarnessSessionState,
  type HarnessTurnInput,
} from '@deepseek-ai/dsh-harness-interface'
import { HarnessRuntimeService } from '@deepseek-ai/dsh-harness-runtime'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import {
  SessionLogOffset,
  SessionStore,
  type SessionEvent,
  type SessionHeader,
  type SessionId,
} from '@deepseek-ai/dsh-session'
import type {
  SessionHandle,
  SessionHandleReadResult,
} from '@deepseek-ai/dsh-session-persistence'
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import { ApprovalRequestId } from '@deepseek-ai/dsh-user-approval'
import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { runCli } from '../src/cli.ts'
import { handleMcpMessage } from '../src/mcp-server.ts'
import { MeshStore } from '../src/store.ts'
import {
  MeshService,
  type MeshAskResult,
  type MeshDispatchReceipt,
  type MeshDoneResult,
  type MeshSessionOverview,
  type MeshSidebarTopology,
  type MeshTask,
  type MeshTranscriptPage,
} from '../src/index.ts'

const execFileAsync = promisify(execFile)

interface FakeTurnCapture {
  readonly sessionId?: SessionId
  readonly input: HarnessTurnInput
  readonly launch: HarnessSessionCreate | HarnessSessionResume
  readonly session: HarnessSession
}

interface FakeHarnessRecorder {
  readonly driver: HarnessDriver
  readonly created: HarnessSessionCreate[]
  readonly resumed: HarnessSessionResume[]
  readonly turns: FakeTurnCapture[]
  readonly closedCount: () => number
  readonly interruptedCount: () => number
}

function createFakeDriver(
  id: string,
  displayName: string,
  handler: (capture: FakeTurnCapture) => AsyncIterable<HarnessEvent>,
): FakeHarnessRecorder {
  const created: HarnessSessionCreate[] = []
  const resumed: HarnessSessionResume[] = []
  const turns: FakeTurnCapture[] = []
  let closes = 0
  let interrupts = 0
  let seq = 0

  const makeSession = (
    initialState: HarnessSessionState,
    launch: HarnessSessionCreate | HarnessSessionResume,
  ): HarnessSession => {
    let closed = false
    const session: HarnessSession = {
      sessionId: initialState.driverSessionId ?? `${id}-native-${String(++seq)}`,
      state: initialState,
      send(input) {
        if (closed) throw new Error(`${id} session is closed`)
        const sessionIdVal = launch.env?.['DSH_SESSION_ID']
        const capture: FakeTurnCapture = {
          ...(sessionIdVal === undefined ? {} : { sessionId: brandString<SessionId>(sessionIdVal) }),
          input,
          launch,
          session,
        }
        turns.push(capture)
        return handler(capture)
      },
      approve: async () => {},
      selectModel: async () => {},
      setPermissionMode: async () => {},
      interrupt: async () => { interrupts += 1 },
      close: async () => {
        closed = true
        closes += 1
      },
    }
    return session
  }

  const driver: HarnessDriver = {
    id,
    displayName,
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
    diagnose: async () => ({
      status: 'ready',
      authenticated: true,
      detail: `${displayName} ready`,
    }),
    models: async () => ({
      models: [{ id: `${id}-default`, name: `${displayName} Default`, default: true }],
      default: { model: `${id}-default` },
    }),
    create: async (input) => {
      created.push(input)
      return makeSession({
        driverSessionId: `${id}-thread-${String(++seq)}`,
        cwd: input.cwd,
        ...(input.model === undefined ? {} : { model: input.model }),
        ...(input.permissionMode === undefined ? {} : { permissionMode: input.permissionMode }),
      }, input)
    },
    resume: async (input) => {
      resumed.push(input)
      return makeSession(input.state, input)
    },
  }

  return {
    driver,
    created,
    resumed,
    turns,
    closedCount: () => closes,
    interruptedCount: () => interrupts,
  }
}

interface StoredRecord {
  header: SessionHeader
  inheritedEventCount: ReturnType<typeof SessionLogOffset>
  events: SessionEvent[]
}

/** Minimal in-memory SessionPersistence enabling cold resume and cold `dshm read` in tests. */
function installInMemoryPersistence(ctx: Context): void {
  const sessions = new Map<SessionId, StoredRecord>()
  ctx.on('session/event', (session, event) => {
    const rec = sessions.get(session.id)
    if (rec !== undefined && event.seq >= rec.events.length) {
      rec.events.push(event)
    }
  })

  const makeHandle = (rec: StoredRecord, access: 'read' | 'write'): SessionHandle => ({
    id: rec.header.id,
    header: rec.header,
    inheritedEventCount: rec.inheritedEventCount,
    access,
    async read(offset = 0, length?: number): Promise<SessionHandleReadResult> {
      const slice = length === undefined ? rec.events.slice(offset) : rec.events.slice(offset, offset + length)
      return { eventState: 'shared-frozen', events: slice }
    },
    async append(events) {
      for (const e of events) {
        if (e.seq >= rec.events.length) rec.events.push(e)
      }
    },
    async flush() {},
    async close() {},
    async [Symbol.asyncDispose]() {},
  })

  const persistence = {
    async create(
      header: SessionHeader,
      options?: { inheritedEventCount?: ReturnType<typeof SessionLogOffset>; parentSource?: { events: readonly SessionEvent[] } },
    ) {
      const rec: StoredRecord = {
        header,
        inheritedEventCount: options?.inheritedEventCount ?? SessionLogOffset(0),
        events: [...(options?.parentSource?.events ?? [])],
      }
      sessions.set(header.id, rec)
      return makeHandle(rec, 'write')
    },
    async open(id: SessionId, access: 'read' | 'write') {
      const rec = sessions.get(id)
      if (rec === undefined) throw new Error(`stored session "${id}" not found`)
      return makeHandle(rec, access)
    },
    async stat(id: SessionId) {
      const rec = sessions.get(id)
      if (rec === undefined) throw new Error(`stored session "${id}" not found`)
      return { header: rec.header, revision: 'rev-1', eventCount: rec.events.length }
    },
    async list() {
      return [...sessions.values()].map(rec => ({
        header: rec.header,
        revision: 'rev-1',
        eventCount: rec.events.length,
      }))
    },
  }
  ctx.provide('sessionPersistence', persistence as never)
}

function provideTypertStub(ctx: Context): void {
  ctx.provide('typert', {
    register: () => () => {},
    registerMethod: () => () => {},
    registerService: () => () => {},
  } as never)
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await predicate())) {
    if (Date.now() > deadline) {
      throw new Error(`waitFor timed out after ${timeoutMs}ms`)
    }
    await new Promise(resolve => setTimeout(resolve, 15))
  }
}

async function completedTurnEvents(turnId: string, text: string): Promise<HarnessEvent[]> {
  const now = Date.now()
  return [
    {
      type: 'message/delta',
      protocolVersion: HARNESS_PROTOCOL_VERSION,
      time: now,
      turnId,
      messageId: `msg-${turnId}`,
      block: 'text',
      delta: text,
    },
    {
      type: 'turn/ended',
      protocolVersion: HARNESS_PROTOCOL_VERSION,
      time: now,
      turnId,
      reason: 'completed',
    },
  ]
}

describe('DSH Mesh orchestration', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()
      if (fn !== undefined) await fn()
    }
  })

  async function setupHarness(options: {
    claudeHandler?: (capture: FakeTurnCapture) => AsyncIterable<HarnessEvent>
    codexHandler?: (capture: FakeTurnCapture) => AsyncIterable<HarnessEvent>
    enablePersistence?: boolean
    permissionPresets?: boolean
    safeKeyStorage?: boolean
  } = {}) {
    const tempDir = await mkdtemp(join(tmpdir(), 'dsh-mesh-test-'))
    const runtimeDir = join(tempDir, 'run')
    const worktreePoolDir = join(tempDir, 'wt')
    const ctx = new Context()
    cleanups.push(async () => {
      await ctx.fiber.dispose()
      await rm(tempDir, { recursive: true, force: true })
    })

    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    if (options.enablePersistence) {
      installInMemoryPersistence(ctx)
    }
    if (options.safeKeyStorage) {
      const SAFE_KEY_RE = /^[a-zA-Z0-9_-]+$/u
      const tables = new Map<string, Map<string, Record<string, unknown>>>()
      ctx.provide('storageDomain', {
        open: async (descriptor: { name: string }) => ({
          table: (tableName: string) => {
            let map = tables.get(tableName)
            if (map === undefined) {
              map = new Map<string, Record<string, unknown>>()
              tables.set(tableName, map)
            }
            return {
              entries: () => map.entries(),
              get: (key: string) => map.get(key),
              has: (key: string) => map.has(key),
              put: async (key: string, value: Record<string, unknown>) => {
                if (!SAFE_KEY_RE.test(key)) {
                  throw new Error(`unit '${descriptor.name}': per-record key '${key}' is not path-safe`)
                }
                map.set(key, value)
              },
              delete: async (key: string) => {
                if (!SAFE_KEY_RE.test(key)) {
                  throw new Error(`unit '${descriptor.name}': per-record key '${key}' is not path-safe`)
                }
                map.delete(key)
              },
            }
          },
          close: async () => {},
        }),
      } as never)
    }
    provideTypertStub(ctx)

    const sessionPresets = new Map<SessionId, string>()
    const archivedSessionIds: SessionId[] = []
    ctx.provide('workspaceRegistry', {
      get archivedSessionIds() {
        return archivedSessionIds
      },
      list: () => [],
    } as never)
    if (options.permissionPresets) {
      ctx.provide('permissionPresets', {
        names: ['read-only', 'workspace-write', 'danger-full-access'],
        current: (session: { id: SessionId }) => sessionPresets.get(session.id) ?? 'workspace-write',
        setPreset: (req: { sessionId: SessionId; preset: string }) => {
          sessionPresets.set(req.sessionId, req.preset)
          const live = ctx.sessions.get(req.sessionId)
          live?.append('permission/preset', { preset: req.preset })
          return { currentValue: req.preset }
        },
      } as never)
    }

    const claude = createFakeDriver(
      'claude-code',
      'Claude Code',
      options.claudeHandler ?? (async function* (capture) {
        for (const e of await completedTurnEvents(capture.input.turnId, 'Claude turn done')) yield e
      }),
    )
    const codex = createFakeDriver(
      'codex',
      'Codex',
      options.codexHandler ?? (async function* (capture) {
        for (const e of await completedTurnEvents(capture.input.turnId, 'Codex turn done')) yield e
      }),
    )

    await ctx.plugin(HarnessRuntimeService, [claude.driver, codex.driver])
    await ctx.plugin(MeshService, { runtimeDir, worktreePoolDir })

    return { ctx, tempDir, runtimeDir, worktreePoolDir, claude, codex, sessionPresets, archivedSessionIds }
  }

  it('fails loud when mounted on vanilla DSH without multi-factory AgentRegistry', async () => {
    const ctx = new Context()
    cleanups.push(async () => { await ctx.fiber.dispose() })
    ctx.provide('agents', { register: () => () => {} } as never)
    ctx.provide('sessions', {} as never)
    ctx.provide('sessionProjections', { register: async () => ({ stateOf: () => ({ entries: [] }) }) } as never)
    ctx.provide('harnessRuntime', {} as never)
    provideTypertStub(ctx)

    await expect(ctx.plugin(MeshService)).rejects.toThrow(/registerFactory/)
  })

  it('injects per-session env, shim binary, capability card, and supports real CLI + DAG + ask/reply + done + read', async () => {
    const parentSessionId = brandString<SessionId>('session-coord-1')
    const envSnapshots = new Map<string, Readonly<Record<string, string>> | undefined>()

    const { ctx, tempDir, codex, claude } = await setupHarness({
      enablePersistence: true,
      claudeHandler: async function* (capture) {
        envSnapshots.set(capture.sessionId ?? 'unknown', capture.launch.env)
        for (const e of await completedTurnEvents(capture.input.turnId, 'Coordinator processed')) yield e
      },
      codexHandler: async function* (capture) {
        envSnapshots.set(capture.sessionId ?? 'unknown', capture.launch.env)
        const sid = capture.sessionId
        const env = {
          ...process.env,
          ...(capture.launch.env ?? {}),
        }
        // First turn asks coordinator; second turn receives reply and reports done.
        if (capture.input.text.includes('--- Task Specification ---')) {
          const askRes = await runCli(['ask', '--question', 'Use strict mode?', '--json'], env)
          expect(askRes.exitCode).toBe(0)
          const parsedAsk = JSON.parse(askRes.stdout) as MeshAskResult
          expect(parsedAsk.dispatch.status).toBe('asking')
          for (const e of await completedTurnEvents(capture.input.turnId, 'Asked coordinator')) yield e
        } else {
          expect(capture.input.text).toContain('Yes, enable strict mode')
          const reportPath = join(tempDir, 'worker-report.md')
          await writeFile(reportPath, 'Implemented with strict mode enabled.', 'utf8')
          const doneRes = await runCli([
            'done',
            '--outcome', 'succeeded',
            '--body-file', reportPath,
            '--files', 'src/index.ts,tests/a.spec.ts',
            '--json',
          ], env)
          expect(doneRes.exitCode).toBe(0)
          const parsedDone = JSON.parse(doneRes.stdout) as MeshDoneResult
          expect(parsedDone.newlyReadyTasks.map(t => t.id)).toHaveLength(1)
          for (const e of await completedTurnEvents(capture.input.turnId, `Completed as ${sid}`)) yield e
        }
      },
    })

    const coordHandle = await ctx.agents.create({
      sessionId: parentSessionId,
      factory: 'claude-code',
      meta: { cwd: tempDir },
    })
    cleanups.push(async () => { await coordHandle.dispose() })

    coordHandle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'Plan refactor' }],
      source: { kind: 'user' },
    }))
    await coordHandle.agent.whenIdle()

    // Coordinator inherited Mesh env and capability card; generated shim exists and works.
    const coordEnv = envSnapshots.get(parentSessionId)
    expect(coordEnv?.['DSH_SESSION_ID']).toBe(parentSessionId)
    expect(coordEnv?.['DSH_MESH_SOCKET']).toBe(ctx.harnessMesh.ipcSocketPath)
    expect(coordEnv?.['DSH_MESH_TOKEN']).toBeTruthy()
    expect(claude.created[0]?.instructionsAppend).toContain('dshm guide')
    expect(existsSync(join(ctx.harnessMesh.cliBinDir, process.platform === 'win32' ? 'dshm.cmd' : 'dshm'))).toBe(true)

    // Invoke the actual generated `dshm` wrapper shim via child_process.execFile!
    const shimPath = join(ctx.harnessMesh.cliBinDir, process.platform === 'win32' ? 'dshm.cmd' : 'dshm')
    const enginesShim = await execFileAsync(shimPath, ['engines', '--json'], {
      env: { ...process.env, ...coordEnv },
    })
    expect(enginesShim.stdout).toContain('codex')
    expect(enginesShim.stdout).toContain('claude-code')

    // Create task_1 (ready) and task_2 (pending on task_1) via CLI --spec-file.
    const spec1File = join(tempDir, 'spec1.md')
    await writeFile(spec1File, 'Implement strict mode module.', 'utf8')
    const t1Res = await runCli([
      'task', 'create', '--title', 'Task 1', '--spec-file', spec1File, '--json',
    ], { ...process.env, ...coordEnv })
    expect(t1Res.exitCode).toBe(0)
    const task1 = JSON.parse(t1Res.stdout) as MeshTask
    expect(task1.status).toBe('ready')

    const t2Res = await runCli([
      'task', 'create', '--title', 'Task 2', '--deps', JSON.stringify([task1.id]), '--spec', 'Verify strict mode.', '--json',
    ], { ...process.env, ...coordEnv })
    expect(t2Res.exitCode).toBe(0)
    const task2 = JSON.parse(t2Res.stdout) as MeshTask
    expect(task2.status).toBe('pending')

    // Dispatch task_1 to Codex; Codex will run `dshm ask` and end turn -> wakes coordinator!
    const dispRes = await runCli([
      'dispatch', '--task', task1.id, '--harness', 'codex', '--json',
    ], { ...process.env, ...coordEnv })
    expect(dispRes.exitCode).toBe(0)
    const receipt = JSON.parse(dispRes.stdout) as MeshDispatchReceipt
    expect(receipt.harness).toBe('codex')

    // Wait until Codex asks and coordinator is woken with the question envelope.
    await waitFor(() => claude.turns.length >= 2)
    await coordHandle.agent.whenIdle()
    expect(claude.turns[1]?.input.text).toContain('Use strict mode?')

    // Find question message id via `dshm inbox --json`.
    const inboxRes = await runCli(['inbox', '--json'], { ...process.env, ...coordEnv })
    const messages = JSON.parse(inboxRes.stdout) as Array<{ id: string; type: string }>
    const questionMsg = messages.find(m => m.type === 'question')
    expect(questionMsg).toBeDefined()

    // Release codex driver while asking to verify transparent cold resume on `dshm reply`!
    const workerAgent = ctx.agents.get(receipt.workerSessionId)!
    await workerAgent.whenIdle()
    await ctx.harnessRuntime.closeDriverSession(receipt.workerSessionId)
    expect(codex.closedCount()).toBe(1)

    // Coordinator replies -> cold-resumes worker -> worker reports done -> unlocks task_2 & wakes coordinator!
    const replyRes = await runCli([
      'reply', '--id', questionMsg!.id, '--body', 'Yes, enable strict mode', '--json',
    ], { ...process.env, ...coordEnv })
    expect(replyRes.exitCode).toBe(0)

    await waitFor(() => claude.turns.length >= 3)
    await coordHandle.agent.whenIdle()
    await workerAgent.whenIdle()

    expect(codex.resumed).toHaveLength(1)
    expect(claude.turns[2]?.input.text).toContain('Implemented with strict mode enabled.')
    expect(claude.turns[2]?.input.text).toContain(task2.id)

    // Task 2 is now ready via `dshm task list --ready`.
    const readyRes = await runCli(['task', 'list', '--ready', '--json'], { ...process.env, ...coordEnv })
    const readyTasks = JSON.parse(readyRes.stdout) as MeshTask[]
    expect(readyTasks.map(t => t.id)).toContain(task2.id)

    // Bounded V4 transcript reader works incrementally with cursor!
    const page1Res = await runCli([
      'read', '--dispatch', receipt.dispatchId, '--limit', '2', '--json',
    ], { ...process.env, ...coordEnv })
    const page1 = JSON.parse(page1Res.stdout) as MeshTranscriptPage
    expect(page1.entries.length).toBe(2)
    expect(page1.hasMore).toBe(true)

    const page2Res = await runCli([
      'read', '--dispatch', receipt.dispatchId, '--cursor', String(page1.nextCursor), '--json',
    ], { ...process.env, ...coordEnv })
    const page2 = JSON.parse(page2Res.stdout) as MeshTranscriptPage
    expect(page2.entries.length).toBeGreaterThan(0)
    expect(page2.entries[0]!.seq).toBeGreaterThanOrEqual(page1.nextCursor)
  })

  it('supports wakeupPolicy interrupt and dshm send --interrupt without false watchdog escalation', async () => {
    let releaseParentTurn!: () => void
    let parentTurn1Blocked = false

    const { ctx, tempDir, claude, codex } = await setupHarness({
      claudeHandler: async function* (capture) {
        if (capture.input.text === 'Busy parent work') {
          parentTurn1Blocked = true
          await new Promise<void>((resolve) => {
            releaseParentTurn = resolve
            capture.input.signal?.addEventListener('abort', () => { resolve() }, { once: true })
          })
          yield {
            type: 'turn/ended',
            protocolVersion: HARNESS_PROTOCOL_VERSION,
            time: Date.now(),
            turnId: capture.input.turnId,
            reason: capture.input.signal?.aborted ? 'interrupted' : 'completed',
          }
          return
        }
        for (const e of await completedTurnEvents(capture.input.turnId, 'Ack urgent stop-loss')) yield e
      },
      codexHandler: async function* (capture) {
        const res = await runCli([
          'done', '--outcome', 'succeeded', '--body', 'Critical bug found!', '--json',
        ], { ...process.env, ...(capture.launch.env ?? {}) })
        expect(res.exitCode).toBe(0)
        for (const e of await completedTurnEvents(capture.input.turnId, 'Reported bug')) yield e
      },
    })

    const coordId = brandString<SessionId>('session-int-coord')
    const coordHandle = await ctx.agents.create({
      sessionId: coordId,
      factory: 'claude-code',
      meta: { cwd: tempDir },
    })
    cleanups.push(async () => { await coordHandle.dispose() })

    coordHandle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'Busy parent work' }],
      source: { kind: 'user' },
    }))
    await waitFor(() => parentTurn1Blocked)

    const disp = await ctx.harnessMesh.executeCommand(coordId, {
      action: 'dispatch',
      harness: 'codex',
      title: 'Urgent sentinel',
      spec: 'Check critical invariant',
      wakeup: 'interrupt',
      requestId: 'req-int-1',
    }) as MeshDispatchReceipt

    await waitFor(() => claude.turns.length >= 2)
    releaseParentTurn()
    await coordHandle.agent.whenIdle()

    expect(claude.interruptedCount()).toBeGreaterThanOrEqual(1)
    expect(claude.turns[1]?.input.text).toContain('Critical bug found!')

    // Confirm no false escalation occurred during interrupt transition.
    const details = await ctx.harnessMesh.executeCommand(coordId, {
      action: 'show',
      dispatchId: disp.dispatchId,
    }) as { dispatch: { status: string } }
    expect(details.dispatch.status).toBe('settled')
    expect(codex.turns).toHaveLength(1)
  })

  it('escalates on silent exit and driver error, enforces 3-strike circuit breaker, and fences stopped workers', async () => {
    let failMode: 'silent' | 'error' = 'silent'
    const { ctx, tempDir } = await setupHarness({
      codexHandler: async function* (capture) {
        if (failMode === 'error') {
          yield {
            type: 'turn/ended',
            protocolVersion: HARNESS_PROTOCOL_VERSION,
            time: Date.now(),
            turnId: capture.input.turnId,
            reason: 'error',
            error: 'codex crashed',
          }
          return
        }
        // Ends turn silently without calling `dshm done` or `dshm ask`!
        for (const e of await completedTurnEvents(capture.input.turnId, 'I finished maybe')) yield e
      },
    })

    const coordId = brandString<SessionId>('session-wd-coord')
    const coordHandle = await ctx.agents.create({
      sessionId: coordId,
      factory: 'claude-code',
      meta: { cwd: tempDir },
    })
    cleanups.push(async () => { await coordHandle.dispose() })

    const task = await ctx.harnessMesh.executeCommand(coordId, {
      action: 'task-create',
      title: 'Flaky task',
      spec: 'Try to finish properly',
      requestId: 'req-wd-task',
    }) as MeshTask

    // Attempt 1: silent exit -> Watchdog escalates & rolls task back to 'ready'.
    const d1 = await ctx.harnessMesh.executeCommand(coordId, {
      action: 'dispatch',
      taskId: task.id,
      harness: 'codex',
      requestId: 'req-wd-d1',
    }) as MeshDispatchReceipt
    await waitFor(async () => {
      const show = await ctx.harnessMesh.executeCommand(coordId, {
        action: 'show',
        dispatchId: d1.dispatchId,
      }) as { dispatch: { status: string } }
      return show.dispatch.status === 'escalated'
    })

    // Attempt 2: driver error -> fenced & escalated, task still ready.
    failMode = 'error'
    const d2 = await ctx.harnessMesh.executeCommand(coordId, {
      action: 'dispatch',
      taskId: task.id,
      retryOf: d1.dispatchId,
      harness: 'codex',
      requestId: 'req-wd-d2',
    }) as MeshDispatchReceipt
    await waitFor(async () => {
      const show = await ctx.harnessMesh.executeCommand(coordId, {
        action: 'show',
        dispatchId: d2.dispatchId,
      }) as { dispatch: { status: string; fenced: boolean } }
      return show.dispatch.status === 'escalated' && show.dispatch.fenced
    })

    // Late `dshm done` on fenced dispatch must be rejected!
    await expect(ctx.harnessMesh.executeCommand(d2.workerSessionId, {
      action: 'done',
      dispatchId: d2.dispatchId,
      outcome: 'succeeded',
      body: 'Late arrival',
      requestId: 'req-late-done',
    })).rejects.toThrow(/fenced/)

    // Attempt 3: trips 3-strike circuit breaker -> task marked 'failed'!
    const d3 = await ctx.harnessMesh.executeCommand(coordId, {
      action: 'dispatch',
      taskId: task.id,
      retryOf: d2.dispatchId,
      harness: 'codex',
      requestId: 'req-wd-d3',
    }) as MeshDispatchReceipt
    await waitFor(async () => {
      const show = await ctx.harnessMesh.executeCommand(coordId, {
        action: 'show',
        dispatchId: d3.dispatchId,
      }) as { task?: MeshTask }
      return show.task?.status === 'failed'
    })
  })

  it('enforces permission ceiling, bubbles approval state, and replays --request-id', async () => {
    let releaseWorkerTurn!: () => void
    const { ctx, tempDir, sessionPresets } = await setupHarness({
      permissionPresets: true,
      codexHandler: async function* (capture) {
        await new Promise<void>((resolve) => {
          releaseWorkerTurn = resolve
          capture.input.signal?.addEventListener('abort', () => { resolve() }, { once: true })
        })
        for (const e of await completedTurnEvents(capture.input.turnId, 'Finished after approval')) yield e
      },
    })

    const coordId = brandString<SessionId>('session-perm-coord')
    const coordHandle = await ctx.agents.create({
      sessionId: coordId,
      factory: 'claude-code',
      meta: { cwd: tempDir },
    })
    cleanups.push(async () => {
      releaseWorkerTurn?.()
      await coordHandle.dispose()
    })
    sessionPresets.set(coordId, 'workspace-write')

    // Privilege escalation forbidden: workspace-write cannot grant danger-full-access.
    await expect(ctx.harnessMesh.executeCommand(coordId, {
      action: 'dispatch',
      harness: 'codex',
      spec: 'Escalation attempt',
      permission: 'danger-full-access',
      requestId: 'req-esc-1',
    })).rejects.toThrow(/cannot grant.*above coordinator permission/)

    // Downgrade to read-only succeeds; --request-id replays exact receipt without double-spawning.
    const r1 = await ctx.harnessMesh.executeCommand(coordId, {
      action: 'dispatch',
      harness: 'codex',
      spec: 'Read-only review',
      permission: 'read-only',
      requestId: 'req-idemp-1',
    }) as MeshDispatchReceipt
    const r2 = await ctx.harnessMesh.executeCommand(coordId, {
      action: 'dispatch',
      harness: 'codex',
      spec: 'Read-only review',
      permission: 'read-only',
      requestId: 'req-idemp-1',
    }) as MeshDispatchReceipt
    expect(r2).toEqual(r1)
    expect(sessionPresets.get(r1.workerSessionId)).toBe('read-only')

    // Wait until the worker session enters running state before emitting approval events.
    await waitFor(() => ctx.agents.get(r1.workerSessionId)?.status === 'running')

    // Stream observeOverview tracks approval bubbling.
    const ac = new AbortController()
    const stream = ctx.harnessMesh.observeOverview(coordId, ac.signal)[Symbol.asyncIterator]()
    const initialOverview = (await stream.next()).value as MeshSessionOverview
    expect(initialOverview.workers).toHaveLength(1)

    const approvalId = ApprovalRequestId('appr-1')
    const workerSession = ctx.sessions.get(r1.workerSessionId)!
    workerSession.append('approval/asked', {
      id: approvalId,
      callId: 'call-1' as never,
      toolName: 'Bash',
      reason: 'Run git status',
    })
    await waitFor(async () => {
      const ov = await ctx.harnessMesh.getOverview(coordId)
      return ov.workers[0]?.status === 'waiting_approval' && ov.workers[0]?.pendingApproval?.toolName === 'Bash'
    })

    workerSession.append('approval/decided', { id: approvalId, outcome: 'allowed-once' })
    await waitFor(async () => {
      const ov = await ctx.harnessMesh.getOverview(coordId)
      return ov.workers[0]?.status === 'running' && ov.workers[0]?.pendingApproval === undefined
    })

    const settled = await ctx.harnessMesh.executeCommand(r1.workerSessionId, {
      action: 'done',
      dispatchId: r1.dispatchId,
      outcome: 'succeeded',
      body: 'Done cleanly',
      requestId: 'req-perm-done',
    }) as MeshDoneResult
    expect(settled.dispatch.status).toBe('settled')

    releaseWorkerTurn()
    await ctx.agents.get(r1.workerSessionId)?.whenIdle()

    ac.abort()
    await stream.return?.()
  })

  it('releases dormant external worker driver process on idleReleaseSeconds unless detached', async () => {
    const { ctx, tempDir, codex } = await setupHarness({
      codexHandler: async function* (capture) {
        const res = await runCli([
          'done', '--outcome', 'succeeded', '--body', 'Quick job complete', '--json',
        ], { ...process.env, ...(capture.launch.env ?? {}) })
        expect(res.exitCode).toBe(0)
        for (const e of await completedTurnEvents(capture.input.turnId, 'Quick job complete')) yield e
      },
    })

    await ctx.harnessMesh.saveConfig({ idleReleaseSeconds: 1 })

    const coordId = brandString<SessionId>('session-idle-coord')
    const coordHandle = await ctx.agents.create({
      sessionId: coordId,
      factory: 'claude-code',
      meta: { cwd: tempDir },
    })
    cleanups.push(async () => { await coordHandle.dispose() })

    const receipt = await ctx.harnessMesh.executeCommand(coordId, {
      action: 'dispatch',
      harness: 'codex',
      title: 'Quick job',
      spec: 'Finish fast',
      requestId: 'req-idle-1',
    }) as MeshDispatchReceipt

    await waitFor(() => codex.closedCount() >= 1, 5_000)
    expect(ctx.agents.get(receipt.workerSessionId)).toBeDefined()

    // Detached worker stays open past idleReleaseSeconds.
    const detached = await ctx.harnessMesh.executeCommand(coordId, {
      action: 'dispatch',
      harness: 'codex',
      title: 'Detached job',
      spec: 'Stay alive after detach',
      requestId: 'req-idle-2',
    }) as MeshDispatchReceipt
    await ctx.harnessMesh.detachDispatch(detached.dispatchId)
    await ctx.agents.get(detached.workerSessionId)?.whenIdle()
    await new Promise(resolve => setTimeout(resolve, 1_200))
    expect(codex.closedCount()).toBe(1)
  })

  it('provisions isolated Git worktrees for parallel --worktree new-child dispatches', async () => {
    const { ctx, tempDir } = await setupHarness()
    const repoDir = join(tempDir, 'repo')
    await execFileAsync('git', ['init', repoDir])
    await execFileAsync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com'])
    await execFileAsync('git', ['-C', repoDir, 'config', 'user.name', 'Test User'])
    await writeFile(join(repoDir, 'README.md'), 'hello\n', 'utf8')
    await execFileAsync('git', ['-C', repoDir, 'add', 'README.md'])
    await execFileAsync('git', ['-C', repoDir, 'commit', '-m', 'init'])

    const coordId = brandString<SessionId>('session-wt-coord')
    const coordHandle = await ctx.agents.create({
      sessionId: coordId,
      factory: 'claude-code',
      meta: { cwd: repoDir },
    })
    cleanups.push(async () => { await coordHandle.dispose() })

    const receipt = await ctx.harnessMesh.executeCommand(coordId, {
      action: 'dispatch',
      harness: 'codex',
      title: 'Parallel feature',
      spec: 'Work in isolated branch',
      worktree: 'new-child',
      worktreeName: 'feat-auth',
      requestId: 'req-wt-1',
    }) as MeshDispatchReceipt

    expect(receipt.worktree).toBeDefined()
    expect(receipt.worktree?.branch).toBe('dshm/feat-auth')
    expect(receipt.cwd).toBe(receipt.worktree?.path)
    expect(existsSync(join(receipt.cwd, 'README.md'))).toBe(true)

    const workerAgent: Agent | undefined = ctx.agents.get(receipt.workerSessionId)
    expect(workerAgent?.session.header.cwd).toBe(receipt.cwd)
  })

  it('persists hashed path-safe receipt keys across arbitrary requestIds and replays idempotently', async () => {
    let workerSeenTurns = 0
    const { ctx, tempDir } = await setupHarness({
      safeKeyStorage: true,
      codexHandler: async function* (capture) {
        workerSeenTurns += 1
        for (const e of await completedTurnEvents(capture.input.turnId, `Worker turn ${String(workerSeenTurns)}`)) yield e
      },
    })

    const coordId = brandString<SessionId>('session-safekey-coord-1')
    const coordHandle = await ctx.agents.create({
      sessionId: coordId,
      factory: 'claude-code',
      meta: { cwd: tempDir },
    })
    cleanups.push(async () => { await coordHandle.dispose() })

    const r1 = await ctx.harnessMesh.executeCommand(coordId, {
      action: 'dispatch',
      harness: 'codex',
      spec: '# Heading title stripped cleanly\n\nReview README cleanly',
      requestId: 'req:with/slashes and spaces',
    }) as MeshDispatchReceipt

    const r1Replay = await ctx.harnessMesh.executeCommand(coordId, {
      action: 'dispatch',
      harness: 'codex',
      spec: '# Heading title stripped cleanly\n\nReview README cleanly',
      requestId: 'req:with/slashes and spaces',
    }) as MeshDispatchReceipt
    expect(r1Replay).toEqual(r1)

    const asked = await ctx.harnessMesh.executeCommand(r1.workerSessionId, {
      action: 'ask',
      dispatchId: r1.dispatchId,
      question: 'Should we proceed?',
      requestId: 'ask:unsafe/id',
    }) as MeshAskResult
    await ctx.harnessMesh.executeCommand(coordId, {
      action: 'reply',
      messageId: asked.message.id,
      body: 'Proceed.',
      requestId: 'reply:unsafe/id',
    })
    const doneRes = await ctx.harnessMesh.executeCommand(r1.workerSessionId, {
      action: 'done',
      dispatchId: r1.dispatchId,
      outcome: 'succeeded',
      body: 'Completed safely.',
      requestId: 'done:unsafe/id',
    }) as MeshDoneResult
    expect(doneRes.dispatch.status).toBe('settled')
    expect(doneRes.dispatch.title).toBe('Heading title stripped cleanly')

    await ctx.harnessMesh.executeCommand(coordId, {
      action: 'stop',
      dispatchId: r1.dispatchId,
      reason: 'Cleanup check',
      requestId: 'stop:unsafe/id',
    })
  })

  it('injects dshm stdio MCP server and serves initialize, tools/list, and tools/call over stdio process', async () => {
    const mcpCalls: Array<{ tool: string; resultText: string; isError?: boolean }> = []

    const { ctx, tempDir, claude } = await setupHarness({
      codexHandler: async function* (capture) {
        const launchEnv: NodeJS.ProcessEnv = {
          ...process.env,
          ...(capture.launch.mcpServers?.['dshm']?.env ?? {}),
        }
        const doneResp = await handleMcpMessage({
          jsonrpc: '2.0',
          id: 99,
          method: 'tools/call',
          params: {
            name: 'mesh_done',
            arguments: {
              outcome: 'succeeded',
              body: 'Reviewed via dshm MCP outside sandbox!',
            },
          },
        }, launchEnv)
        const resultObj = doneResp?.['result'] as { content: Array<{ text: string }>; isError?: boolean }
        mcpCalls.push({
          tool: 'mesh_done',
          resultText: resultObj.content[0]?.text ?? '',
          ...(resultObj.isError === true ? { isError: true } : {}),
        })
        for (const e of await completedTurnEvents(capture.input.turnId, 'MCP worker done')) yield e
      },
    })

    const coordId = brandString<SessionId>('session-mcp-coord')
    const coordHandle = await ctx.agents.create({
      sessionId: coordId,
      factory: 'claude-code',
      meta: { cwd: tempDir },
    })
    cleanups.push(async () => { await coordHandle.dispose() })

    coordHandle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'Ready to test MCP' }],
      source: { kind: 'user' },
    }))
    await coordHandle.agent.whenIdle()

    const injectedMcp = claude.created[0]?.mcpServers?.['dshm']
    expect(injectedMcp).toBeDefined()
    expect(injectedMcp?.autoApprove).toBe(true)
    expect(injectedMcp?.env?.['DSH_SESSION_ID']).toBe(coordId)

    // Spawn the exact command+args+env injected into the external harness and verify real stdio JSON-RPC.
    const child = spawn(injectedMcp!.command, [...(injectedMcp!.args ?? [])], {
      env: { ...process.env, ...(injectedMcp!.env ?? {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const rl = createInterface({ input: child.stdout })
    const rpcResponses: Array<Record<string, unknown>> = []
    rl.on('line', (line) => {
      if (line.trim() !== '') rpcResponses.push(JSON.parse(line) as Record<string, unknown>)
    })

    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`)
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`)
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`)
    child.stdin.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'mesh_engines', arguments: {} },
    })}\n`)
    child.stdin.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'mesh_dispatch',
        arguments: {
          harness: 'codex',
          title: '# MCP Review Task',
          spec: 'Inspect via MCP',
          permission: 'read-only',
        },
      },
    })}\n`)

    await waitFor(() => rpcResponses.length >= 4, 8_000)
    child.stdin.end()
    await new Promise<void>((resolve) => {
      child.once('exit', () => { resolve() })
    })

    expect(rpcResponses.some(r => r['id'] === 1)).toBe(true)
    const toolsResp = rpcResponses.find(r => r['id'] === 2)?.['result'] as { tools: Array<{ name: string }> }
    expect(toolsResp.tools.map(t => t.name)).toContain('mesh_dispatch')
    expect(toolsResp.tools.map(t => t.name)).toContain('mesh_done')

    const dispatchCall = rpcResponses.find(r => r['id'] === 4)?.['result'] as {
      content: Array<{ text: string }>
      isError?: boolean
    }
    expect(dispatchCall.isError).toBeUndefined()
    const receipt = JSON.parse(dispatchCall.content[0]?.text ?? '{}') as MeshDispatchReceipt
    expect(receipt.dispatchId).toMatch(/^disp_/u)

    await waitFor(async () => {
      const ov = await ctx.harnessMesh.getOverview(coordId)
      return ov.workers[0]?.status === 'settled'
    })
    expect(mcpCalls).toHaveLength(1)
    expect(mcpCalls[0]?.isError).toBeUndefined()
  })

  it('tracks sidebar topology across dispatches, live sidebarLayout switches, and detachDispatch', async () => {
    const { ctx, tempDir } = await setupHarness({
      codexHandler: async function* (capture) {
        for (const e of await completedTurnEvents(capture.input.turnId, 'Worker turn completed')) yield e
      },
    })

    const ac = new AbortController()
    const stream = ctx.harnessMesh.observeSidebarTopology(ac.signal)[Symbol.asyncIterator]()
    const readNextMatching = async (
      predicate: (snapshot: MeshSidebarTopology) => boolean,
    ): Promise<MeshSidebarTopology> => {
      const deadline = Date.now() + 4_000
      while (Date.now() < deadline) {
        const next = await Promise.race([
          stream.next(),
          new Promise<never>((_, reject) => {
            setTimeout(() => { reject(new Error('Timed out waiting for sidebar topology update')) }, 4_000)
          }),
        ])
        if (next.done) break
        if (predicate(next.value)) return next.value
      }
      throw new Error('Did not receive matching sidebar topology snapshot')
    }

    const initial = await readNextMatching(() => true)
    expect(initial).toEqual({
      enabled: false,
      sidebarLayout: 'flat',
      edges: [],
    })
    expect(await ctx.harnessMesh.getSidebarTopology()).toEqual(initial)

    const coordId = brandString<SessionId>('session-topo-coord')
    const coordHandle = await ctx.agents.create({
      sessionId: coordId,
      factory: 'claude-code',
      meta: { cwd: tempDir },
    })
    cleanups.push(async () => { await coordHandle.dispose() })

    const receipt = await ctx.harnessMesh.executeCommand(coordId, {
      action: 'dispatch',
      harness: 'codex',
      title: 'Topology child task',
      spec: 'Inspect repository state',
      permission: 'read-only',
      worktree: 'current',
    }) as MeshDispatchReceipt

    const afterDispatch = await readNextMatching(s =>
      s.edges.some(edge => edge.childSessionId === receipt.workerSessionId && edge.parentSessionId === coordId),
    )
    expect(afterDispatch.enabled).toBe(false)
    expect(afterDispatch.sidebarLayout).toBe('flat')

    await ctx.harnessMesh.saveConfig({ sidebarLayout: 'nested' })
    const afterEnableNested = await readNextMatching(s => s.enabled && s.sidebarLayout === 'nested')
    expect(afterEnableNested.edges).toEqual([
      { childSessionId: receipt.workerSessionId, parentSessionId: coordId },
    ])

    await ctx.harnessMesh.detachDispatch(receipt.dispatchId)
    const afterDetach = await readNextMatching(s => s.edges.length === 0)
    expect(afterDetach).toEqual({
      enabled: true,
      sidebarLayout: 'nested',
      edges: [],
    })

    await ctx.harnessMesh.saveConfig({ sidebarLayout: 'flat' })
    const afterDisableNested = await readNextMatching(s => !s.enabled && s.sidebarLayout === 'flat')
    expect(afterDisableNested.edges).toEqual([])
    expect(await ctx.harnessMesh.getSidebarTopology()).toEqual(afterDisableNested)

    ac.abort()
  })

  it('keeps archived coordinator cold and queued on worker done without cascading archive to worker', async () => {
    let releaseWorker!: () => void
    const workerGate = new Promise<void>((resolve) => { releaseWorker = resolve })
    const { ctx, tempDir, archivedSessionIds } = await setupHarness({
      enablePersistence: true,
      codexHandler: async function* (capture) {
        await workerGate
        for (const e of await completedTurnEvents(capture.input.turnId, 'Worker finished later')) yield e
      },
    })
    cleanups.push(async () => { releaseWorker() })

    const coordId = brandString<SessionId>('session-archive-coord')
    const coordHandle = await ctx.agents.create({
      sessionId: coordId,
      factory: 'claude-code',
      meta: { cwd: tempDir },
    })

    const receipt = await ctx.harnessMesh.executeCommand(coordId, {
      action: 'dispatch',
      harness: 'codex',
      title: 'Worker outliving archived parent',
      spec: 'Finish task after coordinator is archived',
      permission: 'workspace-write',
      worktree: 'current',
    }) as MeshDispatchReceipt

    // Archive the coordinator alone and dispose its live agent handle so any wake would cold-resume.
    archivedSessionIds.push(coordId)
    await ctx.parallel('workspace/session-archived', { sessionId: coordId })
    await coordHandle.dispose()
    expect(ctx.agents.get(coordId)).toBeUndefined()
    expect(archivedSessionIds).toEqual([coordId])

    const doneRes = await ctx.harnessMesh.executeCommand(receipt.workerSessionId, {
      action: 'done',
      dispatchId: receipt.dispatchId,
      outcome: 'succeeded',
      body: 'Completed while parent stayed archived',
    }) as MeshDoneResult

    expect(doneRes.dispatch.status).toBe('settled')
    expect(doneRes.message.status).toBe('queued')
    expect(ctx.agents.get(coordId)).toBeUndefined()

    const inbox = await ctx.harnessMesh.executeCommand(coordId, { action: 'inbox' }) as
      readonly { readonly id: string; readonly status: string }[]
    expect(inbox.some(m => m.id === doneRes.message.id && m.status === 'queued')).toBe(true)

    releaseWorker()
  })

  it('stops and fences active worker dispatch with session_archived when worker is archived', async () => {
    const { ctx, tempDir, archivedSessionIds } = await setupHarness({
      enablePersistence: true,
      codexHandler: async function* (capture) {
        const signal = capture.input.signal
        await new Promise<void>((resolve) => {
          if (signal === undefined || signal.aborted) {
            resolve()
            return
          }
          signal.addEventListener('abort', () => { resolve() }, { once: true })
        })
        yield {
          type: 'turn/ended',
          protocolVersion: HARNESS_PROTOCOL_VERSION,
          time: Date.now(),
          turnId: capture.input.turnId,
          reason: 'interrupted',
        }
      },
    })

    const coordId = brandString<SessionId>('session-archive-worker-parent')
    const coordHandle = await ctx.agents.create({
      sessionId: coordId,
      factory: 'claude-code',
      meta: { cwd: tempDir },
    })
    cleanups.push(async () => { await coordHandle.dispose() })

    const receipt = await ctx.harnessMesh.executeCommand(coordId, {
      action: 'dispatch',
      harness: 'codex',
      title: 'Worker archived mid-run',
      spec: 'Wait until archived',
      permission: 'workspace-write',
      worktree: 'current',
    }) as MeshDispatchReceipt

    archivedSessionIds.push(receipt.workerSessionId)
    await ctx.parallel('workspace/session-archived', { sessionId: receipt.workerSessionId })

    await waitFor(async () => {
      const overview = await ctx.harnessMesh.getOverview(coordId)
      const worker = overview.workers.find(w => w.id === receipt.dispatchId)
      return worker?.status === 'stopped' && worker.fenced && worker.stopReason === 'session_archived'
    })

    expect(archivedSessionIds).toEqual([receipt.workerSessionId])
  })

  it('loads legacy persisted dispatches containing keepOpen without error', async () => {
    const legacyRecord: Record<string, unknown> = {
      id: 'disp_legacy_keepopen',
      runId: 'run_legacy',
      taskId: 'task_legacy',
      coordinatorSessionId: 'session-legacy-coord',
      workerSessionId: 'session-legacy-worker',
      harness: 'codex',
      title: 'Legacy dispatch',
      cwd: '/tmp/legacy',
      wakeupPolicy: 'queue',
      depth: 1,
      status: 'settled',
      outcome: 'succeeded',
      fenced: false,
      keepOpen: true,
      detached: false,
      createdAt: 100,
      updatedAt: 200,
      settledAt: 200,
    }
    const ctx = new Context()
    cleanups.push(async () => { await ctx.fiber.dispose() })
    ctx.provide('storageDomain', {
      open: async (spec: { tables: Readonly<Record<string, { valueSchema: { parse: (v: unknown) => Record<string, unknown> } }>> }) => ({
        table: (tableName: string) => {
          const map = new Map<string, Record<string, unknown>>()
          if (tableName === 'dispatches') {
            const parsed = spec.tables['dispatches']?.valueSchema.parse(legacyRecord)
            if (parsed !== undefined) map.set('disp_legacy_keepopen', parsed)
          }
          return {
            entries: () => map.entries(),
            get: (key: string) => map.get(key),
            has: (key: string) => map.has(key),
            put: async (key: string, value: Record<string, unknown>) => { map.set(key, value) },
            delete: async (key: string) => { map.delete(key) },
          }
        },
        close: async () => {},
      }),
    } as never)

    const store = new MeshStore()
    await store.open(ctx)
    const loaded = store.getDispatch('disp_legacy_keepopen')
    expect(loaded?.id).toBe('disp_legacy_keepopen')
    expect(loaded?.status).toBe('settled')
    expect('keepOpen' in (loaded ?? {})).toBe(false)
    await store.close()
  })
})
