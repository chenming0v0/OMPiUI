// @vitest-environment node
import { expect, it, vi } from 'vitest'
import type { JsonObject } from '@ompiui/protocol'
import type { PiBranchPage } from './domain'
import { clearHydratedEntryCache, hydrateEntryContent } from './entryContent'

it('keeps a shared entry read alive when one concurrent consumer aborts', async () => {
  clearHydratedEntryCache()
  const controller = new AbortController()
  const entry = { id: 'shared-entry', type: 'message', message: { role: 'assistant', content: 'shared' } }
  const content = JSON.stringify(entry)
  const page = { items: [{ id: entry.id, type: 'ompiui.entry_ref', contentRef: { etag: 'shared-etag', totalChars: content.length } }] } as unknown as PiBranchPage
  let release!: (chunk: JsonObject) => void
  let start!: () => void
  let sharedSignal!: AbortSignal
  const started = new Promise<void>(resolve => { start = resolve })
  const read = vi.fn((_entryId: string, _offset: number, _etag: string, signal?: AbortSignal): Promise<JsonObject> => {
    sharedSignal = signal!
    start()
    return new Promise<JsonObject>(resolve => { release = resolve })
  })
  const scope = { generation: 99, sessionId: 'shared-session', source: 'session' as const, serverIdentity: 'https://shared.test' }
  const first = hydrateEntryContent(page, read, controller.signal, scope)
  const second = hydrateEntryContent(page, read, undefined, scope)
  await started
  controller.abort()
  await expect(first).rejects.toMatchObject({ name: 'AbortError' })
  expect(sharedSignal.aborted).toBe(false)
  release({ entryId: entry.id, etag: 'shared-etag', totalChars: content.length, offset: 0, content, nextOffset: content.length })
  expect((await second).items).toEqual([entry])
  expect(read).toHaveBeenCalledTimes(1)
  clearHydratedEntryCache()
})

it('restores complete native entry identity and content from bounded encoded chunks', async () => {
  const entry = { id: 'native-entry', type: 'message', message: { role: 'assistant', content: '正文\n😀'.repeat(3000) } }
  const content = JSON.stringify(entry)
  const page = { items: [{ id: entry.id, type: 'ompiui.entry_ref', contentRef: { etag: 'etag', totalChars: content.length } }] } as unknown as PiBranchPage
  const read = vi.fn(async (entryId: string, offset: number, etag: string) => {
    let nextOffset = Math.min(content.length, offset + 1024)
    if (nextOffset < content.length && content.charCodeAt(nextOffset) >= 0xdc00 && content.charCodeAt(nextOffset) <= 0xdfff) nextOffset--
    return {
      entryId, etag, totalChars: content.length, offset, content: content.slice(offset, nextOffset),
      nextOffset,
    }
  })
  expect((await hydrateEntryContent(page, read)).items).toEqual([entry])
  expect(read.mock.calls.length).toBeGreaterThan(1)
  expect(page.items[0].type).toBe('ompiui.entry_ref')
})

it('stops entry hydration immediately when cancelled after a chunk', async () => {
  const controller = new AbortController()
  const page = { items: [{ id: 'e', type: 'ompiui.entry_ref', contentRef: { etag: 'etag', totalChars: 10 } }] } as unknown as PiBranchPage
  const read = vi.fn(async () => { controller.abort(); return {} })
  await expect(hydrateEntryContent(page, read, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(read).toHaveBeenCalledTimes(1)
})

it('hydrates bounded owner context without changing result position or its ownership', async () => {
  const owner = { id: 'owner', type: 'message', message: { role: 'assistant', content: [
    { type: 'text', text: 'Checking the log' },
    { type: 'toolCall', id: 'read', name: 'read', arguments: { path: 'log.txt' } },
  ] } }
  const content = JSON.stringify(owner)
  const page = { items: [{ id: 'result', type: 'message', message: { role: 'toolResult', toolCallId: 'read' } }],
    toolOwners: [{ id: owner.id, type: 'ompiui.entry_ref', contentRef: { etag: 'owner-etag', totalChars: content.length } }],
    toolResultOwners: { result: owner.id },
  } as unknown as PiBranchPage
  const read = vi.fn(async (entryId: string, offset: number, etag: string) => ({
    entryId, etag, totalChars: content.length, offset, content: content.slice(offset, offset + 100),
    nextOffset: Math.min(content.length, offset + 100),
  }))
  const restored = await hydrateEntryContent(page, read)
  expect(restored.toolOwners).toEqual([owner])
  expect(restored.items).toBe(page.items)
  expect(restored.toolResultOwners).toBe(page.toolResultOwners)
})

it('bounds hydration concurrency and preserves item order', async () => {
  const entries = Array.from({ length: 8 }, (_, index) => ({ id: `entry-${index}`, type: 'message', message: { role: 'assistant', content: `body-${index}` } }))
  const page = { items: entries.map(entry => ({ id: entry.id, type: 'ompiui.entry_ref', contentRef: { etag: `etag-${entry.id}`, totalChars: JSON.stringify(entry).length } })) } as unknown as PiBranchPage
  let active = 0
  let peak = 0
  const read = vi.fn(async (entryId: string, offset: number, etag: string) => {
    const entry = entries.find(item => item.id === entryId)!
    const content = JSON.stringify(entry)
    active += 1
    peak = Math.max(peak, active)
    await new Promise(resolve => setTimeout(resolve, entryId === 'entry-0' ? 25 : 1))
    active -= 1
    return { entryId, etag, totalChars: content.length, offset, content, nextOffset: content.length }
  })
  const restored = await hydrateEntryContent(page, read, undefined, { generation: 7, sessionId: 'cache-session' })
  expect(restored.items).toEqual(entries)
  expect(peak).toBeLessThanOrEqual(4)
  const before = read.mock.calls.length
  const again = await hydrateEntryContent(page, read, undefined, { generation: 7, sessionId: 'cache-session' })
  expect(again.items).toEqual(entries)
  expect(read.mock.calls.length).toBe(before)
})
