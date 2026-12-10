import { createElement, useId, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { MarkdownImage } from '../../components/MarkdownImage'
import { htmlAskError, type HtmlAskDraft, type HtmlAskForm, type HtmlAskNode } from './htmlAskForm'
import { NativeAskQuestion } from './NativeAskQuestion'
import { HtmlAskBoolCard } from './HtmlAskBoolCard'

const textTypes: Record<string, true> = { text: true, number: true, date: true, 'datetime-local': true, time: true, month: true, week: true, email: true, url: true, tel: true, password: true, search: true, color: true }

/** Render only our parsed semantic model; no source DOM, HTML, CSS or handlers are forwarded. */
export function HtmlAskFormFields({ form, drafts, disabled, showErrors, onChange }: {
  form: HtmlAskForm
  drafts: HtmlAskDraft[]
  disabled: boolean
  showErrors: boolean
  onChange: (index: number, draft: HtmlAskDraft) => void
}) {
  const { t } = useTranslation('components')
  const prefix = useId()
  const renderNode = (node: HtmlAskNode, key: number): ReactNode => {
    if (typeof node === 'string') return node
    if ('image' in node) return <MarkdownImage key={key} src={node.image} alt={node.alt} />
    if ('tag' in node) return createElement(node.tag, { ...node.props, key }, ...node.children.map(renderNode))
    const index = node.field
    const field = form.fields[index]
    const draft = drafts[index]
    const id = `${prefix}-${index}`
    const locked = disabled || field.disabled
    const error = showErrors ? htmlAskError(field, draft) : undefined
    const update = (patch: Partial<HtmlAskDraft>) => onChange(index, { ...draft, ...patch })
    const common = { id, disabled: locked, 'aria-invalid': error ? true : undefined, 'aria-describedby': error ? `${id}-error` : undefined, 'aria-required': field.required, className: 'questionnaire-input' }
    let control: ReactNode
    if (field.type === 'boolean' && field.options) {
      control = <HtmlAskBoolCard label={field.label} yes={field.options[0].label} no={field.options[1].label}
        selected={draft.checked[0]} disabled={locked} onChange={selected => update({ checked: selected === undefined ? [] : [selected] })}>
        {field.content?.map(renderNode)}
      </HtmlAskBoolCard>
    } else if (field.options) {
      const label = field.label || field.options.map(option => option.label).join(' / ')
      control = <NativeAskQuestion
        question={{ id, question: field.type === 'select' ? field.label : '', multi: field.multi,
          options: field.options.map((option, position) => ({ label: option.label, description: option.description, value: String(position), disabled: option.disabled })) }}
        answer={{ id, selectedOptions: draft.checked.map(String), customInput: draft.custom ? draft.other : undefined }}
        custom={draft.custom}
        disabled={locked}
        allowCustom={field.other}
        ariaLabel={label}
        errorId={error ? `${id}-error` : undefined}
        onChange={answer => update({ checked: answer.selectedOptions.map(Number), custom: answer.customInput !== undefined, other: answer.customInput ?? '' })}
      />
    } else if (field.type === 'textarea') {
      control = <textarea {...common} value={draft.text} placeholder={field.placeholder} rows={field.rows} onChange={event => update({ text: event.target.value })} />
    } else {
      control = <input {...common} type={field.type === 'range' ? 'number' : Object.hasOwn(textTypes, field.type) ? field.type : 'text'} value={draft.text} placeholder={field.placeholder} min={field.min} max={field.max} step="any" onChange={event => update({ text: event.target.value })} />
    }
    return <span key={key} className="my-2 block min-w-0 space-y-2">
      {!field.options && <label htmlFor={id} className="questionnaire-title block">{field.label}{field.required && ' *'}</label>}
      {control}
      {error && <span id={`${id}-error`} role="alert" className="questionnaire-error block">{t(`dialog.formValidation.${error}`, { min: field.min, max: field.max, minLength: field.minLength, maxLength: field.maxLength })}</span>}
    </span>
  }
  return <div className="questionnaire-html space-y-4 [&_pre]:overflow-auto [&_pre]:whitespace-pre-wrap [&_pre]:rounded-md [&_pre]:bg-bg-200/40 [&_pre]:p-2 [&_table]:w-full [&_td]:border [&_td]:border-border-200/60 [&_td]:p-2 [&_th]:border [&_th]:border-border-200/60 [&_th]:p-2 [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:list-decimal [&_ol]:pl-5 [&_fieldset>legend]:mb-1 [&_svg]:max-h-80 [&_svg]:max-w-full">{form.nodes.map(renderNode)}</div>
}
