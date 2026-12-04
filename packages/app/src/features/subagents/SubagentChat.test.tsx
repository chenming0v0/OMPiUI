import { forwardRef } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from '../../i18n'
import type { PiTimelineItem } from '../../omp/domain'
import type { Model, Api } from '../../omp/vendor/pi-ai'
import { deriveTaskOutcome } from '../../omp/taskOutcome'
import { pendingSendStore } from '../pi-chat/pendingSendStore'
import { SubagentChat } from './SubagentChat'
import type { SubagentPanelEntry } from './subagentPanelData'

const mocks = vi.hoisted(() => ({
  steer: vi.fn(), send: vi.fn(), refresh: vi.fn(), childId: '',
  model: 'provider/child-model', items: [] as PiTimelineItem[],
  models: [
    { provider: 'provider', id: 'child-model', name: 'Child display name', input: ['text'] },
    { provider: 'provider', id: 'new-child-model', name: 'Updated display name', input: ['text'] },
  ] as Model<Api>[],
}))
vi.mock('../../omp/transport', () => ({ steerOmpSubagent: mocks.steer, getPiCommandCompletions: vi.fn().mockResolvedValue([]) }))
vi.mock('../../omp/controllers', () => ({ sendPiUserMessage: mocks.send, abortAndPrompt: vi.fn(), abortPiOperation: vi.fn(), setPiThinkingLevel: vi.fn() }))
vi.mock('../../omp/hooks', () => ({ usePiModels: () => ({ models: mocks.models }), usePiSessionRuntimeState: () => null, usePiBranchData: () => null, useFocusedSessionId: () => mocks.childId }))
vi.mock('../../omp/capabilities', () => ({ usePiCapabilities: () => ({ promptSteer: true, promptFollowUp: true }) }))
vi.mock('../chat/input/InputFooter', () => ({ InputFooter: () => null }))
vi.mock('../chat/chatViewport', () => {
  const viewport = { presentation: { isCompact: false }, interaction: { enableCollapsedInputDock: false } }
  return { useChatViewport: () => viewport, useChatViewportSelect: (selector: (value: typeof viewport) => unknown) => selector(viewport) }
})
vi.mock('./useSubagentConversation', () => ({ useSubagentConversation: () => ({
  childSessionId: mocks.childId, model: mocks.model, items: mocks.items, loading: false,
  isStreaming: false, refresh: mocks.refresh, hasMoreHistory: false,
}) }))
vi.mock('../chat/ChatArea', () => ({ ChatArea: forwardRef(({ items }: { items: PiTimelineItem[] }, _ref) =>
  <div data-testid="conversation">{items.filter(item => item.kind === 'user_message').map(item =>
    <div key={item.entryId}>{item.blocks.filter(block => block.type === 'text').map(block => block.text).join('')}</div>)}</div>) }))

let sequence = 0
let entry: SubagentPanelEntry
beforeEach(async () => {
  vi.clearAllMocks()
  pendingSendStore.reset()
  mocks.childId = `child-chat-${++sequence}`
  mocks.items = []
  mocks.model = 'provider/child-model'
  mocks.steer.mockResolvedValue(undefined)
  mocks.send.mockResolvedValue(undefined)
  await i18n.changeLanguage('en')
  entry = { key: 'task:0', id: 'Scout', index: 0, title: 'Inspect source', live: true,
    outcome: deriveTaskOutcome({ status: 'running' }),
    run: { id: 'Scout', sessionId: 'parent', agent: 'scout', task: 'Inspect source', status: 'running',
      sessionFile: '/sessions/parent/Scout.jsonl', index: 0, detached: false, transcript: [], startedAt: 1 } }
})
afterEach(() => { cleanup(); pendingSendStore.reset() })

describe('subagent conversation', () => {
  it('sends to the active child once, shows a user bubble, and removes only the acknowledged draft', async () => {
    const { promise, resolve: accept } = Promise.withResolvers<void>()
    mocks.steer.mockReturnValue(promise)
    const view = render(<SubagentChat entry={entry} parentSessionId="parent" />)
    const editor = screen.getByRole('textbox')
    fireEvent.change(editor, { target: { value: 'Please inspect the renderer' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }))
    fireEvent.keyDown(editor, { key: 'Enter' })
    expect(mocks.steer).toHaveBeenCalledTimes(1)
    expect(mocks.steer).toHaveBeenCalledWith('parent', { subagentId: 'Scout', sessionFile: '/sessions/parent/Scout.jsonl', message: 'Please inspect the renderer' })
    expect(mocks.send).not.toHaveBeenCalled()
    expect(screen.getByTestId('conversation')).toHaveTextContent('Please inspect the renderer')
    fireEvent.change(editor, { target: { value: 'A second message still being edited' } })
    await act(async () => { accept() })
    expect(editor).toHaveValue('A second message still being edited')
    mocks.model = 'provider/new-child-model:high'
    view.rerender(<SubagentChat entry={entry} parentSessionId="parent" />)
    expect(screen.getByText('Updated display name')).toBeInTheDocument()
    expect(screen.queryByText('Child display name')).not.toBeInTheDocument()
    expect(screen.queryByText('provider/new-child-model:high')).not.toBeInTheDocument()
  })

  it('keeps the draft after native refusal and does not redirect to another runtime', async () => {
    mocks.steer.mockRejectedValue(new Error('Subagent not running: Scout'))
    render(<SubagentChat entry={entry} parentSessionId="parent" />)
    const editor = screen.getByRole('textbox')
    fireEvent.change(editor, { target: { value: 'Keep this message' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }))
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Subagent not running'))
    expect(editor).toHaveValue('Keep this message')
    expect(screen.getByTestId('conversation')).not.toHaveTextContent('Keep this message')
    expect(mocks.send).not.toHaveBeenCalled()
  })

  it('continues the resolved finished child and does not submit on IME Enter', async () => {
    entry = { ...entry, outcome: deriveTaskOutcome({ status: 'completed' }) }
    render(<SubagentChat entry={entry} parentSessionId="parent" />)
    const editor = screen.getByRole('textbox')
    fireEvent.change(editor, { target: { value: '继续检查' } })
    fireEvent.compositionStart(editor)
    fireEvent.keyDown(editor, { key: 'Enter' })
    expect(mocks.send).not.toHaveBeenCalled()
    fireEvent.compositionEnd(editor)
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }))
    await waitFor(() => expect(editor).toHaveValue(''))
    // 投递方式由 InputBox 按能力选：跟随回复开启时默认 followUp，只有明确选 steer 才插话。
    expect(mocks.send).toHaveBeenCalledWith(mocks.childId, '继续检查', undefined, 'followUp')
    expect(mocks.steer).not.toHaveBeenCalled()
  })
})
