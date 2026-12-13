import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { CodePreviewFallback } from './CodePreviewLazy'
import {
  AVAILABLE_CODE_BLOCK_THEMES,
  DEFAULT_CODE_BLOCK_THEME_DARK,
  DEFAULT_CODE_BLOCK_THEME_LIGHT,
  filterThemesByType,
  normalizeCodeBlockTheme,
} from '../lib/codeBlockThemes'

describe('CodePreviewFallback', () => {
  it('renders the full code text before the editor chunk arrives', () => {
    render(<CodePreviewFallback code={'first line\nsecond line'} language="text" maxHeight={140} />)
    expect(screen.getByText(/first line/)).toBeInTheDocument()
    expect(screen.getByText(/second line/)).toBeInTheDocument()
  })

  it('keeps wordWrap=false from wrapping so the fallback does not jump width', () => {
    const { container } = render(
      <CodePreviewFallback code={'x'.repeat(200)} language="text" wordWrap={false} />,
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
