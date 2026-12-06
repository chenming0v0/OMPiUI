import { render } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { DiffViewer } from './DiffViewer'

vi.mock('../store/themeStore', async importOriginal => {
  const actual = await importOriginal<typeof import('../store/themeStore')>()
  const snapshot = { diffStyle: 'lineNumbers' as const, codeWordWrap: false, codeFontScale: 0 }
  return {
    ...actual,
    themeStore: {
      subscribe: () => () => {},
      getSnapshot: () => snapshot,
    },
  }
})

vi.mock('../hooks/useSyntaxHighlight', () => ({
  useSyntaxHighlight: (code: string, options?: { mode?: 'html' | 'tokens' }) => ({
    output: options?.mode === 'tokens' ? code.split('\n').map(line => [{ content: line, color: '#fff' }]) : null,
    isLoading: false,
  }),
}))

describe('DiffViewer', () => {
  it('does not duplicate trailing characters when split word diff is syntax highlighted', () => {
    const { container } = render(
      <DiffViewer
        before={'const [isLoading, setIsLoading] = useState(false)\nif (!enabled) return'}
        after={'const [isLoading, setIsLoading] = useState(false)\nif (!enabled || delayMs > 0) return'}
        language="ts"
        viewMode="split"
        wordWrap={false}
      />,
    )

    expect(container.textContent).toContain('if (!enabled) return')
    expect(container.textContent).not.toContain('returnn')
  })
})
