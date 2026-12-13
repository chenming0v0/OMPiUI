import { isJsonObject, type JsonObject } from '@ompiui/protocol'
import type { PiBranchPage } from './domain'

type ReadChunk = (entryId: string, offset: number, etag: string, signal?: AbortSignal) => Promise<JsonObject>
type HydratedEntry = PiBranchPage['items'][number]
type HydrationScope = {
  generation: number
  sessionId?: string
  source?: 'session' | 'disk'
  serverIdentity?: string
}
type Flight = {
  controller: AbortController
  promise: Promise<HydratedEntry>
  users: number
  settled: boolean
}
type SlotWaiter = {
  signal: AbortSignal
  resolve: (release: () => void) => void
  reject: (error: unknown) => void
  onAbort: () => void
}

const ENTRY_HYDRATION_CONCURRENCY = 4
const HYDRATED_ENTRY_CACHE_MAX = 64
const HYDRATED_ENTRY_CACHE_MAX_BYTES = 16 * 1024 * 1024
const hydratedEntryCache = new Map<string, { entry: HydratedEntry; bytes: number }>()
const hydrationFlights = new Map<string, Flight>()
const slotWaiters: SlotWaiter[] = []
let activeHydrations = 0
let activeCacheScope: string | undefined
let hydratedCacheBytes = 0
let hydratedCacheEpoch = 0

export function clearHydratedEntryCache(): void {
  hydratedEntryCache.clear()
  hydratedCacheBytes = 0
  activeCacheScope = undefined
  hydratedCacheEpoch++
  for (const flight of hydrationFlights.values()) flight.controller.abort()
  hydrationFlights.clear()
}

function scopeIdentity(scope: HydrationScope): string {
  return JSON.stringify([hydratedCacheEpoch, scope.generation, scope.serverIdentity ?? ''])
}

function hydratedCacheKey(scope: HydrationScope, entryId: string, etag: string, totalChars: number): string {
  return JSON.stringify([scope.generation, scope.serverIdentity ?? '', scope.sessionId ?? '', scope.source ?? 'session', entryId, etag, totalChars])
}

function prepareScope(scope: HydrationScope): void {
  const identity = scopeIdentity(scope)
  if (activeCacheScope !== identity) {
    hydratedEntryCache.clear()
    hydratedCacheBytes = 0
    activeCacheScope = identity
  }
}

function getCachedEntry(key: string): HydratedEntry | undefined {
  const cached = hydratedEntryCache.get(key)
  if (!cached) return undefined
  hydratedEntryCache.delete(key)
  hydratedEntryCache.set(key, cached)
  return cached.entry
}

function cacheEntry(key: string, entry: HydratedEntry, bytes: number, scopeAtStart: string): void {
  if (activeCacheScope !== scopeAtStart || bytes > HYDRATED_ENTRY_CACHE_MAX_BYTES) return
  const previous = hydratedEntryCache.get(key)
  if (previous) {
    hydratedCacheBytes -= previous.bytes
    hydratedEntryCache.delete(key)
  }
  hydratedEntryCache.set(key, { entry, bytes })
  hydratedCacheBytes += bytes
  while (hydratedEntryCache.size > HYDRATED_ENTRY_CACHE_MAX || hydratedCacheBytes > HYDRATED_ENTRY_CACHE_MAX_BYTES) {
    const oldestKey = hydratedEntryCache.keys().next().value
    if (oldestKey === undefined) break
    const oldest = hydratedEntryCache.get(oldestKey)!
    hydratedEntryCache.delete(oldestKey)
    hydratedCacheBytes -= oldest.bytes
  }
}

function releaseSlot(): () => void {
  let released = false
  return () => {
    if (released) return
    released = true
    activeHydrations--
    while (activeHydrations < ENTRY_HYDRATION_CONCURRENCY && slotWaiters.length > 0) {
      const waiter = slotWaiters.shift()!
      waiter.signal.removeEventListener('abort', waiter.onAbort)
      if (waiter.signal.aborted) {
        waiter.reject(waiter.signal.reason)
        continue
      }
      activeHydrations++
      waiter.resolve(releaseSlot())
    }
  }
}

function acquireSlot(signal: AbortSignal): Promise<() => void> {
  signal.throwIfAborted()
  if (activeHydrations < ENTRY_HYDRATION_CONCURRENCY) {
    activeHydrations++
    return Promise.resolve(releaseSlot())
  }
  return new Promise((resolve, reject) => {
    const waiter: SlotWaiter = {
      signal,
      resolve,
      reject,
      onAbort: () => {
        const index = slotWaiters.indexOf(waiter)
        if (index !== -1) slotWaiters.splice(index, 1)
        reject(signal.reason)
      },
    }
    slotWaiters.push(waiter)
    signal.addEventListener('abort', waiter.onAbort, { once: true })
    if (signal.aborted) waiter.onAbort()
  })
}

async function withHydrationSlot<T>(signal: AbortSignal, read: () => Promise<T>): Promise<T> {
  const release = await acquireSlot(signal)
  try {
    signal.throwIfAborted()
    return await read()
  } finally {
    release()
  }
}

