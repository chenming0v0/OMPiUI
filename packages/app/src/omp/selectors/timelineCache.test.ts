import { describe, expect, it, beforeEach } from 'vitest'
import { selectPiTimelineItemsCached, clearPiTimelineItemCache } from './timelineCache'
import { getToolExecutionStatus, type PiBranchPage, type PiTimelineItem, type PiAssistantMessageItem } from '../domain/index.js'
import type { SessionMessageEntry } from '../vendor/pi-coding-agent'
import { mergeLatestBranchPage } from '../branchMerge'

function rawEntry(id: string, timestamp = 1, role: 'user' | 'assistant' = 'user'): SessionMessageEntry {
  return {
    type: 'message',
    id,
    parentId: null,
    timestamp: new Date(timestamp).toISOString(),
    message: (role === 'user'
      ? { role: 'user', content: `hello ${id}`, timestamp }
      : { role: 'assistant', content: [], api: 'anthropic-messages', provider: 'anthropic', model: 'm', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: 'stop', timestamp }
    ) as SessionMessageEntry['message'],
  }
}

function branch(items: SessionMessageEntry[]): PiBranchPage {
  return {
    items,
    head: { sdkVersion: '0.84.1', revision: 1, header: null, leafId: 'leaf', entryCount: items.length, epoch: 'e1' },
    hasMore: false,
    beforeCursor: undefined,
    checkpoint: undefined,
  }
}

const user1 = rawEntry('u1', 1, 'user')
const user2 = rawEntry('u2', 2, 'user')
const assistant1 = rawEntry('a1', 3, 'assistant')

function firstUser(items: PiTimelineItem[]): PiTimelineItem | undefined {
  return items.find(item => item.kind === 'user_message')
}

describe('selectPiTimelineItemsCached', () => {
  beforeEach(() => clearPiTimelineItemCache())

  it('returns the same array reference when the branch page reference is unchanged', () => {
    const page = branch([user1, user2])
    const first = selectPiTimelineItemsCached('s1', page)
    const second = selectPiTimelineItemsCached('s1', page)
    expect(second).toBe(first)
  })

  it('returns empty for null branch and counts items for null session', () => {
    expect(selectPiTimelineItemsCached(null, null)).toEqual([])
    expect(selectPiTimelineItemsCached(null, branch([user1]))).toHaveLength(1)
  })

  it('isolates caches per session', () => {
    const pageA = branch([user1])
    const pageB = branch([user2])
    const itemsA = selectPiTimelineItemsCached('session-a', pageA)
    const itemsB = selectPiTimelineItemsCached('session-b', pageB)
    expect(firstUser(itemsA)?.entryId).toBe('u1')
    expect(firstUser(itemsB)?.entryId).toBe('u2')
  })
})

