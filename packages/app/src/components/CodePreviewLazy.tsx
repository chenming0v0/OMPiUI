import { Component, createElement, lazy, Suspense, useMemo, useState, useSyncExternalStore, type ComponentProps, type ErrorInfo, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import type { CodePreview as CodePreviewComponent } from './CodePreview'
import { globalErrorHandler } from '../utils/errorHandling'
import { themeStore } from '../store/themeStore'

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
  const { codeWordWrap } = useSyncExternalStore(themeStore.subscribe, themeStore.getSnapshot)
  const wrap = wordWrap ?? codeWordWrap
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

function loadCodePreview() {
  return import('./CodePreview').then(module => ({ default: module.CodePreview }))
}

const InnerCodePreview = lazy(loadCodePreview)

function CodePreviewFailedFallback(props: CodePreviewProps & { onRetry: () => void }) {
  const { t } = useTranslation(['components', 'common'])
  const { onRetry, code, onChange, readOnly, ...rest } = props
  const editable = readOnly === false && typeof onChange === 'function'
  return (
    <div className="flex flex-col gap-2">
      {editable ? (
        <textarea
          value={code}
          onChange={event => onChange(event.target.value)}
          className="min-h-32 w-full resize-y overflow-auto p-3 font-mono text-sm leading-6 text-text-200 outline-none"
          style={{ maxHeight: rest.maxHeight }}
        />
      ) : (
        <CodePreviewFallback code={code} {...rest} />
      )}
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
  const Editor = useMemo(
    () => (attempt === 0 ? InnerCodePreview : lazy(loadCodePreview)),
    [attempt],
  )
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
        <Editor {...props} />
      </Suspense>
    </LazyLoadBoundary>
  )
}

export { LazyCodePreview as CodePreview }
