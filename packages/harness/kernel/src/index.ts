/**
 * Durable generic harness session kernel.
 *
 * This is the only shared runtime between the frontend and every harness
 * driver. It owns session identity, the durable event log, driver state, turn
 * serialization, and subscriptions. It never assembles prompts, injects
 * context, resolves tools, picks models, or decides permissions; those belong
 * to the driver.
 */

import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  HarnessApprovalDecision,
  HarnessDriver,
  HarnessEvent,
  HarnessId,
  HarnessModelCatalog,
  HarnessModelSelection,
  HarnessSession,
  HarnessSessionState,
  HarnessTurnId,
  HarnessTurnInput,
  HarnessUiManifest,
} from '@deepseek-ai/dsh-harness-interface'
import { HARNESS_PROTOCOL_VERSION } from '@deepseek-ai/dsh-harness-interface'

/** One kernel-owned session record. */
export interface KernelSessionRecord {
  readonly sessionId: string
  readonly driverId: HarnessId
  readonly cwd: string
  readonly createdAt: number
  readonly state: HarnessSessionState
  /** Driver-generated title, when the driver reported one. */
  readonly title?: string
  readonly closed: boolean
}

/** One persisted event-log row. */
export interface KernelEventRow {
  readonly sessionId: string
  readonly event: HarnessEvent
}

/** Options for opening a kernel over a state directory. */
export interface HarnessKernelOptions {
  /** Directory holding `<sessionId>/state.json` and `<sessionId>/events.jsonl`. */
  readonly stateDir: string
}

function pathOf(base: string, sessionId: string): { dir: string; state: string; events: string } {
  const dir = join(base, sessionId)
  return { dir, state: join(dir, 'state.json'), events: join(dir, 'events.jsonl') }
}

