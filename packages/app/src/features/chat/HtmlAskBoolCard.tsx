import { useRef, type PointerEvent, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { QuestionnaireChoice } from './questionnaire/QuestionnaireControls'

/** 卡片保留官方右滑是、左滑否与跳过语义，并提供可触摸、可键盘操作的按钮。 */
export function HtmlAskBoolCard({ label, yes, no, selected, disabled, onChange, children }: {
  label: string
  yes: string
  no: string
  selected?: number
  disabled: boolean
  onChange: (selected?: number) => void
  children: ReactNode
}) {
  const { t } = useTranslation('common')
  const swipe = useRef<{ id: number; x: number; y: number } | null>(null)
  const start = (event: PointerEvent<HTMLDivElement>) => {
    if (disabled || event.pointerType === 'mouse') return
    swipe.current = { id: event.pointerId, x: event.clientX, y: event.clientY }
    event.currentTarget.setPointerCapture(event.pointerId)
  }
  const finish = (event: PointerEvent<HTMLDivElement>) => {
    const origin = swipe.current
    swipe.current = null
    if (disabled || !origin || origin.id !== event.pointerId) return
    const dx = event.clientX - origin.x
    const dy = event.clientY - origin.y
    if (Math.abs(dx) >= 48 && Math.abs(dx) > Math.abs(dy) * 1.5) onChange(dx > 0 ? 0 : 1)
  }
  return <section role="group" aria-label={label} className="space-y-3 rounded-lg border border-border-200 p-3">
    <div className="touch-pan-y space-y-2" data-ask-card-content onPointerDown={start} onPointerUp={finish} onPointerCancel={() => { swipe.current = null }}>
      {children}
    </div>
    <div className="questionnaire-options">
      <QuestionnaireChoice label={yes} selected={selected === 0} disabled={disabled} onClick={() => onChange(0)} />
      <QuestionnaireChoice label={no} selected={selected === 1} disabled={disabled} onClick={() => onChange(1)} />
    </div>
    <div className="questionnaire-actions">
      <button type="button" className="questionnaire-secondary" aria-label={`${t('skip')}: ${label}`} disabled={disabled} onClick={() => onChange()}>{t('skip')}</button>
    </div>
  </section>
}
