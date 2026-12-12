/**
 * Host runtime plugin for external HarnessDriver implementations.
 *
 * Registers independent AgentFactory instances (`claude-code`, `codex`,
 * `antigravity`) on `ctx.agents` and exposes the `harness` Typert Remote
 * service for driver discovery, per-driver model catalogs, model selection,
 * and blank-session creation/replacement.
 *
 * @module @deepseek-ai/dsh-harness-runtime
 */

import { Context, Service } from '@deepseek-ai/cordis'
import {
  DEFAULT_AGENT_FACTORY,
  modelSelectionProjectionDefinition,
  type AgentHandle,
  type InboxState,
  type ModelSelectionProjectionState,
} from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import { AntigravityDriver } from '@deepseek-ai/dsh-harness-antigravity'
import { ClaudeCodeDriver } from '@deepseek-ai/dsh-harness-claude-code'
import { CodexDriver } from '@deepseek-ai/dsh-harness-codex'
import {
  mergeHarnessEnv,
  type HarnessDriver,
  type HarnessMcpServerConfig,
} from '@deepseek-ai/dsh-harness-interface'
import { errorChain, type ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-storage-domain'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-workspace'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { randomUUID } from 'node:crypto'
import { mkdir, realpath } from 'node:fs/promises'
import { DriverAgentFactory } from './driver-agent-factory.ts'
import { driverInboxProjectionDefinition } from './driver-inbox.ts'
import { HarnessConfigStore, toConfigView } from './config-store.ts'
import { HarnessSessionStore } from './store.ts'
import type {
  HarnessConfigUpdate,
  HarnessConfigView,
  HarnessDescriptor,
  HarnessEnvironmentStatus,
  HarnessModelCatalogResult,
  HarnessOnboardingState,
  HarnessSelectModelRequest,
  HarnessSelectModelResult,
  HarnessSessionInfo,
  HarnessSwitchRequest,
  HarnessSwitchResult,
  SessionLaunchContext,
  SessionLaunchContextProvider,
} from './types.ts'

export { DriverAgent } from './driver-agent.ts'
export { DriverAgentFactory } from './driver-agent-factory.ts'
export { DriverInbox, driverInboxProjectionDefinition } from './driver-inbox.ts'
export { DriverStreamAttempt } from './driver-stream.ts'
export { HarnessConfigStore, maskSecret, toConfigView } from './config-store.ts'
export {
  buildClaudeAskUserAnswers,
  formatHarnessApprovalReason,
  parseClaudeAskUserQuestions,
  permissionModeFor,
} from './permissions.ts'
export { HarnessSessionStore } from './store.ts'
export type * from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Independent multi-harness driver runtime and `harness` Remote service. */
    harnessRuntime: HarnessRuntimeService
  }
}

const STANDARD_DESCRIPTOR: HarnessDescriptor = {
  id: DEFAULT_AGENT_FACTORY,
  name: 'DSH (Standard)',
  supportsPresets: true,
}

const MODEL_CACHE_TTL_MS = 10 * 60_000
const MODEL_FETCH_TIMEOUT_MS = 12_000

interface CachedModels {
  readonly result: HarnessModelCatalogResult
  readonly expiresAt: number
}

interface MinimalCredentialsService {
  describe?: (ref: string) => Promise<{ configured?: boolean; masked?: string }>
  set?: (ref: string, value: string) => Promise<void>
  delete?: (ref: string) => Promise<void>
}

interface MinimalSettingsService {
  describe?: () => { namespaces?: readonly { ns?: string; value?: Record<string, unknown> }[] }
}

/** Host service mounting independent external HarnessDriver AgentFactories and `harness` Remotes. */
export class HarnessRuntimeService extends TypertRemoteService {
  static inject = ['agents', 'sessions', 'sessionProjections', 'typert']

