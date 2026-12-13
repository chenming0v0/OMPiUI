import 'fake-indexeddb/auto'
import { afterEach,describe,expect,it,vi } from 'vitest'
import type { JsonObject } from '@ompiui/protocol'
import type { PiBranchPage } from '../domain/index.js'
import * as transport from '../transport/index.js'
import { loadPiSessionTools,loadPiSessionRegistry,loadPiSessionData,refreshPiSessionState,refreshPiBranch,returnToLatestPiBranch,forkPiSession,navigatePiTree,deletePiSession,loadPiSessions } from './index.js'
import { piSessionStateStore,piBranchStore } from '../state/index.js'
import { piSessionInfoStore } from '../ompSessionInfoStore.js'
import { ompSubagentStore } from '../ompSubagentStore'
import { liveToolOutputStore } from '../liveToolOutput'
import { composerDraftKey,getComposerDraft,updateComposerDraft } from '../../features/chat/input/composerDraftStore'
import { clearSessionEditorDraft } from '../sessionEditorDraftStore'
import { serverStore } from '../../store/serverStore'
import { notificationStore } from '../../store/notificationStore'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

describe('session state response ordering', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    piSessionStateStore.clearAll()
    piBranchStore.clear('session-a')
    liveToolOutputStore.clearAll()
    ompSubagentStore.clearAll()
  })

  it('clears cached history only when a background branch read confirms the session is missing', async () => {
    const branch: PiBranchPage = { head: { epoch: 'disk', revision: 1, sdkVersion: 'test', header: null, leafId: null, entryCount: 0 }, items: [], hasMore: false }
    piBranchStore.setData('session-a', branch)
    const read = vi.spyOn(transport, 'getPiBranchPage')
      .mockRejectedValueOnce(new Error('Failed to fetch'))
      .mockRejectedValueOnce(Object.assign(new Error('session not found'), { code: 'SESSION_NOT_FOUND', status: 404 }))
    await expect(refreshPiBranch('session-a')).rejects.toThrow('Failed to fetch')
    expect(piBranchStore.getData('session-a')).not.toBeNull()
    await expect(refreshPiBranch('session-a')).rejects.toThrow('session not found')
    expect(read).toHaveBeenCalledTimes(2)
    expect(piBranchStore.getData('session-a')).toBeNull()
    expect(piBranchStore.getError('session-a')).toMatchObject({ code: 'SESSION_NOT_FOUND' })
  })

  it('restores ordinary tool output on initial preview and resync without overwriting a newer update', async () => {
    const branch: PiBranchPage = { head: { epoch: 'disk', revision: 1, sdkVersion: 'test', header: null, leafId: null, entryCount: 0 }, items: [], hasMore: false }
    const position = { epoch: 'runtime', sequence: 5 }
    const liveToolOutput = { position, entries: [{ toolCallId: 'call', toolName: 'bash', text: 'building' }] }
    const state = { isStreaming: true, liveToolOutput }
    vi.spyOn(transport, 'previewPiSession').mockResolvedValue({ branch, state })
    const getState = vi.spyOn(transport, 'getPiSessionState').mockResolvedValue(state)
    await loadPiSessionData('session-a')
    expect(liveToolOutputStore.get('call')).toBe('building')
    expect(piBranchStore.getData('session-a')?.client?.toolExecutions?.call?.isRunning).toBe(true)

    liveToolOutputStore.clearSession('session-a')
    await refreshPiSessionState('session-a')
    expect(liveToolOutputStore.get('call')).toBe('building')
    liveToolOutputStore.set('call', 'session-a', 'building\nlinking', { ...position, sequence: 6 })
    await refreshPiSessionState('session-a')
    expect(liveToolOutputStore.get('call')).toBe('building\nlinking')

    piBranchStore.patchToolExecution('session-a', 'call', { isRunning: false, completedAt: 100 })
    liveToolOutputStore.delete('call')
    getState.mockResolvedValueOnce(state)
    await refreshPiSessionState('session-a')
    expect(liveToolOutputStore.get('call')).toBeUndefined()
  })

  it('reads fresh tools after registry changes even when the general registry cache is warm', async () => {
    const registry = { sdkVersion: 'test', tools: [{ name: 'read' }], activeTools: ['read'], commands: [], extensions: null, eventHandlers: null }
    const load = vi.spyOn(transport, 'getPiSessionRegistry')
      .mockResolvedValueOnce(registry)
      .mockResolvedValueOnce({ ...registry, tools: [{ name: 'read' }, { name: 'bash' }] })
    await loadPiSessionRegistry('registry-tools-refresh')
    expect(await loadPiSessionTools('registry-tools-refresh')).toEqual([{ name: 'read' }, { name: 'bash' }])
    expect(load).toHaveBeenCalledTimes(2)
  })

  it('does not let an older state read overwrite newer model, thinking and idle state', async () => {
    const old = deferred<JsonObject>()
    vi.spyOn(transport, 'getPiSessionState')
      .mockReturnValueOnce(old.promise)
      .mockResolvedValueOnce({ model: { provider: 'new', id: 'correct' }, thinkingLevel: 'xhigh', isStreaming: false })
    const first = refreshPiSessionState('session-a')
    await refreshPiSessionState('session-a')
    old.resolve({ model: { provider: 'old', id: 'wrong' }, thinkingLevel: 'low', isStreaming: true })
    await first
    expect(piSessionStateStore.getState('session-a')).toMatchObject({
      model: { provider: 'new', id: 'correct' }, thinkingLevel: 'xhigh', isStreaming: false,
    })
  })

  it('does not let a slow preview overwrite a newer runtime state on switching back', async () => {
    const preview = deferred<Awaited<ReturnType<typeof transport.previewPiSession>>>()
    vi.spyOn(transport, 'previewPiSession').mockReturnValueOnce(preview.promise)
    vi.spyOn(transport, 'getPiSessionState').mockResolvedValueOnce({
      model: { provider: 'new', id: 'correct' }, thinkingLevel: 'high', isStreaming: false,
    })
    const loading = loadPiSessionData('session-a')
    await refreshPiSessionState('session-a')
    preview.resolve({
      state: { model: null, thinkingLevel: 'off', isStreaming: true },
      branch: { head: { sdkVersion: 'test', revision: 1, header: null, leafId: null, entryCount: 0, epoch: 'test' }, items: [], hasMore: false },
    })
    await loading
    expect(piSessionStateStore.getState('session-a')).toMatchObject({
      model: { provider: 'new', id: 'correct' }, thinkingLevel: 'high', isStreaming: false,
    })
    expect(piBranchStore.getData('session-a')).not.toBeNull()
  })

  it('hydrates subagent configuration when a lifecycle event arrives before the first preview', async () => {
    const preview = deferred<Awaited<ReturnType<typeof transport.previewPiSession>>>()
    vi.spyOn(transport, 'previewPiSession').mockReturnValueOnce(preview.promise)
    const loading = loadPiSessionData('session-a')
    piSessionStateStore.patchState('session-a', { isStreaming: false, isIdle: true })
    preview.resolve({
      state: { model: { provider: 'custom', id: 'child-model' }, thinkingLevel: 'high', isStreaming: true },
      branch: { head: { sdkVersion: 'test', revision: 1, header: null, leafId: null, entryCount: 0, epoch: 'test' }, items: [], hasMore: false },
    })
    await loading
    expect(piSessionStateStore.getState('session-a')).toMatchObject({
      model: { provider: 'custom', id: 'child-model' }, thinkingLevel: 'high', isStreaming: false, isIdle: true,
    })
  })

  it('reconciles subagent snapshots despite repeated bash chunks during the read', async () => {
    const pending = deferred<JsonObject>()
    vi.spyOn(transport, 'getPiSessionState').mockReturnValueOnce(pending.promise)
    const apply = vi.spyOn(ompSubagentStore, 'applySnapshot')
    piSessionStateStore.setState('session-a', {
      model: { id: 'model' }, thinkingLevel: 'high', isBashRunning: true, isIdle: false,
    })
    const reading = refreshPiSessionState('session-a')
    for (let i = 0; i < 20; i++) piSessionStateStore.patchState('session-a', { isBashRunning: true, isIdle: false })
    piSessionStateStore.patchState('session-a', { isBashRunning: false, isIdle: true })
    pending.resolve({ isBashRunning: true, isIdle: false, subagents: [], queue: [] })
    await reading
    expect(piSessionStateStore.getState('session-a')).toMatchObject({ isBashRunning: false, isIdle: true, queue: [] })
    expect(apply).toHaveBeenCalledWith('session-a', [], true)
  })

  it('keeps parallel session reads independent', async () => {
    vi.spyOn(transport, 'getPiSessionState')
      .mockResolvedValueOnce({ thinkingLevel: 'high' })
      .mockResolvedValueOnce({ thinkingLevel: 'low' })
    await Promise.all([refreshPiSessionState('session-a'), refreshPiSessionState('session-b')])
    expect(piSessionStateStore.getState('session-a')?.thinkingLevel).toBe('high')
    expect(piSessionStateStore.getState('session-b')?.thinkingLevel).toBe('low')
  })

  it('settles missing session-bound children on authoritative idle without aborting detached work', async () => {
    vi.spyOn(transport, 'getPiSessionState')
      .mockResolvedValueOnce({ isIdle: true, isStreaming: false, subagents: [] })
      .mockResolvedValueOnce({ isIdle: true, isStreaming: false, diskPreview: true })
    for (const sessionId of ['session-a', 'session-b']) {
      piSessionStateStore.setState(sessionId, { isStreaming: true, isIdle: false })
      ompSubagentStore.applyLifecycle(sessionId, { id: `child-${sessionId}`, status: 'started' })
      ompSubagentStore.applyLifecycle(sessionId, { id: `detached-${sessionId}`, status: 'started', detached: true })
      await refreshPiSessionState(sessionId)
      expect(piSessionStateStore.getState(sessionId)).toMatchObject({ isIdle: true, isStreaming: false })
      expect(ompSubagentStore.runsForSession(sessionId).find(run => run.id === `child-${sessionId}`)?.status).toBe('aborted')
      expect(ompSubagentStore.runsForSession(sessionId).find(run => run.id === `detached-${sessionId}`)?.status).toBe('running')
    }
  })

  it('never uses a stale idle response that only hydrates configuration to stop newer agents', async () => {
    const old = deferred<JsonObject>()
    vi.spyOn(transport, 'getPiSessionState').mockReturnValueOnce(old.promise)
    const reading = refreshPiSessionState('session-a')
    piSessionStateStore.patchState('session-a', { isStreaming: true, isIdle: false })
    ompSubagentStore.applyLifecycle('session-a', { id: 'new-child', status: 'started', detached: true })
    old.resolve({ model: { provider: 'custom', id: 'model' }, isIdle: true, isStreaming: false, subagents: [] })
    await reading
    expect(piSessionStateStore.getState('session-a')).toMatchObject({ isIdle: false, isStreaming: true })
    expect(ompSubagentStore.runsForSession('session-a')[0]?.status).toBe('running')
  })

  it('returns to the latest history without losing a tool start received during the fetch', async () => {
    const pending = deferred<PiBranchPage>()
    const head = { sdkVersion: 'test', revision: 1, header: null, leafId: null, entryCount: 0, epoch: 'test' }
    const checkpoint = { position: { epoch: 'events', sequence: 1 } }
    piBranchStore.setData('session-a', {
      head, checkpoint, items: [{ type: 'custom', customType: 'older', id: 'old', parentId: null, timestamp: new Date(1).toISOString(), data: {} }],
      hasMore: true, client: { historyWindowed: true },
    })
    vi.spyOn(transport, 'getPiBranchPage').mockReturnValueOnce(pending.promise)
    const returning = returnToLatestPiBranch('session-a')
    piBranchStore.patchToolExecution('session-a', 'read', { startedAt: 1000, isRunning: true })
    pending.resolve({ head, checkpoint, items: [], hasMore: false })
    await returning
    expect(piBranchStore.getData('session-a')?.items).toEqual([])
    expect(piBranchStore.getData('session-a')?.client).toMatchObject({ toolExecutions: { read: { startedAt: 1000, isRunning: true } } })
    expect(piBranchStore.getData('session-a')?.client?.historyWindowed).not.toBe(true)
  })

})

