import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ToolPartView } from './ToolPartView'
import type { PiToolExecution } from '../../../omp/domain/index.js'
import { SessionNavigationContext } from '../../../contexts/SessionNavigationContext'
import { piSessionStateStore } from '../../../omp/state/index.js'
import { serverStore } from '../../../store/serverStore'

const { getActiveCalibratedNowMock, displayState } = vi.hoisted(() => ({
  getActiveCalibratedNowMock: vi.fn<() => number | undefined>(() => undefined),
  displayState: { immersiveMode: false, pendingAsk: false },
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => {
      if (key === 'toolPart.running') return 'Running'
      if (key === 'toolPart.failed') return 'Failed'
      return key
    },
  }),
}))

vi.mock('../../../hooks', () => ({
  useDelayedRender: (show: boolean) => show,
  useDisclosureScrollLock: () => ({
    rootRef: () => undefined,
    headerRef: () => undefined,
    withScrollLock: (action: () => void) => action(),
  }),
  useCompositorExpand: (open: boolean) => ({
    contentRef: { current: null },
    layoutOpen: open,
    keepMounted: open,
    panelClassName: 'transition-[grid-template-rows] duration-300 ease-in-out',
  }),
}))

vi.mock('../../../hooks/useTheme', () => ({
  useTheme: () => ({ immersiveMode: displayState.immersiveMode }),
}))

vi.mock('../../chat/InlineAskRequests', () => ({
  useInlineAskRequest: () => displayState.pendingAsk ? { id: 'pending-ask' } : undefined,
  NativeAskSlot: () => <span>Pending question</span>,
}))


vi.mock('../tools', () => ({
  getToolIcon: () => <span data-testid="tool-icon">icon</span>,
  extractToolData: () => ({}),
  defaultExtractData: () => ({}),
  getToolConfig: () => undefined,
  isYieldTool: (name: string) => name.toLowerCase() === 'yield',
  DefaultRenderer: ({ onFullscreenChange }: { onFullscreenChange?: (open: boolean) => void }) => <>
    <button onClick={() => onFullscreenChange?.(true)}>Enter fullscreen</button>
    <button onClick={() => onFullscreenChange?.(false)}>Leave fullscreen</button>
  </>,
  TodoRenderer: () => null,
  TaskRenderer: () => null,
  hasTodos: () => false,
}))

function createRunningExecution(): PiToolExecution {
  return {
    call: {
      type: 'toolCall',
      id: 'call-1',
      name: 'bash',
      arguments: { command: 'npm run build' },
    },
    startedAt: 7_500,
  }
}

