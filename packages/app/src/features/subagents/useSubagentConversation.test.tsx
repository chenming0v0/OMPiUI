import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ompSubagentStore } from '../../omp/ompSubagentStore'
import { collectSubagentPanelEntries } from './subagentPanelData'
import { useSubagentConversation } from './useSubagentConversation'

const mocks = vi.hoisted(() => ({ open: vi.fn(), load: vi.fn(), connect: vi.fn(), disconnect: vi.fn() }))
vi.mock('../../omp/controllers', () => ({ openSubagentSession: mocks.open, loadPiSessionData: mocks.load, loadMorePiBranchEntries: vi.fn() }))
vi.mock('../../omp/eventStream', () => ({ piEventStream: { connect: mocks.connect, disconnect: mocks.disconnect } }))
vi.mock('../../omp/hooks', () => ({ usePiBranchData: () => null, usePiSessionRuntimeState: () => null }))

beforeEach(() => {
  ompSubagentStore.clearAll()
  vi.clearAllMocks()
  mocks.open.mockResolvedValue({ id: 'native-child' })
  mocks.load.mockResolvedValue(undefined)
})

describe('independent child observation state', () => {
  it.each(['completed', 'failed', 'aborted'] as const)('tracks running, async pending and %s without creating a runtime', async status => {
    const identity = { id: 'Scout', rootSessionId: 'parent', runId: 'runtime:Scout:1', parentToolCallId: 'task',
      sessionFile: 'Scout.jsonl', observationEpoch: 'observer', observationId: 'child', identityAmbiguous: false }
    ompSubagentStore.applyObservation('parent', { ...identity, observationSequence: 1, activityVersion: 1,
      activity: 'running', status: 'running', pendingAsync: false })
    const entry = () => collectSubagentPanelEntries('parent', [], ompSubagentStore.runsForSession('parent'))[0]
    const view = renderHook(() => useSubagentConversation(entry(), 'parent'))
    await waitFor(() => expect(view.result.current.childSessionId).toBe('native-child'))
    expect(view.result.current.isStreaming).toBe(true)
    expect(mocks.open).toHaveBeenCalledWith('', 'Scout.jsonl')
    act(() => ompSubagentStore.applyObservation('parent', { ...identity, observationSequence: 2, activityVersion: 2,
      activity: 'idle', status: 'pending', pendingAsync: true }))
    await waitFor(() => expect(view.result.current.isStreaming).toBe(false))
    expect(entry().outcome.executionStatus).toBe('pending')
    act(() => ompSubagentStore.applyObservation('parent', { ...identity, observationSequence: 3, activityVersion: 3,
      activity: 'running', status: 'running', pendingAsync: false }))
    await waitFor(() => expect(view.result.current.isStreaming).toBe(true))
    const terminal = { ...identity, observationSequence: 4, activityVersion: 4,
      activity: 'idle', status, pendingAsync: false }
    act(() => ompSubagentStore.applyObservation('parent', terminal))
    await waitFor(() => expect(view.result.current.isStreaming).toBe(false))
    expect(entry().outcome.executionStatus).toBe(status)
    act(() => { ompSubagentStore.clearAll(); ompSubagentStore.applySnapshot('parent', [terminal], true) })
    await waitFor(() => expect(view.result.current.isStreaming).toBe(false))
    expect(entry().outcome.executionStatus).toBe(status)
    act(() => ompSubagentStore.applyObservation('parent', { ...identity, runId: 'runtime:Scout:2',
      observationSequence: 5, activityVersion: 5, isFollowUp: true, identityAmbiguous: true,
      activity: 'running', status: 'running', pendingAsync: false }))
    await waitFor(() => expect(view.result.current.isStreaming).toBe(true))
    act(() => ompSubagentStore.applyObservation('parent', terminal))
    expect(view.result.current.isStreaming).toBe(true)
    expect(entry().run).toMatchObject({ runId: 'runtime:Scout:2', isFollowUp: true })
    view.unmount()
  })
})