function joinFlight(flight: Flight, signal?: AbortSignal): Promise<HydratedEntry> {
  signal?.throwIfAborted()
  flight.users++
  return new Promise((resolve, reject) => {
    let finished = false
    const finish = (): boolean => {
      if (finished) return false
      finished = true
      signal?.removeEventListener('abort', onAbort)
      flight.users--
      if (flight.users === 0 && !flight.settled) flight.controller.abort()
      return true
    }
    const onAbort = (): void => {
      if (finish()) reject(signal?.reason ?? new DOMException('Entry hydration aborted', 'AbortError'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    flight.promise.then(
      entry => { if (finish()) resolve(entry) },
      error => { if (finish()) reject(error) },
    )
    if (signal?.aborted) onAbort()
  })
}

function hydrateSingleFlight(
  key: string,
  scope: HydrationScope,
  signal: AbortSignal | undefined,
  load: (signal: AbortSignal) => Promise<{ entry: HydratedEntry; bytes: number }>,
): Promise<HydratedEntry> {
  signal?.throwIfAborted()
  const cached = getCachedEntry(key)
  if (cached) return Promise.resolve(cached)

  let flight = hydrationFlights.get(key)
  if (!flight || flight.controller.signal.aborted) {
    const controller = new AbortController()
    const scopeAtStart = scopeIdentity(scope)
    flight = { controller, promise: undefined as unknown as Promise<HydratedEntry>, users: 0, settled: false }
    const currentFlight = flight
    currentFlight.promise = withHydrationSlot(controller.signal, () => load(controller.signal)).then(({ entry, bytes }) => {
      cacheEntry(key, entry, bytes, scopeAtStart)
      return entry
    }).finally(() => {
      currentFlight.settled = true
      if (hydrationFlights.get(key) === currentFlight) hydrationFlights.delete(key)
    })
    hydrationFlights.set(key, currentFlight)
  }
  return joinFlight(flight, signal)
}

function utf8ByteLength(value: string): number {
  let bytes = 0
  for (const character of value) {
    const codePoint = character.codePointAt(0)!
    bytes += codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4
  }
  return bytes
}

async function readHydratedEntry(
  entryId: string,
  etag: string,
  totalChars: number,
  read: ReadChunk,
  signal: AbortSignal,
): Promise<{ entry: HydratedEntry; bytes: number }> {
  const chunks: string[] = []
  let offset = 0
  while (offset < totalChars) {
    signal.throwIfAborted()
    const chunk = await read(entryId, offset, etag, signal)
    signal.throwIfAborted()
    if (chunk.entryId !== entryId || chunk.etag !== etag || chunk.offset !== offset ||
      chunk.totalChars !== totalChars || typeof chunk.content !== 'string' ||
      typeof chunk.nextOffset !== 'number' || chunk.nextOffset !== offset + chunk.content.length ||
      chunk.nextOffset <= offset || chunk.nextOffset > totalChars ||
      (offset > 0 && chunk.content.length > 0 && chunk.content.charCodeAt(0) >= 0xdc00 && chunk.content.charCodeAt(0) <= 0xdfff) ||
      (chunk.nextOffset < totalChars && chunk.content.length > 0 && chunk.content.charCodeAt(chunk.content.length - 1) >= 0xd800 && chunk.content.charCodeAt(chunk.content.length - 1) <= 0xdbff))
      throw new Error('Entry content changed or its chunks are incomplete')
    chunks.push(chunk.content)
    offset = chunk.nextOffset
  }
  const serialized = chunks.join('')
  const bytes = utf8ByteLength(serialized)
  const restored: unknown = JSON.parse(serialized)
  if (!isJsonObject(restored) || restored.id !== entryId) throw new Error('Invalid restored entry identity')
  return { entry: restored as unknown as HydratedEntry, bytes }
}

/** Large entries hydrate through read-only chunks shared across all page callers and bounded to four concurrent entries. */
export async function hydrateEntryContent(page: PiBranchPage, read: ReadChunk, signal?: AbortSignal, cacheScope?: HydrationScope): Promise<PiBranchPage> {
  if (cacheScope) prepareScope(cacheScope)

  // Validate all refs before issuing any chunk reads, avoiding partial RTT cost for malformed pages.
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
      let restored: HydratedEntry
      if (cacheScope) {
        restored = await hydrateSingleFlight(
          hydratedCacheKey(cacheScope, entryId, etag, totalChars), cacheScope, signal,
          sharedSignal => readHydratedEntry(entryId, etag, totalChars, read, sharedSignal),
        )
      } else {
        const controller = new AbortController()
        const onAbort = (): void => controller.abort(signal?.reason)
        signal?.addEventListener('abort', onAbort, { once: true })
        if (signal?.aborted) controller.abort(signal.reason)
        try {
          restored = (await withHydrationSlot(controller.signal, () => readHydratedEntry(entryId, etag, totalChars, read, controller.signal))).entry
        } finally {
          signal?.removeEventListener('abort', onAbort)
        }
      }
      signal?.throwIfAborted()
      changed = true
      return restored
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
