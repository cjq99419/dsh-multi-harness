/**
 * Permission preset mapping, approval formatting, and AskUserQuestion bridging
 * for external harness drivers hosted inside the native DSH agent loop.
 *
 * @module @deepseek-ai/dsh-agent-loop/harness-permissions
 */
import type { NativeApprovalRequest } from './native-harness-adapter.ts'

/** Minimal structural shape of one DSH user-question item for external harness bridging. */
export interface BridgedUserQuestionItem {
  readonly id: string
  readonly question: string
  readonly header?: string
  readonly options?: { readonly label: string; readonly description?: string }[]
  readonly multiSelect?: boolean
}

/** Minimal structural shape of one DSH user-question answer batch. */
export interface BridgedUserQuestionAnswer {
  readonly answers: readonly {
    readonly id: string
    readonly selected: readonly string[]
    readonly custom?: string
  }[]
}

/** Parsed Claude Code AskUserQuestion payload ready for DSH user-questions. */
export interface ParsedAskUserQuestionPayload {
  readonly items: BridgedUserQuestionItem[]
  readonly questionTextById: ReadonlyMap<string, string>
  readonly rawInput: Readonly<Record<string, unknown>>
}

/**
 * Map a DSH permission preset to Claude Code's native PermissionMode.
 * @param preset - Current DSH permission preset (`read-only`, `workspace-write`, `danger-full-access`, `auto`, or `custom`).
 * @returns The matching Claude Agent SDK permission mode.
 */
export function claudePermissionModeFor(preset: string | undefined): string {
  switch (preset) {
    case 'danger-full-access':
      return 'bypassPermissions'
    case 'workspace-write':
      return 'acceptEdits'
    case 'read-only':
      return 'plan'
    case 'auto':
      return 'auto'
    default:
      return 'default'
  }
}

/**
 * Map a DSH permission preset to Codex CLI's sandbox permission mode.
 * @param preset - Current DSH permission preset.
 * @returns The matching Codex driver permission mode.
 */
export function codexPermissionModeFor(preset: string | undefined): string {
  switch (preset) {
    case 'danger-full-access':
      return 'danger-full-access'
    case 'read-only':
      return 'read-only'
    default:
      return 'workspace-write'
  }
}

/**
 * Map a DSH permission preset to Antigravity CLI's execution mode.
 * @param preset - Current DSH permission preset.
 * @returns The matching Antigravity driver permission mode.
 */
export function antigravityPermissionModeFor(preset: string | undefined): string {
  switch (preset) {
    case 'danger-full-access':
      return 'bypassPermissions'
    case 'read-only':
      return 'plan'
    case 'auto':
      return 'auto'
    default:
      return 'accept-edits'
  }
}

function asRecord(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Readonly<Record<string, unknown>>
    : undefined
}

function truncateText(text: string, maxLength = 220): string {
  const normalized = text.replace(/\s+/gu, ' ').trim()
  return normalized.length > maxLength ? `${normalized.slice(0, maxLength - 1)}…` : normalized
}

function summarizeToolInput(toolName: string, input: unknown): string | undefined {
  const record = asRecord(input)
  if (record === undefined) return undefined
  if (typeof record.command === 'string' && record.command.trim() !== '') {
    const desc = typeof record.description === 'string' && record.description.trim() !== ''
      ? `${truncateText(record.description, 80)}: `
      : ''
    return `${desc}${truncateText(record.command, 200)}`
  }
  const pathField = record.file_path ?? record.notebook_path ?? record.path
  if (typeof pathField === 'string' && pathField.trim() !== '') {
    return truncateText(pathField, 200)
  }
  if (typeof record.url === 'string' && record.url.trim() !== '') {
    return truncateText(record.url, 200)
  }
  if (typeof record.query === 'string' && record.query.trim() !== '') {
    return truncateText(record.query, 200)
  }
  if (toolName === 'ExitPlanMode') {
    return 'Exit plan mode and begin implementation'
  }
  return undefined
}

/**
 * Build a concise, actionable approval reason describing the exact external tool request.
 * @param request - External harness approval request carrying tool name, input, and optional driver description.
 * @returns Human-readable reason shown in the DSH approval card and audit log.
 */
export function formatHarnessApprovalReason(request: NativeApprovalRequest): string {
  const summary = summarizeToolInput(request.name, request.input)
  const description = request.description?.trim()
  if (summary !== undefined && description !== undefined && description !== '' && !description.includes(summary)) {
    return `${description} (${request.name}: ${summary})`
  }
  if (summary !== undefined) {
    return `Claude Code · ${request.name}: ${summary}`
  }
  if (description !== undefined && description !== '') {
    return description
  }
  return `Claude Code requests permission to run ${request.name}`
}

/**
 * Parse a Claude Code `AskUserQuestion` tool input into DSH `userQuestions.ask()` items.
 * @param input - Raw `AskUserQuestion` tool input object from Claude Agent SDK.
 * @returns Parsed DSH question items and id-to-question lookup, or `undefined` when malformed.
 */
export function parseClaudeAskUserQuestions(input: unknown): ParsedAskUserQuestionPayload | undefined {
  const record = asRecord(input)
  if (record === undefined || !Array.isArray(record.questions) || record.questions.length === 0) return undefined
  const items: BridgedUserQuestionItem[] = []
  const questionTextById = new Map<string, string>()
  for (let index = 0; index < record.questions.length; index++) {
    const entry = asRecord(record.questions[index])
    if (entry === undefined || typeof entry.question !== 'string' || entry.question.trim() === '') return undefined
    const id = `cc-q-${String(index + 1)}`
    const questionText = entry.question
    questionTextById.set(id, questionText)
    const rawOptions = Array.isArray(entry.options) ? entry.options : undefined
    const options = rawOptions
      ?.map((option) => {
        const optionRecord = asRecord(option)
        if (optionRecord === undefined || typeof optionRecord.label !== 'string' || optionRecord.label.trim() === '') {
          return undefined
        }
        return {
          label: optionRecord.label,
          ...(typeof optionRecord.description === 'string' && optionRecord.description.trim() !== ''
            ? { description: optionRecord.description }
            : {}),
        }
      })
      .filter((option): option is { label: string; description?: string } => option !== undefined)
    items.push({
      id,
      question: questionText,
      ...(typeof entry.header === 'string' && entry.header.trim() !== '' ? { header: entry.header } : {}),
      ...(options !== undefined && options.length > 0 ? { options } : {}),
      ...(entry.multiSelect === true ? { multiSelect: true } : {}),
    })
  }
  return { items, questionTextById, rawInput: record }
}

/**
 * Convert DSH `userQuestions.ask()` answers into Claude Code's `AskUserQuestion` `updatedInput`.
 * @param parsed - Previously parsed question payload.
 * @param answer - Structured answer batch returned by DSH `userQuestions`.
 * @returns Updated tool input carrying the `answers` map keyed by question text.
 */
export function buildClaudeAskUserAnswers(
  parsed: ParsedAskUserQuestionPayload,
  answer: BridgedUserQuestionAnswer,
): Readonly<Record<string, unknown>> {
  const answers: Record<string, string> = {}
  for (const item of answer.answers) {
    const questionText = parsed.questionTextById.get(item.id)
    if (questionText === undefined) continue
    const parts = [
      ...item.selected.map(value => value.trim()).filter(value => value !== ''),
      ...(item.custom !== undefined && item.custom.trim() !== '' ? [item.custom.trim()] : []),
    ]
    if (parts.length > 0) answers[questionText] = parts.join(', ')
  }
  return { ...parsed.rawInput, answers }
}