  private readonly store = new HarnessSessionStore()
  private readonly configStore = new HarnessConfigStore()
  private readonly factories = new Map<string, DriverAgentFactory>()
  private readonly ownedHandles = new Map<SessionId, AgentHandle>()
  private readonly modelCache = new Map<string, CachedModels>()
  private readonly modelInflight = new Map<string, Promise<HarnessModelCatalogResult>>()
  private readonly modelCacheVersion = new Map<string, number>()
  private readonly pendingBackgroundJobs = new Set<Promise<void>>()
  private readonly disposeAbort = new AbortController()
  private readonly launchContextProviders = new Set<SessionLaunchContextProvider>()
  private modelProjection!: ProjectionHandle<ModelSelectionProjectionState>
  private inboxProjection!: ProjectionHandle<InboxState>

  constructor(ctx: Context, private readonly drivers?: readonly HarnessDriver[]) {
    super(ctx, 'harnessRuntime', { namespace: 'harness' })
  }

  protected async [Service.init](): Promise<void> {
    await this.store.open(this.ctx)
    await this.configStore.open(this.ctx)
    this.modelProjection = await this.ctx.sessionProjections.register(modelSelectionProjectionDefinition)
    this.inboxProjection = await this.ctx.sessionProjections.register(driverInboxProjectionDefinition)

    const drivers = this.drivers ?? [
      new ClaudeCodeDriver(),
      new CodexDriver(),
      new AntigravityDriver(),
    ]

    for (const driver of drivers) {
      this.mountDriver(driver)
    }

    if (this.drivers === undefined) {
      for (const [harness, factory] of this.factories) {
        this.trackBackgroundJob(this.refreshModels(harness, factory))
      }
    }

    this.ctx.effect(() => async () => {
      this.disposeAbort.abort()
      await Promise.allSettled([...this.pendingBackgroundJobs])
      const handles = [...this.ownedHandles.values()]
      this.ownedHandles.clear()
      await Promise.allSettled(handles.map(h => h.dispose()))
      const factories = [...this.factories.values()]
      this.factories.clear()
      this.launchContextProviders.clear()
      await Promise.allSettled(factories.map(f => f.dispose()))
      await this.configStore.close()
      await this.store.close()
    }, 'harnessRuntime: dispose factories, handles, and binding store')
  }

  /**
   * Register a per-session launch context provider supplying extra environment
   * variables and prompt append instructions to external drivers.
   *
   * @param provider - callback returning launch context for a target Session.
   * @returns disposer unregistering the provider.
   */
  registerSessionContextProvider(provider: SessionLaunchContextProvider): () => void {
    this.launchContextProviders.add(provider)
    return () => {
      this.launchContextProviders.delete(provider)
    }
  }

  /**
   * Release the underlying external CLI/SDK session for an idle Session while
   * keeping its DSH Session and `driverSessionId` intact for later cold resume.
   *
   * @param sessionId - target Session identity.
   */
  async closeDriverSession(sessionId: SessionId): Promise<void> {
    const binding = this.store.get(sessionId)
    if (binding !== undefined) {
      const factory = this.factories.get(binding.harness)
      if (factory !== undefined) {
        await factory.closeDriverSession(sessionId)
        return
      }
    }
    await Promise.all([...this.factories.values()].map(f => f.closeDriverSession(sessionId)))
  }

  private resolveLaunchContext(
    sessionId: SessionId,
    harness: string,
    cwd: string,
  ): SessionLaunchContext | undefined {
    if (this.launchContextProviders.size === 0) return undefined
    let mergedEnv: Record<string, string> | undefined
    let mergedMcpServers: Record<string, HarnessMcpServerConfig> | undefined
    const instructions: string[] = []
    for (const provider of this.launchContextProviders) {
      const next = provider({ sessionId, harness, cwd })
      if (next === undefined) continue
      if (next.env !== undefined) {
        mergedEnv = mergeHarnessEnv(mergedEnv ?? {}, next.env)
      }
      if (next.mcpServers !== undefined) {
        mergedMcpServers = { ...mergedMcpServers, ...next.mcpServers }
      }
      const trimmed = next.instructionsAppend?.trim()
      if (trimmed !== undefined && trimmed !== '') {
        instructions.push(trimmed)
      }
    }
    if (mergedEnv === undefined && mergedMcpServers === undefined && instructions.length === 0) {
      return undefined
    }
    return {
      ...(mergedEnv === undefined ? {} : { env: mergedEnv }),
      ...(mergedMcpServers === undefined ? {} : { mcpServers: mergedMcpServers }),
      ...(instructions.length === 0 ? {} : { instructionsAppend: instructions.join('\n\n') }),
    }
  }

