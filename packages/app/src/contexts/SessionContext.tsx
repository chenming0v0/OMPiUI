import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import i18n from '../i18n'
import type { UiSession } from '../types/session'
import { createPiSession, loadPiSessions, deletePiSession } from '../omp/controllers/index.js'
import { filterPiSessionList, linkPiSessionForks, piSessionInfoToUiSession } from '../omp/nativeSessionListModel'
import { trackPiSession } from '../omp/ompSessionIndex'
import { pinnedSessionsStore } from '../store/pinnedSessionsStore'
import { paneLayoutStore } from '../store/paneLayoutStore'
import { activeSessionStore } from '../store/activeSessionStore'
import { useDirectory } from './useDirectory'
import { resolveWorkspacePath } from '../omp/workspaces.js'
import { sessionErrorHandler } from '../utils'
import { clearSessionRuntimeState } from '../utils/sessionLifecycle'
import { serverStore } from '../store/serverStore'
import { bootCacheScope, readBootCache, trimBootSessions, writeBootCache } from '../omp/bootCache'
import { afterStartupPreview } from '../omp/startupPreview'
import { SessionContext, type SessionContextValue } from './SessionContext.shared'

const SESSION_BOOT_CACHE_KIND = 'sessions'

/**
 * Last server-confirmed session list for this scope, used to paint the
 * sidebar on a warm reopen before `session.listAll` returns. Rows are
 * display data only; the fresh fetch always replaces them.
 */
