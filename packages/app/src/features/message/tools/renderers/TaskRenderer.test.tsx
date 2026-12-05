// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { SessionNavigationContext } from '../../../../contexts/SessionNavigationContext'
import { piBranchStore, piSessionStateStore } from '../../../../omp/state/index.js'
import type { PiBranchPage } from '../../../../omp/domain/index.js'
import { xdTaskAsyncCall, xdTaskAsyncDelivery, xdTaskAsyncResult } from '../__fixtures__/xdTaskAsyncDispatch'
import { ompSubagentStore } from '../../../../omp/ompSubagentStore'
import type { JsonObject } from '@ompiui/protocol'
import type { PiToolExecution } from '../../../../omp/domain/index.js'
import type { ExtractedToolData } from '../types'
import { buildPersistedSubagentRun, deriveChildSessionFile } from './persistedSubagentRun'
import { TaskHeader, TaskRenderer } from './TaskRenderer'
import { useWorkingChildSessions } from '../../../chat/sidebar/workingChildSessions'
import { SessionChildrenSlot } from '../../../chat/sidebar/SessionChildrenSlot'
import { SubagentPanel } from '../../../subagents/SubagentPanel'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}))
vi.mock('../../../subagents/SubagentChat', () => ({ SubagentChat: () => null }))

const getOmpSubagentMessagesMock = vi.hoisted(() => vi.fn())
vi.mock('../../../../omp/transport/index.js', () => ({
  getOmpSubagentMessages: getOmpSubagentMessagesMock,
}))
const openSubagentSessionMock = vi.hoisted(() => vi.fn())
vi.mock('../../../../omp/controllers/index.js', () => ({
  openSubagentSession: openSubagentSessionMock,
  abortPiOperation: vi.fn(),
}))

vi.mock('../../../../utils/uiDisclosureState', () => ({
  // Respect the caller's fallback: TaskRenderer expands running/failed tasks,
  // ContentBlock keeps its own defaultCollapsed semantics.
  useUiDisclosureState: (key: string, fallback: boolean) => useState(key.includes(':task-body') ? true : fallback),
}))

vi.mock('../../../../contexts', () => ({
  useFullscreen: () => ({
    activeId: null,
    openFullscreen: vi.fn(),
    updateFullscreen: vi.fn(),
    closeFullscreen: vi.fn(),
  }),
  useFullscreenLayer: () => ({ isOpen: false, open: vi.fn(), close: vi.fn() }),
}))

function renderHeader(options: { sessionId?: string } = { sessionId: 'child-session' }) {
  const sessionId = options.sessionId
  const navigateToSession = vi.fn()
  const onToggle = vi.fn()

  render(
    <SessionNavigationContext.Provider
      value={{ navigateToSession, currentSessionId: 'parent-session', currentDirectory: 'E:\\workspace' }}
    >
      <TaskHeader
        agentType="explore"
        description="Inspect the renderer"
        status="completed"
        expanded={false}
        onToggle={onToggle}
        sessionId={sessionId}
      />
    </SessionNavigationContext.Provider>,
  )

  return { navigateToSession, onToggle }
}

describe('TaskHeader', () => {
  it('opens the child session from the jump button', () => {
    const { navigateToSession, onToggle } = renderHeader()

    fireEvent.click(screen.getByRole('button', { name: 'task.openSession' }))

    expect(navigateToSession).toHaveBeenCalledWith('child-session', 'E:\\workspace')
    expect(onToggle).not.toHaveBeenCalled()
  })

  it('also opens the child session from the agent badge', () => {
    const { navigateToSession, onToggle } = renderHeader()

    fireEvent.click(screen.getByRole('button', { name: 'explore' }))

    expect(navigateToSession).toHaveBeenCalledWith('child-session', 'E:\\workspace')
    expect(onToggle).not.toHaveBeenCalled()
  })

  it('uses the title and its remaining row space to toggle details', () => {
    const { navigateToSession, onToggle } = renderHeader()
    const titleButton = screen.getByRole('button', { name: /Inspect the renderer/ })

    expect(titleButton).toHaveClass('flex-1')
    fireEvent.click(titleButton)

    expect(onToggle).toHaveBeenCalledOnce()
    expect(navigateToSession).not.toHaveBeenCalled()
  })

  it('hides the jump button until a child session exists', () => {
    const { onToggle } = renderHeader({ sessionId: undefined })

    expect(screen.queryByRole('button', { name: 'task.openSession' })).not.toBeInTheDocument()
    expect(screen.getByText('explore').tagName).toBe('SPAN')
    expect(onToggle).not.toHaveBeenCalled()
  })

  it('keeps navigation independent from disclosure when onOpenSession is provided', () => {
    const onOpenSession = vi.fn()
    const onToggle = vi.fn()
    render(<TaskHeader agentType="scout" description="Read the project" status="completed" expanded={false} onToggle={onToggle} onOpenSession={onOpenSession} />)
    fireEvent.click(screen.getByRole('button', { name: 'task.openSession' }))
    fireEvent.click(screen.getByRole('button', { name: 'scout' }))
    expect(onOpenSession).toHaveBeenCalledTimes(2)
    expect(onToggle).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Read the project' }))
    expect(onToggle).toHaveBeenCalledOnce()
    expect(onOpenSession).toHaveBeenCalledTimes(2)
  })
})