  /**
   * Mount an additional external {@link HarnessDriver} as an independent {@link AgentFactory}.
   * @param driver - driver implementation to register on `ctx.agents`.
   * @returns disposer unregistering the factory.
   */
  mountDriver(driver: HarnessDriver): () => Promise<void> | void {
    const saved = this.configStore.getConfig(driver.id)
    if (saved !== undefined) {
      driver.configure?.(saved)
    }
    const factory = new DriverAgentFactory(
      this.ctx,
      driver,
      this.store,
      this.modelProjection,
      this.inboxProjection,
      (sessionId, harness, cwd) => this.resolveLaunchContext(sessionId, harness, cwd),
    )
    this.factories.set(driver.id, factory)
    const unregister = this.ctx.agents.registerFactory(driver.id, {
      factory,
      ownsSession: sessionId => factory.ownsSession(sessionId),
    })
    return this.ctx.effect(() => () => {
      this.factories.delete(driver.id)
      unregister()
      void factory.dispose()
    }, `harnessRuntime.mountDriver(${driver.id})`)
  }

  /**
   * List all available agent harnesses (Standard plus every mounted external driver).
   * @returns ordered harness descriptors for UI selectors.
   */
  @Remote
  listHarnesses(): Promise<readonly HarnessDescriptor[]> {
    const list: HarnessDescriptor[] = []
    if (this.ctx.agents.hasFactory(DEFAULT_AGENT_FACTORY)) {
      list.push(STANDARD_DESCRIPTOR)
    }
    for (const factory of this.factories.values()) {
      list.push({
        id: factory.driver.id,
        name: factory.driver.displayName,
        supportsPresets: false,
      })
    }
    return Promise.resolve(list)
  }

  /**
   * Probe local installation, CLI version, and authentication status for all
   * registered harnesses (Claude Code, Codex, Antigravity, and DSH Standard).
   * @returns environment readiness rows with wire-safe saved config for Settings and Onboarding.
   */
  @Remote
  async checkEnvironments(): Promise<readonly HarnessEnvironmentStatus[]> {
    const probes: Promise<HarnessEnvironmentStatus>[] = []

    for (const factory of this.factories.values()) {
      probes.push(this.probeExternalDriver(factory.driver))
    }

    if (this.ctx.agents.hasFactory(DEFAULT_AGENT_FACTORY)) {
      probes.push(this.probeStandard())
    }

    return Promise.all(probes)
  }

  /**
   * Save per-harness configuration overrides, apply them live to the mounted driver
   * (or native DeepSeek credentials for Standard), clear cached models, and immediately re-probe.
   * @param update - user configuration changes from Settings or Onboarding.
   * @returns refreshed environment status for the updated harness.
   */
  @Remote
  async saveConfig(update: HarnessConfigUpdate): Promise<HarnessEnvironmentStatus> {
    if (update.harness === DEFAULT_AGENT_FACTORY) {
      if (!this.ctx.agents.hasFactory(DEFAULT_AGENT_FACTORY)) {
        throw new RemoteError('harness/not-found', `unknown harness "${update.harness}"`, {
          harness: update.harness,
        })
      }
      const ref = this.resolveDeepSeekApiKeyRef()
      const credentials = this.ctx.get('credentials') as MinimalCredentialsService | undefined
      if (ref !== undefined && credentials !== undefined) {
        if (update.clearApiKey === true) {
          await credentials.delete?.(ref)
        } else if (update.apiKey !== undefined && update.apiKey.trim() !== '') {
          await credentials.set?.(ref, update.apiKey.trim())
        }
      }
      return this.probeStandard()
    }

    const factory = this.factories.get(update.harness)
    if (factory === undefined) {
      throw new RemoteError('harness/not-found', `unknown external harness "${update.harness}"`, {
        harness: update.harness,
      })
    }
    const next = await this.configStore.updateConfig(update)
    factory.driver.configure?.(next)
    this.invalidateModelCache(update.harness)
    return this.probeExternalDriver(factory.driver)
  }

