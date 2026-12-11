/**
 * Permission-preset translation, approval reason formatting, and
 * AskUserQuestion bridging between DSH interaction services and external
 * HarnessDriver implementations.
 *
 * @module @deepseek-ai/dsh-harness-runtime/permissions
 */

import type { HarnessApprovalRequest } from '@deepseek-ai/dsh-harness-interface'
import type { AskUserQuestionAnswer, AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions/types'

/**
 * Translate a DSH permission preset name into the driver-native permission mode
 * for a given external harness.
 * @param harness - external driver id (`claude-code`, `codex`, `antigravity`).
 * @param preset - active DSH permission preset name, if any.
 * @returns driver-native permission mode string.
 */
export function permissionModeFor(harness: string, preset: string | undefined): string {
  switch (harness) {
    case 'claude-code':
      switch (preset) {
        case 'danger-full-access':
          return 'bypassPermissions'
        case 'read-only':
          return 'plan'
        case 'workspace-write':
          return 'acceptEdits'
        default:
          return 'default'
      }
    case 'codex':
      switch (preset) {
        case 'danger-full-access':
          return 'danger-full-access'
        case 'read-only':
          return 'read-only'
        default:
          return 'workspace-write'
      }
    case 'antigravity':
      switch (preset) {
        case 'danger-full-access':
          return 'yolo'
        case 'read-only':
          return 'plan'
        case 'workspace-write':
          return 'auto-edit'
        default:
          return 'default'
      }
    default:
      return preset ?? 'default'
  }
}

/**
 * Build a concise, human-readable approval reason from an external driver's
 * approval request.
 * @param request - approval request emitted by a HarnessDriver.
 * @returns formatted reason string suitable for DSH approval cards.
 */
export function formatHarnessApprovalReason(request: HarnessApprovalRequest): string {
  const input = (typeof request.input === 'object' && request.input !== null && !Array.isArray(request.input))
    ? request.input as Record<string, unknown>
    : undefined
  const detailParts: string[] = []
  if (typeof request.description === 'string' && request.description.trim() !== '') {
    detailParts.push(request.description.trim())
  }
  const command = input?.['command']
  const filePath = input?.['file_path'] ?? input?.['path']
  const url = input?.['url']
  if (typeof command === 'string' && command.trim() !== '') {
    detailParts.push(`Command: ${truncate(command.trim(), 240)}`)
  } else if (typeof filePath === 'string' && filePath.trim() !== '') {
    detailParts.push(`Path: ${truncate(filePath.trim(), 240)}`)
  } else if (typeof url === 'string' && url.trim() !== '') {
    detailParts.push(`URL: ${truncate(url.trim(), 240)}`)
  } else if (input !== undefined && detailParts.length === 0) {
    try {
      const serialized = JSON.stringify(input)
      if (serialized !== '{}') {
        detailParts.push(truncate(serialized, 240))
      }
    } catch {
      // Non-serializable input falls back to the tool name below.
    }
  }
  return detailParts.length > 0 ? detailParts.join('\n') : `Run ${request.name}`
}

function truncate(text: string, maxLen: number): string {
  return text.length > maxLen ? `${text.slice(0, maxLen - 1)}…` : text
}

/** Parsed Claude Code AskUserQuestion payload ready for DSH `userQuestions.ask()`. */
export interface ParsedClaudeAskUserQuestions {
  readonly items: AskUserQuestionItem[]
  readonly questionById: ReadonlyMap<string, string>
  readonly rawInput: Readonly<Record<string, unknown>>
}

/**
 * Parse a Claude Code `AskUserQuestion` tool input into DSH `AskUserQuestionItem[]`.
 * @param input - raw tool input from Claude Code's approval request.
 * @returns parsed questions, or undefined when the payload is not a valid AskUserQuestion request.
 */
export function parseClaudeAskUserQuestions(input: unknown): ParsedClaudeAskUserQuestions | undefined {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return undefined
  const record = input as Record<string, unknown>
  const rawQuestions = record['questions']
  if (!Array.isArray(rawQuestions) || rawQuestions.length === 0) return undefined
  const items: AskUserQuestionItem[] = []
  const questionById = new Map<string, string>()
  for (let i = 0; i < rawQuestions.length; i++) {
    const entry: unknown = rawQuestions[i]
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue
    const q = entry as Record<string, unknown>
    const questionText = typeof q['question'] === 'string' ? q['question'].trim() : ''
    if (questionText === '') continue
    const id = `q_${i}`
    const header = typeof q['header'] === 'string' && q['header'].trim() !== '' ? q['header'].trim() : undefined
    const multiSelect = q['multiSelect'] === true
    const rawOptions = Array.isArray(q['options']) ? q['options'] : undefined
    const options = rawOptions?.flatMap((opt) => {
      if (typeof opt !== 'object' || opt === null || Array.isArray(opt)) return []
      const rec = opt as Record<string, unknown>
      const label = typeof rec['label'] === 'string' ? rec['label'].trim() : ''
      if (label === '') return []
      const description = typeof rec['description'] === 'string' && rec['description'].trim() !== ''
        ? rec['description'].trim()
        : undefined
      return [{ label, ...(description === undefined ? {} : { description }) }]
    })
    items.push({
      id,
      question: questionText,
      ...(header === undefined ? {} : { header }),
      ...(options === undefined || options.length === 0 ? {} : { options }),
      ...(multiSelect ? { multiSelect: true } : {}),
    })
    questionById.set(id, questionText)
  }
  if (items.length === 0) return undefined
  return { items, questionById, rawInput: record }
}

/**
 * Format a DSH `AskUserQuestionAnswer` back into Claude Code's `updatedInput` payload.
 * @param parsed - parsed original AskUserQuestion payload.
 * @param answer - user's structured answer from `userQuestions.ask()`.
 * @returns updated tool input carrying `answers` keyed by question text.
 */
export function buildClaudeAskUserAnswers(
  parsed: ParsedClaudeAskUserQuestions,
  answer: AskUserQuestionAnswer,
): Record<string, unknown> {
  const answers: Record<string, string> = {}
  for (const item of answer.answers) {
    const questionText = parsed.questionById.get(item.id)
    if (questionText === undefined) continue
    const parts = [...item.selected]
    if (typeof item.custom === 'string' && item.custom.trim() !== '') {
      parts.push(item.custom.trim())
    }
    answers[questionText] = parts.join(', ')
  }
  return { ...parsed.rawInput, answers }
}
