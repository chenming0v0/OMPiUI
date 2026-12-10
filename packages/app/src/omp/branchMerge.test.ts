import { describe,expect,it } from 'vitest'
import type { SessionEntry } from './vendor/pi-coding-agent'
import type { PiBranchPage,PiLiveMessage } from './domain/index.js'
import { mergeLatestBranchPage } from './branchMerge.js'
import { selectPiTimelineItems } from './selectors/index.js'
import { getToolExecutionStatus } from './domain/index.js'

function entry(id: string): SessionEntry {
  return { type: 'model_change', id, parentId: null, timestamp: '2026-01-01T00:00:00Z', provider: 'p', modelId: id } as SessionEntry
}

function messageEntry(id: string, role: 'user' | 'assistant', text: string): SessionEntry {
  return {
    type: 'message',
    id,
    parentId: null,
    timestamp: '2026-01-01T00:00:00Z',
    message: role === 'user'
      ? { role, content: text }
      : { role, content: [{ type: 'text', text }] },
  } as SessionEntry
}

function page(ids: string[], overrides?: Partial<PiBranchPage>): PiBranchPage {
  return {
    head: {
      sdkVersion: '0.81.1',
      revision: ids.length,
      header: null,
      leafId: ids[ids.length - 1] ?? null,
      entryCount: ids.length,
      epoch: 'epoch-1',
    },
    items: ids.map(entry),
    beforeCursor: ids.length > 0 ? `cursor-before-${ids[0]}` : undefined,
    hasMore: false,
    ...overrides,
  }
}

