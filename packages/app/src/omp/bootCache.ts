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
  /** [serverId, savedUrl, tokenDigest] — see `bootCacheScope`. */
  scope: string
  savedAt: number
  value: T
}

/**
 * Namespace for the active server: id + saved endpoint + token digest.
 *
 * The saved URL is used (not a runtime-overridden one), so a Tauri
 * local-runtime port change does not invalidate the snapshot, while a
 * remote URL edit or a token change misses the cache instead of serving
 * rows from the old backend. DSH servers are keyed by their runtime id
 * (`dsh:{hostId}`), which changes with the host.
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

export function readBootCache<T>(kind: string, scope: string = bootCacheScope()): T | undefined {
  try {
    const raw = localStorage.getItem(storageKey(kind))
    if (!raw || raw.length > MAX_BYTES) return undefined
    const parsed = JSON.parse(raw) as Partial<BootCacheEnvelope<T>>
    if (parsed.version !== VERSION || parsed.scope !== scope || typeof parsed.savedAt !== 'number') return undefined
    if (Date.now() - parsed.savedAt > MAX_AGE_MS) return undefined
    return parsed.value
  } catch {
    return undefined
  }
}

export function writeBootCache<T>(kind: string, value: T, scope: string = bootCacheScope()): void {
  try {
    const raw = JSON.stringify({ version: VERSION, scope, savedAt: Date.now(), value } satisfies BootCacheEnvelope<T>)
    if (raw.length > MAX_BYTES) return
    localStorage.setItem(storageKey(kind), raw)
  } catch {
    // Quota / private mode: the live UI keeps working from the network.
  }
}

export function clearBootCache(kind: string): void {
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
