import { createElement, lazy, Suspense, type ComponentProps } from 'react'
import type { CodePreview as CodePreviewComponent } from './CodePreview'

type CodePreviewProps = ComponentProps<typeof CodePreviewComponent>

/**
 * CodeMirror 加载前的静态文本兜底：与编辑器共用 maxHeight 与等宽回退，
 * 避免 chunk 到达前空白或高度跳动。只读文本盒，无 Codemirror 依赖。
 */
export function CodePreviewFallback({ code, maxHeight, wordWrap }: CodePreviewProps) {
  const wrap = wordWrap !== false
  return createElement(
    'pre',
    {
      className: 'overflow-auto p-3 font-mono text-sm leading-6 text-text-200',
      style: {
        maxHeight: maxHeight !== undefined ? Math.max(maxHeight, 0) : undefined,
        whiteSpace: wrap ? 'pre-wrap' : 'pre',
        overflowWrap: wrap ? 'break-word' : 'normal',
        wordBreak: wrap ? 'break-word' : undefined,
      },
    },
    code,
  )
}

const InnerCodePreview = lazy(() =>
  import('./CodePreview').then(module => ({ default: module.CodePreview })),
)

export function LazyCodePreview(props: CodePreviewProps) {
  return (
    <Suspense fallback={<CodePreviewFallback {...props} />}>
      <InnerCodePreview {...props} />
    </Suspense>
  )
}

export { LazyCodePreview as CodePreview }
