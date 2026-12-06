import { useContext, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { useTranslation } from 'react-i18next'
import type { ExtensionUiDialogRequest, ExtensionUiDialogResponse, NativeAskQuestion as NativeQuestion } from '@ompiui/protocol'
import { extensionUiStore } from '../../omp/extensionUiStore'
import { respondPiExtensionUi } from '../../omp/controllers/index.js'
import { NativeAskQuestion } from './NativeAskQuestion'
import { NativeAskSlot } from './InlineAskRequests'
import { InlineAskRequestsContext } from './nativeAskContext'
import { NativeAskDialogCard } from './NativeAskDialogCard'
import { QuestionnaireActions } from './questionnaire/QuestionnaireControls'
import { QuestionnaireDock, type QuestionnaireDockControls } from './questionnaire/QuestionnaireDock'

type BasicRequest = Exclude<ExtensionUiDialogRequest, { kind: 'ask' | 'form' }>

export function ExtensionUiDialogCard({ request, ...dock }: { request: ExtensionUiDialogRequest } & QuestionnaireDockControls) {
  const { t } = useTranslation('components')
  const context = useContext(InlineAskRequestsContext)
  if (request.kind === 'ask' || request.kind === 'form') {
    return <QuestionnaireDock title={t('dialog.ask')} {...dock}>
      {context ? <NativeAskSlot request={request} /> : <NativeAskDialogCard request={request} />}
    </QuestionnaireDock>
  }
  return <BasicExtensionUiDialogCard request={request} {...dock} />
}

function BasicExtensionUiDialogCard({ request, ...dock }: { request: BasicRequest } & QuestionnaireDockControls) {
  const { t } = useTranslation(['common', 'components'])
  const [value, setValue] = useState(() =>
    request.kind === 'select'
      ? request.options[0] ?? ''
      : request.kind === 'editor'
        ? request.prefill ?? ''
        : '',
  )
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [responseId] = useState(() => globalThis.crypto?.randomUUID?.() ?? `${request.requestId}-${Date.now()}`)
  const submittingRef = useRef(false)
  const composingRef = useRef(false)

  // 选择弹窗显示选项说明，提交值仍为扩展提供的原始标签。
  const selectQuestion = useMemo<NativeQuestion | null>(() => {
    if (request.kind !== 'select') return null
    return {
      id: request.requestId,
      question: '',
      options: request.options.map((label, index) => ({
        label,
        ...(request.optionDetails?.[index]?.description ? { description: request.optionDetails[index].description } : {}),
      })),
    }
  }, [request])
  // 短文本框随内容增高，达到上限后在框内滚动。
  const multilineRef = useRef<HTMLTextAreaElement | null>(null)
  useEffect(() => {
    const el = multilineRef.current
    if (!el) return
    el.style.height = '0px'
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 64), 180)}px`
  }, [value])

  useEffect(() => {
    if (!request.expiresAt) return
    const remaining = new Date(request.expiresAt).getTime() - Date.now()
    if (remaining <= 0) {
      extensionUiStore.requestSettled(request.sessionId, request.requestId, request.workerGeneration)
      return
    }
    const timer = window.setTimeout(
      () => extensionUiStore.requestSettled(request.sessionId, request.requestId, request.workerGeneration),
      remaining,
    )
    return () => clearTimeout(timer)
  }, [request])

  const send = async (response: ExtensionUiDialogResponse) => {
    if (submittingRef.current) return
    const pending = extensionUiStore.getSnapshot().sessions[request.sessionId]?.pending
    if (!pending?.some(item => item.requestId === request.requestId && item.workerGeneration === request.workerGeneration)) return
    submittingRef.current = true
    setSubmitting(true)
    setError(null)
    try {
      await respondPiExtensionUi(request.sessionId, request.requestId, {
        ...response,
        responseId,
      })
      extensionUiStore.requestSettled(request.sessionId, request.requestId, request.workerGeneration)
    } catch (cause) {
      submittingRef.current = false
      setError(cause instanceof Error ? cause.message : String(cause))
      setSubmitting(false)
    }
  }

  const submit = () => {
    if (request.kind === 'confirm') return send({ confirmed: true })
    return send({ value })
  }
  const cancel = () =>
    request.kind === 'confirm' ? send({ confirmed: false }) : send({ cancelled: true })

  // 提示词编辑器用 Enter 提交，普通编辑器用 Ctrl/Cmd + Enter。输入法选词时忽略快捷键。
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const nativeEvent = event.nativeEvent
    if (composingRef.current || nativeEvent.isComposing || event.keyCode === 229) return
    const target = event.target as HTMLElement
    const isTextarea = target.tagName === 'TEXTAREA'
    if (event.key === 'Enter') {
      // 焦点位于按钮时，让 Enter 执行按钮自己的动作。
      if (target.closest('button')) return
      if (isTextarea) {
        if (event.shiftKey || event.altKey) return
        if (request.kind === 'editor' && !request.promptStyle && !(event.metaKey || event.ctrlKey)) return
      }
      if (submitting || (request.kind === 'select' && request.options.length === 0)) return
      event.preventDefault()
      void submit()
    } else if (event.key === 'Escape' && !submitting) {
      void cancel()
    }
  }

  return <QuestionnaireDock
    title={request.title}
    role="dialog"
    aria-label={request.title}
    onKeyDown={handleKeyDown}
    onCompositionStart={() => { composingRef.current = true }}
    onCompositionEnd={() => { composingRef.current = false }}
    {...dock}
  >
    <div className="questionnaire-stack">
      {request.kind === 'confirm' && request.message && (
        <p className="questionnaire-body whitespace-pre-wrap">{request.message}</p>
      )}
      {request.kind === 'select' && selectQuestion && (
        <NativeAskQuestion
          question={selectQuestion}
          ariaLabel={request.title}
          answer={{ id: request.requestId, selectedOptions: request.options.length ? [value] : [] }}
          custom={false}
          allowCustom={false}
          disabled={submitting}
          onChange={answer => setValue(answer.selectedOptions[0] ?? '')}
        />
      )}
      {request.kind === 'input' && (
        <textarea
          ref={multilineRef}
          aria-label={request.title}
          value={value}
          onChange={event => setValue(event.target.value)}
          placeholder={request.placeholder}
          disabled={submitting}
          autoFocus
          rows={2}
          className="questionnaire-input resize-none overflow-y-auto"
        />
      )}
      {request.kind === 'editor' && (
        <textarea
          aria-label={request.title}
          value={value}
          onChange={event => setValue(event.target.value)}
          data-prompt-style={request.promptStyle ? 'true' : undefined}
          disabled={submitting}
          autoFocus
          rows={8}
          className={`questionnaire-input resize-y ${request.promptStyle ? '' : 'font-mono'}`}
        />
      )}
      {error && <p role="alert" className="questionnaire-error">{error}</p>}
      <QuestionnaireActions
        submitLabel={request.kind === 'confirm' ? t('common:confirm') : t('common:submit')}
        cancelLabel={t('common:cancel')}
        canSubmit={request.kind !== 'select' || request.options.length > 0}
        submitting={submitting}
        onSubmit={submit}
        onCancel={cancel}
      />
    </div>
  </QuestionnaireDock>
}