describe('committed native navigation drafts', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    clearSessionEditorDraft('draft-source')
    clearSessionEditorDraft('draft-target')
  })
  for (const operation of ['navigate', 'fork'] as const) {
    it(`restores the committed ${operation} draft and exposes partial refresh failure without wiping the other session`, async () => {
      const target = operation === 'fork' ? 'draft-target' : 'draft-source'
      const other = operation === 'fork' ? 'draft-source' : 'draft-target'
      const targetKey = composerDraftKey(serverStore.getActiveServer(), target, '', '')
      const otherKey = composerDraftKey(serverStore.getActiveServer(), other, '', '')
      updateComposerDraft(otherKey, () => ({ text: 'independent draft', attachments: [], ready: true }))
      const receipt = { cancelled: false, targetSessionId: target, editorText: 'native draft', selectedText: 'native draft',
        editorImages: [{ type: 'image', mimeType: 'image/png', data: 'AA==' }],
        selectedImages: [{ type: 'image', mimeType: 'image/png', data: 'AA==' }], projectionError: 'History readback unavailable' }
      vi.spyOn(transport, operation === 'fork' ? 'forkPiSession' : 'navigatePiTree').mockResolvedValue({
        id: 'native-command', sessionId: 'draft-source', type: operation === 'fork' ? 'fork' : 'navigateTree',
        status: 'completed', submittedAt: '2026-10-23T00:00:00Z',
      })
      vi.spyOn(transport, 'waitHostCommand').mockResolvedValue(receipt)
      const notifications = vi.spyOn(notificationStore, 'push').mockImplementation(() => {})
      const result = operation === 'fork' ? await forkPiSession('draft-source', 'user', 'before')
        : await navigatePiTree('draft-source', { entryId: 'user' })
      expect(result.projectionError).toBe('History readback unavailable')
      expect(getComposerDraft(targetKey)).toMatchObject({ text: 'native draft', attachments: [{ mime: 'image/png', url: 'data:image/png;base64,AA==' }] })
      expect(getComposerDraft(otherKey).text).toBe('independent draft')
      expect(notifications).toHaveBeenCalledWith('error', expect.any(String), 'History readback unavailable', target)
    })
  }
  it('shows a native rejection without replacing the existing draft', async () => {
    const key = composerDraftKey(serverStore.getActiveServer(), 'draft-source', '', '')
    updateComposerDraft(key, () => ({ text: 'keep current draft', attachments: [], ready: true }))
    vi.spyOn(transport, 'navigatePiTree').mockResolvedValue({ id: 'invalid-navigation' } as never)
    const wait = vi.spyOn(transport, 'waitHostCommand').mockRejectedValue(new Error('Entry missing not found'))
    const notifications = vi.spyOn(notificationStore, 'push').mockImplementation(() => {})
    await expect(navigatePiTree('draft-source', { entryId: 'missing' })).rejects.toThrow('Entry missing not found')
    expect(wait).toHaveBeenCalledWith('invalid-navigation', undefined, 300_000)
    expect(getComposerDraft(key).text).toBe('keep current draft')
    expect(notifications).toHaveBeenCalledWith('error', expect.any(String), 'Entry missing not found', 'draft-source')
  })

  it('reports native summary abort without restoring or clearing a draft', async () => {
    const key = composerDraftKey(serverStore.getActiveServer(), 'draft-source', '', '')
    updateComposerDraft(key, () => ({ text: 'keep current draft', attachments: [], ready: true }))
    vi.spyOn(transport, 'navigatePiTree').mockResolvedValue({ id: 'aborted-summary' } as never)
    vi.spyOn(transport, 'waitHostCommand').mockResolvedValue({ cancelled: true, aborted: true })
    const notifications = vi.spyOn(notificationStore, 'push').mockImplementation(() => {})
    await navigatePiTree('draft-source', { entryId: 'user', summarize: true })
    expect(getComposerDraft(key).text).toBe('keep current draft')
    expect(notifications).toHaveBeenCalledWith('warning', expect.any(String), '', 'draft-source')
  })
})