function turnId(): HarnessTurnId {
  return `turn-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

/** Generic durable harness session kernel. */
export class HarnessKernel {
  private readonly drivers = new Map<HarnessId, HarnessDriver>()
  private readonly records = new Map<string, KernelSessionRecord>()
  private readonly live = new Map<string, HarnessSession>()
  private readonly listeners = new Map<string, Set<(event: HarnessEvent) => void>>()
  private readonly running = new Set<string>()

  constructor(private readonly options: HarnessKernelOptions) {}

  /** Register one driver. Throws on a duplicate id. */
  register(driver: HarnessDriver): void {
    if (this.drivers.has(driver.id)) throw new Error(`harness driver "${driver.id}" is already registered`)
    this.drivers.set(driver.id, driver)
  }

  /** Registered driver ids in order. */
  driverIds(): HarnessId[] {
    return [...this.drivers.keys()]
  }

  /** Manifest the frontend renders for one driver. */
  async manifest(driverId: HarnessId): Promise<HarnessUiManifest> {
    const driver = this.requireDriver(driverId)
    const modelCatalog = await driver.models().catch(() => ({ models: [] }))
    return {
      driverId: driver.id,
      displayName: driver.displayName,
      capabilities: driver.capabilities,
      modelCatalog,
      ...(driver.permissionModes === undefined ? {} : { permissionModes: driver.permissionModes() }),
    }
  }

  /** Driver-owned model catalog. */
  async models(driverId: HarnessId): Promise<HarnessModelCatalog> {
    return this.requireDriver(driverId).models()
  }

  /** Create a fresh session and its durable record. */
  async create(input: {
    readonly driverId: HarnessId
    readonly cwd: string
    readonly model?: HarnessModelSelection
    readonly permissionMode?: string
    readonly stateDir?: string
  }): Promise<KernelSessionRecord> {
    const driver = this.requireDriver(input.driverId)
    const session = await driver.create({
      cwd: input.cwd,
      ...(input.model === undefined ? {} : { model: input.model }),
      ...(input.permissionMode === undefined ? {} : { permissionMode: input.permissionMode }),
    })
    const record: KernelSessionRecord = {
      sessionId: session.sessionId,
      driverId: driver.id,
      cwd: input.cwd,
      createdAt: Date.now(),
      state: session.state,
      closed: false,
    }
    this.records.set(record.sessionId, record)
    this.live.set(record.sessionId, session)
    await this.persistState(record)
    await this.append(record.sessionId, {
      type: 'session/opened',
      protocolVersion: HARNESS_PROTOCOL_VERSION,
      time: Date.now(),
      state: session.state,
    })
    return record
  }

  /** Resume a persisted session from its durable driver state. */
  async resume(sessionId: string): Promise<KernelSessionRecord> {
    const record = await this.loadRecord(sessionId)
    if (record.closed) throw new Error(`harness session "${sessionId}" is closed`)
    const driver = this.requireDriver(record.driverId)
    const session = await driver.resume({ state: record.state })
    this.records.set(sessionId, record)
    this.live.set(sessionId, session)
    return record
  }

  /** List known sessions, newest first; discovers persisted records first. */
  async list(): Promise<KernelSessionRecord[]> {
    await this.discover()
    const records = [...this.records.values()]
    return records.sort((a, b) => b.createdAt - a.createdAt)
  }

  /** Load every persisted session record from the state directory. */
  async discover(): Promise<void> {
    const { readdir } = await import('node:fs/promises')
    let entries: string[] = []
    try { entries = await readdir(this.options.stateDir) } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    for (const entry of entries) {
      if (this.records.has(entry)) continue
      try {
        const record = JSON.parse(await readFile(join(this.options.stateDir, entry, 'state.json'), 'utf8')) as KernelSessionRecord
        this.records.set(record.sessionId, record)
      } catch { /* not a session directory */ }
    }
  }

  /** Read one durable event log in commit order. */
  async events(sessionId: string): Promise<readonly HarnessEvent[]> {
    const { events } = pathOf(this.options.stateDir, sessionId)
    let text = ''
    try { text = await readFile(events, 'utf8') } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    const result: HarnessEvent[] = []
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue
      try { result.push(JSON.parse(line) as HarnessEvent) } catch { /* skip a torn trailing line */ }
    }
    return result
  }

  /** Subscribe to live driver events for one session. */
  subscribe(sessionId: string, listener: (event: HarnessEvent) => void): () => void {
    let set = this.listeners.get(sessionId)
    if (set === undefined) { set = new Set(); this.listeners.set(sessionId, set) }
    set.add(listener)
    return () => { set!.delete(listener) }
  }

  /**
   * Run one user turn through the driver, durably appending every event.
   * @returns every event of the turn after the user message.
   */
  async send(sessionId: string, input: { readonly text: string }): Promise<readonly HarnessEvent[]> {
    let record = this.records.get(sessionId) ?? await this.loadRecord(sessionId)
    if (record.closed) throw new Error(`harness session "${sessionId}" is closed`)
    if (this.running.has(sessionId)) throw new Error(`harness session "${sessionId}" already has a running turn`)
    let session = this.live.get(sessionId)
    if (session === undefined) {
      await this.resume(sessionId)
      session = this.live.get(sessionId)
    }
    if (session === undefined) throw new Error(`harness session "${sessionId}" has no live driver session`)
    const turn = turnId()
    const userEvent: HarnessEvent = {
      type: 'user/message',
      protocolVersion: HARNESS_PROTOCOL_VERSION,
      time: Date.now(),
      turnId: turn,
      text: input.text,
    }
    await this.append(sessionId, userEvent)
    this.running.add(sessionId)
    const events: HarnessEvent[] = []
    try {
      const turnInput: HarnessTurnInput = { turnId: turn, text: input.text }
      for await (const event of session.send(turnInput)) {
        events.push(event)
        if (event.type === 'session/state' || event.type === 'title') {
          record = event.type === 'session/state'
            ? { ...record, state: event.state }
            : { ...record, title: event.title }
          this.records.set(sessionId, record)
          await this.persistState(record)
        }
        await this.append(sessionId, event)
      }
      return events
    } finally {
      this.running.delete(sessionId)
    }
  }

  /** Answer a pending approval request. */
  async approve(sessionId: string, decision: HarnessApprovalDecision): Promise<void> {
    const session = this.live.get(sessionId)
    if (session === undefined) throw new Error(`harness session "${sessionId}" is not live`)
    await session.approve(decision)
  }

  /** Select a driver-owned model for the next turn. */
  async selectModel(sessionId: string, selection: HarnessModelSelection): Promise<void> {
    const session = this.requireLive(sessionId)
    await session.selectModel(selection)
    const record = this.records.get(sessionId)
    if (record !== undefined) {
      const updated = { ...record, state: { ...record.state, model: selection } }
      this.records.set(sessionId, updated)
      await this.persistState(updated)
    }
  }

  /** Set the driver-native permission mode for the next turn. */
  async setPermissionMode(sessionId: string, mode: string): Promise<void> {
    const session = this.requireLive(sessionId)
    await session.setPermissionMode(mode)
    const record = this.records.get(sessionId)
    if (record !== undefined) {
      const updated = { ...record, state: { ...record.state, permissionMode: mode } }
      this.records.set(sessionId, updated)
      await this.persistState(updated)
    }
  }

  /** Interrupt the current turn. */
  async interrupt(sessionId: string): Promise<void> {
    await this.requireLive(sessionId).interrupt()
  }

  /** Close one session and release the driver. */
  async close(sessionId: string): Promise<void> {
    const record = this.records.get(sessionId) ?? await this.loadRecord(sessionId)
    const session = this.live.get(sessionId)
    if (session !== undefined) await session.close()
    this.live.delete(sessionId)
    this.running.delete(sessionId)
    const updated: KernelSessionRecord = { ...record, closed: true }
    this.records.set(sessionId, updated)
    await this.persistState(updated)
    this.listeners.delete(sessionId)
  }

  private requireDriver(driverId: HarnessId): HarnessDriver {
    const driver = this.drivers.get(driverId)
    if (driver === undefined) throw new Error(`harness driver "${driverId}" is not registered`)
    return driver
  }

  private requireLive(sessionId: string): HarnessSession {
    const session = this.live.get(sessionId)
    if (session === undefined) throw new Error(`harness session "${sessionId}" is not live`)
    return session
  }

  private async loadRecord(sessionId: string): Promise<KernelSessionRecord> {
    const existing = this.records.get(sessionId)
    if (existing !== undefined) return existing
    const { state } = pathOf(this.options.stateDir, sessionId)
    try {
      const record = JSON.parse(await readFile(state, 'utf8')) as KernelSessionRecord
      this.records.set(sessionId, record)
      return record
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error(`harness session "${sessionId}" is unknown`)
      }
      throw error
    }
  }

  private async persistState(record: KernelSessionRecord): Promise<void> {
    const { dir, state } = pathOf(this.options.stateDir, record.sessionId)
    await mkdir(dir, { recursive: true })
    await writeFile(state, `${JSON.stringify(record, null, 2)}\n`, 'utf8')
  }

  private async append(sessionId: string, event: HarnessEvent): Promise<void> {
    const { dir, events } = pathOf(this.options.stateDir, sessionId)
    await mkdir(dir, { recursive: true })
    await appendFile(events, `${JSON.stringify(event)}\n`, 'utf8')
    for (const listener of this.listeners.get(sessionId) ?? []) {
      try { listener(event) } catch { /* a subscriber cannot break the turn */ }
    }
  }
}

export default HarnessKernel