  /**
   * Reset all user overrides for one harness back to auto-detection and re-probe.
   * @param harness - target harness factory identifier.
   * @returns refreshed environment status after reset.
   */
  @Remote
  async resetConfig(harness: string): Promise<HarnessEnvironmentStatus> {
    if (harness === DEFAULT_AGENT_FACTORY) {
      const ref = this.resolveDeepSeekApiKeyRef()
      const credentials = this.ctx.get('credentials') as MinimalCredentialsService | undefined
      if (ref !== undefined) {
        await credentials?.delete?.(ref)
      }
      return this.probeStandard()
    }
    const factory = this.factories.get(harness)
    if (factory === undefined) {
      throw new RemoteError('harness/not-found', `unknown external harness "${harness}"`, { harness })
    }
    await this.configStore.resetConfig(harness)
    factory.driver.configure?.({})
    this.invalidateModelCache(harness)
    return this.probeExternalDriver(factory.driver)
  }

  /**
   * Read whether the multi-agent first-run setup wizard has been completed.
   * @returns onboarding completion status.
   */
  @Remote
  getOnboardingState(): Promise<HarnessOnboardingState> {
    return Promise.resolve({ completed: this.configStore.isOnboardingCompleted() })
  }

  /**
   * Mark the multi-agent first-run setup wizard as completed so it does not reopen automatically.
   * @returns updated onboarding state.
   */
  @Remote
  async completeOnboarding(): Promise<HarnessOnboardingState> {
    await this.configStore.setOnboardingCompleted(true)
    return { completed: true }
  }

  private resolveDeepSeekApiKeyRef(): string | undefined {
    const settings = this.ctx.get('settings') as MinimalSettingsService | undefined
    const namespaces = settings?.describe?.().namespaces
    if (Array.isArray(namespaces)) {
      const deepseek = namespaces.find(ns => ns.ns === 'llm-deepseek')
      const ref = deepseek?.value?.['apiKeyEnv']
      if (typeof ref === 'string' && ref !== '') return ref
    }
    return 'DEEPSEEK_API_KEY'
  }

  private async probeExternalDriver(driver: HarnessDriver): Promise<HarnessEnvironmentStatus> {
    const config = toConfigView(this.configStore.getConfig(driver.id))
    if (driver.diagnose === undefined) {
      return {
        id: driver.id,
        name: driver.displayName,
        status: 'ready',
        authenticated: true,
        detail: 'Driver mounted',
        config,
      }
    }
    const ac = new AbortController()
    const timer = setTimeout(() => { ac.abort() }, 10_000)
    try {
      const diag = await driver.diagnose(ac.signal)
      return {
        id: driver.id,
        name: driver.displayName,
        status: diag.status,
        ...(diag.executablePath === undefined ? {} : { executablePath: diag.executablePath }),
        ...(diag.version === undefined ? {} : { version: diag.version }),
        authenticated: diag.authenticated ?? diag.status === 'ready',
        ...(diag.detail === undefined ? {} : { detail: diag.detail }),
        ...(diag.hint === undefined ? {} : { hint: diag.hint }),
        ...(diag.commandHint === undefined ? {} : { commandHint: diag.commandHint }),
        ...(diag.rawError === undefined ? {} : { rawError: diag.rawError }),
        config,
      }
    } catch (error: unknown) {
      const raw = errorChain(error)
      return {
        id: driver.id,
        name: driver.displayName,
        status: 'error',
        authenticated: false,
        detail: raw.split('\n')[0]?.trim().slice(0, 200) || 'Probe failed',
        rawError: raw,
        config,
      }
    } finally {
      clearTimeout(timer)
    }
  }