describe('ToolPartView running duration', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(10_000)
    displayState.immersiveMode = false
    displayState.pendingAsk = false
    // Drive animation frames from the same fake clock as the per-call timer.
    vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation(callback => window.setTimeout(() => callback(performance.now()), 16))
    vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(id => window.clearTimeout(id))
    getActiveCalibratedNowMock.mockReset()
    getActiveCalibratedNowMock.mockReturnValue(undefined)
    vi.spyOn(serverStore, 'getActiveCalibratedNow').mockImplementation(getActiveCalibratedNowMock)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('falls back to local wall clock when calibration is unavailable', () => {
    render(<ToolPartView execution={createRunningExecution()} partKey="tool-1" />)

    expect(screen.getByText('Running')).toBeInTheDocument()
    expect(screen.getByText('2.5s')).toBeInTheDocument()

    act(() => {
      vi.advanceTimersByTime(500)
    })

    expect(screen.getByText('3.0s')).toBeInTheDocument()
  })

  it('labels orphan arguments as unknown instead of deriving an operation target', () => {
    const execution = { ...createRunningExecution(), argumentsUnknown: true, result: { role: 'toolResult' as const, toolCallId: 'call-1', toolName: 'bash', content: [{ type: 'text' as const, text: 'actual output' }], isError: false, timestamp: 10_000 } }
    render(<ToolPartView execution={execution} partKey="unknown-arguments" compact defaultExpanded />)
    expect(screen.getByText('toolPart.argumentsUnknown')).toBeInTheDocument()
    expect(screen.queryByText('npm run build')).not.toBeInTheDocument()
  })

  it.each(['timeline', 'compact', 'descriptive'] as const)('does not keep the running timer after an authoritative tool interruption in the %s layout', layout => {
    const execution = { ...createRunningExecution(), isRunning: false, error: 'Runtime crashed before a result', endedAt: 10_000 }
    const { container } = render(<ToolPartView execution={execution} partKey={`stopped-tool-${layout}`} compact={layout === 'compact'} descriptive={layout === 'descriptive'} />)
    expect(screen.getByText('Failed')).toBeInTheDocument()
    expect(screen.getByText('2.5s')).toBeInTheDocument()
    act(() => vi.advanceTimersByTime(5_000))
    expect(screen.getByText('2.5s')).toBeInTheDocument()
    expect(container.querySelector('.reasoning-shimmer-text')).toBeNull()
  })

  it.each(['cancelled', 'unknown'] as const)('keeps a no-result %s interruption distinct from success', interruption => {
    const execution = { ...createRunningExecution(), isRunning: false, error: 'The real terminal explanation', interruption, endedAt: 10_000 }
    const { container, rerender } = render(<ToolPartView execution={execution} partKey={`outcome-${interruption}`} descriptive />)
    expect(screen.getByText(`toolPart.${interruption}`)).toHaveAttribute('title', execution.error)
    expect(container.querySelector('.reasoning-shimmer-text')).toBeNull()
    rerender(<ToolPartView execution={{ ...execution, result: { role: 'toolResult', toolCallId: execution.call.id, toolName: execution.call.name, isError: false, timestamp: 10_500, content: [{ type: 'text', text: 'Recovered actual result' }] } }} partKey={`outcome-${interruption}`} descriptive />)
    expect(screen.queryByText(`toolPart.${interruption}`)).not.toBeInTheDocument()
    expect(screen.queryByText('Failed')).not.toBeInTheDocument()
  })

  it('uses calibrated server time for running tools when available', () => {
    getActiveCalibratedNowMock.mockReturnValue(11_000)

    render(<ToolPartView execution={createRunningExecution()} partKey="tool-1" />)

    expect(screen.getByText('3.5s')).toBeInTheDocument()
  })

  it('clamps running duration to zero when calibrated time is earlier than start', () => {
    getActiveCalibratedNowMock.mockReturnValue(7_000)

    render(<ToolPartView execution={createRunningExecution()} partKey="tool-1" />)

    expect(screen.getByText('0ms')).toBeInTheDocument()
  })

  it('rounds calibrated sub-second durations before rendering', () => {
    getActiveCalibratedNowMock.mockReturnValue(7_623.456)

    render(<ToolPartView execution={createRunningExecution()} partKey="tool-1" />)

    expect(screen.getByText('123ms')).toBeInTheDocument()
  })
  it.each(['timeline', 'compact', 'descriptive'] as const)('does not time unstarted calls in the %s layout, then starts and settles only that call', layout => {
    const queued = { ...createRunningExecution(), startedAt: undefined }
    const props = { partKey: `queued-${layout}`, compact: layout === 'compact', descriptive: layout === 'descriptive' }
    const { container, rerender } = render(<ToolPartView execution={queued} {...props} />)
    expect(screen.getByText('toolPart.pending')).toBeInTheDocument()
    expect(screen.queryByText('Running')).not.toBeInTheDocument()
    expect(screen.queryByText('2.5s')).not.toBeInTheDocument()
    expect(container.querySelector('.reasoning-shimmer-text')).toBeNull()
    rerender(<ToolPartView execution={{ ...queued, startedAt: 9_000 }} {...props} />)
    expect(screen.queryByText('toolPart.pending')).not.toBeInTheDocument()
    expect(screen.getByText('1.0s')).toBeInTheDocument()
    const result: NonNullable<PiToolExecution['result']> = {
      role: 'toolResult', toolCallId: queued.call.id, toolName: queued.call.name,
      content: [{ type: 'text', text: 'done' }], isError: false, timestamp: 10_500,
    }
    rerender(<ToolPartView execution={{ ...queued, startedAt: 9_000, isRunning: true, result }} {...props} />)
    expect(screen.getByText('1.5s')).toBeInTheDocument()
    act(() => vi.advanceTimersByTime(2_000))
    expect(screen.getByText('1.5s')).toBeInTheDocument()
    expect(container.querySelector('.reasoning-shimmer-text')).toBeNull()
  })

  it('leaves an unstarted task waiting even if the session is idle', () => {
    piSessionStateStore.setState('queued-task-session', { isIdle: true, isStreaming: false })
    render(<SessionNavigationContext.Provider value={{ currentSessionId: 'queued-task-session', navigateToSession: vi.fn(), currentDirectory: undefined }}>
      <ToolPartView execution={{ call: { type: 'toolCall', id: 'queued-task', name: 'task', arguments: {} } }} partKey="queued-task" />
    </SessionNavigationContext.Provider>)
    expect(screen.queryByText('toolPart.pending')).not.toBeInTheDocument()
    expect(screen.queryByText('Running')).not.toBeInTheDocument()
    expect(screen.queryByText('Failed')).not.toBeInTheDocument()
    expect(screen.getByTestId('tool-icon').parentElement).not.toHaveClass('text-accent-main-100', 'text-accent-secondary-100')
    piSessionStateStore.clear('queued-task-session')
  })

  it.each(['timeline', 'compact', 'descriptive', 'immersive'] as const)('settles and collapses each call independently in %s mode', layout => {
    displayState.immersiveMode = layout === 'immersive'
    const slow = createRunningExecution()
    const fast = { ...slow, call: { type: 'toolCall' as const, id: 'fast-read', name: 'read', arguments: { path: 'fast.txt' } } }
    const rows = (read: PiToolExecution, bash: PiToolExecution = slow) => <>
      {[bash, read].map(execution => <ToolPartView key={execution.call.id} execution={execution}
        partKey={`independent-${layout}-${execution.call.id}`} compact={layout === 'compact'}
        descriptive={layout === 'descriptive' || layout === 'immersive'} isStreaming />)}
    </>
    const { rerender, unmount } = render(rows(fast))
    act(() => vi.advanceTimersByTime(20))
    const bashHeader = screen.getByRole('button', { name: /Bash/ })
    const readHeader = screen.getByRole('button', { name: /Read/ })
    expect(bashHeader).toHaveAttribute('aria-expanded', 'true')
    expect(readHeader).toHaveAttribute('aria-expanded', 'true')

    const done = { ...fast, isRunning: false, completedAt: 10_000 }
    rerender(rows(done))
    act(() => vi.advanceTimersByTime(500))
    expect(readHeader).toHaveAttribute('aria-expanded', 'false')
    expect(readHeader).toHaveTextContent('2.5s')
    if (layout === 'timeline' || layout === 'compact') {
      expect(screen.getAllByText('Running').find(label => readHeader.contains(label))).toHaveClass('opacity-0')
    } else expect(readHeader).not.toHaveTextContent('Running')
    expect(readHeader.querySelector('.reasoning-shimmer-text')).toBeNull()
    expect(bashHeader).toHaveAttribute('aria-expanded', 'true')
    expect(bashHeader).toHaveTextContent('Running')
    if (layout === 'timeline' || layout === 'compact') {
      expect(screen.getAllByText('Running').find(label => bashHeader.contains(label))).toHaveClass('opacity-100')
    }
    expect(bashHeader).toHaveTextContent('3.0s')

    const late = { ...done, result: { role: 'toolResult' as const, toolCallId: fast.call.id, toolName: 'read', content: [], isError: false, timestamp: 27_600 } }
    const bashDone = { ...slow, isRunning: false, completedAt: 27_600 }
    rerender(rows(late, bashDone))
    act(() => vi.advanceTimersByTime(20))
    expect(readHeader).toHaveTextContent('2.5s')
    expect(bashHeader).toHaveTextContent('20.1s')
    expect(bashHeader).toHaveAttribute('aria-expanded', 'false')
    unmount()
    render(rows(late, bashDone))
    act(() => vi.advanceTimersByTime(20))
    expect(screen.getByRole('button', { name: /Read/ })).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByRole('button', { name: /Bash/ })).toHaveAttribute('aria-expanded', 'false')
    if (layout === 'timeline' || layout === 'compact') {
      for (const label of screen.getAllByText('Running')) expect(label).toHaveClass('opacity-0')
    } else expect(screen.queryByText('Running')).not.toBeInTheDocument()
  })

  it.each([false, true])('preserves manual expanded=%s across completion and remount', expanded => {
    const execution = createRunningExecution()
    const props = { partKey: `manual-completion-${expanded}` }
    const { rerender, unmount } = render(<ToolPartView execution={execution} {...props} />)
    act(() => vi.advanceTimersByTime(20))
    const header = screen.getByRole('button', { name: /Bash/ })
    fireEvent.click(header)
    if (expanded) fireEvent.click(header)
    const done = { ...execution, completedAt: 10_000, isRunning: false }
    rerender(<ToolPartView execution={done} {...props} />)
    act(() => vi.advanceTimersByTime(20))
    expect(header).toHaveAttribute('aria-expanded', String(expanded))
    unmount()
    render(<ToolPartView execution={done} {...props} />)
    expect(screen.getByRole('button', { name: /Bash/ })).toHaveAttribute('aria-expanded', String(expanded))
  })

  it('defers automatic collapse until fullscreen exits', () => {
    const execution = createRunningExecution()
    const { rerender } = render(<ToolPartView execution={execution} partKey="fullscreen-completion" />)
    act(() => vi.advanceTimersByTime(20))
    fireEvent.click(screen.getByRole('button', { name: 'Enter fullscreen' }))
    rerender(<ToolPartView execution={{ ...execution, completedAt: 10_000 }} partKey="fullscreen-completion" />)
    act(() => vi.advanceTimersByTime(20))
    const header = screen.getByRole('button', { name: /Bash/ })
    expect(header).toHaveAttribute('aria-expanded', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Leave fullscreen' }))
    act(() => vi.advanceTimersByTime(20))
    expect(header).toHaveAttribute('aria-expanded', 'false')
  })

  it('keeps a pending question visible until the interaction is resolved', () => {
    displayState.pendingAsk = true
    const execution = createRunningExecution()
    const { rerender } = render(<ToolPartView execution={execution} partKey="ask-completion" />)
    act(() => vi.advanceTimersByTime(20))
    const done = { ...execution, completedAt: 10_000 }
    rerender(<ToolPartView execution={done} partKey="ask-completion" />)
    act(() => vi.advanceTimersByTime(20))
    expect(screen.getByText('Pending question')).toBeInTheDocument()
    displayState.pendingAsk = false
    rerender(<ToolPartView execution={{ ...done }} partKey="ask-completion" />)
    act(() => vi.advanceTimersByTime(20))
    expect(screen.getByRole('button', { name: /Bash/ })).toHaveAttribute('aria-expanded', 'false')
  })

  it('keeps explicitly default-expanded user commands open after completion', () => {
    const execution = createRunningExecution()
    const { rerender } = render(<ToolPartView execution={execution} partKey="user-command" defaultExpanded />)
    rerender(<ToolPartView execution={{ ...execution, completedAt: 10_000 }} partKey="user-command" defaultExpanded />)
    act(() => vi.advanceTimersByTime(20))
    expect(screen.getByRole('button', { name: /Bash/ })).toHaveAttribute('aria-expanded', 'true')
  })

  it('does not invent elapsed time for a completed call whose start was missed', () => {
    render(<ToolPartView execution={{ ...createRunningExecution(), startedAt: undefined, completedAt: 10_000 }} partKey="missing-start" />)
    const header = screen.getByRole('button', { name: /Bash/ })
    expect(header).not.toHaveTextContent(/\d+(?:ms|\.\d+s)/)
    expect(screen.getByText('Running')).toHaveClass('opacity-0')
  })

})
