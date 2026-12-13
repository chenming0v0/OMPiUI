import { isJsonObject, type JsonObject } from '@ompiui/protocol'
import type { PiBranchPage } from './domain'

type ReadChunk = (entryId: string, offset: number, etag: string) => Promise<JsonObject>
type HydratedEntry = PiBranchPage['items'][number]
type EntryCacheKey = [number, string, string, string, number]
const ENTRY_HYDRATION_CONCURRENCY = 4
/** 已还原条目按世代+会话+条目+etag+长度复用；同页 owner 与正文、重复页只读一次。 */
const hydratedEntryCache = new Map<string, HydratedEntry>()
const HYDRATED_ENTRY_CACHE_MAX = 64

export function clearHydratedEntryCache(): void {
  hydratedEntryCache.clear()
}

function hydratedCacheKey(generation: number, sessionId: string | undefined, entryId: string, etag: string, totalChars: number): string {
  return JSON.stringify([generation, sessionId ?? '', entryId, etag, totalChars] as EntryCacheKey)
}

/** 大条目通过只读分片还原，页响应和每个分片仍受原有网络预算限制。 */
export async function hydrateEntryContent(page: PiBranchPage, read: ReadChunk, signal?: AbortSignal, cacheScope?: { generation: number; sessionId?: string }): Promise<PiBranchPage> {
  // items 与 toolOwners 并行补水合；条目内分片仍按 offset 串行（nextOffset 依赖前片）。
  // 校验先行：任一引用无效在发任何分片请求前拒绝，避免半程失败白走 RTT。
  for (const item of [...page.items, ...(page.toolOwners ?? [])]) {
    const ref = (item as unknown as JsonObject).contentRef
    if ((item as unknown as JsonObject).type !== 'ompiui.entry_ref' || !isJsonObject(ref)) continue
    if (typeof item.id !== 'string' || typeof ref.etag !== 'string' ||
      typeof ref.totalChars !== 'number' || !Number.isSafeInteger(ref.totalChars) ||
      ref.totalChars < 1 || ref.totalChars > 64 * 1024 * 1024)
      throw new Error('Invalid entry content reference')
  }
  const hydrateItems = async (originals: PiBranchPage['items']): Promise<{ items: PiBranchPage['items']; changed: boolean }> => {
    let changed = false
    const items: PiBranchPage['items'] = new Array(originals.length)
    let nextIndex = 0
    const hydrateOne = async (original: PiBranchPage['items'][number]): Promise<PiBranchPage['items'][number]> => {
      const item = original as unknown as JsonObject
      if (item.type !== 'ompiui.entry_ref' || !isJsonObject(item.contentRef)) return original
      const ref = item.contentRef
      const entryId = item.id
      const etag = ref.etag
      const totalChars = ref.totalChars
      if (typeof entryId !== 'string' || typeof etag !== 'string' || typeof totalChars !== 'number') throw new Error('Invalid entry content reference')
      if (cacheScope) {
        const cached = hydratedEntryCache.get(hydratedCacheKey(cacheScope.generation, cacheScope.sessionId, entryId, etag, totalChars))
        if (cached) { changed = true; return cached }
      }
      const chunks: string[] = []
      let offset = 0
      while (offset < totalChars) {
        signal?.throwIfAborted()
        const chunk = await read(entryId, offset, etag)
        signal?.throwIfAborted()
        if (chunk.entryId !== entryId || chunk.etag !== etag || chunk.offset !== offset ||
          chunk.totalChars !== totalChars || typeof chunk.content !== 'string' ||
          typeof chunk.nextOffset !== 'number' || chunk.nextOffset !== offset + chunk.content.length ||
          chunk.nextOffset <= offset || chunk.nextOffset > totalChars)
          throw new Error('Entry content changed or its chunks are incomplete')
        chunks.push(chunk.content)
        offset = chunk.nextOffset
      }
      const restored: unknown = JSON.parse(chunks.join(''))
      if (!isJsonObject(restored) || restored.id !== entryId) throw new Error('Invalid restored entry identity')
      changed = true
      const restoredEntry = restored as unknown as PiBranchPage['items'][number]
      if (cacheScope) {
        const key = hydratedCacheKey(cacheScope.generation, cacheScope.sessionId, entryId, etag, totalChars)
        hydratedEntryCache.delete(key)
        hydratedEntryCache.set(key, restoredEntry)
        while (hydratedEntryCache.size > HYDRATED_ENTRY_CACHE_MAX) hydratedEntryCache.delete(hydratedEntryCache.keys().next().value!)
      }
      return restoredEntry
    }
    const workers = Array.from({ length: Math.min(ENTRY_HYDRATION_CONCURRENCY, originals.length) }, async () => {
      while (nextIndex < originals.length) {
        signal?.throwIfAborted()
        const index = nextIndex++
        items[index] = await hydrateOne(originals[index])
      }
    })
    await Promise.all(workers)
    return { items, changed }
  }
  const [itemsResult, toolOwners] = await Promise.all([
    hydrateItems(page.items),
    page.toolOwners?.some(owner => 'contentRef' in owner) ? hydrateItems(page.toolOwners) : Promise.resolve(undefined),
  ])
  const changed = itemsResult.changed || (toolOwners !== undefined && toolOwners.changed)
  if (!changed) return page
  return { ...page, items: itemsResult.changed ? itemsResult.items : page.items, toolOwners: toolOwners ? toolOwners.items : page.toolOwners }
}