  private async probeStandard(): Promise<HarnessEnvironmentStatus> {
    const ref = this.resolveDeepSeekApiKeyRef()
    const credentials = this.ctx.get('credentials') as MinimalCredentialsService | undefined
    let standardConfig: HarnessConfigView = { hasApiKey: false }
    if (ref !== undefined && credentials?.describe !== undefined) {
      let info: { configured?: boolean; masked?: string } | undefined
      try {
        info = await credentials.describe(ref)
      } catch (_credentialsUnavailable: unknown) {
        // Credential store is optional in minimal test harnesses.
      }
      if (info !== undefined) {
        standardConfig = {
          hasApiKey: info.configured === true,
          ...(typeof info.masked === 'string' && info.masked !== '' ? { apiKeyPreview: info.masked } : {}),
        }
      }
    }
    const llm = this.ctx.get('llm') as
      { listProviders: () => readonly { id: string }[]; listModels: (provider: string) => Promise<readonly unknown[]> }
      | undefined
    if (llm === undefined) {
      return {
        id: STANDARD_DESCRIPTOR.id,
        name: STANDARD_DESCRIPTOR.name,
        status: 'needs-auth',
        authenticated: false,
        detail: 'No native LLM providers mounted',
        hint: 'Enter a DeepSeek API key below, or open Settings → Models / Account.',
        config: standardConfig,
      }
    }
    const providers = llm.listProviders()
    let modelCount = 0
    for (const p of providers) {
      try {
        const list = await llm.listModels(p.id)
        modelCount += list.length
      } catch {
        // Unconfigured providers reject listModels until credentials are saved; count remaining providers.
        continue
      }
    }
    if (modelCount > 0) {
      return {
        id: STANDARD_DESCRIPTOR.id,
        name: STANDARD_DESCRIPTOR.name,
        status: 'ready',
        authenticated: true,
        detail: `${providers.length} provider(s) · ${modelCount} model(s) configured`,
        config: standardConfig,
      }
    }
    return {
      id: STANDARD_DESCRIPTOR.id,
      name: STANDARD_DESCRIPTOR.name,
      status: 'needs-auth',
      authenticated: false,
      detail: 'No native DSH models configured yet',
      hint: 'Enter a DeepSeek API key below, or configure additional providers under Settings → Models.',
      config: standardConfig,
    }
  }

  /**
   * Query which harness owns a given Session (live or persisted).
   * @param sessionId - target Session identity.
   * @returns harness descriptor owning the Session (`standard` when not externally bound).
   */
  @Remote
  sessionHarness(sessionId: SessionId): Promise<HarnessSessionInfo> {
    const binding = this.store.get(sessionId)
    if (binding !== undefined) {
      const factory = this.factories.get(binding.harness)
      return Promise.resolve({
        sessionId,
        harness: binding.harness,
        name: factory?.driver.displayName ?? binding.harness,
        supportsPresets: false,
      })
    }
    return Promise.resolve({
      sessionId,
      harness: STANDARD_DESCRIPTOR.id,
      name: STANDARD_DESCRIPTOR.name,
      supportsPresets: true,
    })
  }

  /**
   * Return all persisted and cached SessionId-to-harness bindings for sidebar badges.
   * @returns Map from DSH SessionId to external harness factory id.
   */
  @Remote
  listSessionHarnesses(): Promise<Readonly<Record<string, string>>> {
    return Promise.resolve(this.store.listAll())
  }

  /**
   * Discover models offered by one external harness driver (never touches `ctx.llm`).
   * @param harness - external driver id (`claude-code`, `codex`, `antigravity`).
   * @returns driver-owned model list and default selection.
   */
  @Remote
  async listModels(harness: string): Promise<HarnessModelCatalogResult> {
    const factory = this.factories.get(harness)
    if (factory === undefined) {
      throw new RemoteError('harness/not-found', `unknown external harness "${harness}"`, { harness })
    }
    const cached = this.modelCache.get(harness)
    if (cached !== undefined) {
      if (cached.expiresAt <= Date.now()) {
        // Stale-While-Revalidate: serve cached catalog immediately while refreshing asynchronously.
        this.trackBackgroundJob(this.refreshModels(harness, factory))
      }
      return cached.result
    }
    return this.refreshModels(harness, factory)
  }

  private isDisposed(): boolean {
    return this.disposeAbort.signal.aborted
  }

  private invalidateModelCache(harness: string): void {
    this.modelCache.delete(harness)
    this.modelInflight.delete(harness)
    this.modelCacheVersion.set(harness, (this.modelCacheVersion.get(harness) ?? 0) + 1)
  }

