import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ompSubagentStore } from '../../omp/ompSubagentStore'
import { SubagentPanel } from './SubagentPanel'
import { layoutStore } from '../../store/layoutStore'
import { serverStore } from '../../store/serverStore'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }))
vi.mock('./SubagentChat', () => ({ SubagentChat: ({ entry }: { entry: { run?: { id: string; transcript: { text?: string }[] } } }) =>
  <div data-testid="selected-transcript">{entry.run?.id}{entry.run?.transcript.map(item => item.text).join('\n')}</div> }))

beforeEach(() => {
  ompSubagentStore.clearAll()
  for (const position of ['right', 'bottom'] as const) {
    for (const tab of layoutStore.getTabsForPosition(position)) if (tab.type === 'subagents') layoutStore.removeTab(tab.id)
  }
})
describe('subagent sidebar', () => {
  it('opens independent detail tabs, reuses them, and keeps output bound to its parent', async () => {
    ompSubagentStore.applyLifecycle('parent', { id: 'First', parentToolCallId: 'task', index: 0, status: 'started' })
    ompSubagentStore.applyLifecycle('parent', { id: 'Second', parentToolCallId: 'task', index: 1, status: 'started' })
    ompSubagentStore.applyLifecycle('other', { id: 'OtherSession', status: 'started' })
    const view = render(<SubagentPanel sessionId="parent" />)
    expect(screen.queryByText('OtherSession')).not.toBeInTheDocument()
    expect(screen.queryByTestId('selected-transcript')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Second/ }))
    const second = layoutStore.getActiveTab('right')!
    fireEvent.click(screen.getByRole('button', { name: /First/ }))
    const first = layoutStore.getActiveTab('right')!
    expect(first.id).not.toBe(second.id)
    fireEvent.click(screen.getByRole('button', { name: /Second/ }))
    expect(layoutStore.getActiveTab('right')?.id).toBe(second.id)
    expect(layoutStore.getTabsForPosition('right').filter(tab => tab.subagent)).toHaveLength(2)
    view.rerender(<SubagentPanel sessionId={second.subagent!.sessionId} target={second.subagent} />)
    act(() => ompSubagentStore.applyEvent('parent', { id: 'Second', event: { type: 'message_end', message: { role: 'assistant', content: 'Reading the source now' } } }))
    await waitFor(() => expect(screen.getByTestId('selected-transcript')).toHaveTextContent('Reading the source now'))
    view.rerender(<SubagentPanel sessionId="other" />)
    expect(screen.queryByRole('button', { name: /Second/ })).not.toBeInTheDocument()
    expect(screen.queryByTestId('selected-transcript')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /OtherSession/ })).toBeInTheDocument()
    view.rerender(<SubagentPanel sessionId={second.subagent!.sessionId} target={second.subagent} />)
    expect(screen.getByTestId('selected-transcript')).toHaveTextContent('Reading the source now')
    act(() => layoutStore.removeTab(second.id))
    expect(layoutStore.getActiveTab('right')?.id).toBe(first.id)
  })

  it('does not read a different backend through an old detail tab', () => {
    ompSubagentStore.applyLifecycle('parent', { id: 'SameName', status: 'started' })
    render(<SubagentPanel sessionId="parent" target={{ sessionId: 'parent', id: 'SameName', generation: serverStore.getActiveServerGeneration() - 1 }} />)
    expect(screen.queryByTestId('selected-transcript')).not.toBeInTheDocument()
    expect(screen.getByText('task.sidebar.unavailable')).toBeInTheDocument()
  })
})