describe('mergeLatestBranchPage', () => {

  it.each([true])('retains loaded owners on a proven full-page fallback (windowed=%s)', historyWindowed => {
    const current = page(['owner', 'result-a', 'result-b'], {
      syncCursor: 'base', hasMore: true, beforeCursor: 'old-edge',
      client: { historyWindowed }, stableEntryIds: { owner: 'live-owner' },
    })
    const latest = page(['result-b', 'result-c'], {
      head: { ...current.head, epoch: 'appended-epoch' },
      continuationFrom: 'base', syncCursor: 'next', beforeCursor: 'renewed-edge', hasMore: true,
    })
    const merged = mergeLatestBranchPage(current, latest)
    expect(merged.items.map(item => item.id)).toEqual(['owner', 'result-a', 'result-b', 'result-c'])
    expect(merged.items[0]).toBe(current.items[0])
    expect(merged.client?.stableEntryIds?.owner).toBe('live-owner')
    expect(merged.beforeCursor).toBe('renewed-edge')
    expect(merged.syncCursor).toBe('next')
  })

  it('invalidates paged owners and live evidence on a real rewrite even with overlapping IDs', () => {
    const current = page(['owner', 'a', 'b'], {
      syncCursor: 'base', client: { historyWindowed: true, toolExecutions: { old: { isRunning: true } } },
      checkpoint: { position: { epoch: 'events', sequence: 10 } },
    })
    const latest = page(['a', 'b'], {
      head: { ...current.head, epoch: 'rewritten' },
      continuationFrom: 'different-base', checkpoint: { position: { epoch: 'events', sequence: 11 } },
    })
    expect(mergeLatestBranchPage(current, latest)).toBe(latest)
    expect(mergeLatestBranchPage(current, latest).client).toBeUndefined()
  })
  it('keeps paged history while merging newly arrived latest items', () => {
    const current = page(['old', 'a', 'b'], {
      hasMore: true,
      beforeCursor: 'cursor-at-old',
      client: { historyWindowed: true },
    })
    const latest = page(['a', 'b', 'c'])
    const merged = mergeLatestBranchPage(current, latest)
    expect(merged.items.map(i => i.id)).toEqual(['old', 'a', 'b', 'c'])
    expect(merged.client?.historyWindowed).toBe(true)
    expect(merged.beforeCursor).toBe('cursor-at-old')
  })

  it('ignores a mismatched delta while browsing windowed history', () => {
    const current = page(['old', 'a', 'b'], {
      syncCursor: 'base',
      client: { historyWindowed: true },
    })
    const latest = page([], { syncCursor: 'next', deltaFrom: 'different-baseline' })

    expect(mergeLatestBranchPage(current, latest)).toBe(current)
  })

  it('replaces wholesale when the local leaf is gone (tree navigation shrank the branch)', () => {
    // Navigate from d back to b: old branch [a,b,c,d] overlaps but its tail
    // must not survive as phantom entries.
    const current = page(['a', 'b', 'c', 'd'], { hasMore: true, beforeCursor: 'cursor-at-a' })
    const latest = page(['a', 'b'])
    const merged = mergeLatestBranchPage(current, latest)
    expect(merged).toBe(latest)
    expect(merged.items.map(i => i.id)).toEqual(['a', 'b'])
    expect(merged.hasMore).toBe(false)
  })

  it('maps a persisted message back to its live render key', () => {
    const liveMessage = {
      id: 'live-assistant',
      revision: 2,
      phase: 'persisting' as const,
      message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
    } as PiLiveMessage
    const current = page(['user'], { checkpoint: { position: { epoch: 'epoch-1', sequence: 2 }, liveMessage } })
    const latest = page(['user', 'assistant'])
    latest.items[1] = messageEntry('assistant', 'assistant', 'done')

    const merged = mergeLatestBranchPage(current, latest)

    expect(merged.client?.stableEntryIds).toEqual({ assistant: 'live-assistant' })
    expect(selectPiTimelineItems(merged).find(item => item.entryId === 'assistant')?.renderKey).toBe('live-assistant')
  })

  it('hands a partial tool call over to its persisted owner even when the arguments differ', () => {
    const liveMessage = {
      id: 'live-write', revision: 2, phase: 'streaming',
      message: {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'write-call', name: 'write', arguments: {} }],
      },
    } as PiLiveMessage
    const current = page(['user'], {
      checkpoint: { position: { epoch: 'events', sequence: 10 }, liveMessage },
    })
    const latest = page(['user', 'assistant', 'result'], {
      checkpoint: { position: { epoch: 'events', sequence: 8 } },
    })
    latest.items[1] = {
      type: 'message', id: 'assistant', parentId: 'user', timestamp: '2026-01-01T00:00:00Z',
      message: {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'write-call', name: 'write', arguments: { path: 'output.txt', content: 'done' } }],
        api: 'openai-responses', provider: 'openai', model: 'test', timestamp: 0, stopReason: 'toolUse',
        usage: {
          input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      },
    } as SessionEntry
    latest.items[2] = {
      type: 'message', id: 'result', parentId: 'assistant', timestamp: '2026-01-01T00:00:00Z',
      message: {
        role: 'toolResult', toolCallId: 'write-call', toolName: 'write',
        content: [{ type: 'text', text: 'written' }], isError: false,
      },
    } as SessionEntry

    const merged = mergeLatestBranchPage(current, latest)
    const assistants = selectPiTimelineItems(merged).filter(item => item.kind === 'assistant_message')

    expect(merged.client?.stableEntryIds).toEqual({ assistant: 'live-write' })
    expect(assistants).toHaveLength(1)
    expect(assistants[0].toolResults['write-call']).toMatchObject({ isError: false })
    expect(merged.checkpoint?.liveMessage).toBeUndefined()
  })

  it('uses the persisted entry identity when the final text differs from the live text', () => {
    const liveMessage = {
      id: 'assistant', revision: 2, phase: 'persisting',
      message: { role: 'assistant', content: [{ type: 'text', text: 'partial' }] },
    } as PiLiveMessage
    const current = page(['user'], {
      checkpoint: { position: { epoch: 'events', sequence: 10 }, liveMessage },
    })
    const latest = page(['user', 'assistant'])
    latest.items[1] = messageEntry('assistant', 'assistant', 'final')

    const merged = mergeLatestBranchPage(current, latest)

    expect(selectPiTimelineItems(merged).filter(item => item.kind === 'assistant_message')).toHaveLength(1)
    expect(merged.client?.stableEntryIds).toEqual({ assistant: 'assistant' })
    expect(merged.checkpoint?.liveMessage).toBeUndefined()
  })

  it.each([10])('clears an unmatched live tool when the authoritative snapshot reaches sequence %i', sequence => {
    const current = page(['user'], {
      checkpoint: {
        position: { epoch: 'events', sequence: 10 },
        liveMessage: {
          id: 'discarded-message', revision: 2, phase: 'streaming',
          message: { role: 'assistant', content: [{ type: 'toolCall', id: 'discarded-write', name: 'write', arguments: {} }] },
        } as PiLiveMessage,
      },
    })
    const latest = page(['user'], { checkpoint: { position: { epoch: 'events', sequence } } })

    const merged = mergeLatestBranchPage(current, latest)

    expect(merged.checkpoint).toBe(latest.checkpoint)
    expect(selectPiTimelineItems(merged).filter(item => item.kind === 'assistant_message')).toHaveLength(0)
  })

  it('takes a newer remote live checkpoint instead of freezing local thinking', () => {
    const current = page(['a'], {
      checkpoint: {
        position: { epoch: 'events', sequence: 2 },
        liveMessage: { id: 'thinking', revision: 2, phase: 'streaming', message: { role: 'assistant', content: [{ type: 'text', text: 'older' }] } } as PiLiveMessage,
      },
    })
    const latest = page(['a'], {
      checkpoint: {
        position: { epoch: 'events', sequence: 4 },
        liveMessage: { id: 'thinking', revision: 4, phase: 'streaming', message: { role: 'assistant', content: [{ type: 'text', text: 'newer' }] } } as PiLiveMessage,
      },
    })
    expect(mergeLatestBranchPage(current, latest).checkpoint).toBe(latest.checkpoint)
  })

  it('does not retain local thinking after the runtime event epoch changes', () => {
    const current = page(['a'], {
      checkpoint: {
        position: { epoch: 'old-runtime', sequence: 20 },
        liveMessage: { id: 'thinking', revision: 20, phase: 'streaming', message: { role: 'assistant', content: [{ type: 'text', text: 'old runtime' }] } } as PiLiveMessage,
      },
    })
    const latest = page(['a'], { checkpoint: { position: { epoch: 'new-runtime', sequence: 1 } } })
    expect(mergeLatestBranchPage(current, latest).checkpoint).toBe(latest.checkpoint)
  })
  it.each([
    { persistedStart: false, localStart: 900 },
    { persistedStart: true, localStart: 900 },
  ])('retains known orphan arguments while settling stale live evidence (%j)', ({ persistedStart, localStart }) => {
    const call = { type: 'toolCall' as const, id: 'orphan-call', name: 'read', arguments: { path: 'src/main.ts' } }
    const result = { role: 'toolResult' as const, toolCallId: call.id, toolName: call.name,
      content: [{ type: 'text' as const, text: 'export const value = 742' }], isError: false, timestamp: 1_000 }
    const resultEntry: SessionEntry = { type: 'message', id: 'orphan-result', parentId: null,
      timestamp: new Date(1_000).toISOString(), message: result }
    const startEntry: SessionEntry = { type: 'custom', customType: 'tool_execution_start', id: 'orphan-start', parentId: null,
      timestamp: new Date(900).toISOString(), data: { toolCallId: call.id, startedAt: 900 } }
    const current = page(['a'], { client: { toolExecutions: { [call.id]: {
      call, startedAt: localStart, isRunning: true, error: 'stale failure', completedAt: 800, endedAt: 800,
    } } } })
    const latest = page(['a'], { items: [entry('a'), ...(persistedStart ? [startEntry] : []), resultEntry] })
    const merged = mergeLatestBranchPage(current, latest)
    const orphan = selectPiTimelineItems(merged).find(item => item.kind === 'tool_result')
    expect(orphan?.kind).toBe('tool_result')
    if (orphan?.kind !== 'tool_result') throw new Error('Missing orphan result')
    expect(orphan.execution.argumentsUnknown).toBe(false)
    expect(orphan.execution.call.arguments).toEqual({ path: 'src/main.ts' })
    expect(orphan.execution.error).toBeUndefined()
    expect(orphan.execution.completedAt).toBeUndefined()
    expect(orphan.execution.endedAt).toBeUndefined()
    expect(orphan.execution.startedAt).toBe(persistedStart ? 900 : localStart)
    expect(getToolExecutionStatus(orphan.execution)).toBe('completed')
  })

  it('drops prior runtime live tool evidence on event epoch changes', () => {
    const current = page(['a'], { checkpoint: { position: { epoch: 'old-runtime', sequence: 20 } },
      client: { toolExecutions: { bash: { startedAt: 10_000, isRunning: true } } } })
    const latest = page(['a'], { checkpoint: { position: { epoch: 'new-runtime', sequence: 1 } } })
    const merged = mergeLatestBranchPage(current, latest)
    expect(merged.client?.toolExecutions?.bash).toBeUndefined()
  })
})