describe('concurrent read coalescing', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    piSessionStateStore.clearAll()
    piBranchStore.clear('session-a')
  })

  it('coalesces duplicate previews without a dirty follow-up read', async () => {
    const preview = deferred<Awaited<ReturnType<typeof transport.previewPiSession>>>()
    const read = vi.spyOn(transport, 'previewPiSession').mockReturnValue(preview.promise)
    const first = loadPiSessionData('session-a')
    const joined = loadPiSessionData('session-a')
    preview.resolve({
      state: { model: { provider: 'test', id: 'm' }, thinkingLevel: 'high' },
      branch: { head: { sdkVersion: 'test', revision: 1, header: null, leafId: null, entryCount: 0, epoch: 'test' }, items: [], hasMore: false },
    })
    await Promise.all([first, joined])
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('keeps a signalled preview on its own cancellable path', async () => {
    piBranchStore.setData('session-a', { head: { sdkVersion: 'test', revision: 1, header: null, leafId: null, entryCount: 0, epoch: 'test' }, items: [], hasMore: false })
    const branch = { head: { sdkVersion: 'test', revision: 1, header: null, leafId: null, entryCount: 0, epoch: 'test' }, items: [], hasMore: false } as PiBranchPage
    const read = vi.spyOn(transport, 'previewPiSession').mockImplementation((_sessionId, _params, signal) => new Promise((resolve, reject) => {
      signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true })
      if (signal) return
      resolve({ state: { model: { provider: 'test', id: 'm' }, thinkingLevel: 'high' }, branch })
    }))
    const controller = new AbortController()
    const waiter = loadPiSessionData('session-a', controller.signal)
    const shared = loadPiSessionData('session-a')
    controller.abort()
    await expect(waiter).rejects.toMatchObject({ name: 'AbortError' })
    await shared
    expect(read).toHaveBeenCalledTimes(2)
    expect(piBranchStore.getData('session-a')).not.toBeNull()
  })

  it('starts a fresh preview instead of rejoining a superseded no-signal flight', async () => {
    // 预置空分支跳过 IDB 冷路径；A 无信号挂起，随后 B 带信号启动并取消，
    // 切回的 C 不得合流到已被 B beginRequest 失效的 A。
    piBranchStore.setData('session-a', { head: { sdkVersion: 'test', revision: 1, header: null, leafId: null, entryCount: 0, epoch: 'test' }, items: [], hasMore: false })
    const stale = deferred<Awaited<ReturnType<typeof transport.previewPiSession>>>()
    const freshBranch = { head: { sdkVersion: 'test', revision: 2, header: null, leafId: null, entryCount: 1, epoch: 'test' }, items: [], hasMore: false } as PiBranchPage
    const staleBranch = { head: { sdkVersion: 'test', revision: 1, header: null, leafId: null, entryCount: 0, epoch: 'test' }, items: [], hasMore: false } as PiBranchPage
    let signalledReads = 0
    const read = vi.spyOn(transport, 'previewPiSession').mockImplementation((_sessionId, _params, signal) => {
      if (signal) return new Promise<never>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true })
      })
      // 首个无信号读挂起为 A；之后（C）返回新快照。计数与 read 引用解耦，避免闭包时序问题。
      signalledReads += 1
      return signalledReads === 1
        ? stale.promise
        : Promise.resolve({ state: { model: { provider: 'test', id: 'fresh' }, thinkingLevel: 'high' }, branch: freshBranch })
    })
    const first = loadPiSessionData('session-a')
    const controller = new AbortController()
    const superseding = loadPiSessionData('session-a', controller.signal)
    controller.abort()
    await expect(superseding).rejects.toMatchObject({ name: 'AbortError' })
    await loadPiSessionData('session-a')
    expect(read).toHaveBeenCalledTimes(3)
    expect(piBranchStore.getData('session-a')?.head.revision).toBe(2)
    stale.resolve({ state: { model: { provider: 'test', id: 'stale' }, thinkingLevel: 'low' }, branch: staleBranch })
    await first
    expect(piBranchStore.getData('session-a')?.head.revision).toBe(2)
    expect(piSessionStateStore.getState('session-a')).toMatchObject({ model: { provider: 'test', id: 'fresh' } })
  })

  it('does not write back a deleted session from a stale in-flight list', async () => {
    const listing = deferred<Awaited<ReturnType<typeof transport.listAllPiSessions>>>()
    const staleSessions = [{ id: 'gone', path: 'C:/work/gone.jsonl', cwd: 'C:/work', created: new Date(0), modified: new Date(0), messageCount: 0, firstMessage: '', allMessagesText: '' }] as Awaited<ReturnType<typeof transport.listAllPiSessions>>
    const read = vi.spyOn(transport, 'listAllPiSessions')
      .mockReturnValueOnce(listing.promise)
      .mockResolvedValue([])
    const infoStore = piSessionInfoStore
    vi.spyOn(transport, 'deletePiSession').mockResolvedValue(null)
    const firstList = loadPiSessions()
    await deletePiSession('C:/work', 'C:\\work\\gone.jsonl')
    listing.resolve(staleSessions)
    await firstList
    expect(infoStore.getAll().some(item => item.id === 'gone')).toBe(false)
    await loadPiSessions()
    expect(read).toHaveBeenCalledTimes(2)
  })
})