// ============================================
// 落盘回退：注册表为空时从持久化 result.details 重建 run，
// 转录从子会话文件（subagent.messages 磁盘兜底）读回
// ============================================

const noopData: ExtractedToolData = {}

function completedTaskExecution(): PiToolExecution {
  return {
    call: {
      type: 'toolCall',
      id: 'call-task-1',
      name: 'task',
      arguments: { agent: 'scout', task: '读 README' },
    },
    result: {
      role: 'toolResult',
      toolCallId: 'call-task-1',
      toolName: 'task',
      content: [{ type: 'text', text: 'done' }],
      isError: false,
      timestamp: 1_791_000_000_000,
      details: {
        results: [{
          index: 0,
          id: 'ReadmeScout',
          agent: 'scout',
          description: 'Summarize the project from README.md',
          exitCode: 0,
          outputPath: 'C:\\sessions\\proj\\2026-parent\\ReadmeScout.md',
        }],
      },
    },
  }
}

function renderTask(execution: PiToolExecution, navigateToSession = vi.fn()) {
  return render(
    <SessionNavigationContext.Provider
      value={{ navigateToSession, currentSessionId: 'parent-session', currentDirectory: 'C:\\proj' }}
    >
      <TaskRenderer execution={execution} partKey="p1" data={noopData} onFullscreenChange={vi.fn()} />
    </SessionNavigationContext.Provider>,
  )
}

