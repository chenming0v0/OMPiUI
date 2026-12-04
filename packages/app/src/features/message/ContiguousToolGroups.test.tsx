import type { ComponentProps } from 'react'
import { ToolGroup } from './parts/ToolGroup'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { ompSubagentStore } from '../../omp/ompSubagentStore'
import { piBranchStore } from '../../omp/state/index.js'
import { xdTaskAsyncCall, xdTaskAsyncResult } from './tools/__fixtures__/xdTaskAsyncDispatch'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { MessageRenderer } from './MessageRenderer'
import { buildVisibleTimelineEntries } from '../chat/chatAreaVisibility'
import type { PiAssistantMessageItem } from '../../omp/domain/index.js'
import { FullscreenProvider } from '../../contexts'
import { SessionNavigationContext } from '../../contexts/SessionNavigationContext'
import type { PiTimelineItem } from '../../omp/domain/index.js'
const toolTheme = vi.hoisted(() => ({ descriptiveToolSteps: false, processCollapseEnabled: true }))

vi.mock('motion/mini', () => ({ animate: () => Promise.resolve() }))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, args?: { done: number; total: number }) =>
    key === 'stepsCount' ? `${args?.done}/${args?.total}` : key }),
}))
vi.mock('../../hooks', () => ({
  useDelayedRender: (show: boolean) => show,
  useDisclosureScrollLock: () => ({
    rootRef: () => undefined, headerRef: () => undefined,
    withScrollLock: (action: () => void) => action(),
  }),
  useCompositorExpand: (open: boolean) => ({
    contentRef: { current: null }, layoutOpen: open, keepMounted: open, panelClassName: '',
  }),
}))
vi.mock('../../hooks/useInputCapabilities', () => ({
  useInputCapabilities: () => ({ preferTouchUi: false, canHover: true }),
}))
vi.mock('../../hooks/useTheme', () => ({
  useTheme: () => ({
    stepFinishDisplay: {}, actionsOnLatestAssistantOnly: true,
    descriptiveToolSteps: toolTheme.descriptiveToolSteps, immersiveMode: false, processCollapseEnabled: toolTheme.processCollapseEnabled,
  }),
}))
vi.mock('./parts', () => ({
  ToolGroup: (props: ComponentProps<typeof ToolGroup>) => <ToolGroup {...props} />,
  TextPartView: ({ part }: { part: { text: string } }) => <p>{part.text}</p>,
  ReasoningPartView: ({ part }: { part: { thinking: string } }) => <p>{part.thinking}</p>,
  MessageErrorView: () => null,
}))

function assistant(id: string, blocks: PiAssistantMessageItem['blocks'], timestamp: number): PiAssistantMessageItem {
  const message: PiAssistantMessageItem['message'] = {
    role: 'assistant', content: blocks, api: 'anthropic-messages', provider: 'anthropic', model: 'model',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: 'toolUse', timestamp,
  }
  return {
    kind: 'assistant_message', entryId: id, timestamp, message, blocks,
    rawEntry: { type: 'message', id, parentId: null, timestamp: new Date(timestamp).toISOString(), message },
    toolResults: Object.fromEntries(blocks.flatMap(block => block.type === 'toolCall' ? [[block.id, {
      role: 'toolResult', toolCallId: block.id, toolName: block.name,
      content: [{ type: 'text', text: block.id }], isError: block.id === 'eval-failed', timestamp: timestamp + 1,
    }]] : [])),
  }
}
const call = (id: string, name: string) => ({ type: 'toolCall' as const, id, name, arguments: {} })

function fixture() {
  return [
    assistant('first', [
      { type: 'thinking', thinking: 'Updating progress tracking' },
      call('read-1', 'read'), call('read-2', 'read'), call('read-3', 'read'), call('edit', 'edit'),
      { type: 'thinking', thinking: '' },
    ], 100),
    assistant('eval-failed-message', [{ type: 'text', text: ' \n' }, call('eval-failed', 'eval')], 200),
    assistant('eval-completed-message', [call('eval-completed', 'eval')], 300),
    assistant('next', [{ type: 'thinking', thinking: 'Evaluating tool functionality' },
      call('next-read', 'read'), call('next-eval', 'eval')], 400),
  ]
}