  private trackBackgroundJob(job: Promise<unknown>): void {
    const tracked = job.then(
      () => {},
      (error: unknown) => {
        this.ctx.logger.warn(`harnessRuntime: background job failed: ${errorChain(error)}`)
      },
    ).finally(() => {
      this.pendingBackgroundJobs.delete(tracked)
    })
    this.pendingBackgroundJobs.add(tracked)
  }

  private refreshModels(harness: string, factory: DriverAgentFactory): Promise<HarnessModelCatalogResult> {
    const existing = this.modelInflight.get(harness)
    if (existing !== undefined) return existing
    const version = this.modelCacheVersion.get(harness) ?? 0
    const pending = (async (): Promise<HarnessModelCatalogResult> => {
      if (this.isDisposed()) {
        return { harness, models: [] }
      }
      const ac = new AbortController()
      const onDisposeAbort = (): void => { ac.abort() }
      this.disposeAbort.signal.addEventListener('abort', onDisposeAbort, { once: true })
      const timer = setTimeout(() => { ac.abort() }, MODEL_FETCH_TIMEOUT_MS)
      try {
        const catalog = await factory.driver.models(ac.signal)
        const models = catalog.models.map(m => ({
          id: m.id,
          name: m.name,
          ...(m.description === undefined ? {} : { description: m.description }),
          ...(m.default === undefined ? {} : { default: m.default }),
          ...(m.contextWindow === undefined ? {} : { contextWindow: m.contextWindow }),
        }))
        const defaultModel = catalog.default?.model ?? models.find(m => m.default === true)?.id ?? models[0]?.id
        const result: HarnessModelCatalogResult = {
          harness,
          models,
          ...(defaultModel === undefined ? {} : { defaultModel }),
        }
        const versionCurrent = (this.modelCacheVersion.get(harness) ?? 0) === version
        if (models.length > 0 && versionCurrent && !this.isDisposed()) {
          this.modelCache.set(harness, { result, expiresAt: Date.now() + MODEL_CACHE_TTL_MS })
        }
        return result
      } catch (error: unknown) {
        return {
          harness,
          models: [],
          error: errorChain(error),
        }
      } finally {
        clearTimeout(timer)
        this.disposeAbort.signal.removeEventListener('abort', onDisposeAbort)
      }
    })().finally(() => {
      if (this.modelInflight.get(harness) === pending) {
        this.modelInflight.delete(harness)
      }
    })
    this.modelInflight.set(harness, pending)
    return pending
  }

  /**
   * Record a model selection on an external-harness Session (without going through `ctx.llm`).
   * @param request - Session identity and driver-local model id.
   * @returns recorded model selection.
   */
  @Remote
  async selectModel(request: HarnessSelectModelRequest): Promise<HarnessSelectModelResult> {
    const binding = this.store.get(request.sessionId)
    if (binding === undefined || !this.factories.has(binding.harness)) {
      throw new RemoteError('harness/not-external', `session "${request.sessionId}" is not owned by an external harness`, {
        sessionId: request.sessionId,
      })
    }
    let agent = this.ctx.agents.get(request.sessionId)
    if (agent === undefined) {
      const handle = await this.ctx.agents.resume({
        resumeSessionId: request.sessionId,
        factory: binding.harness,
      })
      this.trackHandle(handle)
      agent = handle.agent
    }
    const reasoningEffort = request.reasoningEffort === undefined
      ? undefined
      : brandString<ReasoningEffortId>(request.reasoningEffort)
    agent.model.select({
      provider: binding.harness,
      model: request.model,
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    })
    return {
      provider: binding.harness,
      model: request.model,
      ...(request.reasoningEffort === undefined ? {} : { reasoningEffort: request.reasoningEffort }),
    }
  }

