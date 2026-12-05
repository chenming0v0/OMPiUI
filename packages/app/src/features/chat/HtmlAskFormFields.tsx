import { createElement, useId, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { MarkdownImage } from '../../components/MarkdownImage'
import { htmlAskError, type HtmlAskDraft, type HtmlAskForm, type HtmlAskNode } from './htmlAskForm'

const inputClass = 'min-h-7 w-full rounded-md border border-border-200/60 bg-transparent px-2.5 py-1 text-[length:var(--fs-sm)] text-text-100 placeholder:text-text-500 focus:border-text-400 focus:outline-none disabled:opacity-50'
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
    const choice = (option: number, checked: boolean) => update({ checked: field.multi ? checked ? [...draft.checked, option] : draft.checked.filter(value => value !== option) : [option], ...(!field.multi ? { custom: false, other: '' } : {}) })
    const common = { id, disabled: locked, 'aria-invalid': error ? true : undefined, 'aria-describedby': error ? `${id}-error` : undefined, 'aria-required': field.required, className: inputClass }
    let control: ReactNode
    if (field.type === 'select' && field.options) {
      control = <select {...common} multiple={field.multi} value={field.multi ? draft.checked.map(String) : String(draft.checked[0] ?? '')} onChange={event => update({ checked: Array.from(event.target.selectedOptions).map(option => Number(option.value)) })}>
        {field.options.map((option, position) => <option key={position} value={position} disabled={option.disabled}>{option.label}</option>)}
      </select>
    } else if (field.options) {
      control = <span id={id} role="group" aria-labelledby={`${id}-label`} aria-describedby={common['aria-describedby']} aria-invalid={common['aria-invalid']} className="flex flex-wrap gap-1.5">
        {field.options.map((option, position) => <label key={position} className="inline-flex min-h-7 max-w-full items-start gap-1.5 rounded-md border border-border-200/60 px-2.5 py-1 text-[length:var(--fs-sm)] text-text-200 has-[:checked]:border-text-100 has-[:checked]:bg-bg-300/40">
          <input type={field.type} name={id} checked={draft.checked.includes(position)} disabled={disabled || option.disabled} onChange={event => choice(position, event.target.checked)} className="mt-1 shrink-0" />
          <span className="whitespace-normal break-words">{option.label}</span>
        </label>)}
        {field.other && <label className="inline-flex min-h-7 items-start gap-1.5 rounded-md border border-dashed border-border-200/60 px-2.5 py-1 text-[length:var(--fs-sm)] text-text-200">
          <input type={field.type} name={id} checked={draft.custom} disabled={locked} onChange={event => update({ custom: event.target.checked, other: '', ...(!field.multi ? { checked: [] } : {}) })} className="mt-1" />
          {t('dialog.other')}
        </label>}
        {draft.custom && <input type="text" aria-label={`${field.label}: ${t('dialog.customInput')}`} value={draft.other} disabled={locked} onChange={event => update({ other: event.target.value })} className={inputClass} />}
      </span>
    } else if (field.type === 'textarea') {
      control = <textarea {...common} value={draft.text} placeholder={field.placeholder} rows={field.rows} onChange={event => update({ text: event.target.value })} />
    } else {
      control = <input {...common} type={field.type === 'range' ? 'number' : Object.hasOwn(textTypes, field.type) ? field.type : 'text'} value={draft.text} placeholder={field.placeholder} min={field.min} max={field.max} step="any" onChange={event => update({ text: event.target.value })} />
    }
    return <span key={key} className="my-2 block space-y-1.5">
      {field.options && field.type !== 'select' ? <span id={`${id}-label`} className="block text-[length:var(--fs-sm)] text-text-100">{field.label}{field.required && ' *'}</span> : <label htmlFor={id} className="block text-[length:var(--fs-sm)] text-text-100">{field.label}{field.required && ' *'}</label>}
      {control}
      {error && <span id={`${id}-error`} role="alert" className="block text-[length:var(--fs-sm)] text-danger-100">{t(`dialog.formValidation.${error}`, { min: field.min, max: field.max, minLength: field.minLength, maxLength: field.maxLength })}</span>}
    </span>
  }
  return <div className="space-y-2 break-words text-[length:var(--fs-sm)] text-text-200 [&_pre]:overflow-auto [&_pre]:whitespace-pre-wrap [&_pre]:rounded-md [&_pre]:bg-bg-200/40 [&_pre]:p-2 [&_table]:w-full [&_td]:border [&_td]:border-border-200/60 [&_td]:p-2 [&_th]:border [&_th]:border-border-200/60 [&_th]:p-2 [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:list-decimal [&_ol]:pl-5 [&_legend]:font-medium [&_svg]:max-h-80 [&_svg]:max-w-full">{form.nodes.map(renderNode)}</div>
}