describe('persisted subagent fallback', () => {
  beforeEach(() => {
    getOmpSubagentMessagesMock.mockReset().mockResolvedValue({ messages: [] })
    piSessionStateStore.clearAll()
    ompSubagentStore.clearAll()
    openSubagentSessionMock.mockReset()
  })
  it('keeps left active rows, existing badge colors and right catalog in sync through observations and reconnect', async () => {
    const execution: PiToolExecution = { call: { type: 'toolCall', id: 'observed-task', name: 'task',
      arguments: { tasks: [{ name: 'Scout', agent: 'scout', task: 'Inspect source' }] } }, startedAt: 1 }
    const parent = { id: 'parent-session', title: 'Parent', directory: 'C:/proj', createdAt: 1, updatedAt: 1 }
    function Surfaces() {
      const working = useWorkingChildSessions()
      return <SessionNavigationContext.Provider value={{ navigateToSession: vi.fn(), currentSessionId: parent.id, currentDirectory: parent.directory }}>
        <aside data-testid="working-children"><SessionChildrenSlot parentSession={parent} selectedSessionId={parent.id}
          children={working.get(parent.id)} onSelect={vi.fn()} /></aside>
        <TaskRenderer execution={execution} partKey="observed" data={noopData} />
        <SubagentPanel sessionId={parent.id} />
      </SessionNavigationContext.Provider>
    }
    const identity = { id: 'Scout', rootSessionId: parent.id, runId: 'native:Scout:1', parentToolCallId: execution.call.id,
      sessionFile: 'C:/sessions/parent/Scout.jsonl', agent: 'scout', observationEpoch: 'observer', observationId: 'child' }
    ompSubagentStore.applyObservation(parent.id, { ...identity, observationSequence: 1, activityVersion: 1,
      activity: 'running', pendingAsync: false, status: 'running', identityAmbiguous: false })
    render(<Surfaces />)
    const badge = () => within(screen.getByTestId('task-slot')).getByRole('button', { name: 'scout', exact: true })
    const left = screen.getByTestId('working-children')
    expect(left.querySelector('.bg-success-100.animate-ping')).not.toBeNull()
    expect(badge()).toHaveClass('bg-accent-main-100/20', 'text-accent-main-100')
    expect(screen.getByRole('list', { name: 'task.sidebar.active' })).toHaveTextContent('task.outcome.execution.running')
    act(() => ompSubagentStore.applyObservation(parent.id, { ...identity, observationSequence: 2, activityVersion: 2,
      activity: 'idle', pendingAsync: true, status: 'pending' }))
    await waitFor(() => expect(screen.getByRole('list', { name: 'task.sidebar.active' })).toHaveTextContent('task.outcome.execution.pending'))
    expect(left.querySelector('.bg-success-100')).not.toBeNull()
    const terminal = { ...identity, observationSequence: 3, activityVersion: 3,
      activity: 'idle', pendingAsync: false, status: 'completed', identityAmbiguous: false }
    act(() => ompSubagentStore.applyObservation(parent.id, terminal))
    await waitFor(() => expect(screen.getByTestId('task-slot')).toHaveAttribute('data-status', 'completed'))
    expect(left).toBeEmptyDOMElement()
    expect(badge()).toHaveClass('bg-accent-secondary-100/20', 'text-accent-secondary-100')
    expect(screen.getByRole('list', { name: 'task.sidebar.finished' })).toHaveTextContent('task.outcome.execution.completed')
    act(() => { ompSubagentStore.clearAll(); ompSubagentStore.applySnapshot(parent.id, [terminal], true) })
    await waitFor(() => expect(badge()).toHaveClass('bg-accent-secondary-100/20'))
    expect(left).toBeEmptyDOMElement()
    act(() => ompSubagentStore.applyObservation(parent.id, { ...identity, runId: 'native:Scout:2',
      observationSequence: 4, activityVersion: 4, isFollowUp: true, identityAmbiguous: true, activity: 'running', pendingAsync: false, status: 'running' }))
    await waitFor(() => expect(screen.getByTestId('task-slot')).toHaveAttribute('data-status', 'running'))
    act(() => ompSubagentStore.applyObservation(parent.id, terminal))
    expect(badge()).toHaveClass('bg-accent-main-100/20')
    expect(left.querySelector('.bg-success-100')).not.toBeNull()
    expect(screen.getByRole('list', { name: 'task.sidebar.active' })).toHaveTextContent('task.outcome.execution.running')
  })
  it('does not load or animate a child for an unstarted task proposal', () => {
    piSessionStateStore.setState('parent-session', { sessionFile: 'C:/sessions/parent.jsonl', isIdle: true })
    const { container } = renderTask({ call: { type: 'toolCall', id: 'queued-task', name: 'task',
      arguments: { tasks: [{ name: 'QueuedScout', agent: 'scout', task: 'Inspect files' }] } } })
    expect(screen.getByTestId('task-slot')).toHaveAttribute('data-status', 'pending')
    expect(screen.queryByText('toolPart.pending')).not.toBeInTheDocument()
    expect(screen.queryByText('task.error')).not.toBeInTheDocument()
    expect(screen.queryByText('task.waitingForResponse')).not.toBeInTheDocument()
    expect(getOmpSubagentMessagesMock).not.toHaveBeenCalled()
    expect(container.querySelector('.animate-spin, .animate-pulse')).toBeNull()
  })

  it('shows a rejected native batch error without waiting for a nonexistent child', () => {
    const error = 'Missing `context`. Provide the shared background for this batch — goal, constraints, and any contract the tasks share.'
    piSessionStateStore.setState('parent-session', { sessionFile: 'C:/sessions/parent.jsonl', isIdle: true, isStreaming: false })
    renderTask({
      call: { type: 'toolCall', id: 'rejected-task', name: 'task', arguments: { tasks: [{ name: 'NeverSpawned', task: 'Rejected before child launch', solutionSpace: 'one rejected request' }] } },
      result: { role: 'toolResult', toolCallId: 'rejected-task', toolName: 'task',
        content: [{ type: 'text', text: error }], isError: true,
        details: { results: [], progress: [], totalDurationMs: 0 }, timestamp: 1_791_000_000_000 },
    })
    expect(screen.getByText(error)).toBeInTheDocument()
    expect(screen.queryByText('task.waitingForResponse')).not.toBeInTheDocument()
    expect(getOmpSubagentMessagesMock).not.toHaveBeenCalled()
  })

  it('restores all ten interrupted child transcripts without a task result', async () => {
    piSessionStateStore.setState('parent-session', {
      sessionFile: 'C:/sessions/parent.jsonl', isIdle: true, isStreaming: false,
    })
    getOmpSubagentMessagesMock.mockImplementation((_sessionId, { sessionFile }) => Promise.resolve({
      messages: [{ role: 'assistant', content: `Recovered ${sessionFile}` }],
    }))
    renderTask({
      startedAt: 7_500,
      call: {
        type: 'toolCall', id: 'interrupted-task', name: 'task',
        arguments: { tasks: Array.from({ length: 10 }, (_, index) => ({ name: `Lane${index}`, agent: 'scout', task: `Review ${index}` })) },
      },
    })
    await waitFor(() => expect(getOmpSubagentMessagesMock).toHaveBeenCalledTimes(10))
    for (let index = 0; index < 10; index++) {
      expect(await screen.findByText(`Recovered C:/sessions/parent/Lane${index}.jsonl`)).toBeInTheDocument()
    }
    expect(screen.queryByText('task.waitingForResponse')).not.toBeInTheDocument()
    expect(screen.getAllByText('task.error')).toHaveLength(10)
  })

  it('derives the child session file from outputPath / parent session file', () => {
    expect(deriveChildSessionFile({ id: 'ReadmeScout', outputPath: 'C:\\dir\\sub\\ReadmeScout.md' }))
      .toBe('C:\\dir\\sub/ReadmeScout.jsonl')
    expect(deriveChildSessionFile({ id: 'ReadmeScout' }, 'C:\\sessions\\proj\\parent.jsonl'))
      .toBe('C:\\sessions\\proj\\parent/ReadmeScout.jsonl')
    expect(deriveChildSessionFile({})).toBeUndefined()
  })

  it('builds a completed read-only run from the persisted result', () => {
    const run = buildPersistedSubagentRun('call-1', { id: 'ReadmeScout', agent: 'scout', exitCode: 0 }, 'C:/x.jsonl', 'parent-session')
    expect(run).toMatchObject({
      parentToolCallId: 'call-1',
      agent: 'scout',
      status: 'completed',
      sessionFile: 'C:/x.jsonl',
      historyLoaded: true,
      detached: false,
      sessionId: 'parent-session',
    })
    const aborted = buildPersistedSubagentRun('call-1', { id: 'a', aborted: true }, undefined, 'parent-session')
    expect(aborted?.status).toBe('aborted')
    expect(buildPersistedSubagentRun('call-1', {}, undefined, 'parent-session')).toBeUndefined()
  })

  it('shows merge failures despite an otherwise successful child exit code', async () => {
    getOmpSubagentMessagesMock.mockResolvedValue({ messages: [] })
    const execution = completedTaskExecution()
    execution.result!.details = { results: [{ id: 'MergeScout', exitCode: 0, mergeError: 'Merge conflicted in src/app.ts', output: 'Analysis finished' }] }
    expect(buildPersistedSubagentRun('call', { id: 'MergeScout', exitCode: 0, mergeError: 'Merge conflicted' }, undefined, 'parent-session')).toMatchObject({ status: 'completed', mergeStatus: 'failed' })
    renderTask(execution)
    expect(await screen.findByText(/Merge conflicted in src\/app.ts/)).toBeInTheDocument()
    expect(screen.getByText('task.error')).toBeInTheDocument()
    expect(screen.queryByText('task.completed')).not.toBeInTheDocument()
  })

  it('marks only the failed sibling as an error in a partially failed batch (#400)', async () => {
    getOmpSubagentMessagesMock.mockResolvedValue({ messages: [] })
    const execution = completedTaskExecution()
    execution.call.arguments = { tasks: [
      { name: 'GoodScout', agent: 'scout', task: 'Read README' },
      { name: 'BadReview', agent: 'reviewer', task: 'Review security' },
    ] }
    execution.result!.isError = true
    execution.result!.details = { results: [
      { index: 0, id: 'GoodScout', agent: 'scout', outputPath: 'C:/sessions/parent/GoodScout.md', exitCode: 0, output: 'Good output' },
      { index: 1, id: 'BadReview', agent: 'reviewer', outputPath: 'C:/sessions/parent/BadReview.md', exitCode: 1, error: 'Reviewer crashed' },
    ] }
    renderTask(execution)
    expect(await screen.findByText(/Reviewer crashed/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'scout' })).toHaveClass('text-accent-secondary-100')
    expect(screen.getAllByTestId('task-slot')[0]).toHaveAttribute('data-status', 'completed')
    expect(screen.getByRole('button', { name: 'reviewer' })).toHaveClass('text-danger-100')
    expect(screen.getByRole('button', { name: 'scout' })).not.toHaveClass('text-danger-100')
  })

  it('shows the disk transcript instead of the waiting placeholder after reopen', async () => {
    piSessionStateStore.setState('parent-session', {
      sessionFile: 'C:\\sessions\\proj\\2026-parent.jsonl',
    } as JsonObject)
    getOmpSubagentMessagesMock.mockResolvedValue({
      messages: [
        { role: 'user', content: 'Complete assignment thoroughly' },
        { role: 'assistant', content: [{ type: 'text', text: 'OMPiUI 摘要文本' }] },
      ],
    })

    renderTask(completedTaskExecution())

    // 转录从磁盘回填：占位符消失，子会话内容可见
    await waitFor(() => {
      expect(screen.queryByText('task.waitingForResponse')).not.toBeInTheDocument()
    })
    expect(await screen.findByText('OMPiUI 摘要文本')).toBeInTheDocument()
    expect(getOmpSubagentMessagesMock).toHaveBeenCalledWith(
      'parent-session',
      { sessionFile: 'C:\\sessions\\proj\\2026-parent/ReadmeScout.jsonl' },
      expect.any(AbortSignal),
    )
    expect(screen.getByRole('button', { name: 'scout' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'ReadmeScout · Summarize the project from README.md' })).toBeInTheDocument()
  })

  it('renders disk tool results in compact rows while preserving assistant text between them', async () => {
    getOmpSubagentMessagesMock.mockResolvedValue({
      messages: [
        { role: 'toolResult', toolName: 'read', content: [] },
        { role: 'toolResult', toolName: 'grep', content: [] },
        { role: 'assistant', content: 'Now checking the build' },
        { role: 'toolResult', toolName: 'bash', content: [], isError: true },
      ],
    })

    renderTask(completedTaskExecution())
    const read = await screen.findByTitle('read')
    const grep = screen.getByTitle('grep')
    const bash = screen.getByTitle('bash')
    expect(read.parentElement).toBe(grep.parentElement)
    expect(read.parentElement).toHaveClass('flex', 'flex-wrap')
    expect(bash.parentElement).not.toBe(read.parentElement)
    expect(bash).toHaveClass('text-danger-100')
    const rows = read.parentElement!.parentElement!.parentElement!
    expect(Array.from(rows.children).map(node => node.textContent)).toEqual([
      'ReadGrep', 'Now checking the buildBash',
    ])
  })

  it('maps out-of-order persisted siblings to their own names, transcripts and destinations', async () => {
    const execution = completedTaskExecution()
    execution.call.arguments = { tasks: [
      { name: 'ReadmeScout', agent: 'scout', task: 'Read README' },
      { name: 'SecurityReview', agent: 'reviewer', task: 'Review security' },
    ] }
    execution.result!.details = { results: [
      { index: 1, id: 'SecurityReview', agent: 'reviewer', outputPath: 'C:/sessions/parent/SecurityReview.md', exitCode: 0 },
      { index: 0, id: 'ReadmeScout', agent: 'scout', outputPath: 'C:/sessions/parent/ReadmeScout.md', exitCode: 0 },
    ] }
    getOmpSubagentMessagesMock.mockImplementation((_parent, { sessionFile }) => Promise.resolve({ messages: [
      { role: 'assistant', content: [{ type: 'text', text: sessionFile.includes('ReadmeScout') ? 'README findings' : 'Security findings' }] },
    ] }))
    openSubagentSessionMock.mockImplementation((_directory, file) => Promise.resolve({
      id: file.includes('ReadmeScout') ? 'child-readme' : 'child-security',
      directory: 'C:\\proj',
    }))
    const navigate = vi.fn()
    renderTask(execution, navigate)
    expect(screen.getByRole('button', { name: 'ReadmeScout' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'SecurityReview' })).toBeInTheDocument()
    expect(await screen.findByText('README findings')).toBeInTheDocument()
    expect(await screen.findByText('Security findings')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'scout' }))
    await waitFor(() => expect(navigate).toHaveBeenLastCalledWith('child-readme', 'C:\\proj'))
    fireEvent.click(screen.getAllByRole('button', { name: 'task.openSession' })[1])
    await waitFor(() => expect(navigate).toHaveBeenLastCalledWith('child-security', 'C:\\proj'))
  })

  it('never assigns the only live run to its not-yet-started sibling', () => {
    ompSubagentStore.applyLifecycle('parent-session', { id: 'first', parentToolCallId: 'batch-live', index: 0, agent: 'scout', status: 'started', sessionFile: 'C:/sessions/parent/first.jsonl' })
    getOmpSubagentMessagesMock.mockResolvedValue({ messages: [] })
    renderTask({ call: { type: 'toolCall', id: 'batch-live', name: 'task', arguments: { tasks: [
      { name: 'First', agent: 'scout', task: 'Read first' }, { name: 'Second', agent: 'reviewer', task: 'Review second' },
    ] } } })
    expect(screen.getByRole('button', { name: 'scout' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'reviewer' })).not.toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: 'task.openSession' })).toHaveLength(1)
  })

  it('preserves both child transcript nodes while their progress frames alternate', () => {
    for (const [id, index] of [['child-a', 0], ['child-b', 1]] as const) {
      ompSubagentStore.applyLifecycle('parent-session', {
        id, index, parentToolCallId: 'call-task-1', status: 'started',
      })
      ompSubagentStore.applyEvent('parent-session', {
        id, event: { type: 'message_end', message: { role: 'assistant', content: `output from ${id}` } },
      })
    }
    renderTask({ call: completedTaskExecution().call })
    const childA = screen.getByText('output from child-a')
    const childB = screen.getByText('output from child-b')
    for (const id of ['child-a', 'child-b', 'child-a']) {
      act(() => {
        ompSubagentStore.applyProgress('parent-session', {
          id, parentToolCallId: 'call-task-1', progress: { status: 'running', tokens: 42 },
        })
      })
      expect(screen.getByText('output from child-a')).toBe(childA)
      expect(screen.getByText('output from child-b')).toBe(childB)
    }
  })

  it('does not put the wrapping assignment prompt in the task title', () => {
    getOmpSubagentMessagesMock.mockResolvedValue({ messages: [] })
    ompSubagentStore.applyLifecycle('parent-session', {
      id: 'ReadmeScout',
      parentToolCallId: 'call-wrap',
      index: 0,
      agent: 'scout',
      status: 'started',
      sessionFile: 'C:/sessions/parent/ReadmeScout.jsonl',
      description: 'Complete assignment thoroughly:\n\n# Target',
    })
    renderTask({
      call: {
        type: 'toolCall',
        id: 'call-wrap',
        name: 'task',
        arguments: {
          tasks: [{ name: 'ReadmeScout', agent: 'scout', task: 'Complete assignment thoroughly:\n\n# Target' }],
        },
      },
    })
    expect(screen.getByRole('button', { name: 'ReadmeScout' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Complete assignment thoroughly/ })).not.toBeInTheDocument()
  })

  it('shows an opening failure instead of a silent no-op', async () => {
    getOmpSubagentMessagesMock.mockResolvedValue({ messages: [] })
    openSubagentSessionMock.mockRejectedValue(new Error('Child transcript is missing'))
    const navigate = vi.fn()
    renderTask(completedTaskExecution(), navigate)
    fireEvent.click(screen.getByRole('button', { name: 'task.openSession' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Child transcript is missing')
    expect(navigate).not.toHaveBeenCalled()
  })


  it('keeps the waiting placeholder when nothing is persisted', () => {
    renderTask({
      call: { type: 'toolCall', id: 'call-2', name: 'task', arguments: {} },
      result: {
        role: 'toolResult',
        toolCallId: 'call-2',
        toolName: 'task',
        content: [{ type: 'text', text: 'done' }],
        isError: false,
        timestamp: 1_791_000_000_000,
      },
    })
    expect(screen.getByText('task.waitingForResponse')).toBeInTheDocument()
  })

  it('renders write xd://task like a native task with the raw call visible', () => {
    renderTask({ call: { type: 'toolCall', id: 'xd-call', name: 'write', arguments: {
      path: 'xd://task', content: JSON.stringify({ agent: 'scout', tasks: [{ name: 'Fix366BlobImages', task: 'Complete assignment thoroughly.\n# Target\nfix' }] }),
    } }, startedAt: 1, isRunning: true })
    expect(screen.getByRole('button', { name: /Fix366BlobImages/ })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /# Target/ })).not.toBeInTheDocument()
    expect(screen.getByTestId('task-raw-call')).toHaveTextContent('write → xd://task')
  })

  it('shows generating state for streaming xd content and the error for invalid JSON', () => {
    const { unmount } = renderTask({ call: { type: 'toolCall', id: 'xd-stream', name: 'write', arguments: { path: 'xd://task', content: '{"tasks":[{"na' } } })
    expect(screen.getByText('task.argumentsStreaming')).toBeInTheDocument()
    expect(screen.queryAllByTestId('task-slot')).toHaveLength(0)
    unmount()
    renderTask({ call: { type: 'toolCall', id: 'xd-bad', name: 'write', arguments: { path: 'xd://task', content: '{oops' } }, startedAt: 1, isRunning: true })
    expect(screen.getByTestId('task-invalid')).toHaveAttribute('data-status', 'error')
    expect(screen.queryAllByTestId('task-slot')).toHaveLength(0)
  })

  it('renders the real async xd://task dispatch as one row per subagent with badge, title and prompt', () => {
    piBranchStore.clear('parent-session')
    renderTask({ call: xdTaskAsyncCall, result: xdTaskAsyncResult })
    expect(screen.queryByText('task.invalidArguments')).not.toBeInTheDocument()
    const slots = screen.getAllByTestId('task-slot')
    expect(slots).toHaveLength(2)
    expect(slots.map(slot => slot.getAttribute('data-status'))).toEqual(['running', 'running'])
    expect(screen.getAllByText('reviewer')).toHaveLength(2)
    expect(screen.getByRole('button', { name: /ReviewNativeIntegration/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /ReviewGuiGitIntegration/ })).toBeInTheDocument()
    expect(screen.queryByText(/Spawned 2 background agents/)).not.toBeInTheDocument()
  })

  it('fills the Result of an async subagent from its later async-result delivery', () => {
    piBranchStore.setData('parent-session', { items: [xdTaskAsyncDelivery] } as unknown as PiBranchPage)
    try {
      renderTask({ call: xdTaskAsyncCall, result: xdTaskAsyncResult })
      const slots = screen.getAllByTestId('task-slot')
      expect(slots.map(slot => slot.getAttribute('data-status'))).toEqual(['running', 'completed'])
      fireEvent.click(screen.getByRole('button', { name: /ReviewGuiGitIntegration/ }))
      expect(screen.getAllByText(/# Target/).length).toBeGreaterThan(0)
      expect(screen.getAllByText('task.result').length).toBeGreaterThan(0)
      expect(screen.queryByText('task.invalidArguments')).not.toBeInTheDocument()
    } finally {
      piBranchStore.clear('parent-session')
    }
  })

  it.each([undefined, false, true, null] as const)('keeps completed task rows concise for root changesApplied=%s', changesApplied => {
    const execution = completedTaskExecution()
    execution.result!.details = { ...(changesApplied !== undefined ? { changesApplied } : {}), results: [{ id: 'ReadmeScout', exitCode: 0, output: 'Finished output' }] }
    renderTask(execution)
    expect(screen.getByTestId('task-slot')).toHaveAttribute('data-status', 'completed')
    expect(screen.queryByTestId('task-outcome')).not.toBeInTheDocument()
    expect(screen.queryByText('task.outcome.execution.completed')).not.toBeInTheDocument()
  })

  it('keeps missing children unknown and renders merge failure without losing raw recovery details', async () => {
    const execution = completedTaskExecution()
    execution.call.arguments = { tasks: [{ name: 'A' }, { name: 'B' }, { name: 'C' }] }
    execution.result!.details = { results: [{ index: 0, id: 'A', exitCode: 0, stdout: 'stdout data', stderr: 'stderr data', mergeError: 'Apply conflict',
      outputPath: 'C:/sessions/A.md', recovery: { branch: 'recover-A' } }, { index: 1, id: 'B', exitCode: 0 }] }
    renderTask(execution)
    const slots = screen.getAllByTestId('task-slot')
    expect(slots.map(slot => slot.getAttribute('data-status'))).toEqual(['error', 'completed', 'unknown'])
    expect(screen.getByText('stdout data')).toBeInTheDocument()
    expect(screen.getByText('stderr data')).toBeInTheDocument()
    expect(screen.getByText('Apply conflict')).toBeInTheDocument()
    fireEvent.click(screen.getAllByText('task.rawDetails')[0])
    expect(await screen.findByText(/recover-A/)).toBeInTheDocument()
    expect(screen.getByText(/C:\/sessions\/A.md/)).toBeInTheDocument()
  })

  it('retains raw async output and marks exit0 merge failure independently', () => {
    const content = '<task-result status="failed"><preview full-output="agent://ReviewGuiGitIntegration">Opaque report</preview></task-result>'
    piBranchStore.setData('parent-session', { items: [{ type: 'custom_message', customType: 'async-result', timestamp: xdTaskAsyncResult.timestamp + 1, content,
      details: { jobs: [{ jobId: 'ReviewGuiGitIntegration', type: 'task', status: 'completed', meta: { exitCode: 0, mergeError: 'Async conflict', stdout: 'Async stdout', stderr: 'Async stderr', outputPath: 'C:/async.md' } }] } }] } as unknown as PiBranchPage)
    try {
      renderTask({ call: xdTaskAsyncCall, result: xdTaskAsyncResult })
      expect(screen.getAllByTestId('task-slot').map(slot => slot.getAttribute('data-status'))).toEqual(['running', 'error'])
      expect(screen.getByText(/Opaque report/)).toHaveTextContent('agent://ReviewGuiGitIntegration')
      expect(screen.getByText('Async stdout')).toBeInTheDocument()
      expect(screen.getByText('Async stderr')).toBeInTheDocument()
      expect(screen.getByText(/Async conflict/)).toBeInTheDocument()
    } finally { piBranchStore.clear('parent-session') }
  })

  it('shows unknown interruption neutrally while retaining its raw diagnostic', () => {
    const execution: PiToolExecution = { call: { type: 'toolCall', id: 'unknown-interruption', name: 'task', arguments: {} },
      startedAt: 1, endedAt: 2, interruption: 'unknown', error: 'No terminal result observed' }
    renderTask(execution)
    expect(screen.getByTestId('task-slot')).toHaveAttribute('data-status', 'unknown')
    fireEvent.click(screen.getByText('task.result'))
    expect(screen.getByText('No terminal result observed')).toBeInTheDocument()
    expect(screen.queryByText('task.error')).not.toBeInTheDocument()
  })

  it('does not terminate a reused live follow-up from the old parent failure', () => {
    const execution = completedTaskExecution()
    execution.result!.isError = true
    execution.result!.details = { results: [{ id: 'ReadmeScout', exitCode: 0, mergeError: 'Old merge conflict' }] }
    ompSubagentStore.applyLifecycle('parent-session', { id: 'ReadmeScout', parentToolCallId: execution.call.id, status: 'started', runId: 'first', sessionFile: 'C:/child.jsonl' })
    ompSubagentStore.applyLifecycle('parent-session', { id: 'ReadmeScout', parentToolCallId: execution.call.id, status: 'completed', runId: 'first', sessionFile: 'C:/child.jsonl' })
    ompSubagentStore.applyLifecycle('parent-session', { id: 'ReadmeScout', parentToolCallId: execution.call.id, status: 'started', runId: 'next', isFollowUp: true, sessionFile: 'C:/child.jsonl' })
    renderTask(execution)
    expect(screen.getByTestId('task-slot')).toHaveAttribute('data-status', 'running')
    expect(screen.queryByText(/Old merge conflict/)).not.toBeInTheDocument()
  })

  it('shows upstream-rejected content as a collapsible invalid task row', () => {
    renderTask({
      call: { type: 'toolCall', id: 'xd-rejected', name: 'write', arguments: { path: 'xd://task', content: '{"tasks":[{"name":"RepairCiWorktreePaths","task":"a\nb"}]}' } },
      result: { role: 'toolResult', toolCallId: 'xd-rejected', toolName: 'write', isError: true, timestamp: 1,
        content: [{ type: 'text', text: 'xd://task expects a JSON args object as content (JSON Parse error: Unterminated string)' }],
        details: { xdev: { tool: 'task', mode: 'execute' } } },
    })
    const row = screen.getByTestId('task-invalid')
    expect(row).toHaveAttribute('data-status', 'error')
    expect(screen.getByRole('button', { name: /RepairCiWorktreePaths/ })).toBeInTheDocument()
    expect(screen.queryByText(/Unterminated string/)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /RepairCiWorktreePaths/ }))
    expect(screen.getAllByText('task.invalidArguments').length).toBeGreaterThan(0)
  })

  it('keeps tasks[] order and per-slot status when progress arrives out of order', () => {
    ompSubagentStore.applyLifecycle('parent-session', { id: 'Third', parentToolCallId: 'ordered', index: 2, agent: 'scout', status: 'started' })
    ompSubagentStore.applyLifecycle('parent-session', { id: 'First', parentToolCallId: 'ordered', index: 0, agent: 'scout', status: 'completed' })
    renderTask({ call: { type: 'toolCall', id: 'ordered', name: 'task', arguments: { tasks: [
      { name: 'First', task: 'a' }, { name: 'Second', task: 'b' }, { name: 'Third', task: 'c' },
    ] } }, startedAt: 1, isRunning: true })
    const slots = screen.getAllByTestId('task-slot')
    expect(slots.map(slot => slot.getAttribute('data-status'))).toEqual(['completed', 'pending', 'running'])
    expect(slots[0]).toHaveTextContent('First')
    expect(slots[2]).toHaveTextContent('Third')
  })

  it('does not mark queued siblings done just because the outer call returned', () => {
    renderTask({ call: { type: 'toolCall', id: 'outer-done', name: 'task', arguments: { tasks: [{ name: 'A', task: 'a' }, { name: 'B', task: 'b' }] } },
      result: { role: 'toolResult', toolCallId: 'outer-done', toolName: 'task', content: [{ type: 'text', text: 'partial' }], isError: false, timestamp: 2,
        details: { results: [{ index: 0, id: 'A', exitCode: 0 }, { index: 1, id: 'B', exitCode: 0, mergeError: 'merge conflict' }] } } })
    const slots = screen.getAllByTestId('task-slot')
    expect(slots.map(slot => slot.getAttribute('data-status'))).toEqual(['completed', 'error'])
    expect(screen.getByText(/merge conflict/)).toBeInTheDocument()
  })

})