describe('selectPiTimelineItemsCached streaming (items identity)', () => {
  beforeEach(() => clearPiTimelineItemCache())

  it('keeps history item references stable while the live message updates (token storm)', () => {
    const items = [user1, assistant1]
    const page1 = branch(items)
    const first = selectPiTimelineItemsCached('s1', page1)
    const firstUserItem = firstUser(first)

    // updateLiveMessage: setData(sessionId, { ...data, checkpoint: {...} }) —
    // new page reference, same items array reference, new liveMessage.
    const page2 = { ...page1, checkpoint: { position: { epoch: 'e1', sequence: 2 }, liveMessage: { id: 'live-1', revision: 2, phase: 'streaming' as const, message: { role: 'user' as const, content: 'hi', timestamp: 2 } } } } as PiBranchPage
    const second = selectPiTimelineItemsCached('s1', page2)
    // History item references are reused — memoized rows hold.
    expect(firstUser(second)).toBe(firstUserItem)
    // The live user message shows up as a fresh item.
    expect(second.length).toBe(first.length + 1)
    const liveItem = second[second.length - 1]
    expect(liveItem.kind).toBe('user_message')
    expect(liveItem.entryId).toBe('live-1')
  })

  it('rebuilds when the items array reference changes (branch.get refresh)', () => {
    const page1 = branch([user1])
    const old = selectPiTimelineItemsCached('s1', page1)

    const newItems = [user1, user2]
    const page2 = branch(newItems)
    const next = selectPiTimelineItemsCached('s1', page2)
    expect(next).not.toBe(old)
    expect(next.length).toBe(2)
    expect(next[0]).toBe(old[0])
  })

  it('keeps existing render objects when an older page is prepended', () => {
    const previous = selectPiTimelineItemsCached('s1', branch([user2, assistant1]))
    const next = selectPiTimelineItemsCached('s1', branch([user1, user2, assistant1]))
    expect(next.slice(1)).toEqual(previous)
    expect(next[1]).toBe(previous[0])
    expect(next[2]).toBe(previous[1])
  })

  it('reuses unchanged rows after a JSON full snapshot and updates changed output without losing error or attachments', () => {
    const owner = rawEntry('tool-owner', 3, 'assistant')
    if (owner.message.role !== 'assistant') throw new Error('Expected assistant fixture')
    owner.message.content = [{ type: 'toolCall', id: 'read-1', name: 'read', arguments: { path: 'log.txt' } }]
    const result: SessionMessageEntry = {
      type: 'message', id: 'result', parentId: owner.id, timestamp: new Date(4).toISOString(),
      message: { role: 'toolResult', toolCallId: 'read-1', toolName: 'read',
        content: [{ type: 'text', text: 'log line\n'.repeat(6000) }], isError: false, timestamp: 4 },
    }
    const initial = branch([user1, owner, result])
    const before = selectPiTimelineItemsCached('snapshot-session', initial)
    const snapshot = mergeLatestBranchPage(initial, JSON.parse(JSON.stringify(initial)))
    const after = selectPiTimelineItemsCached('snapshot-session', snapshot)
    expect(snapshot.items).toBe(initial.items)
    expect(after[0]).toBe(before[0])
    expect(after[1]).toBe(before[1])

    const changed = JSON.parse(JSON.stringify(snapshot)) as PiBranchPage
    changed.items[2] = { ...result, message: { role: 'toolResult', toolCallId: 'read-1', toolName: 'read',
      content: [{ type: 'text', text: 'read failed' }, { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }],
      isError: true, timestamp: 4 } }
    const updated = selectPiTimelineItemsCached('snapshot-session', mergeLatestBranchPage(snapshot, changed))
    expect(updated[0]).toBe(before[0])
    expect(updated[1]).not.toBe(before[1])
    expect(updated).toHaveLength(2)
    expect(updated[1]).toMatchObject({ toolResults: { 'read-1': (changed.items[2] as SessionMessageEntry).message } })
  })

  it('replaces only the assistant whose tool result was added', () => {
    const call = { type: 'toolCall' as const, id: 'call-1', name: 'bash', arguments: { command: 'pwd' } }
    const assistant = rawEntry('a-tool', 3, 'assistant')
    if (assistant.message.role !== 'assistant') throw new Error('Expected assistant fixture')
    assistant.message = { ...assistant.message, content: [call] }
    const result: SessionMessageEntry = {
      type: 'message', id: 'result', parentId: assistant.id, timestamp: new Date(4).toISOString(),
      message: { role: 'toolResult', toolCallId: call.id, toolName: 'bash', content: [{ type: 'text', text: '/workspace' }], isError: false, timestamp: 4 },
    }
    const previous = selectPiTimelineItemsCached('s1', branch([user1, assistant]))
    const next = selectPiTimelineItemsCached('s1', branch([user1, assistant, result]))
    expect(next[0]).toBe(previous[0])
    expect(next[1]).not.toBe(previous[1])
    expect(previous[1]).toMatchObject({ toolResults: {} })
    expect(next[1]).toMatchObject({ toolResults: { 'call-1': result.message } })
  })
  it('refreshes cached execution evidence when a persisted start is appended to the same assistant', () => {
    const call = { type: 'toolCall' as const, id: 'cached-call', name: 'bash', arguments: {} }
    const assistant = rawEntry('cached-assistant', 1, 'assistant')
    if (assistant.message.role !== 'assistant') throw new Error('Expected assistant fixture')
    assistant.message = { ...assistant.message, content: [call] }
    const initial = branch([user1, assistant])
    const before = selectPiTimelineItemsCached('cached-session', initial)[1] as PiAssistantMessageItem
    expect(getToolExecutionStatus({ call, ...before.toolExecutions?.[call.id] })).toBe('pending')
    const start: PiBranchPage['items'][number] = { type: 'custom', id: 'cached-start', parentId: assistant.id,
      timestamp: new Date(6_000).toISOString(), customType: 'tool_execution_start',
      data: { toolCallId: call.id, startedAt: new Date(5_000).toISOString() } }
    const next = selectPiTimelineItemsCached('cached-session', { ...initial, items: [...initial.items, start] })[1] as PiAssistantMessageItem
    expect(getToolExecutionStatus({ call, ...next.toolExecutions?.[call.id] })).toBe('running')
    expect(next.toolExecutions?.[call.id].startedAt).toBe(5_000)
    expect(getToolExecutionStatus({ call, ...before.toolExecutions?.[call.id] })).toBe('pending')
  })

  it('refreshes render keys when client identities change without changing the items array', () => {
    const page = branch([user1])
    const previous = selectPiTimelineItemsCached('s1', page)
    const next = selectPiTimelineItemsCached('s1', { ...page, client: { stableEntryIds: { u1: 'live-user' } } })
    expect(next[0]).not.toBe(previous[0])
    expect(next[0].renderKey).toBe('live-user')
  })
  it('updates the live assistant message content across chunks without touching history', () => {
    const items = [user1]
    const page1 = branch(items)
    const first = selectPiTimelineItemsCached('s1', page1)
    const firstUserItem = firstUser(first)

    const chunk1 = { ...page1, checkpoint: { position: { epoch: 'e1', sequence: 2 }, liveMessage: { id: 'live-a1', revision: 2, phase: 'streaming' as const, message: { role: 'assistant' as const, content: [{ type: 'text' as const, text: 'Hel' }], timestamp: 2 } } } } as PiBranchPage
    const items1 = selectPiTimelineItemsCached('s1', chunk1)
    expect(firstUser(items1)).toBe(firstUserItem)
    expect(items1.length).toBe(2)
    expect((items1[1] as { message: { content: { text: string }[] } }).message.content[0]?.text).toBe('Hel')

    const chunk2 = { ...page1, checkpoint: { position: { epoch: 'e1', sequence: 3 }, liveMessage: { id: 'live-a1', revision: 3, phase: 'streaming' as const, message: { role: 'assistant' as const, content: [{ type: 'text' as const, text: 'Hello' }], timestamp: 3 } } } } as PiBranchPage
    const items2 = selectPiTimelineItemsCached('s1', chunk2)
    expect(firstUser(items2)).toBe(firstUserItem)
    expect(items2.length).toBe(2)
    expect((items2[1] as { message: { content: { text: string }[] } }).message.content[0]?.text).toBe('Hello')
  })

  it('updates orphan call evidence and merges exactly once through cached live and paged ownership', () => {
    const call = { type: 'toolCall' as const, id: 'orphan-cached', name: 'read', arguments: { path: 'actual.txt' } }
    const owner = rawEntry('owner-cached', 2, 'assistant')
    if (owner.message.role !== 'assistant') throw new Error('Expected assistant fixture')
    owner.message = { ...owner.message, content: [call] }
    const result: SessionMessageEntry = { type: 'message', id: 'result-cached', parentId: owner.id, timestamp: new Date(3).toISOString(), message: { role: 'toolResult', toolCallId: call.id, toolName: call.name, content: [{ type: 'text', text: 'raw failure' }], isError: true, timestamp: 3 } }
    const page = branch([result])
    const orphan = selectPiTimelineItemsCached('orphan-session', page)[0]
    expect(orphan).toMatchObject({ execution: { argumentsUnknown: true } })
    const knownPage = { ...page, client: { toolExecutions: { [call.id]: { call } } } }
    const recovered = selectPiTimelineItemsCached('orphan-session', knownPage)[0]
    expect(recovered).not.toBe(orphan)
    expect(recovered).toMatchObject({ execution: { argumentsUnknown: false, call } })
    const livePage: PiBranchPage = { ...page, checkpoint: { position: { epoch: 'events', sequence: 1 }, liveMessage: { id: 'live-cached', revision: 1, phase: 'persisting', message: owner.message } }, client: { stableEntryIds: { [owner.id]: 'live-cached' } } }
    const live = selectPiTimelineItemsCached('orphan-session', livePage)
    expect(live).toHaveLength(1)
    expect(live[0]).toMatchObject({ entryId: 'live-cached', toolResults: { [call.id]: result.message } })
    const paged = selectPiTimelineItemsCached('orphan-session', { ...livePage, items: [owner, result] })
    expect(paged).toHaveLength(1)
    expect(paged[0]).toMatchObject({ entryId: owner.id, toolResults: { [call.id]: result.message } })
    clearPiTimelineItemCache()
    expect(selectPiTimelineItemsCached('orphan-session', branch([result]))[0]).toEqual(orphan)
  })
})
