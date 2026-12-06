import { useId, useLayoutEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import type { NativeAskAnswer, NativeAskQuestion as Question } from '@ompiui/protocol'
import { QuestionnaireChoice } from './questionnaire/QuestionnaireControls'

type AskQuestion = Omit<Question, 'options'> & {
  options: (Question['options'][number] & { value?: string; disabled?: boolean })[]
}

export function NativeAskQuestion({ question, answer, custom, disabled, allowCustom = true, ariaLabel, errorId, onChange, onCustomChange }: {
  question: AskQuestion
  answer: NativeAskAnswer
  custom: boolean
  disabled: boolean
  allowCustom?: boolean
  ariaLabel?: string
  errorId?: string
  onChange: (answer: NativeAskAnswer) => void
  onCustomChange?: (enabled: boolean) => void
}) {
  const { t } = useTranslation('components')
  const labelId = useId()
  const inputRef = useRef<HTMLTextAreaElement>(null)
  useLayoutEffect(() => {
    const element = inputRef.current
    if (!element) return
    element.style.height = 'auto'
    element.style.height = `${Math.min(element.scrollHeight, 140)}px`
  }, [answer.customInput, custom])
  const select = (value: string) => {
    if (question.multi) {
      onChange({ ...answer, selectedOptions: answer.selectedOptions.includes(value) ? answer.selectedOptions.filter(selected => selected !== value) : [...answer.selectedOptions, value] })
    } else {
      onChange({ ...answer, selectedOptions: [value], customInput: undefined })
      onCustomChange?.(false)
    }
  }
  const toggleCustom = () => {
    const enabled = !custom
    onCustomChange?.(enabled)
    onChange({ ...answer, ...(enabled && !question.multi ? { selectedOptions: [] } : {}), customInput: enabled ? '' : undefined })
  }
  return <section className="min-w-0 space-y-2" aria-label={ariaLabel} aria-labelledby={question.question ? labelId : undefined}>
    {(question.header || question.question) && <div>
      {question.header && question.header !== question.question && <div className="questionnaire-caption mb-1">{question.header}</div>}
      {question.question && <div id={labelId} className="questionnaire-title">{question.question}</div>}
    </div>}
    <div role="group" aria-label={ariaLabel} aria-labelledby={question.question ? labelId : undefined} aria-invalid={errorId ? true : undefined} aria-describedby={errorId} className="questionnaire-options">
      {question.options.map((option, index) => {
        const value = option.value ?? option.label
        return <QuestionnaireChoice
          key={value}
          label={option.label}
          description={option.description}
          hint={question.recommended === index ? t('dialog.recommended') : undefined}
          selected={answer.selectedOptions.includes(value)}
          multiple={question.multi}
          disabled={disabled || option.disabled}
          onClick={() => select(value)}
        />
      })}
      {allowCustom && <QuestionnaireChoice label={t('dialog.other')} custom selected={custom} disabled={disabled} onClick={toggleCustom} />}
    </div>
    {question.options.filter(option => option.preview && answer.selectedOptions.includes(option.value ?? option.label)).map(option => (
      <pre key={option.value ?? option.label} className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md bg-bg-200/40 px-2.5 py-2 font-mono text-[length:var(--fs-base)] text-text-300">{option.preview}</pre>
    ))}
    {allowCustom && custom && <textarea
      ref={inputRef}
      aria-label={ariaLabel ? `${ariaLabel}: ${t('dialog.customInput')}` : t('dialog.customInput')}
      aria-invalid={errorId ? true : undefined}
      aria-describedby={errorId}
      placeholder={t('dialog.customInput')}
      value={answer.customInput ?? ''}
      disabled={disabled}
      onChange={event => onChange({ ...answer, customInput: event.target.value })}
      rows={1}
      autoFocus
      className="questionnaire-input resize-none overflow-y-auto"
    />}
  </section>
}
