/**
 * Development Codex harness model adapter.
 *
 * The `codex` harness runs each turn through the real Codex CLI
 * (`codex exec --json`), so Codex owns its loop, sandbox, tools, and context.
 * DSH records the final answer. The first turn starts a Codex thread; later
 * turns resume it while the process lives.
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmModelInfo, LlmProviderInfo, StreamChunk, TextBlock, TokenUsage } from '@deepseek-ai/dsh-llm'
import { latestPrompt, titleFrom } from './harness-prompts.ts'

const CODEX_MODEL = process.env.DSH_MULTI_HARNESS_CODEX_MODEL ?? 'gpt-5.6-luna'

function codexBin(): string | undefined {
  try {
    const require = createRequire(import.meta.url)
    const pkg = require.resolve('@openai/codex/package.json')
    const bin = join(dirname(pkg), 'bin', 'codex.js')
    if (existsSync(bin)) return bin
  } catch { /* package not installed */ }
  for (const dir of (process.env.PATH ?? '').split(':').filter(Boolean)) {
    const candidate = join(dir, 'codex')
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

function codexEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const name of ['HOME', 'PATH', 'USER', 'SHELL', 'TMPDIR', 'LANG', 'LC_ALL', 'TERM', 'CODEX_HOME']) {
    const value = process.env[name]
    if (value !== undefined && value !== '') env[name] = value
  }
  return env
}

interface CodexRun {
  text: string
  threadId?: string
  usage?: TokenUsage
}

async function runCodex(bin: string, args: readonly string[], cwd: string): Promise<CodexRun> {
  const child = spawn(process.execPath, [bin, ...args], {
    cwd,
    env: codexEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); if (stderr.length > 16_000) stderr = stderr.slice(-16_000) })
  const run: CodexRun = { text: '' }
  const lines = createInterface({ input: child.stdout })
  for await (const line of lines) {
    if (line.trim() === '') continue
    let event: Record<string, unknown>
    try { event = JSON.parse(line) as Record<string, unknown> } catch { continue }
    if (event['type'] === 'thread.started' && typeof event['thread_id'] === 'string') {
      run.threadId = event['thread_id']
    } else if (event['type'] === 'item.completed') {
      const item = event['item']
      if (item !== null && typeof item === 'object'
        && (item as Record<string, unknown>)['type'] === 'agent_message'
        && typeof (item as Record<string, unknown>)['text'] === 'string') {
        run.text = String((item as Record<string, unknown>)['text'])
      }
    } else if (event['type'] === 'turn.completed') {
      const usage = event['usage']
      if (usage !== null && typeof usage === 'object') {
        const record = usage as Record<string, unknown>
        const input = typeof record['input_tokens'] === 'number' ? record['input_tokens'] : 0
        const output = typeof record['output_tokens'] === 'number' ? record['output_tokens'] : 0
        const cached = typeof record['cached_input_tokens'] === 'number' ? record['cached_input_tokens'] : undefined
        run.usage = { inputTokens: input, outputTokens: output, ...(cached === undefined ? {} : { cacheReadTokens: cached }) }
      }
    } else if (event['type'] === 'error') {
      throw new Error(typeof event['message'] === 'string' ? event['message'] : 'codex turn failed')
    }
  }
  const code = await new Promise<number | null>(resolve => { child.once('close', resolve) })
  if (code !== 0) throw new Error(`codex exited ${String(code)}: ${stderr.slice(-1200)}`)
  if (run.text === '') throw new Error(`codex produced no agent message: ${stderr.slice(-800)}`)
  return run
}

/** Adapter that turns conversation requests into real Codex CLI turns. */
export class CodexHarnessAdapter extends LlmAdapter {
  private readonly bin: string | undefined
  private readonly threads = new Map<string, string>()

  constructor(private readonly cwdOf: (sessionId: string) => string | undefined) {
    super()
    this.bin = codexBin()
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: 'Codex' }
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return [{ provider, id: 'codex', name: 'Codex', description: 'Codex CLI harness' }]
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const prompt = latestPrompt(options)
    if (options.purpose !== undefined) {
      const reply = titleFrom(prompt)
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: reply }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    if (this.bin === undefined) throw new Error('codex executable not found')
    const dshSessionId = options.sessionId === undefined ? 'anonymous' : String(options.sessionId)
    const cwd = options.sessionId === undefined ? process.cwd() : (this.cwdOf(String(options.sessionId)) ?? process.cwd())
    const thread = this.threads.get(dshSessionId)
    const base = ['exec']
    const args = thread === undefined
      ? [...base, '--json', '--skip-git-repo-check', '-m', CODEX_MODEL, '--dangerously-bypass-approvals-and-sandbox', '-C', cwd, prompt]
      : [...base, 'resume', '--json', '-m', CODEX_MODEL, '--dangerously-bypass-approvals-and-sandbox', thread, prompt]
    let run: CodexRun
    try {
      run = await runCodex(this.bin, args, cwd)
    } catch (error) {
      if (thread === undefined) throw error
      // A stale in-memory thread from a previous process may no longer exist.
      this.threads.delete(dshSessionId)
      run = await runCodex(this.bin, [...base, '--json', '--skip-git-repo-check', '-m', CODEX_MODEL, '--dangerously-bypass-approvals-and-sandbox', '-C', cwd, prompt], cwd)
    }
    if (run.threadId !== undefined) this.threads.set(dshSessionId, run.threadId)
    const block: TextBlock = { type: 'text', text: run.text }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: run.text }
    yield { type: 'block-end', index: 0, block }
    if (run.usage !== undefined) yield { type: 'usage', usage: run.usage }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}
