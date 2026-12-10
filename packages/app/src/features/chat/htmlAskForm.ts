export type HtmlAskData = Record<string, string | number | boolean | string[]>
export interface HtmlAskOption { value: string; label: string; description?: string; checked: boolean; disabled: boolean }
export interface HtmlAskField {
  name: string
  label: string
  type: string
  value: string
  required: boolean
  disabled: boolean
  placeholder: string
  min?: number
  max?: number
  minLength?: number
  maxLength?: number
  pattern?: string
  rows: number
  options?: HtmlAskOption[]
  content?: HtmlAskNode[]
  multi: boolean
  other: boolean
}
export type HtmlAskNode = string | { field: number } | { tag: string; props: Record<string, string>; children: HtmlAskNode[] } | { image: string; alt: string }
export interface HtmlAskForm { nodes: HtmlAskNode[]; fields: HtmlAskField[]; hidden: [string, string][] }
export interface HtmlAskDraft { text: string; checked: number[]; other: string; custom: boolean }

const skipped: Record<string, true> = { script: true, style: true, iframe: true, object: true, embed: true, link: true, meta: true, head: true, template: true, noscript: true, button: true }
const tags: Record<string, true> = { div: true, p: true, span: true, strong: true, b: true, em: true, i: true, code: true, kbd: true, samp: true, pre: true, blockquote: true, br: true, hr: true, h1: true, h2: true, h3: true, h4: true, h5: true, h6: true, ul: true, ol: true, li: true, dl: true, dt: true, dd: true, table: true, thead: true, tbody: true, tfoot: true, tr: true, th: true, td: true, caption: true, fieldset: true, legend: true }
const svgTags: Record<string, true> = { svg: true, g: true, path: true, circle: true, ellipse: true, rect: true, line: true, polyline: true, polygon: true, text: true, tspan: true, title: true, desc: true }
const svgAttrs: Record<string, string> = { viewBox: 'viewBox', width: 'width', height: 'height', x: 'x', y: 'y', x1: 'x1', y1: 'y1', x2: 'x2', y2: 'y2', cx: 'cx', cy: 'cy', r: 'r', rx: 'rx', ry: 'ry', d: 'd', points: 'points', fill: 'fill', stroke: 'stroke', 'stroke-width': 'strokeWidth', 'fill-rule': 'fillRule', 'stroke-linecap': 'strokeLinecap', 'stroke-linejoin': 'strokeLinejoin', opacity: 'opacity', transform: 'transform', 'text-anchor': 'textAnchor', 'font-size': 'fontSize' }

