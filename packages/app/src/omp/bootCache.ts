import { subagentDigest } from '@ompiui/protocol'
import { serverStore } from '../store/serverStore'

/**
 * Server-scoped stale-while-revalidate (SWR) boot cache.
 *
 * On a warm reopen/reload the app renders the last known session list (and
 * the models store restores its own cache) instantly, then a fresh server
 * response replaces them in the background. Only the digest of the auth
 * token is used as part of the namespace — the token itself is never
 * persisted, and an entry written for one server/endpoint/token can never
 * be read back under a different one (same isolation as `branchCache.ts`).
 *
 * This module is deliberately storage-agnostic about what it caches: the
 * UI layer decides what payload to keep (`UiSession[]` today). Storage is
 * `localStorage` because the payload is read synchronously during the
 * first render; a write that exceeds quota or a private-mode store simply
 * drops the cache and the app falls back to the network.
 */

const STORAGE_PREFIX = 'ompiui-boot-cache:'
const VERSION = 1
/** At most the newest 200 rows are kept for paint; the full list still comes from the server. */
const MAX_SESSIONS = 200
/** ~2 MiB of JSON. Above this the snapshot is not worth the synchronous first-render parse. */
const MAX_BYTES = 2 * 1024 * 1024
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000

interface BootCacheEnvelope<T> {
  version: number
  /** [serverId, activeUrl, tokenDigest] — see `bootCacheScope`. */
  scope: string
  savedAt: number
  value: T
}

/**
 * Use the active snapshot's endpoint, including runtime overrides. DSH
 * uses its host-specific runtime id and does not send a bearer token.
 */
export function bootCacheScope(): string {
  const active = serverStore.getActiveServer()
  const token = active?.source === 'dsh' ? undefined : active?.token
  return JSON.stringify([
    serverStore.getActiveServerId(),
    active?.url ?? serverStore.getActiveBaseUrl(),
    subagentDigest(token ?? ''),
  ])
}

function storageKey(kind: string): string {
  return `${STORAGE_PREFIX}${kind}`
}

// Keep one previous server in this page only. The persisted slot must still
// match exactly: a clear or a write by another window invalidates the pair.
interface BootSnapshot {
  serverId: string
  scope: string
  savedAt: number
  raw: string
}
const snapshots = new Map<string, { current: BootSnapshot; previous?: BootSnapshot }>()

export function readBootCache<T>(kind: string, scope?: string): T | undefined {
  try {
    const raw = localStorage.getItem(storageKey(kind))
    let pair = snapshots.get(kind)
    if (pair && (pair.current.raw !== raw || Date.now() - pair.current.savedAt > MAX_AGE_MS)) {
      snapshots.delete(kind)
      pair = undefined
    }
    if (!raw || raw.length > MAX_BYTES) return undefined
    const target = scope ?? bootCacheScope()
    const match = pair?.current.scope === target ? pair.current : pair?.previous
    if (pair && match?.scope !== target) return undefined
    const parsed = JSON.parse(match?.raw ?? raw) as Partial<BootCacheEnvelope<T>>
    if (parsed.version !== VERSION || parsed.scope !== target || typeof parsed.savedAt !== 'number') return undefined
    if (Date.now() - parsed.savedAt > MAX_AGE_MS) return undefined
    if (!pair) {
      const current = { raw, scope: target, savedAt: parsed.savedAt, serverId: serverStore.getActiveServerId() }
      snapshots.set(kind, { current })
    }
    return parsed.value
  } catch {
    return undefined
  }
}

export function writeBootCache<T>(kind: string, value: T, scope?: string): void {
  try {
    const target = scope ?? bootCacheScope()
    const savedAt = Date.now()
    const raw = JSON.stringify({ version: VERSION, scope: target, savedAt, value } satisfies BootCacheEnvelope<T>)
    if (raw.length > MAX_BYTES) return
    const key = storageKey(kind)
    const serverId = serverStore.getActiveServerId()
    const pair = snapshots.get(kind)
    // Never keep two endpoints or credentials for the same server id.
    let previous = pair?.current.serverId === serverId ? pair.previous : pair?.current
    if (previous && (savedAt - previous.savedAt > MAX_AGE_MS || localStorage.getItem(key) !== pair?.current.raw)) {
      previous = undefined
    }
    localStorage.setItem(key, raw)
    snapshots.set(kind, { current: { raw, scope: target, savedAt, serverId }, previous })
  } catch {
    // Quota / private mode: the live UI keeps working from the network.
  }
}

export function clearBootCache(kind: string): void {
  snapshots.delete(kind)
  try {
    localStorage.removeItem(storageKey(kind))
  } catch {
    // ignore
  }
}

/** Bounded trim for the session snapshot: newest rows first, hard cap. */
export function trimBootSessions<T extends { updatedAt: number }>(sessions: readonly T[]): T[] {
  if (sessions.length <= MAX_SESSIONS) return sessions.slice()
  return sessions.slice().sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_SESSIONS)
}
