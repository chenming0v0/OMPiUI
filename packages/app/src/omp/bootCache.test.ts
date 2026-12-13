import { beforeEach, describe, expect, it } from 'vitest'
import { serverStore } from '../store/serverStore'
import { bootCacheScope, clearBootCache, readBootCache, trimBootSessions, writeBootCache } from './bootCache'
import type { UiSession } from '../types/session'

const session = (id: string, updatedAt: number): UiSession => ({
  id,
  directory: '/workspace/demo',
  title: `Session ${id}`,
  createdAt: updatedAt,
  updatedAt,
})

describe('bootCache SWR scope', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('round-trips a value only under the scope it was written for', () => {
    const scope = bootCacheScope()
    writeBootCache('sessions', [session('a', 1)], scope)
    expect(readBootCache('sessions', scope)).toHaveLength(1)
    expect(readBootCache('sessions', `${scope}-other`)).toBeUndefined()
  })

  it('isolates entries by server and by endpoint change', () => {
    const originalId = serverStore.getActiveServerId()
    writeBootCache('sessions', [session('local', 1)])
    const remote = serverStore.addServer({ name: 'Remote boot cache test', url: 'http://boot-cache.test' })
    try {
      serverStore.setActiveServer(remote.id)
      expect(readBootCache('sessions')).toBeUndefined()
      writeBootCache('sessions', [session('remote', 2)])
      expect(readBootCache<UiSession[]>('sessions')?.[0].id).toBe('remote')
      serverStore.updateServer(remote.id, { url: 'http://other-boot-cache.test' })
      expect(readBootCache('sessions')).toBeUndefined()
    } finally {
      serverStore.setActiveServer(originalId)
      serverStore.removeServer(remote.id)
    }
    expect(readBootCache<UiSession[]>('sessions')?.[0].id).toBe('local')
  })

  it('misses on token change and never persists the token itself', () => {
    const originalId = serverStore.getActiveServerId()
    serverStore.updateServer(originalId, { token: 'token-one-secret' })
    writeBootCache('sessions', [session('a', 1)])
    const raw = localStorage.getItem('ompiui-boot-cache:sessions') ?? ''
    expect(raw).not.toContain('token-one-secret')
    serverStore.updateServer(originalId, { token: 'token-two-secret' })
    expect(readBootCache('sessions')).toBeUndefined()
    serverStore.updateServer(originalId, { token: undefined })
    expect(readBootCache('sessions')).toBeUndefined()
  })

  it('drops corrupt, oversized and stale entries', () => {
    const scope = bootCacheScope()
    localStorage.setItem('ompiui-boot-cache:sessions', 'not-json')
    expect(readBootCache('sessions', scope)).toBeUndefined()
    writeBootCache('sessions', 'x'.repeat(3 * 1024 * 1024), scope)
    expect(readBootCache('sessions', scope)).toBeUndefined()
    localStorage.setItem(
      'ompiui-boot-cache:sessions',
      JSON.stringify({ version: 1, scope, savedAt: Date.now() - 31 * 24 * 60 * 60 * 1000, value: [session('old', 1)] }),
    )
    expect(readBootCache('sessions', scope)).toBeUndefined()
  })

  it('clears an entry explicitly', () => {
    writeBootCache('sessions', [session('a', 1)])
    clearBootCache('sessions')
    expect(readBootCache('sessions')).toBeUndefined()
  })

  it('trims the session snapshot to the newest bounded rows', () => {
    const many = Array.from({ length: 260 }, (_, index) => session(`s${index}`, index))
    const trimmed = trimBootSessions(many)
    expect(trimmed).toHaveLength(200)
    expect(trimmed[0].id).toBe('s259')
    expect(trimBootSessions(many.slice(0, 3))).toHaveLength(3)
  })
})
