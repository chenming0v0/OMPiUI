import { Component, createElement, lazy, Suspense, useState, type ComponentProps, type ErrorInfo, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import type { CodePreview as CodePreviewComponent } from './CodePreview'
import { globalErrorHandler } from '../utils/errorHandling'

type CodePreviewProps = ComponentProps<typeof CodePreviewComponent>

class LazyLoadBoundary extends Component<
  { children: ReactNode; fallback: (retry: () => void) => ReactNode },
  { failed: boolean }
> {
  state = { failed: false }

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    globalErrorHandler('lazy code preview failed', error, false, info.componentStack)
  }

  retry = () => {
    this.setState({ failed: false })
  }

  render() {
    return this.state.failed ? this.props.fallback(this.retry) : this.props.children
  }
}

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

function CodePreviewFailedFallback(props: CodePreviewProps & { onRetry: () => void }) {
  const { t } = useTranslation(['components', 'common'])
  const { onRetry, ...rest } = props
  return (
    <div className="flex flex-col gap-2">
      <CodePreviewFallback {...rest} />
      <button
        type="button"
        onClick={onRetry}
        className="self-start rounded border border-border-200 px-2 py-1 text-[length:var(--fs-xs)] text-text-200 hover:bg-bg-200"
      >
        {t('errorBoundary.tryAgain')}
      </button>
    </div>
  )
}

export function LazyCodePreview(props: CodePreviewProps) {
  const [attempt, setAttempt] = useState(0)
  return (
    <LazyLoadBoundary
      key={attempt}
      fallback={retry => (
        <CodePreviewFailedFallback
          {...props}
          onRetry={() => {
            setAttempt(value => value + 1)
            retry()
          }}
        />
      )}
    >
      <Suspense fallback={<CodePreviewFallback {...props} />}>
        <InnerCodePreview {...props} />
      </Suspense>
    </LazyLoadBoundary>
  )
}

export { LazyCodePreview as CodePreview }