  /**
   * Create a fresh external-harness Session in a workspace, optionally detaching a blank placeholder Session.
   * @param request - target harness, workspace/cwd, and optional blank placeholder Session to replace.
   * @returns created live Session identity and owning harness.
   */
  @Remote
  async switchBlankSession(request: HarnessSwitchRequest): Promise<HarnessSwitchResult> {
    const factory = this.factories.get(request.harness)
    if (factory === undefined) {
      throw new RemoteError('harness/not-found', `unknown external harness "${request.harness}"`, {
        harness: request.harness,
      })
    }

    const workspaces = this.ctx.get('workspaceRegistry')
    const workspace = request.workspaceId !== undefined ? workspaces?.get(request.workspaceId) : undefined
    if (request.workspaceId !== undefined && workspace === undefined) {
      throw new RemoteError('workspace/not-found', `workspace "${request.workspaceId}" not found`, {
        workspaceId: request.workspaceId,
      })
    }

    // Refuse to replace a session that already started a conversation.
    if (request.replaceSessionId !== undefined) {
      const liveReplaced = this.ctx.sessions.get(request.replaceSessionId)
      if (liveReplaced !== undefined && this.ctx.agents.turnBoundaryOf(liveReplaced).lastTurn > 0) {
        throw new RemoteError('harness/session-started', 'cannot switch harness after the first turn', {
          sessionId: request.replaceSessionId,
        })
      }
    }

    const rawCwd = workspace?.path
      ?? request.cwd
      ?? (request.replaceSessionId !== undefined ? this.ctx.sessions.get(request.replaceSessionId)?.header.cwd : undefined)
      ?? process.cwd()
    await mkdir(rawCwd, { recursive: true })
    const cwd = await realpath(rawCwd)

    // Read default model from cache without blocking session creation; warm stale/cold catalogs asynchronously.
    const cachedCatalog = this.modelCache.get(request.harness)
    if (cachedCatalog === undefined || cachedCatalog.expiresAt <= Date.now()) {
      this.trackBackgroundJob(this.refreshModels(request.harness, factory))
    }
    const defaultModel = cachedCatalog?.result.defaultModel

    const sessionId = brandString<SessionId>(`session-${randomUUID()}`)
    const handle = await this.ctx.agents.create({
      sessionId,
      factory: request.harness,
      meta: { cwd },
      agentOptions: defaultModel === undefined ? {} : { provider: request.harness, model: defaultModel },
    })
    this.trackHandle(handle)
    if (defaultModel !== undefined) {
      handle.agent.model.select({ provider: request.harness, model: defaultModel })
    }

    if (workspace !== undefined) {
      await workspace.attachSession(sessionId)
      if (request.replaceSessionId !== undefined && request.replaceSessionId !== sessionId) {
        await workspace.detachSession(request.replaceSessionId).catch(() => {})
        await this.disposeOwnedBlank(request.replaceSessionId)
      }
    }

    return { sessionId, harness: request.harness }
  }

  /**
   * Detach and dispose an unused blank external-harness Session (for example when switching back to Standard).
   * @param sessionId - blank external-harness Session identity.
   * @param workspaceId - optional workspace to detach from.
   */
  @Remote
  async detachBlankSession(sessionId: SessionId, workspaceId?: WorkspaceId): Promise<void> {
    const live = this.ctx.sessions.get(sessionId)
    if (live !== undefined && this.ctx.agents.turnBoundaryOf(live).lastTurn > 0) return
    if (workspaceId !== undefined) {
      const workspace = this.ctx.get('workspaceRegistry')?.get(workspaceId)
      await workspace?.detachSession(sessionId).catch(() => {})
    }
    await this.disposeOwnedBlank(sessionId)
  }

  private trackHandle(handle: AgentHandle): void {
    const id = handle.agent.id
    this.ownedHandles.set(id, handle)
    const stop = this.ctx.on('agent/disposed', ({ agent }) => {
      if (agent.id !== id) return
      stop()
      this.ownedHandles.delete(id)
    })
  }

  private async disposeOwnedBlank(sessionId: SessionId): Promise<void> {
    const handle = this.ownedHandles.get(sessionId)
    if (handle !== undefined) {
      this.ownedHandles.delete(sessionId)
      this.trackBackgroundJob(handle.dispose())
    }
    await this.store.delete(sessionId).catch(() => {})
  }
}

export default HarnessRuntimeService
