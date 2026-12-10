/**
 * Development-only echo model adapter used by the multi-harness routing demo.
 *
 * The `echo` harness delegates to the standard loop so session creation,
 * persistence, transcript events, and resume are exercised end to end, while
 * this adapter makes the backend visibly different: every reply echoes the
 * last user message. Real harness drivers replace it with their own factory.
 */

import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmModelInfo, LlmProviderInfo, RequestMessage, StreamChunk, TextBlock } from '@deepseek-ai/dsh-llm'

function textOf(message: RequestMessage): string {
  const content = message.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block): block is TextBlock => block !== null && typeof block === 'object' && block.type === 'text')
    .map(block => block.text)
    .join('\n')
}

/** Last-user-message echo model; satisfies the LlmAdapter stream contract. */
export class EchoHarnessAdapter extends LlmAdapter {
  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: 'Echo (dev)' }
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return [{ provider, id: 'echo', name: 'Echo', description: 'Development echo harness' }]
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const users = options.messages.filter(message => message.role === 'user').map(textOf)
    const isTitleRequest = users.some(text => text.includes('Generate the session title'))
    // The runtime appends a time-context user message after the real prompt;
    // skip those injections so the visible reply echoes what the user typed.
    const prompt = [...users].reverse().find(text => text.trim() !== ''
      && !text.includes('Time sampled')
      && !text.includes('Browser time zone')
      && !text.includes('Elapsed since the preceding')
      && !text.includes('Generate the session title')) ?? ''
    const reply = isTitleRequest ? 'Echo 会话' : `Echo: ${prompt}`
    const block: TextBlock = { type: 'text', text: reply }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: reply }
    yield { type: 'block-end', index: 0, block }
    yield { type: 'usage', usage: { inputTokens: 0, outputTokens: 0 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}