function readCachedBootSessions(scope: string): UiSession[] | undefined {
  const cached = readBootCache<UiSession[]>(SESSION_BOOT_CACHE_KIND, scope)
  if (!cached || !Array.isArray(cached) || cached.length === 0) return undefined
  const sessions = cached
    .filter((session): session is UiSession =>
      !!session &&
      typeof session.id === 'string' && session.id.length > 0 &&
      typeof session.directory === 'string' &&
      typeof session.title === 'string' &&
      Number.isFinite(session.createdAt) &&
      Number.isFinite(session.updatedAt),
    )
    // A cached "running" dot describes a process that may be gone after reload.
    .map(({ subagentRunning: _staleRunning, ...session }) => session)
  return sessions.length > 0 ? trimBootSessions(sessions) : undefined
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const { currentDirectory } = useDirectory()
  // SWR seed: on a warm reopen the previous server-confirmed list paints
  // immediately (synchronous localStorage read); the fetch below still
  // revalidates in the background and replaces it. `isLoading` starts
  // false when seeded so the sidebar never swaps painted rows for a spinner.
  const [sessions, setSessions] = useState<UiSession[]>(() => readCachedBootSessions(bootCacheScope()) ?? [])
  const [isLoading, setIsLoading] = useState(sessions.length === 0)
  const [search, setSearch] = useState('')
  const requestIdRef = useRef(0)
  const allSessionsRef = useRef(sessions)
  const searchRef = useRef('')
  const retryTimerRef = useRef<number | null>(null)
  const fetchSessionsRef = useRef<(retryAttempt?: number) => Promise<void>>(() => Promise.resolve())
  // ── 事件刷新合并 ──
  // ompiui:sessions-changed 在会话生命周期/事件流重连时可能高频触发，每个订阅者
  // 各自全量拉取会形成请求风暴（侧边栏抽搐）。防抖窗口内合并为一次；
  // 请求进行中再来变更则在完成后补刷一次（尾合并，避免丢最后一次变化）。
  const fetchTimerRef = useRef<number | null>(null)
  const fetchInFlightRef = useRef(false)
  const fetchQueuedRef = useRef(false)
  // 本地创建但还没落盘的会话：pi 要等首个条目才写文件，磁盘扫描在这之前
  // 看不到它们。挂起期内刷新列表时保留，落盘或超时后交给磁盘数据。
  const pendingRef = useRef(new Map<string, number>())
  const PENDING_TTL_MS = 60_000

  // 始终拉全局列表：activeSessionStore（活跃 tab）需要跨工作区解析任意活跃
  // session 的 id/directory，标题/目录展示也要全局；“按当前工作区过滤显示”
  // 是显示层的事（SidePanel 自己做），这里不感知目录。
  const fetchSessions = useCallback(async (retryAttempt = 0) => {
    if (fetchInFlightRef.current) {
      // 上一次还没结束：合并到完成后补刷（尾合并）
      fetchQueuedRef.current = true
      return
    }
    fetchInFlightRef.current = true
    const requestId = ++requestIdRef.current
    // Capture the scope this fetch is for: a server switch mid-flight bumps
    // the request id and reseeds from the new scope, so a late response
    // must not overwrite the new server's rows or cache.
    const scope = bootCacheScope()
    // 有已画出的行（种子或上次结果）时不切换 loading：后台重验证静默替换，
    // 否则侧边栏会被 spinner 行替换、高度塌缩。无数据时才用 loading 门闸。
    const hasPaintedRows = () => allSessionsRef.current.length > 0
    if (!hasPaintedRows()) setIsLoading(true)
    try {
      const nativeSessions = await loadPiSessions()
      if (requestId !== requestIdRef.current) return
      const mapped = nativeSessions.map(piSessionInfoToUiSession).filter((session): session is UiSession => session !== null)
      const diskSnapshot = linkPiSessionForks(mapped)
      let next = diskSnapshot
      if (pendingRef.current.size) {
        const onDisk = new Set(mapped.map(session => session.id))
        const now = Date.now()
        for (const [id, since] of pendingRef.current) {
          if (onDisk.has(id) || now - since > PENDING_TTL_MS) pendingRef.current.delete(id)
        }
        const pending = allSessionsRef.current.filter(session => pendingRef.current.has(session.id))
        if (pending.length) next = linkPiSessionForks([...pending, ...mapped])
      }
      allSessionsRef.current = next
      // 只有服务器确认的磁盘快照可以进启动缓存；本地挂起会话
      //（pendingRef 里尚未落盘的行）要等下次磁盘快照再持久化。
      writeBootCache(SESSION_BOOT_CACHE_KIND, trimBootSessions(diskSnapshot), scope)
      activeSessionStore.syncPiSummaries(next.map(session => ({
        id: session.id,
        title: session.title,
        directory: session.directory,
      })))
      setSessions(filterPiSessionList(next, searchRef.current))
    } catch (error) {
      if (requestId !== requestIdRef.current) return
      if (retryAttempt < 3) {
        if (retryTimerRef.current) clearTimeout(retryTimerRef.current)
        retryTimerRef.current = window.setTimeout(() => {
          if (requestId !== requestIdRef.current) return
          void fetchSessionsRef.current(retryAttempt + 1)
        }, [500, 1500, 3000][retryAttempt])
      }
      // 最终失败保留已有列表：后端冷启动/抖动时不清空用户可见数据，
      // 后续由 sessions-changed 事件或下一次操作触发刷新恢复。
      sessionErrorHandler('fetch sessions', error)
    } finally {
      if (requestId === requestIdRef.current) fetchInFlightRef.current = false
      if (requestId === requestIdRef.current) {
        setIsLoading(false)
        if (fetchQueuedRef.current) {
          fetchQueuedRef.current = false
          void fetchSessionsRef.current()
        }
      }
    }
  }, [])

  // 事件驱动刷新：防抖合并（300ms 窗口内多事件只拉一次）
  const scheduleFetch = useCallback(() => {
    if (fetchTimerRef.current !== null) return
    fetchTimerRef.current = window.setTimeout(() => {
      fetchTimerRef.current = null
      void fetchSessionsRef.current()
    }, 300)
  }, [])

  useEffect(() => {
    fetchSessionsRef.current = fetchSessions
  }, [fetchSessions])

  // 仅首挂时让目标会话先发出预览；期间手动刷新或切服已发起的新请求优先。
  useEffect(() => {
    const requestId = requestIdRef.current
    const cancel = afterStartupPreview(() => {
      if (requestId === requestIdRef.current) void fetchSessions()
    })
    return () => {
      cancel()
      if (retryTimerRef.current) clearTimeout(retryTimerRef.current)
    }
  }, [fetchSessions])
  useEffect(() => {
    searchRef.current = search
    setSessions(filterPiSessionList(allSessionsRef.current, search))
  }, [search])

  useEffect(() => {
    window.addEventListener('ompiui:sessions-changed', scheduleFetch)
    return () => {
      window.removeEventListener('ompiui:sessions-changed', scheduleFetch)
      if (fetchTimerRef.current !== null) {
        clearTimeout(fetchTimerRef.current)
        fetchTimerRef.current = null
      }
    }
  }, [scheduleFetch])

  // 服务器切换:作废旧服务器的会话行、待落盘本地会话与在途请求,并立即向新服务器重拉。
  // 不依赖工作区订阅(首页无 workspace 订阅时也必须生效)。
  useEffect(() => serverStore.onServerChange(() => {
    requestIdRef.current += 1
    fetchInFlightRef.current = false
    fetchQueuedRef.current = false
    if (fetchTimerRef.current !== null) {
      clearTimeout(fetchTimerRef.current)
      fetchTimerRef.current = null
    }
    if (retryTimerRef.current) {
      clearTimeout(retryTimerRef.current)
      retryTimerRef.current = null
    }
    pendingRef.current.clear()
    // 新服务器先画出它自己的种子行；旧服种子的标题/目录元数据从
    // activeSessionStore 里摘掉，避免重验证到达前显示上一台的标题。
    // 数据本身不跨服：新服种子只来自 bootCache 的新 scope。
    for (const session of allSessionsRef.current) activeSessionStore.removeSession(session.id)
    const seeded = readCachedBootSessions(bootCacheScope())
    allSessionsRef.current = seeded ?? []
    if (seeded) {
      activeSessionStore.syncPiSummaries(seeded.map(session => ({
        id: session.id,
        title: session.title,
        directory: session.directory,
      })))
    }
    setSessions(seeded ? filterPiSessionList(seeded, searchRef.current) : [])
    setIsLoading(seeded === undefined)
    // 推迟到同步监听器(bootstrap 中止在途请求等)执行完毕后再发起
    void Promise.resolve().then(() => fetchSessionsRef.current())
  }), [])

  const refresh = useCallback(() => fetchSessions(), [fetchSessions])
  const loadMore = useCallback(async () => {}, [])

  const registerSession = useCallback((session: UiSession) => {
    pendingRef.current.set(session.id, Date.now())
    allSessionsRef.current = [session, ...allSessionsRef.current.filter(item => item.id !== session.id)]
    setSessions(filterPiSessionList(allSessionsRef.current, searchRef.current))
    // 落盘广播丢失（消息发送失败、worker 崩了）时，靠延迟对账把幽灵
    // 条目清出列表
    window.setTimeout(() => {
      window.dispatchEvent(new CustomEvent('ompiui:sessions-changed'))
    }, 15_000)
  }, [])

  const createSession = useCallback(async (title?: string) => {
    // 未选目录时恢复保存的项目，最终兜底为服务器用户主目录。
    const directory = currentDirectory?.trim() || (await resolveWorkspacePath()) || ''
    if (!directory) throw new Error('Choose a project directory before creating a session')
    const created = await createPiSession(directory)
    const now = Date.now()
    const session: UiSession = {
      id: created.sessionId,
      directory,
      title: title?.trim() || i18n.t('chat:sidebar.newChat'),
      createdAt: now,
      updatedAt: now,
    }
    trackPiSession(created.sessionId, directory)
    registerSession(session)
    return session
  }, [currentDirectory, registerSession])

  const deleteSession = useCallback(async (id: string) => {
    const session = allSessionsRef.current.find(item => item.id === id)
    if (!session?.path || !session.directory) throw new Error('Pi session file is unavailable')
    await deletePiSession(session.directory, session.path)
    pinnedSessionsStore.unpin(id)
    clearSessionRuntimeState(id)
    paneLayoutStore.clearSession(id)
    pendingRef.current.delete(id)
    allSessionsRef.current = allSessionsRef.current.filter(item => item.id !== id)
    writeBootCache(SESSION_BOOT_CACHE_KIND, trimBootSessions(linkPiSessionForks(allSessionsRef.current)), bootCacheScope())
    setSessions(filterPiSessionList(allSessionsRef.current, search))
    // 广播删除：其他列表消费者（useSessions 等独立实例）不共享本 context
    // 的状态，需要事件触发重拉，否则删除后它们的列表一直显示旧数据。
    window.dispatchEvent(new CustomEvent('ompiui:sessions-changed'))
  }, [search])

  const value = useMemo<SessionContextValue>(() => ({
    sessions,
    isLoading,
    isLoadingMore: false,
    hasMore: false,
    search,
    setSearch,
    refresh,
    loadMore,
    createSession,
    registerSession,
    deleteSession,
  }), [sessions, isLoading, search, refresh, loadMore, createSession, registerSession, deleteSession])

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>
}