/** Only inert parsing: source elements/attributes are never mounted in the live document. */
export function parseHtmlAsk(html: string): HtmlAskForm {
  const template = document.createElement('template')
  template.innerHTML = html
  const root = template.content.querySelector('form') ?? template.content
  const fields: HtmlAskField[] = []
  const hidden: [string, string][] = []
  const groups = new Map<string, number>()
  const labels = new Map<string, Element>()
  const plain = (element: Element, lines = false): string => {
    const copy = element.cloneNode(true) as Element
    copy.querySelectorAll('script,style,input,select,textarea,button,svg').forEach(child => child.remove())
    copy.querySelectorAll('img').forEach(image => image.replaceWith(image.getAttribute('alt') ?? ''))
    if (lines) {
      // Source indentation is whitespace; only semantic breaks separate descriptions.
      const text = document.createTreeWalker(copy, NodeFilter.SHOW_TEXT)
      while (text.nextNode()) text.currentNode.textContent = (text.currentNode.textContent ?? '').replace(/\s+/g, ' ')
      copy.querySelectorAll('br').forEach(child => child.replaceWith('\n'))
      copy.querySelectorAll('small,p,div').forEach(child => { child.prepend('\n'); child.append('\n') })
      return (copy.textContent ?? '').split('\n').map(line => line.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n')
    }
    return (copy.textContent ?? '').replace(/\s+/g, ' ').trim()
  }
  root.querySelectorAll('label[for]').forEach(label => {
    const id = label.getAttribute('for')!
    if (!labels.has(id)) labels.set(id, label)
  })
  const number = (element: Element, name: string) => {
    const raw = element.getAttribute(name)
    return raw !== null && raw.trim() !== '' && Number.isFinite(Number(raw)) ? Number(raw) : undefined
  }
  const sideLabel = (element: Element, side: string) => element.getAttribute(side)?.replace(/\s+/g, ' ').trim() || undefined
  const children = (node: Node, svg = false, inCard = false): HtmlAskNode[] => Array.from(node.childNodes).flatMap(child => walk(child, svg, inCard))
  const walk = (node: Node, svg = false, inCard = false): HtmlAskNode[] => {
    if (node.nodeType === Node.TEXT_NODE) return [node.textContent ?? '']
    if (node.nodeType !== Node.ELEMENT_NODE) return []
    const element = node as Element
    const tag = element.localName
    if (Object.hasOwn(skipped, tag)) return []
    // 官方卡片只承载说明，内部控件和嵌套卡片不参与表单字段解析。
    if (inCard && ['input', 'select', 'textarea', 'booldeck', 'card'].includes(tag)) return []
    if (tag === 'booldeck') {
      return Array.from(element.querySelectorAll('card')).map(card => {
        const name = card.getAttribute('name') ?? ''
        const title = card.querySelector('p,h1,h2,h3,h4,h5,h6')
        const field: HtmlAskField = {
          name, label: (title ? plain(title) : '') || card.querySelector('img')?.getAttribute('alt') || name,
          type: 'boolean', value: '', required: false, disabled: false, placeholder: '', rows: 1, multi: false, other: false,
          content: children(card, false, true),
          options: [
            { value: 'true', label: sideLabel(card, 'yes') ?? sideLabel(element, 'yes') ?? 'Yes', checked: false, disabled: false },
            { value: 'false', label: sideLabel(card, 'no') ?? sideLabel(element, 'no') ?? 'No', checked: false, disabled: false },
          ],
        }
        return { field: fields.push(field) - 1 }
      })
    }
    if (svg || tag === 'svg') {
      if (!Object.hasOwn(svgTags, tag)) return []
      const props: Record<string, string> = {}
      for (const [attribute, prop] of Object.entries(svgAttrs)) {
        const value = element.getAttribute(attribute)
        // No URL paints, external references, CSS, event handlers or animation.
        if (value !== null && /^[\w\s.,+\-#()%]*$/.test(value) && !/url\s*\(/i.test(value)) props[prop] = value
      }
      if (tag === 'svg') {
        props.role = 'img'
        props['aria-label'] = element.getAttribute('aria-label') || element.querySelector('title')?.textContent || 'SVG'
      }
      return [{ tag, props, children: children(element, true) }]
    }
    if (tag === 'img') {
      const image = safeHtmlAskImage(element.getAttribute('src') ?? '')
      return image ? [{ image, alt: element.getAttribute('alt') ?? '' }] : []
    }
    if (tag === 'label') {
      const controls = element.querySelectorAll('input,select,textarea')
      if (controls.length) return inCard ? [] : Array.from(controls).flatMap(control => walk(control))
      if (element.hasAttribute('for')) return []
    }
    if (tag === 'input' || tag === 'select' || tag === 'textarea') {
      const type = tag === 'input' ? (element.getAttribute('type') ?? 'text').toLowerCase() : tag
      if (['button', 'submit', 'reset', 'image', 'file'].includes(type)) return []
      const name = element.getAttribute('name') ?? ''
      const disabled = element.hasAttribute('disabled') || !!element.closest('fieldset[disabled]')
      const value = type === 'textarea' ? (element.textContent ?? '').replace(/^\r?\n/, '') : element.getAttribute('value') ?? ''
      if (type === 'hidden') {
        if (name && !disabled) hidden.push([name, value])
        return []
      }
      const labelElement = element.closest('label') ?? labels.get(element.id)
      const choice = type === 'radio' || type === 'checkbox'
      const labelText = (labelElement ? plain(labelElement, choice) : '') || element.getAttribute('aria-label') || element.getAttribute('title') || ''
      const [label, ...description] = choice ? labelText.split('\n') : [labelText]
      const field: HtmlAskField = {
        name, label: label || name.replace(/[_-]+/g, ' '), type, value, disabled, required: element.hasAttribute('required'),
        placeholder: element.getAttribute('placeholder') ?? '', rows: Math.max(1, Math.min(20, number(element, 'rows') ?? 4)),
        min: number(element, 'min'), max: number(element, 'max'), minLength: number(element, 'minlength'), maxLength: number(element, 'maxlength'),
        pattern: element.getAttribute('pattern') ?? undefined,
        multi: type === 'checkbox' || (type === 'select' && element.hasAttribute('multiple')), other: false,
      }
      if (type === 'radio' || type === 'checkbox') {
        const option = { value: element.getAttribute('value') ?? 'on', label: label || value || name, ...(description.length ? { description: description.join(' ') } : {}), checked: element.hasAttribute('checked'), disabled }
        const key = `${type}\0${name}`
        const existing = name ? groups.get(key) : undefined
        if (existing !== undefined) {
          fields[existing].options!.push(option)
          fields[existing].required ||= field.required
          fields[existing].disabled &&= disabled
          return []
        }
        field.options = [option]
        field.label = element.closest('fieldset')?.querySelector('legend')?.textContent?.trim() || ''
        if (name) groups.set(key, fields.length)
      } else if (type === 'select') {
        field.options = Array.from(element.querySelectorAll('option')).map(option => ({ value: option.getAttribute('value') ?? plain(option), label: plain(option), checked: option.hasAttribute('selected'), disabled: disabled || option.hasAttribute('disabled') || !!option.closest('optgroup[disabled]') }))
        if (!field.multi && !field.options.some(option => option.checked)) {
          const first = field.options.find(option => !option.disabled)
          if (first) first.checked = true
        }
      }
      const index = fields.push(field) - 1
      return [{ field: index }]
    }
    return Object.hasOwn(tags, tag) ? [{ tag, props: {}, children: children(element, false, inCard) }] : children(element, false, inCard)
  }
  const nodes = children(root)
  for (const field of fields) field.other = !!field.options && field.type !== 'select' && field.type !== 'boolean' && field.options.length > 1 && !field.options.some(option => /^\s*other\b/i.test(option.label))
  return { nodes, fields, hidden }
}

/** Local paths use the existing workspace-scoped, approval-gated image reader. */
export function safeHtmlAskImage(source: string): string | undefined {
  const src = source.trim()
  if (!src) return undefined
  for (let index = 0; index < src.length; index++) {
    if (src.charCodeAt(index) < 32) return undefined
  }
  if (/^data:image\/(?:png|jpeg|gif|webp|bmp|x-icon);base64,[a-z0-9+/=\s]+$/i.test(src)) return src
  if (/^https?:\/\//i.test(src)) return src
  if (/^file:/i.test(src)) {
    try {
      const url = new URL(src)
      if (url.hostname && url.hostname !== 'localhost') return undefined
      const path = decodeURIComponent(url.pathname)
      return /^\/[a-z]:\//i.test(path) ? path.slice(1) : path
    } catch { return undefined }
  }
  if (/^[a-z]:[\\/]/i.test(src)) return src
  if (/^[a-z][a-z0-9+.-]*:/i.test(src) || src.startsWith('//') || src.startsWith('#')) return undefined
  return src
}

export function initialHtmlAskDraft(form: HtmlAskForm): HtmlAskDraft[] {
  return form.fields.map(field => {
    const checked = field.options?.flatMap((option, index) => option.checked && !option.disabled ? [index] : []) ?? []
    return { text: field.value, checked: field.multi ? checked : checked.slice(0, 1), other: '', custom: false }
  })
}

export function htmlAskValue(field: HtmlAskField, draft: HtmlAskDraft): string | number | boolean | string[] | undefined {
  if (field.type === 'boolean') return draft.checked.length ? draft.checked[0] === 0 : undefined
  if (!field.options) {
    if ((field.type === 'number' || field.type === 'range') && draft.text.trim() && Number.isFinite(Number(draft.text))) return Number(draft.text)
    return draft.text
  }
  const values = field.options.flatMap((option, index) => draft.checked.includes(index) && !option.disabled ? [option.value] : [])
  const other = field.other && draft.custom ? draft.other.trim() : ''
  return field.multi && field.options.length > 1 ? [...values, ...(other ? [other] : [])] : other || values[0]
}

export function htmlAskData(form: HtmlAskForm, drafts: HtmlAskDraft[]): HtmlAskData {
  const data: HtmlAskData = Object.create(null)
  for (const [name, value] of form.hidden) data[name] = value
  form.fields.forEach((field, index) => {
    if (!field.name || field.disabled) return
    const value = htmlAskValue(field, drafts[index])
    if (value !== undefined) data[field.name] = value
  })
  return data
}

export type HtmlAskError = 'required' | 'number' | 'min' | 'max' | 'minLength' | 'maxLength' | 'email' | 'url' | 'pattern' | 'date'
export function htmlAskError(field: HtmlAskField, draft: HtmlAskDraft): HtmlAskError | undefined {
  if (field.disabled || !field.name) return undefined
  const value = htmlAskValue(field, draft)
  if (field.options) return field.required && (value === undefined || (Array.isArray(value) && value.length === 0)) ? 'required' : undefined
  if (String(value ?? '').trim() === '') return field.required ? 'required' : undefined
  const text = String(value)
  if (field.type === 'number' || field.type === 'range') {
    if (!Number.isFinite(Number(text))) return 'number'
    if (field.min !== undefined && Number(text) < field.min) return 'min'
    if (field.max !== undefined && Number(text) > field.max) return 'max'
  }
  if (field.minLength !== undefined && text.length < field.minLength) return 'minLength'
  if (field.maxLength !== undefined && text.length > field.maxLength) return 'maxLength'
  if (field.type === 'email' && !/^[^\s@]+@[^\s@]+$/.test(text)) return 'email'
  if (field.type === 'url') { try { new URL(text) } catch { return 'url' } }
  if (field.type === 'date' && (!/^\d{4}-\d{2}-\d{2}$/.test(text) || !Number.isFinite(Date.parse(text)) || new Date(text).toISOString().slice(0, 10) !== text)) return 'date'
  if (field.pattern) {
    try { if (!new RegExp(`^(?:${field.pattern})$`, 'v').test(text)) return 'pattern' } catch { /* Invalid authored patterns are ignored, like upstream. */ }
  }
  return undefined
}
