import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { LoaderCircle, RefreshCw } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { ChatArea, type ChatAreaHandle } from '../chat/ChatArea'
import { SessionNavigationContext, useSessionNavigation } from '../../contexts/SessionNavigationContext'
import { abortAndPrompt, abortPiOperation, sendPiUserMessage, setPiThinkingLevel } from '../../omp/controllers'
import { steerOmpSubagent } from '../../omp/transport'
import { serverStore } from '../../store/serverStore'
import { composerDraftKey } from '../chat/input/composerDraftStore'
import { appendPendingSends, createPendingSend, reconcilePendingSends } from '../pi-chat/pendingSend'
import { pendingSendStore } from '../pi-chat/pendingSendStore'
import type { SubagentPanelEntry } from './subagentPanelData'
import { useSubagentConversation } from './useSubagentConversation'
import { InputBox, type InputBoxProps } from '../chat/InputBox'
import { attachmentToImage } from '../pi-chat/attachmentToImage'
import { usePiModels, usePiSessionRuntimeState } from '../../omp/hooks'
import type { PiImageInput } from '../../omp/transport'

export function SubagentChat({ entry, parentSessionId }: { entry: SubagentPanelEntry; parentSessionId: string }) {
  const { t } = useTranslation('message')
  const conversation = useSubagentConversation(entry, parentSessionId)
  const { childSessionId, items: nativeItems, model, loading, error, isStreaming, refresh } = conversation
  const generation = serverStore.getActiveServerGeneration()
  const navigation = useSessionNavigation()
  const navigationValue = useMemo(() => ({ ...navigation, currentSessionId: childSessionId }), [navigation, childSessionId])
  const draftKey = composerDraftKey(serverStore.getActiveServer(), childSessionId, '', `subagent:${parentSessionId}:${entry.key}`)
  const pending = useSyncExternalStore(pendingSendStore.subscribe, pendingSendStore.getSnapshot)
  const [sendError, setSendError] = useState<string>()
  const mounted = useRef(true)
  const chat = useRef<ChatAreaHandle>(null)
  const visiblePending = useMemo(() => pending.filter(send => send.sessionId === childSessionId && send.serverGeneration === generation), [pending, childSessionId, generation])
  const items = useMemo(() => appendPendingSends(nativeItems, visiblePending, childSessionId, () => ''), [nativeItems, visiblePending, childSessionId])
  const isNativeChildActive = entry.outcome.executionStatus === 'running' || entry.outcome.executionStatus === 'pending'
  const state = usePiSessionRuntimeState(childSessionId)
  const { models } = usePiModels()
  const composerModels = useMemo(() => [...models], [models])
  const actualModel = useMemo(() => {
    if (!model) return undefined
    const matches = (value: string) => models.find(item => `${item.provider}/${item.id}` === value || `${item.provider}:${item.id}` === value)
      ?? models.find(item => item.id === value)
    return matches(model) ?? matches(model.replace(/:(?:off|minimal|low|medium|high|xhigh)$/, ''))
  }, [models, model])
  const thinkingLevel = typeof state?.thinkingLevel === 'string' ? state.thinkingLevel : undefined
  const thinkingLevels = actualModel?.supportedThinkingLevels ?? (thinkingLevel ? [thinkingLevel] : [])

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  useEffect(() => {
    pendingSendStore.update(current => {
      const own = current.filter(send => send.sessionId === childSessionId && send.serverGeneration === generation)
      const remaining = reconcilePendingSends(own, nativeItems)
      if (remaining === own) return current
      const byId = new Map(remaining.map(send => [send.id, send]))
      return current.flatMap(send => send.sessionId !== childSessionId || send.serverGeneration !== generation ? [send] : byId.has(send.id) ? [byId.get(send.id)!] : [])
    })
  }, [nativeItems, childSessionId, generation])
  useEffect(() => pendingSendStore.onAlert(alert => {
    if (alert.sessionId === childSessionId && alert.serverGeneration === generation) setSendError(alert.message)
  }), [childSessionId, generation])

  const send: InputBoxProps['onSend'] = async (text, attachments, options) => {
    if (!childSessionId) return false
    setSendError(undefined)
    const images = attachments.map(attachmentToImage).filter((image): image is PiImageInput => image !== null)
    if (isNativeChildActive && images.length) {
      setSendError(t('task.sidebar.textOnly'))
      return false
    }
    const message = createPendingSend(childSessionId, generation, text, images, nativeItems)
    pendingSendStore.begin(message)
    chat.current?.scrollToBottom()
    try {
      if (isNativeChildActive) {
        await steerOmpSubagent(parentSessionId, { subagentId: entry.id, sessionFile: entry.run?.sessionFile, message: text })
      } else if (options?.delivery === 'abortAndPrompt') {
        await abortAndPrompt(childSessionId, text, images.length ? images : undefined)
      } else {
        await sendPiUserMessage(childSessionId, text, images.length ? images : undefined, options?.delivery ?? 'steer')
      }
      pendingSendStore.accept(message.id)
      if (mounted.current && serverStore.getActiveServerGeneration() === generation) refresh()
      return true
    } catch (cause) {
      pendingSendStore.fail(message.id, cause)
      if (mounted.current && serverStore.getActiveServerGeneration() === generation) setSendError(cause instanceof Error ? cause.message : String(cause))
      return false
    }
  }

  const changeThinking = (level: string | undefined) => {
    if (!childSessionId || !level) return
    void setPiThinkingLevel(childSessionId, level).then(refresh).catch(cause => setSendError(String(cause)))
  }

  const stop = async () => {
    if (!childSessionId) return
    try { await abortPiOperation(childSessionId); refresh() }
    catch (cause) { setSendError(cause instanceof Error ? cause.message : String(cause)) }
  }

  return <SessionNavigationContext.Provider value={navigationValue}>
    <div data-chat-pane-root="true" className="flex h-full min-h-0 flex-col bg-bg-100">
      <header className="flex min-h-12 shrink-0 items-center gap-3 border-b border-border-200/40 px-4 py-2">
        <div className="min-w-0 flex-1">
          <div className="truncate text-[length:var(--fs-sm)] font-medium text-text-100">{entry.title || entry.id}</div>
          <div title={actualModel?.name} className="mt-0.5 truncate text-[length:var(--fs-xs)] text-text-400">{actualModel?.name || t('task.sidebar.modelUnknown')}</div>
        </div>
        {isStreaming && <LoaderCircle size={14} className="shrink-0 animate-spin text-accent-main-100" aria-label={t('task.outcome.execution.running')} />}
        <button type="button" onClick={refresh} disabled={loading} aria-label={t('task.sidebar.refresh')} className="rounded-md p-1.5 text-text-400 hover:bg-bg-200 disabled:opacity-40"><RefreshCw size={14} /></button>
      </header>
      {error && <div role="alert" className="shrink-0 px-4 py-2 text-[length:var(--fs-xs)] text-danger-100 break-words">{error}</div>}
      {entry.outcome.mergeStatus === 'failed' && <div role="alert" className="shrink-0 px-4 py-2 text-[length:var(--fs-xs)] text-danger-100">{entry.run?.mergeError || t('task.outcome.merge.failed')}</div>}
      <div className="min-h-0 flex-1">
        <ChatArea ref={chat} items={items} sessionId={childSessionId} isStreaming={isStreaming}
          loadState={loading && !items.length ? 'loading' : 'loaded'} bottomPadding={1}
          hasMoreHistory={conversation.hasMoreHistory} historyStartId={conversation.historyStartId} onLoadMore={conversation.onLoadMore} />
      </div>
      <div className="shrink-0">
        <InputBox paneId={`subagent:${parentSessionId}:${entry.key}`} sessionId={childSessionId} draftKey={draftKey}
          onSend={send} submissionDisabled={!childSessionId} rootPath={typeof state?.cwd === 'string' ? state.cwd : navigation.currentDirectory}
          isStreaming={!isNativeChildActive && isStreaming} onAbort={isNativeChildActive ? undefined : stop}
          variants={thinkingLevels} selectedVariant={thinkingLevel} variantsDisabled={isNativeChildActive}
          onVariantChange={changeThinking} models={composerModels}
          selectedModelKey={actualModel ? `${actualModel.provider}:${actualModel.id}` : null}
          fileCapabilities={{ image: !isNativeChildActive && Boolean(actualModel?.input.includes('image')), pdf: false, audio: false, video: false }}
          onScrollToBottom={() => chat.current?.scrollToBottom()}
          composerNotice={sendError ? <p role="alert" className="mx-3 mb-2 whitespace-pre-wrap break-words text-[length:var(--fs-xs)] text-danger-100">{sendError}</p> : undefined} />
      </div>
    </div>
  </SessionNavigationContext.Provider>
}
