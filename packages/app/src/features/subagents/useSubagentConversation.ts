import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { isJsonObject } from '@ompiui/protocol'
import { loadMorePiBranchEntries, loadPiSessionData, openSubagentSession } from '../../omp/controllers'
import { piEventStream } from '../../omp/eventStream'
import { usePiBranchData, usePiSessionRuntimeState } from '../../omp/hooks'
import { extractToolExecutionText, liveToolOutputStore } from '../../omp/liveToolOutput'
import { ompSubagentStore, type OmpSubagentRun } from '../../omp/ompSubagentStore'
import { piBranchStore, piSessionStateStore } from '../../omp/state'
import { serverStore } from '../../store/serverStore'
import { appendSubagentConversationEvent, emptySubagentConversationEvents, subagentConversationItems, subagentConversationModel, type SubagentConversationEvents } from './subagentConversationData'
import type { SubagentPanelEntry } from './subagentPanelData'

interface ConversationState {
  scope: string
  childSessionId: string | null
  loading: boolean
  error?: string
  events: SubagentConversationEvents
}

const emptyEvents = emptySubagentConversationEvents()
const subscribeServer = (listener: () => void) => serverStore.subscribe(listener)
const serverGeneration = () => serverStore.getActiveServerGeneration()

/** Opening a child is observation only: no session.open/create, prompt, or runtime attach. */
export function useSubagentConversation(entry: SubagentPanelEntry, parentSessionId: string) {
  const generation = useSyncExternalStore(subscribeServer, serverGeneration)
  const snapshot = useSyncExternalStore(ompSubagentStore.subscribe, ompSubagentStore.getSnapshot)
  const matches = useCallback((run: OmpSubagentRun) => run.sessionId === parentSessionId && run.id === entry.id &&
    (!entry.toolCallId || run.parentToolCallId === entry.toolCallId) && (!entry.run?.runId || run.runId === entry.run.runId),
  [parentSessionId, entry.id, entry.toolCallId, entry.run?.runId])
  const run = snapshot.runs.find(matches) ?? entry.run
  const sessionFile = run?.sessionFile
  const scope = JSON.stringify([generation, parentSessionId, entry.key, run?.runId, sessionFile])
  const [conversation, setConversation] = useState<ConversationState>({ scope: '', childSessionId: null, loading: false, events: emptyEvents })
  const actions = useRef<{ scope: string; refresh: () => void; loadMore: () => Promise<void> } | null>(null)
  const childSessionId = conversation.scope === scope ? conversation.childSessionId : null
  const branch = usePiBranchData(childSessionId)
  const state = usePiSessionRuntimeState(childSessionId)

  useEffect(() => {
    const controller = new AbortController()
    const current = () => !controller.signal.aborted && serverGeneration() === generation
    let child: string | null = null
    let refreshTimer: ReturnType<typeof setTimeout> | undefined
    let refreshFlight: Promise<void> | undefined
    let loadMoreFlight: Promise<void> | undefined
    let refreshAgain = false
    const patch = (value: Partial<ConversationState>) => {
      if (current()) setConversation(previous => previous.scope === scope ? { ...previous, ...value } : previous)
    }
    setConversation({ scope, childSessionId: null, loading: Boolean(sessionFile), events: emptySubagentConversationEvents(),
      ...(!sessionFile ? { error: 'Subagent session file is not available yet' } : {}) })

    const refresh = (): Promise<void> => {
      if (!current() || !sessionFile) return Promise.resolve()
      if (refreshFlight) { refreshAgain = true; return refreshFlight }
      refreshFlight = (async () => {
        do {
          refreshAgain = false
          try {
            if (!child) {
              patch({ loading: true, error: undefined })
              const cwd = piSessionStateStore.getState(parentSessionId)?.cwd
              // The resolver shares its in-flight promise across consumers. StrictMode
              // cleanup must not abort the request that the next mount will reuse.
              const resolved = await openSubagentSession(typeof cwd === 'string' ? cwd : '', sessionFile)
              if (!current()) return
              child = resolved.id
              piEventStream.connect(child)
              patch({ childSessionId: child })
            }
            // Session refreshes are shared too; generation checks protect their stores,
            // while current() prevents a retired consumer from updating local state.
            await loadPiSessionData(child)
            patch({ error: undefined })
          } catch (error) {
            if (current()) patch({ error: error instanceof Error ? error.message : String(error) })
          } finally {
            patch({ loading: false })
          }
        } while (refreshAgain && current())
      })().finally(() => { refreshFlight = undefined })
      return refreshFlight
    }
    const scheduleRefresh = () => {
      if (!current() || refreshTimer !== undefined) return
      refreshTimer = setTimeout(() => { refreshTimer = undefined; void refresh() }, 250)
    }
    const loadMore = (): Promise<void> => {
      if (!current() || !child || !piBranchStore.getData(child)?.hasMore) return Promise.resolve()
      if (loadMoreFlight) return loadMoreFlight
      loadMoreFlight = loadMorePiBranchEntries(child, controller.signal)
        .catch(error => { if (current()) patch({ error: error instanceof Error ? error.message : String(error) }) })
        .finally(() => { loadMoreFlight = undefined })
      return loadMoreFlight
    }
    actions.current = { scope, refresh: () => { void refresh() }, loadMore }
    const unsubscribeEvents = ompSubagentStore.subscribeEvents((accepted, event) => {
      if (!current() || !matches(accepted) || (sessionFile && accepted.sessionFile !== sessionFile)) return
      setConversation(previous => previous.scope === scope
        ? { ...previous, events: appendSubagentConversationEvent(previous.events, event) } : previous)
      if (child && typeof event.toolCallId === 'string') {
        if (event.type === 'tool_execution_update' && isJsonObject(event.partialResult))
          liveToolOutputStore.set(event.toolCallId, child, extractToolExecutionText(event.partialResult))
        else if (event.type === 'tool_execution_end') liveToolOutputStore.delete(event.toolCallId)
      }
      if (event.phase === 'message_end' || event.type === 'message_end' || event.type === 'tool_execution_start' || event.type === 'tool_execution_end') scheduleRefresh()
    })
    // Registry observation/lifecycle changes are a wakeup, never fabricated tool results.
    let observed = ompSubagentStore.getSnapshot().runs.find(matches)
    const unsubscribeRuns = ompSubagentStore.subscribe(() => {
      const next = ompSubagentStore.getSnapshot().runs.find(matches)
      const changed = next?.activity !== observed?.activity || next?.status !== observed?.status ||
        next?.activityVersion !== observed?.activityVersion || next?.sessionFile !== observed?.sessionFile ||
        next?.progress?.toolCount !== observed?.progress?.toolCount
      observed = next
      if (changed) scheduleRefresh()
    })
    const unsubscribeServer = serverStore.onServerChange(() => controller.abort())
    piEventStream.connect(parentSessionId)
    void refresh()
    return () => {
      controller.abort()
      clearTimeout(refreshTimer)
      unsubscribeEvents()
      unsubscribeRuns()
      unsubscribeServer()
      piEventStream.disconnect(parentSessionId)
      if (child) piEventStream.disconnect(child)
      if (actions.current?.scope === scope) actions.current = null
    }
  }, [generation, scope, sessionFile, parentSessionId, matches])

  const refresh = useCallback(() => { if (actions.current?.scope === scope) actions.current.refresh() }, [scope])
  const onLoadMore = useCallback(async () => { if (actions.current?.scope === scope) await actions.current.loadMore() }, [scope])
  const isStreaming = state?.isStreaming === true || run?.activity === 'running' || run?.status === 'running'
  const events = conversation.scope === scope ? conversation.events : emptyEvents
  const task = run?.task ?? ''
  const startedAt = run?.startedAt ?? entry.timestamp ?? 0
  const items = useMemo(() => subagentConversationItems(branch, events, task, `subagent-task:${entry.key}`, startedAt, isStreaming),
    [branch, events, task, entry.key, startedAt, isStreaming])
  return {
    items,
    childSessionId,
    model: subagentConversationModel(state, branch, run?.progress?.resolvedModel),
    loading: conversation.scope !== scope ? Boolean(sessionFile) : conversation.loading,
    error: conversation.scope === scope ? conversation.error : undefined,
    refresh,
    isStreaming,
    hasMoreHistory: branch?.hasMore ?? false,
    historyStartId: branch?.items[0]?.id,
    onLoadMore,
  }
}
