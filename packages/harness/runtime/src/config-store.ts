/**
 * Durable per-harness runtime configuration and multi-agent onboarding state.
 *
 * Backed by `ctx.storageDomain` when mounted (persisted across restarts) with
 * an automatic in-memory fallback for minimal test contexts.
 *
 * @module @deepseek-ai/dsh-harness-runtime/config-store
 */

import type { Context } from '@deepseek-ai/cordis'
import type { HarnessDriverConfig } from '@deepseek-ai/dsh-harness-interface'
import { defineDomain, domainTable, type Domain, type KvTable } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'
import type { HarnessConfigUpdate, HarnessConfigView } from './types.ts'

const driverConfigSchema = z.object({
  executablePath: z.string().exactOptional(),
  apiKey: z.string().exactOptional(),
  baseUrl: z.string().exactOptional(),
  defaultModel: z.string().exactOptional(),
  extraEnv: z.record(z.string(), z.string()).exactOptional(),
})

const metaSchema = z.object({
  onboardingCompleted: z.boolean(),
})

interface HarnessMetaRecord {
  readonly onboardingCompleted: boolean
}

const ONBOARDING_KEY = 'onboarding'

const harnessConfigDomain = defineDomain({
  name: 'harness_config',
  version: 1,
  layout: 'per-record',
  invalidRecords: 'backup-and-skip',
  tables: {
    drivers: domainTable<string, HarnessDriverConfig>(driverConfigSchema),
    meta: domainTable<string, HarnessMetaRecord>(metaSchema),
  },
})

/**
 * Format a secret value into a safe display preview without exposing the full key.
 * @param secret - raw API key string.
 * @returns masked preview string such as `sk-••••1234`.
 */
export function maskSecret(secret: string): string {
  const trimmed = secret.trim()
  if (trimmed.length <= 6) return '••••••'
  return `${trimmed.slice(0, 3)}••••${trimmed.slice(-4)}`
}

/**
 * Project a stored driver config into a safe client-facing view (never includes raw API keys).
 * @param config - stored driver config, or undefined.
 * @returns wire-safe configuration view.
 */
export function toConfigView(config: HarnessDriverConfig | undefined): HarnessConfigView {
  if (config === undefined) return { hasApiKey: false }
  const apiKey = config.apiKey !== undefined && config.apiKey.trim() !== '' ? config.apiKey : undefined
  const extraEnv = config.extraEnv !== undefined && Object.keys(config.extraEnv).length > 0
    ? { ...config.extraEnv }
    : undefined
  return {
    ...(config.executablePath !== undefined && config.executablePath !== '' ? { executablePath: config.executablePath } : {}),
    hasApiKey: apiKey !== undefined,
    ...(apiKey === undefined ? {} : { apiKeyPreview: maskSecret(apiKey) }),
    ...(config.baseUrl !== undefined && config.baseUrl !== '' ? { baseUrl: config.baseUrl } : {}),
    ...(config.defaultModel !== undefined && config.defaultModel !== '' ? { defaultModel: config.defaultModel } : {}),
    ...(extraEnv === undefined ? {} : { extraEnv }),
  }
}

function sanitizeExtraEnv(raw: Readonly<Record<string, string>> | undefined): Record<string, string> | undefined {
  if (raw === undefined) return undefined
  const next: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw)) {
    const k = key.trim()
    if (k === '' || value === '') continue
    next[k] = value
  }
  return Object.keys(next).length > 0 ? next : undefined
}

/** Durable store for per-harness user configuration and onboarding completion. */
export class HarnessConfigStore {
  private readonly configs = new Map<string, HarnessDriverConfig>()
  private onboardingCompleted = false
  private domain: Domain<typeof harnessConfigDomain> | undefined
  private driversTable: KvTable<string, HarnessDriverConfig> | undefined
  private metaTable: KvTable<string, HarnessMetaRecord> | undefined

  /**
   * Open the durable storage domain and warm the in-memory cache.
   * @param ctx - Host plugin context.
   */
  async open(ctx: Context): Promise<void> {
    const storage = ctx.get('storageDomain')
    if (storage === undefined) return
    const domain = await storage.open(harnessConfigDomain)
    this.domain = domain
    this.driversTable = domain.table('drivers')
    this.metaTable = domain.table('meta')
    const meta = this.metaTable.get(ONBOARDING_KEY)
    if (meta !== undefined) {
      this.onboardingCompleted = meta.onboardingCompleted
    }
  }

  /**
   * Read the stored runtime configuration for one harness.
   * @param harness - harness factory identifier.
   * @returns persisted driver configuration, or undefined if unset.
   */
  getConfig(harness: string): HarnessDriverConfig | undefined {
    const cached = this.configs.get(harness)
    if (cached !== undefined) return cached
    if (this.driversTable === undefined) return undefined
    const loaded = this.driversTable.get(harness)
    if (loaded !== undefined) this.configs.set(harness, loaded)
    return loaded
  }

  /**
   * Merge and persist a user configuration update for one harness.
   * @param update - partial configuration changes from Settings or Onboarding.
   * @returns resulting full stored configuration.
   */
  async updateConfig(update: HarnessConfigUpdate): Promise<HarnessDriverConfig> {
    const prev = this.getConfig(update.harness) ?? {}
    const executablePath = update.executablePath !== undefined
      ? (update.executablePath.trim() || undefined)
      : prev.executablePath
    const baseUrl = update.baseUrl !== undefined
      ? (update.baseUrl.trim() || undefined)
      : prev.baseUrl
    const defaultModel = update.defaultModel !== undefined
      ? (update.defaultModel.trim() || undefined)
      : prev.defaultModel
    const apiKey = update.clearApiKey === true
      ? undefined
      : update.apiKey !== undefined && update.apiKey.trim() !== ''
        ? update.apiKey.trim()
        : prev.apiKey
    const extraEnv = update.extraEnv !== undefined
      ? sanitizeExtraEnv(update.extraEnv)
      : prev.extraEnv

    const next: HarnessDriverConfig = {
      ...(executablePath === undefined ? {} : { executablePath }),
      ...(apiKey === undefined ? {} : { apiKey }),
      ...(baseUrl === undefined ? {} : { baseUrl }),
      ...(defaultModel === undefined ? {} : { defaultModel }),
      ...(extraEnv === undefined ? {} : { extraEnv }),
    }

    this.configs.set(update.harness, next)
    if (this.driversTable !== undefined) {
      await this.driversTable.put(update.harness, next)
    }
    return next
  }

  /**
   * Clear all custom overrides for one harness, reverting to auto-detection.
   * @param harness - harness factory identifier.
   */
  async resetConfig(harness: string): Promise<void> {
    this.configs.delete(harness)
    if (this.driversTable !== undefined) {
      await this.driversTable.delete(harness)
    }
  }

  /**
   * Whether the user has completed or dismissed the multi-agent onboarding wizard.
   * @returns true once onboarding has been acknowledged.
   */
  isOnboardingCompleted(): boolean {
    return this.onboardingCompleted
  }

  /** Persist onboarding completion so first-run setup does not reappear on subsequent launches. */
  async setOnboardingCompleted(completed: boolean): Promise<void> {
    this.onboardingCompleted = completed
    if (this.metaTable !== undefined) {
      await this.metaTable.put(ONBOARDING_KEY, { onboardingCompleted: completed })
    }
  }

  /** Close the underlying storage domain handle on plugin disposal. */
  async close(): Promise<void> {
    const domain = this.domain
    this.domain = undefined
    this.driversTable = undefined
    this.metaTable = undefined
    this.configs.clear()
    await domain?.close()
  }
}
