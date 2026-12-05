import { describe, expect, it } from 'vitest'
import { htmlAskData, htmlAskError, initialHtmlAskDraft, parseHtmlAsk, safeHtmlAskImage } from './htmlAskForm'

describe('HTML ask semantics', () => {
  it('groups options across list/table layouts and ignores disabled options', () => {
    const form = parseHtmlAsk(`<form><ul><li><label><input type="checkbox" name="choice" value="a" checked>A</label></li></ul><table><tr><td><label><input type="checkbox" name="choice" value="b" checked disabled>B</label></td></tr></table><label><input type="checkbox" name="choice" value="c">C</label></form>`)
    expect(form.fields).toHaveLength(1)
    expect(form.fields[0].other).toBe(true)
    expect(htmlAskData(form, initialHtmlAskDraft(form))).toEqual({ choice: ['a'] })
  })

  it('does not inject Other when already authored, into selects, or into single checkboxes', () => {
    const form = parseHtmlAsk(`<label><input type="radio" name="r">First</label><label><input type="radio" name="r" value="other">Other choice</label><select name="s"><option>A</option><option>B</option></select><input name="c" type="checkbox">`)
    expect(form.fields.map(field => field.other)).toEqual([false, false, false])
    expect(htmlAskData(form, initialHtmlAskDraft(form))).toEqual({ s: 'A' })
  })

  it('treats blank Other as unanswered and preserves empty checkbox arrays', () => {
    const form = parseHtmlAsk(`<input type="radio" name="r" value="a" required><input type="radio" name="r" value="b"><input type="checkbox" name="c" value="a"><input type="checkbox" name="c" value="b">`)
    const drafts = initialHtmlAskDraft(form)
    drafts[0] = { ...drafts[0], custom: true, other: '   ' }
    expect(htmlAskError(form.fields[0], drafts[0])).toBe('required')
    expect(htmlAskData(form, drafts)).toEqual({ c: [] })
  })

  it.each([
    ['required', ' ', 'required'], ['type="number"', 'not-number', 'number'],
    ['type="number" min="2"', '1', 'min'], ['type="number" max="5"', '6', 'max'],
    ['minlength="3"', 'ab', 'minLength'], ['maxlength="3"', 'abcd', 'maxLength'],
    ['type="email"', 'invalid', 'email'], ['type="url"', '/relative', 'url'],
    ['pattern="[A-Z]{2}"', 'abc', 'pattern'], ['type="date"', 'not-date', 'date'],
  ])('validates %s', (attributes, text, error) => {
    const form = parseHtmlAsk(`<input name="answer" ${attributes}>`)
    expect(htmlAskError(form.fields[0], { text, checked: [], custom: false, other: '' })).toBe(error)
  })

  it('ignores malformed patterns and does not coerce ordinary text or dates to numbers', () => {
    const form = parseHtmlAsk('<input name="text" value="0042" pattern="["><input name="date" type="date" value="2026-12-05">')
    const drafts = initialHtmlAskDraft(form)
    expect(htmlAskError(form.fields[0], drafts[0])).toBeUndefined()
    expect(htmlAskData(form, drafts)).toEqual({ text: '0042', date: '2026-12-05' })
  })

  it.each([
    ['images/plot.png', 'images/plot.png'], ['/workspace/plot.png', '/workspace/plot.png'],
    ['file:///C:/repo/plot.png', 'C:/repo/plot.png'], ['file:///tmp/plot%20one.png', '/tmp/plot one.png'],
    ['C:\\repo\\plot.png', 'C:\\repo\\plot.png'], ['https://example.com/image.png', 'https://example.com/image.png'],
    ['data:image/png;base64,AA==', 'data:image/png;base64,AA=='],
    ['javascript:alert(1)', undefined], ['data:text/html;base64,AA==', undefined], ['data:image/svg+xml;base64,AA==', undefined],
    ['blob:https://example.com/id', undefined], ['file://remote/share/image.png', undefined], ['//evil.test/image.png', undefined],
  ])('routes safe image sources without allowing active content: %s', (source, expected) => {
    expect(safeHtmlAskImage(source)).toBe(expected)
  })
})
