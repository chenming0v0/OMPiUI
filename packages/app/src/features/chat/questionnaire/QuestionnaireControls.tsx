import { CheckIcon } from '../../../components/Icons'
import './questionnaire.css'

interface ChoiceProps {
  label: string
  description?: string
  hint?: string
  selected: boolean
  multiple?: boolean
  custom?: boolean
  disabled?: boolean
  onClick?: () => void
}

/** 待答选项和历史答案共用排版；历史答案只渲染文本，不进入键盘焦点顺序。 */
export function QuestionnaireChoice({ label, description, hint, selected, multiple, custom, disabled, onClick }: ChoiceProps) {
  const appearance = {
    className: 'questionnaire-choice',
    title: description,
    'data-selected': selected || undefined,
    'data-custom': custom || undefined,
  }
  const content = <>
    {multiple && <span aria-hidden="true" className="questionnaire-check">{selected && <CheckIcon size={13} />}</span>}
    <span className="min-w-0">
      {label}{hint && <span className="questionnaire-hint"> ({hint})</span>}
      {description && <span className="questionnaire-description">{description}</span>}
    </span>
  </>
  if (!onClick) return <span {...appearance}>{content}</span>
  return <button {...appearance} type="button" aria-pressed={selected} disabled={disabled} onClick={onClick}>{content}</button>
}

interface ActionsProps {
  submitLabel: string
  cancelLabel: string
  canSubmit: boolean
  submitting: boolean
  onSubmit: () => void
  onCancel: () => void
}

export function QuestionnaireActions({ submitLabel, cancelLabel, canSubmit, submitting, onSubmit, onCancel }: ActionsProps) {
  return <div className="questionnaire-actions">
    <button type="button" className="questionnaire-primary" disabled={submitting || !canSubmit} onClick={onSubmit}>
      {submitting ? '…' : submitLabel}
    </button>
    <button type="button" className="questionnaire-secondary" disabled={submitting} onClick={onCancel}>{cancelLabel}</button>
  </div>
}
