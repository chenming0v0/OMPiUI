import { afterEach, expect, it, vi } from 'vitest'
import type { PiBranchPage, SessionMessageEntry } from './domain'
import { mergeLatestBranchPage } from './branchMerge'
import { windowBranch } from './branchWindow'
import { selectPiTimelineItemsCached } from './selectors/timelineCache'
import { loadMorePiBranchEntries } from './controllers'
import { piBranchStore } from './state'
import * as transport from './transport'

const calls = ['todo', 'read', 'read', 'read', 'bash'].map((name, index) => ({
  type: 'toolCall' as const, id: `call-${index}`, name, arguments: { path: `file-${index}.txt` },
}))
const owner = {
  id: '5755a190', type: 'message', parentId: null, timestamp: '2026-12-04T15:00:00Z',
  message: {
    role: 'assistant', content: [{ type: 'text', text: 'Inspecting the files' }, ...calls],
    api: 'openai-responses', provider: 'fixture', model: 'fixture', stopReason: 'toolUse', timestamp: 1,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  },
} satisfies SessionMessageEntry
const results: SessionMessageEntry[] = calls.map((call, index) => ({
  id: `result-${index}`, type: 'message', parentId: index ? `result-${index - 1}` : owner.id,
  timestamp: '2026-12-04T15:00:01Z',
  message: { role: 'toolResult', toolCallId: call.id, toolName: call.name,
    content: [{ type: 'text', text: `output-${index}\n`.repeat(1800) },
      ...(index === 4 ? [{ type: 'image' as const, data: 'AA==', mimeType: 'image/png' }] : [])],
    isError: index === 4, timestamp: 2 },
}))
function page(items: PiBranchPage['items']): PiBranchPage {
  return {
    head: { sdkVersion: 'test', revision: 6, header: null, leafId: results[4].id, entryCount: 6, epoch: 'history' },
    items, hasMore: true, syncCursor: 'base',
    stableEntryIds: { [owner.id]: 'msg-8' },
    toolResultOwners: Object.fromEntries(results.map(result => [result.id, owner.id])),
  }
}
afterEach(() => { piBranchStore.clearAll(); vi.restoreAllMocks() })

it('keeps one complete tool group through partial page, owner backfill, and reconnect', () => {
  const partial = { ...page(results.slice(3)), toolOwners: [owner] }
  const initial = selectPiTimelineItemsCached('owner-context', partial)
  expect(initial).toHaveLength(1)
  expect(initial[0]).toMatchObject({ kind: 'assistant_message', renderKey: 'msg-8', blocks: owner.message.content,
    toolResults: { 'call-4': results[4].message } })
  const backfilled = { ...partial, items: [owner, ...results] }
  const beforeReconnect = selectPiTimelineItemsCached('owner-context', backfilled)
  expect(beforeReconnect).toHaveLength(1)
  expect(beforeReconnect[0]).toMatchObject({ renderKey: 'msg-8', toolResults: Object.fromEntries(calls.map((call, index) => [call.id, results[index].message])) })
  const reconnect = mergeLatestBranchPage(backfilled, JSON.parse(JSON.stringify(partial)))
  const afterReconnect = selectPiTimelineItemsCached('owner-context', reconnect)
  expect(afterReconnect).toHaveLength(1)
  expect(afterReconnect[0]).toBe(beforeReconnect[0])
  expect(reconnect.items.map(entry => entry.id)).toEqual([owner.id, ...results.map(result => result.id)])
})

it('keeps owner context and native identities while older pages arrive through the controller', async () => {
  const partial = { ...page(results.slice(3)), toolOwners: [owner] }
  piBranchStore.setData('owner-pages', partial)
  vi.spyOn(transport, 'getPiBranchPage').mockResolvedValue({ ...page([owner, ...results.slice(0, 3)]), hasMore: false })
  await loadMorePiBranchEntries('owner-pages')
  const loaded = piBranchStore.getData('owner-pages')!
  expect(loaded.hasMore).toBe(false)
  expect(loaded.items.map(entry => entry.id)).toEqual([owner.id, ...results.map(result => result.id)])
  const timeline = selectPiTimelineItemsCached('owner-pages', loaded)
  expect(timeline).toHaveLength(1)
  expect(timeline[0]).toMatchObject({ renderKey: 'msg-8', toolResults: { 'call-4': results[4].message } })
})

it('counts retained owner context inside the latest-window item budget and prunes obsolete mappings', () => {
  const suffix: PiBranchPage['items'] = Array.from({ length: 396 }, (_, index) => ({
    type: 'model_change', id: `metadata-${index}`, parentId: null, timestamp: '', provider: 'fixture', modelId: 'fixture',
  }))
  const windowed = windowBranch(page([owner, ...results, ...suffix]))
  expect(windowed.items.length + (windowed.toolOwners?.length ?? 0)).toBeLessThanOrEqual(400)
  expect(windowed.toolOwners).toEqual([owner])
  expect(windowed.items.some(entry => entry.id === owner.id)).toBe(false)
  expect(windowed.toolResultOwners?.['result-0']).toBeUndefined()
  expect(windowed.stableEntryIds?.[owner.id]).toBe('msg-8')
  const timeline = selectPiTimelineItemsCached('windowed-owner', windowed)
  expect(timeline).toHaveLength(1)
  expect(timeline[0]).toMatchObject({ kind: 'assistant_message', renderKey: 'msg-8', blocks: owner.message.content,
    toolResults: { 'call-4': results[4].message } })
})

it('rejects an older page from a rewritten history before inserting stale owners', async () => {
  piBranchStore.setData('rewritten-owner', { ...page(results.slice(3)), toolOwners: [owner] })
  const replacement = { ...page([]), head: { ...page([]).head, epoch: 'rewritten' }, hasMore: false }
  vi.spyOn(transport, 'getPiBranchPage')
    .mockResolvedValueOnce({ ...page([owner]), head: replacement.head })
    .mockResolvedValueOnce(replacement)
  await loadMorePiBranchEntries('rewritten-owner')
  expect(piBranchStore.getData('rewritten-owner')?.items).toEqual([])
  expect(selectPiTimelineItemsCached('rewritten-owner', piBranchStore.getData('rewritten-owner'))).toEqual([])
})
