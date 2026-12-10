/** Prompt extraction shared by the external harness model adapters. */

import type { GenerateOptions, RequestMessage, TextBlock } from '@deepseek-ai/dsh-llm'

/** Runtime context that is not the human's prompt. */
export function isInjectedContext(text: string): boolean {
  const trimmed = text.trim()
  return trimmed === ''
    || trimmed.startsWith('<system-reminder>')
    || trimmed.includes('available_skills')
    || trimmed.includes('Time sampled')
    || trimmed.includes('Browser time zone')
    || trimmed.includes('Elapsed since the preceding')
    || trimmed.includes('Generate the session title')
}

export function textOf(message: RequestMessage): string {
  const content = message.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block): block is TextBlock => block !== null && typeof block === 'object' && block.type === 'text')
    .map(block => block.text)
    .join('\n')
}

/**
 * The visible human prompt. Messages DSH injects for its own native loop
 * (runtime snapshots, hooks, time context, skill/agent instructions) carry
 * their producer's source kind, so they never reach an external harness.
 */
export function latestPrompt(options: GenerateOptions): string {
  const userMessages = options.messages.filter(message => message.role === 'user')
  const humanMessages = userMessages.filter(message => message.source?.kind === 'user')
  const texts = (humanMessages.length > 0 ? humanMessages : userMessages).map(textOf)
  return [...texts].reverse().find(text => !isInjectedContext(text)) ?? ''
}

/** One readable title from the session-title request's JSON human messages. */
export function titleFrom(prompt: string): string {
  const match = /"text"\s*:\s*"((?:[^"\\]|\\.){1,120})"/.exec(prompt)
  if (match === null) return 'Harness 会话'
  try {
    return JSON.parse(`"${match[1] ?? ''}"`).slice(0, 30) || 'Harness 会话'
  } catch {
    return 'Harness 会话'
  }
}
