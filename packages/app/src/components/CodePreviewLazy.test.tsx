import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { CodePreviewFallback, LazyCodePreview } from './CodePreviewLazy'

vi.mock('../store/themeStore', () => {
  const snapshot = { codeWordWrap: false, codeFontScale: 0 }
  return { themeStore: { subscribe: () => () => {}, getSnapshot: () => snapshot } }
})
import {
  AVAILABLE_CODE_BLOCK_THEMES,
  DEFAULT_CODE_BLOCK_THEME_DARK,
  DEFAULT_CODE_BLOCK_THEME_LIGHT,
  filterThemesByType,
  normalizeCodeBlockTheme,
} from '../lib/codeBlockThemes'
const editorLoad = vi.hoisted(() => ({ fail: true }))

vi.mock('./CodePreview', () => ({
  CodePreview: () => {
    if (editorLoad.fail) throw new Error('chunk failed')
    return <div data-testid="code-editor">editor ready</div>
  },
}))

describe('LazyCodePreview', () => {
  it('falls back to full text with a retry when the editor component throws on render, then recovers', async () => {
    editorLoad.fail = true
    render(<LazyCodePreview code="hello lazy world" language="text" />)

    expect(await screen.findByText(/hello lazy world/)).toBeInTheDocument()
    const retry = await screen.findByRole('button', { name: 'Try again' })
    editorLoad.fail = false
    fireEvent.click(retry)
    expect(await screen.findByTestId('code-editor')).toBeInTheDocument()
  })
})


describe('CodePreviewFallback', () => {
  it('renders the full code text before the editor chunk arrives', () => {
    render(<CodePreviewFallback code={'first line\nsecond line'} language="text" maxHeight={140} />)
    expect(screen.getByText(/first line/)).toBeInTheDocument()
    expect(screen.getByText(/second line/)).toBeInTheDocument()
  })

  it('uses the theme default (no wrap) when wordWrap is omitted', () => {
    const { container } = render(
      <CodePreviewFallback code={'x'.repeat(200)} language="text" />,
    )
    const pre = container.querySelector('pre')
    expect(pre).not.toBeNull()
    expect(pre?.style.overflowWrap).toBe('normal')
    expect(pre?.style.whiteSpace).toBe('pre')
  })
})

describe('codeBlockThemes (build-injected catalog)', () => {
  it('exposes the injected bundled themes sorted by displayName', () => {
    expect(AVAILABLE_CODE_BLOCK_THEMES.length).toBeGreaterThan(0)
    const names = AVAILABLE_CODE_BLOCK_THEMES.map(t => t.displayName)
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)))
    expect(AVAILABLE_CODE_BLOCK_THEMES.some(t => t.id === DEFAULT_CODE_BLOCK_THEME_LIGHT)).toBe(true)
    expect(AVAILABLE_CODE_BLOCK_THEMES.some(t => t.id === DEFAULT_CODE_BLOCK_THEME_DARK)).toBe(true)
  })

  it('filters by type and normalizes unknown ids to the fallback', () => {
    const light = filterThemesByType('light')
    expect(light.length).toBeGreaterThan(0)
    expect(light.every(t => t.type === 'light')).toBe(true)
    expect(normalizeCodeBlockTheme('definitely-not-a-theme', DEFAULT_CODE_BLOCK_THEME_DARK)).toBe(
      DEFAULT_CODE_BLOCK_THEME_DARK,
    )
    expect(normalizeCodeBlockTheme(DEFAULT_CODE_BLOCK_THEME_LIGHT, DEFAULT_CODE_BLOCK_THEME_DARK)).toBe(
      DEFAULT_CODE_BLOCK_THEME_LIGHT,
    )
  })
})

describe('LazyCodePreview editable failure', () => {
  it('offers an editable textarea when the editor chunk fails in edit mode', async () => {
    editorLoad.fail = true
    const onChange = vi.fn()
    render(<LazyCodePreview code="draft text" language="text" readOnly={false} onChange={onChange} />)
    const box = await screen.findByDisplayValue('draft text')
    fireEvent.change(box, { target: { value: 'edited' } })
    expect(onChange).toHaveBeenCalledWith('edited')
  })
})