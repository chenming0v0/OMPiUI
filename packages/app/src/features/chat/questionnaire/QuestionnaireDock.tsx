import { useLayoutEffect, useRef, useState, type HTMLAttributes, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon, QuestionIcon } from '../../../components/Icons'
import { CodePreview } from '../../../components/CodePreviewLazy'
import './questionnaire.css'

export interface QuestionnaireDockControls {
  queueLength?: number
  queueIndex?: number
  onCollapse?: () => void
  onQueueNav?: (delta: -1 | 1) => void
}

type DockProps = QuestionnaireDockControls & Pick<HTMLAttributes<HTMLDivElement>, 'role' | 'aria-label' | 'onKeyDown' | 'onCompositionStart' | 'onCompositionEnd'> & {
  title: string
  children: ReactNode
}

/** 六种请求共用的底部宿主；标题和队列导航固定，长表单在内容区内滚动。 */
export function QuestionnaireDock({ title, children, queueLength = 1, queueIndex = 0, onCollapse, onQueueNav, ...dialogProps }: DockProps) {
  const { t } = useTranslation('components')
  const heading = useRef<HTMLHeadingElement>(null)
  const [overflow, setOverflow] = useState(false)
  useLayoutEffect(() => {
    const el = heading.current
    if (!el) return
    const measure = () => setOverflow(el.scrollHeight > el.clientHeight + 1)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [title])

  return <div className="questionnaire-dock" {...dialogProps}>
    <div className="questionnaire-dock-header">
      <QuestionIcon size={18} className="shrink-0 text-text-400" />
      <h3 ref={heading} title={title} className="questionnaire-title min-w-0 flex-1 line-clamp-2">{title}</h3>
      {queueLength > 1 && (onQueueNav ? <div className="questionnaire-pager">
        <button type="button" title={t('dialog.previous')} disabled={queueIndex === 0} onClick={() => onQueueNav(-1)}><ChevronLeftIcon size={16} /></button>
        <span>{queueIndex + 1}/{queueLength}</span>
        <button type="button" title={t('dialog.next')} disabled={queueIndex === queueLength - 1} onClick={() => onQueueNav(1)}><ChevronRightIcon size={16} /></button>
      </div> : <span className="questionnaire-caption">+{queueLength - 1}</span>)}
      {onCollapse && <button type="button" title={t('dialog.minimize')} className="questionnaire-minimize" onClick={onCollapse}><ChevronDownIcon size={16} /></button>}
    </div>
    <div className="questionnaire-dock-content custom-scrollbar">
      {overflow && <div className="mb-3"><CodePreview code={title} language="text" maxHeight={140} /></div>}
      {children}
    </div>
  </div>
}
