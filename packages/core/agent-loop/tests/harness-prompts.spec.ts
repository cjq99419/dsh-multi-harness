/** External-harness prompt extraction never forwards DSH-injected context. */
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { describe, expect, it } from 'vitest'
import { latestPrompt } from '../src/harness-prompts.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'probe-context': { kind: 'probe-context' }
  }
}

function options(messages: GenerateOptions['messages']): GenerateOptions {
  return { provider: 'external', model: 'model', messages }
}

describe('latestPrompt', () => {
  it('keeps the latest human prompt even when injected context follows it', () => {
    const subject = options([
      createUserMessage({ content: [{ type: 'text', text: 'summarize the repo' }], source: { kind: 'user' } }),
      createUserMessage({ content: [{ type: 'text', text: 'Current runtime context: branch=main' }], source: { kind: 'probe-context' } }),
    ])
    expect(latestPrompt(subject)).toBe('summarize the repo')
  })

  it('ignores every user-role context producer', () => {
    const subject = options([
      createUserMessage({ content: [{ type: 'text', text: 'hooks context' }], source: { kind: 'probe-context' } }),
      createUserMessage({ content: [{ type: 'text', text: 'elapsed 12s' }], source: { kind: 'probe-context' } }),
      createUserMessage({ content: [{ type: 'text', text: 'the actual ask' }], source: { kind: 'user' } }),
    ])
    expect(latestPrompt(subject)).toBe('the actual ask')
  })

  it('falls back to the text heuristic for identity-free one-shot input', () => {
    const subject = options([
      { role: 'user', content: [{ type: 'text', text: 'Time sampled while preparing turn 1, step 1: now' }] },
      { role: 'user', content: [{ type: 'text', text: 'legacy prompt' }] },
    ])
    expect(latestPrompt(subject)).toBe('legacy prompt')
  })
})
