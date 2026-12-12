/**
 * Isolated Git worktree provisioning for parallel DSH Mesh workers.
 *
 * Uses `execFile('git', ...)` with sanitized branch/directory slugs under
 * `~/.dsh-multi/worktrees/<repoHash>/<slug>` (or an injected root for tests)
 * so parallel code-writing workers never overwrite each other's checkout.
 *
 * @module @deepseek-ai/dsh-harness-mesh/worktree
 */

import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { MeshWorktreeInfo } from './types.ts'

const execFileAsync = promisify(execFile)

/** Request parameters to create an isolated child Git worktree. */
export interface CreateChildWorktreeInput {
  /** Coordinator checkout directory inside the target Git repository. */
  readonly sourceCwd: string
  /** Optional short human-readable slug (auto-generated when omitted). */
  readonly name?: string
  /** Optional base Git ref or commit (defaults to `HEAD`). */
  readonly baseRef?: string
  /** Optional worktree pool root directory override (defaults to `~/.dsh-multi/worktrees`). */
  readonly poolRootDir?: string
}

/**
 * Sanitize a caller-provided worktree slug into safe lowercase path/branch characters.
 * @param raw - Caller-provided name.
 * @returns Sanitized slug, or `undefined` when empty after sanitization.
 */
export function sanitizeWorktreeSlug(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/gu, '-')
    .replace(/-+/gu, '-')
    .replace(/^-|-$/gu, '')
    .slice(0, 40)
  return normalized === '' ? undefined : normalized
}

async function runGit(cwd: string, args: readonly string[]): Promise<string> {
  try {
    const { stdout } = await execFileAsync('git', [...args], {
      cwd,
      timeout: 60_000,
      maxBuffer: 4 * 1024 * 1024,
    })
    return stdout.trim()
  } catch (error: unknown) {
    const details = error instanceof Error && 'stderr' in error && typeof error.stderr === 'string'
      ? error.stderr.trim()
      : (error instanceof Error ? error.message : String(error))
    throw new Error(`git ${args.slice(0, 2).join(' ')} failed: ${details || 'unknown error'}`, { cause: error })
  }
}

async function branchExists(repoRoot: string, branch: string): Promise<boolean> {
  try {
    await execFileAsync('git', ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], {
      cwd: repoRoot,
      timeout: 10_000,
    })
    return true
  } catch (_missingRef: unknown) {
    // `git show-ref --verify` exits 1 when the branch ref does not exist yet.
    return false
  }
}

/**
 * Provision an isolated Git worktree and branch for a dispatched worker Session.
 * @param input - Source repository cwd, optional slug, base ref, and pool root.
 * @returns Canonical worktree location, created branch, and repository root.
 */
export async function createChildWorktree(input: CreateChildWorktreeInput): Promise<MeshWorktreeInfo> {
  const topLevel = await runGit(input.sourceCwd, ['rev-parse', '--show-toplevel'])
  const repoRoot = await realpath(topLevel)
  const repoHash = createHash('sha256').update(repoRoot).digest('hex').slice(0, 12)
  const poolDir = join(input.poolRootDir ?? join(homedir(), '.dsh-multi', 'worktrees'), repoHash)
  await mkdir(poolDir, { recursive: true })

  const explicitSlug = sanitizeWorktreeSlug(input.name)
  if (input.name !== undefined && explicitSlug === undefined) {
    throw new Error(`invalid worktree name "${input.name}"`)
  }

  let slug = explicitSlug ?? `w-${randomUUID().slice(0, 8)}`
  let branch = `dshm/${slug}`
  let targetPath = join(poolDir, slug)

  if (explicitSlug !== undefined) {
    if (existsSync(targetPath)) {
      throw new Error(`worktree path already exists: ${targetPath}`)
    }
    if (await branchExists(repoRoot, branch)) {
      throw new Error(`worktree branch already exists: ${branch}`)
    }
  } else {
    while (existsSync(targetPath) || await branchExists(repoRoot, branch)) {
      slug = `w-${randomUUID().slice(0, 8)}`
      branch = `dshm/${slug}`
      targetPath = join(poolDir, slug)
    }
  }

  const baseRef = input.baseRef?.trim() || 'HEAD'
  await runGit(repoRoot, ['worktree', 'add', '-b', branch, targetPath, baseRef])
  const canonicalTarget = await realpath(targetPath)
  return {
    path: canonicalTarget,
    branch,
    repoRoot,
  }
}