describe('contiguous assistant tool groups', () => {
  beforeEach(() => { toolTheme.descriptiveToolSteps = false; toolTheme.processCollapseEnabled = true })
  it('renders one settled six-tool group including a failed Eval, then starts a new reasoning segment', () => {
    const entries = buildVisibleTimelineEntries(fixture())
    render(<>{entries.map(({ item }) => <MessageRenderer key={item.entryId} item={item} processContentScope="inline" />)}</>)
    expect(screen.getAllByRole('button', { name: /^6\/6/ })).toHaveLength(1)
    expect(screen.getByRole('button', { name: /^2\/2/ })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^4\/4/ })).toBeNull()
    expect(screen.getByText('Updating progress tracking')).toBeInTheDocument()
    expect(screen.getByText('Evaluating tool functionality')).toBeInTheDocument()
  })

  it('retains every result while reusing unchanged virtual identities', () => {
    const sources = fixture()
    const first = buildVisibleTimelineEntries(sources)
    const repeated = buildVisibleTimelineEntries([...sources])
    const merged = first[0].item as PiAssistantMessageItem
    expect(merged).toBe(repeated[0].item)
    expect(first[0].sourceIds).toEqual(['first', 'eval-failed-message', 'eval-completed-message'])
    expect(merged.blocks.filter(block => block.type === 'toolCall').map(block => block.id))
      .toEqual(['read-1', 'read-2', 'read-3', 'edit', 'eval-failed', 'eval-completed'])
    expect(merged.toolResults['eval-failed']).toBe(sources[1].toolResults['eval-failed'])
    expect(merged.toolResults['eval-completed']).toBe(sources[2].toolResults['eval-completed'])
  })
  it('retains independent execution states and durations when adjacent assistants merge', () => {
    const first = assistant('merged-running', [call('merged-bash', 'bash')], 1)
    const second = assistant('merged-queued', [call('merged-read', 'read')], 2)
    first.toolResults = {}
    second.toolResults = {}
    first.toolExecutions = { 'merged-bash': { startedAt: Date.now() - 2_000 } }
    const merged = buildVisibleTimelineEntries([first, second])[0].item
    render(<FullscreenProvider><MessageRenderer item={merged} processContentScope="inline" /></FullscreenProvider>)
    fireEvent.click(screen.getByRole('button', { name: /^0\/2/ }))
    const running = screen.getByText('toolPart.running').parentElement!
    expect(running.querySelector('.tabular-nums')).not.toBeNull()
    const queued = screen.getByText('toolPart.pending').parentElement!
    expect(queued.querySelector('.tabular-nums')).toBeNull()
  })

  it('keeps the group key and transitions the progress count as the final Eval result arrives', () => {
    const sources = fixture().slice(0, 3)
    const pending = { ...sources[2], toolResults: {}, isStreaming: true }
    const live = buildVisibleTimelineEntries([sources[0], sources[1], pending])[0]
    const { rerender } = render(<MessageRenderer item={live.item} processContentScope="inline" />)
    expect(screen.getByRole('button', { name: /^5\/6/ })).toBeInTheDocument()
    expect((live.item as PiAssistantMessageItem).isStreaming).toBe(true)
    const settled = buildVisibleTimelineEntries(sources)[0]
    expect(settled.item.entryId).toBe(live.item.entryId)
    rerender(<MessageRenderer item={settled.item} processContentScope="inline" />)
    expect(screen.getByRole('button', { name: /^6\/6/ })).toBeInTheDocument()
  })

  it.each([
    { descriptive: false, collapse: false }, { descriptive: false, collapse: true },
    { descriptive: true, collapse: false }, { descriptive: true, collapse: true },
  ])('preserves tool DOM and disclosure across persistence and owner backfill ($descriptive/$collapse)', ({ descriptive, collapse }) => {
    toolTheme.descriptiveToolSteps = descriptive
    toolTheme.processCollapseEnabled = collapse
    const id = `stable-${descriptive}-${collapse}`
    const firstCall = call(`${id}-read`, 'eval')
    const secondCall = call(`${id}-other`, 'eval')
    const live = { ...assistant(`${id}-live`, [firstCall, secondCall], 100), renderKey: id, isStreaming: true }
    const surface = (item: PiAssistantMessageItem) => (
      <FullscreenProvider><SessionNavigationContext.Provider value={{ currentSessionId: id, navigateToSession: () => {} }}>
        <MessageRenderer key={item.renderKey} item={item} processContentScope={collapse ? 'process' : 'all'} />
      </SessionNavigationContext.Provider></FullscreenProvider>
    )
    const { rerender } = render(surface(live))
    const summaryName = descriptive ? /toolSteps.otherDone/ : /^2\/2/
    const summary = screen.getByRole('button', { name: summaryName })
    if (summary.getAttribute('aria-expanded') === 'false') fireEvent.click(summary)
    const tool = screen.getAllByRole('button', { name: /^Eval/ })[0]
    fireEvent.click(tool)
    const output = screen.getByText(firstCall.id)
    expect(tool).toHaveAttribute('aria-expanded', 'true')

    const persisted = { ...live, entryId: `${id}-native`, isStreaming: false }
    rerender(surface(persisted))
    expect(screen.getByRole('button', { name: summaryName })).toBe(summary)
    expect(screen.getAllByRole('button', { name: /^Eval/ })[0]).toBe(tool)
    expect(screen.getByText(firstCall.id)).toBe(output)

    // The owner page can fill in earlier blocks, changing the first block index
    // without changing either the call group or its presentation identity.
    const backfilled = { ...persisted, blocks: [{ type: 'thinking' as const, thinking: 'Owner reasoning' }, ...persisted.blocks] }
    rerender(surface(backfilled))
    expect(screen.getByText('Owner reasoning')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: summaryName })).toBe(summary)
    expect(screen.getAllByRole('button', { name: /^Eval/ })[0]).toBe(tool)
    expect(screen.getAllByText(firstCall.id)).toEqual([output])
    expect(tool).toHaveAttribute('aria-expanded', 'true')
    fireEvent.click(tool)
    fireEvent.click(summary)

    // Reparsed reconnect snapshots must not reset explicit collapsed choices.
    rerender(surface(JSON.parse(JSON.stringify(backfilled))))
    expect(screen.getByRole('button', { name: summaryName })).toBe(summary)
    expect(summary).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(summary)
    expect(screen.getAllByRole('button', { name: /^Eval/ })[0]).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText(firstCall.id)).toBeNull()
  })

  it('retains group and tool disclosure when a backfilled owner remounts the group, isolated by session', () => {
    const id = 'backfilled-group-disclosure'
    const calls = [call(`${id}-first`, 'eval'), call(`${id}-second`, 'eval')]
    const owner = assistant(`${id}-owner`, calls, 100)
    const surface = (ownerId: string, sessionId = id) => (
      <FullscreenProvider><SessionNavigationContext.Provider value={{ currentSessionId: sessionId, navigateToSession: () => {} }}>
        <MessageRenderer key={ownerId} item={{ ...owner, entryId: ownerId }} processContentScope="inline" />
      </SessionNavigationContext.Provider></FullscreenProvider>
    )
    const { rerender } = render(surface('provisional-group-owner'))
    fireEvent.click(screen.getByRole('button', { name: /^2\/2/ }))
    fireEvent.click(screen.getAllByRole('button', { name: /^Eval/ })[0])
    rerender(surface('persisted-group-owner'))
    expect(screen.getByRole('button', { name: /^2\/2/ })).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText(calls[0].id)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /^2\/2/ }))
    rerender(surface('provisional-group-owner'))
    expect(screen.getByRole('button', { name: /^2\/2/ })).toHaveAttribute('aria-expanded', 'false')
    rerender(surface('persisted-group-owner', `${id}-other-session`))
    fireEvent.click(screen.getByRole('button', { name: /^2\/2/ }))
    expect(screen.getAllByRole('button', { name: /^Eval/ })[0]).toHaveAttribute('aria-expanded', 'false')
  })
  it('describes only the executing tool as active while queued categories remain waiting', () => {
    toolTheme.descriptiveToolSteps = true
    const item = assistant('descriptive-batch', [call('descriptive-bash', 'bash'), call('descriptive-read', 'read')], 1)
    item.toolResults = {}
    item.toolExecutions = { 'descriptive-bash': { startedAt: Date.now() - 2_000 } }
    render(<MessageRenderer item={item} processContentScope="inline" />)
    const summary = screen.getByRole('button', { name: /toolSteps.executeActive/ })
    expect(summary).toHaveTextContent('toolSteps.pending')
    expect(summary).not.toHaveTextContent('toolSteps.readActive')
    expect(summary.querySelectorAll('.reasoning-shimmer-text')).toHaveLength(1)
  })

  it('updates task summary from reused live activity without treating the old async receipt as running', async () => {
    toolTheme.descriptiveToolSteps = true
    ompSubagentStore.clearAll()
    const item = assistant('task-summary-owner', [{ ...call('task-summary', 'task'), arguments: { tasks: [{ name: 'Reused' }] } }], 1)
    item.toolResults['task-summary'].details = { async: { state: 'running' }, results: [] }
    const frame = { id: 'Reused', parentToolCallId: 'task-summary', index: 0, runId: 'next', isFollowUp: true,
      observationEpoch: 'epoch', observationId: 'Reused', activityVersion: 1, activity: 'running', status: 'running' }
    ompSubagentStore.applyLifecycle('summary-parent', frame)
    render(<SessionNavigationContext.Provider value={{ currentSessionId: 'summary-parent', currentDirectory: '', navigateToSession: vi.fn() }}>
      <MessageRenderer item={item} processContentScope="inline" />
    </SessionNavigationContext.Provider>)
    expect(screen.getByRole('button', { name: /toolSteps.taskActive/ })).toBeInTheDocument()
    act(() => ompSubagentStore.applyObservation('summary-parent', { ...frame, rootSessionId: 'summary-parent', activityVersion: 2, activity: 'idle', status: 'unknown' }))
    expect(ompSubagentStore.getRunsForToolCall('task-summary', 'summary-parent')[0]?.status).toBe('unknown')
    await waitFor(() => expect(screen.queryByRole('button', { name: /toolSteps.taskActive/ })).not.toBeInTheDocument())
    expect(screen.getByRole('button', { name: /task.outcome.execution.unknown/ })).toBeInTheDocument()
    act(() => ompSubagentStore.applyObservation('summary-parent', { ...frame, rootSessionId: 'summary-parent', activityVersion: 3 }))
    expect(await screen.findByRole('button', { name: /toolSteps.taskActive/ })).toBeInTheDocument()
    act(() => ompSubagentStore.clearAll())
  })

  it('updates task summary from structured async delivery without a live run', () => {
    toolTheme.descriptiveToolSteps = true
    const item = assistant('async-summary-owner', [xdTaskAsyncCall], 1)
    item.toolResults = { [xdTaskAsyncCall.id]: xdTaskAsyncResult }
    piBranchStore.clear('async-summary-parent')
    render(<SessionNavigationContext.Provider value={{ currentSessionId: 'async-summary-parent', currentDirectory: '', navigateToSession: vi.fn() }}>
      <MessageRenderer item={item} processContentScope="inline" />
    </SessionNavigationContext.Provider>)
    expect(screen.getByRole('button', { name: /toolSteps.taskActive/ })).toBeInTheDocument()
    act(() => piBranchStore.setData('async-summary-parent', { items: [{ type: 'custom_message', customType: 'async-result', timestamp: xdTaskAsyncResult.timestamp + 1,
      content: 'opaque delivery', details: { jobs: [
        { type: 'task', jobId: 'ReviewNativeIntegration', status: 'completed' },
        { type: 'task', jobId: 'ReviewGuiGitIntegration', status: 'completed' },
      ] } }] } as never))
    expect(screen.queryByRole('button', { name: /toolSteps.taskActive/ })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /toolSteps.task/ })).toBeInTheDocument()
    expect(screen.queryByText('task.outcome.merge.unconfirmed')).not.toBeInTheDocument()
    act(() => piBranchStore.clear('async-summary-parent'))
  })

  it.each([false, true])('counts interrupted ordinary tools as terminal without hiding completed neighbors (descriptive=%s)', descriptive => {
    toolTheme.descriptiveToolSteps = descriptive
    const item = assistant('interrupted-batch', [call('lost-bash', 'bash'), call('done-read', 'read')], 1)
    delete item.toolResults['lost-bash']
    item.toolExecutions = { 'lost-bash': { startedAt: 1, isRunning: false, error: 'Runtime exited with code 23', endedAt: 2 } }
    render(<MessageRenderer item={item} processContentScope="inline" />)
    if (descriptive) {
      const summary = screen.getByRole('button', { name: /toolSteps.executeFailed/ })
      expect(summary).toHaveTextContent('toolSteps.readDone')
      expect(summary.querySelector('.reasoning-shimmer-text')).toBeNull()
    } else expect(screen.getByRole('button', { name: /^2\/2/ })).toBeInTheDocument()
  })
  it('renders a four-tool batch with only the started bash running and timed', () => {
    const item = assistant('blocking-batch', ['bash', 'todo', 'read', 'write'].map(name => call(`batch-${name}`, name)), 1)
    item.toolResults = {}
    item.toolExecutions = { 'batch-bash': { startedAt: Date.now() - 2_000 } }
    const { container } = render(<FullscreenProvider><MessageRenderer item={item} processContentScope="inline" /></FullscreenProvider>)
    fireEvent.click(screen.getByRole('button', { name: /^0\/4/ }))
    expect(screen.getAllByText('toolPart.pending')).toHaveLength(3)
    expect(screen.getAllByText('toolPart.running')).toHaveLength(1)
    expect(container.querySelectorAll('.tabular-nums')).toHaveLength(1)
  })

  it.each(['text', 'thinking'] as const)('does not merge across visible %s', type => {
    const first = assistant('one', [call('one', 'read')], 100)
    const boundary = type === 'text'
      ? { type, text: 'Separate segment' }
      : { type, thinking: 'Separate segment' }
    const second = assistant('two', [boundary, call('two', 'eval')], 200)
    expect(buildVisibleTimelineEntries([first, second]).map(entry => entry.sourceIds))
      .toEqual([['one'], ['two']])
  })

  it('preserves a reasoning boundary after leading Eval calls in the same message', () => {
    const first = assistant('one', [call('read', 'read')], 100)
    const second = assistant('two', [call('eval', 'eval'),
      { type: 'thinking', thinking: 'New reasoning' }, call('next', 'read'), call('last', 'edit')], 200)
    const entries = buildVisibleTimelineEntries([first, second])
    render(<MessageRenderer item={entries[0].item} processContentScope="inline" />)
    expect(screen.getAllByRole('button', { name: /^2\/2/ })).toHaveLength(2)
    expect(screen.getByText('New reasoning')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^4\/4/ })).toBeNull()
  })

  it('folds a background job delivery between tool runs into the same connected group', () => {
    const job = (id: string, name: string) => ({
      kind: 'custom_message' as const, entryId: id, timestamp: 250, rawEntry: fixture()[0].rawEntry,
      customType: 'async-result', display: true, content: 'done',
      details: { jobId: name, type: 'bash', label: name, status: 'completed' },
    })
    const [first, failed, completed] = fixture()
    const entries = buildVisibleTimelineEntries([first, job('job-a', 'watch-a'), job('job-b', 'watch-b'), failed, completed])
    expect(entries.map(entry => entry.sourceIds)).toEqual([['first', 'job-a', 'job-b', 'eval-failed-message', 'eval-completed-message']])
    render(<FullscreenProvider><MessageRenderer item={entries[0].item} processContentScope="inline" /></FullscreenProvider>)
    expect(screen.getByRole('button', { name: /^8\/8/ })).toBeInTheDocument()
  })

  it('keeps a background job after visible text as its own entry', () => {
    const text = assistant('answer', [{ type: 'text', text: 'All done' }], 100)
    const delivery = {
      kind: 'custom_message' as const, entryId: 'late-job', timestamp: 200, rawEntry: text.rawEntry,
      customType: 'async-result', display: true, content: 'ok', details: { jobId: 'late' },
    }
    expect(buildVisibleTimelineEntries([text, delivery]).map(entry => entry.sourceIds)).toEqual([['answer'], ['late-job']])
  })

  it('keeps completed orphan output collapsed until explicitly opened', () => {
    const toolCall = call('orphan-default-call', 'eval')
    const item = assistant('orphan-default-owner', [toolCall], 100)
    render(<FullscreenProvider><MessageRenderer item={{ kind: 'tool_result', entryId: 'orphan-default-result', timestamp: 101,
      execution: { call: toolCall, argumentsUnknown: true, isRunning: true, result: item.toolResults[toolCall.id] } }} /></FullscreenProvider>)
    const header = screen.getByRole('button', { name: /^Eval/ })
    expect(header).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('orphan-default-call')).toBeNull()
    fireEvent.click(header)
    expect(screen.getByText('orphan-default-call')).toBeInTheDocument()
  })

  it('preserves user disclosure through orphan pairing, regrouping and session changes', () => {
    const toolCall = call('handover-disclosure-call', 'eval')
    const owner = assistant('handover-owner', [toolCall], 100)
    const orphan: PiTimelineItem = { kind: 'tool_result', entryId: 'handover-result', timestamp: 101,
      execution: { call: toolCall, argumentsUnknown: true, result: owner.toolResults[toolCall.id] } }
    const surface = (item: PiTimelineItem, sessionId = 'handover-disclosure-session') => (
      <FullscreenProvider><SessionNavigationContext.Provider value={{ currentSessionId: sessionId, navigateToSession: () => {} }}>
        <MessageRenderer item={item} processContentScope="inline" />
      </SessionNavigationContext.Provider></FullscreenProvider>
    )
    const { rerender } = render(surface(orphan))
    fireEvent.click(screen.getByRole('button', { name: /^Eval/ }))
    rerender(surface(owner))
    expect(screen.getByRole('button', { name: /^Eval/ })).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText(toolCall.id)).toBeInTheDocument()
    // Adjacent assistant merging can change the owner/group id as well.
    rerender(surface({ ...owner, entryId: 'earlier-group-owner' }))
    expect(screen.getByRole('button', { name: /^Eval/ })).toHaveAttribute('aria-expanded', 'true')
    fireEvent.click(screen.getByRole('button', { name: /^Eval/ }))
    rerender(surface(orphan))
    expect(screen.getByRole('button', { name: /^Eval/ })).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText(toolCall.id)).toBeNull()
    rerender(surface(orphan, 'independent-disclosure-session'))
    fireEvent.click(screen.getByRole('button', { name: /^Eval/ }))
    expect(screen.getByRole('button', { name: /^Eval/ })).toHaveAttribute('aria-expanded', 'true')
    rerender(surface(owner))
    expect(screen.getByRole('button', { name: /^Eval/ })).toHaveAttribute('aria-expanded', 'false')
  })

  it('never joins tools across a user boundary, even an empty user entry', () => {
    const [first, second] = fixture()
    const user = {
      kind: 'user_message' as const, entryId: 'user', timestamp: 150, rawEntry: first.rawEntry,
      message: { role: 'user' as const, content: '', timestamp: 150 }, blocks: [],
    }
    expect(buildVisibleTimelineEntries([first, user, second]).map(entry => entry.sourceIds))
      .toEqual([['first'], ['eval-failed-message']])
  })
})
