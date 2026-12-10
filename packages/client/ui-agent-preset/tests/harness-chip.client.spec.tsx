// @vitest-environment jsdom
/** Unit tests for HarnessChip, AgentPresetSeat hiding on external harnesses, and AgentPresetLabel harness badges. */
import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bindSnapshotSelector } from '@deepseek-ai/dsh-client-test-runtime'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { AgentPresetLabel, type AgentPresetLabelProps } from '../src/client/AgentPresetLabel.tsx'
import { AgentPresetSeat, type AgentPresetSeatProps } from '../src/client/AgentPresetSeat.tsx'
import { HARNESSES, HarnessChip } from '../src/client/HarnessChip.tsx'
import type { AgentPresetSeatState } from '../src/client/seat-store.ts'
import type { AgentPresetSettingsState } from '../src/client/settings-store.ts'

afterEach(() => { cleanup() })

describe('HarnessChip and external-harness preset hiding', () => {
  it('offers Standard (DSH), Claude Code, Codex, and Antigravity without Echo (dev)', () => {
    expect(HARNESSES.map(entry => entry.id)).toEqual(['standard', 'claude-code', 'codex', 'antigravity'])
    const selected = createSnapshotStore('standard')
    const stage = vi.fn((next: string) => { selected.set(next) })
    const start = vi.fn()
    const view = render(
      <HarnessChip
        useSelectedHarness={bindSnapshotSelector(selected)}
        stage={stage}
        start={start}
      />,
    )
    const select = view.getByLabelText('Agent harness') as HTMLSelectElement
    expect(select.value).toBe('standard')
    fireEvent.change(select, { target: { value: 'antigravity' } })
    expect(stage).toHaveBeenCalledWith('antigravity')
    expect(start).toHaveBeenCalledWith('antigravity')
  })

  it('hides AgentPresetSeat when an external harness is selected and shows it for standard', () => {
    const seatStore = createSnapshotStore<AgentPresetSeatState>({
      options: [{ id: 'standard', name: 'Standard' }],
      current: 'standard',
      busy: false,
      error: null,
      introduce: false,
    })
    const devTools = createSnapshotStore(true)
    const selectedHarness = createSnapshotStore('claude-code')
    const baseProps = {
      sessionId: undefined,
      useSessionRetainInfo: () => true,
      load: vi.fn(async () => {}),
      select: vi.fn(async () => undefined),
      dismissRefusal: vi.fn(),
      introduced: vi.fn(),
      useAgentPresetSeat: bindSnapshotSelector(seatStore),
      useDeveloperTools: bindSnapshotSelector(devTools),
      useSelectedHarness: bindSnapshotSelector(selectedHarness),
      t: (key: string) => key,
    } as never as AgentPresetSeatProps

    const hidden = render(<AgentPresetSeat {...baseProps} />)
    expect(hidden.container.textContent).toBe('')
    hidden.unmount()

    selectedHarness.set('standard')
    const shown = render(<AgentPresetSeat {...baseProps} />)
    expect(shown.container.textContent).toContain('Standard')
  })

  it('renders the external harness label in the session header instead of DSH preset name', () => {
    const sid = brandString<SessionId>('s-cc')
    const presetsStore = createSnapshotStore<AgentPresetSettingsState>({
      status: 'ready',
      error: null,
      options: [{ id: 'standard', name: 'Standard' }],
    })
    const useSessions = <T,>(selector: (state: { byId: Record<string, unknown> }) => T): T => selector({
      byId: {
        [sid]: {
          projectionValues: {
            agentPreset: 'standard',
            modelSelection: { next: { provider: 'harness-claude', model: 'default' }, lastUsed: null },
          },
        },
      },
    })
    const props = {
      sessionId: sid,
      useSessions,
      useAgentPresets: bindSnapshotSelector(presetsStore),
      load: vi.fn(async () => {}),
      t: (key: string) => key,
    } as never as AgentPresetLabelProps
    const view = render(<AgentPresetLabel {...props} />)
    expect(view.container.textContent).toContain('Claude Code')
    expect(view.container.textContent).not.toContain('Standard')
  })
})
