import { Component, Suspense, lazy, useEffect, useMemo, useState, useSyncExternalStore, type ComponentType, type ReactNode } from 'react'
import type { TargetLineRange } from './codeMirrorReadonlyExtensions'
import type { CodeMirrorReadonlyProps } from './CodeMirrorReadonly'
import { useSyntaxHighlightRef } from '../hooks/useSyntaxHighlight'
import { themeStore } from '../store/themeStore'

function createCodeMirrorReadonly() {
  return lazy(() =>
    import('./CodeMirrorReadonly').then((module) => ({ default: module.CodeMirrorReadonly })),
  )
}

// Per-instance lazy type: React.lazy caches a rejected load on the type
// itself, so each retry must build a FRESH per-instance lazy type (useMemo
// keyed by retryKey below) — never a module-global holder, which would
// remount every other editor instance on any single retry.

// Inlined from codeMirrorReadonlyExtensions (same formula as DiffViewer) so
// this entry module does not statically pull @codemirror into first load.
function codeLineHeight(offset: number): number {
  return 24 + offset * 2
}

interface CodePreviewProps {
  code: string
  language: string
  maxHeight?: number
  isResizing?: boolean
  isVisible?: boolean
  layoutVersion?: number
  wordWrap?: boolean
  targetLine?: number | null
  targetKey?: string
  targetRanges?: readonly TargetLineRange[]
  readOnly?: boolean
  onChange?: (value: string) => void
}

// The CodeMirror chunk is deferred so sessions that never expand code do not
// pay its parse cost on first open. Until it arrives (or if it fails to load)
// the full code stays visible in a plain, selectable <pre>; in editable mode
// a textarea writes through onChange so no draft edit is lost either way.
export function CodePreview({
  code,
  language,
  maxHeight,
  isResizing = false,
  isVisible = true,
  layoutVersion,
  wordWrap,
  targetLine,
  targetKey,
  targetRanges,
  readOnly = true,
  onChange,
}: CodePreviewProps) {
  const { codeWordWrap, codeFontScale } = useSyncExternalStore(themeStore.subscribe, themeStore.getSnapshot)
  const resolvedWordWrap = wordWrap ?? codeWordWrap
  const { tokensRef, version } = useSyntaxHighlightRef(code, {
    lang: language,
    enabled: language !== 'text',
  })
  const [retryKey, setRetryKey] = useState(0)
  const CodeMirrorReadonly = useMemo(() => createCodeMirrorReadonly(), [retryKey])
  const onRetry = () => setRetryKey((key) => key + 1)
  const editorProps: CodeMirrorReadonlyProps = {
    code,
    tokensRef,
    tokensVersion: version,
    wordWrap: resolvedWordWrap,
    lineHeight: codeLineHeight(codeFontScale),
    maxHeight,
    isResizing,
    isVisible,
    layoutVersion,
    targetLine,
    targetKey,
    targetRanges,
    readOnly,
    onChange,
  }
  const fallback = (
    <PlainCodeFallback
      code={code}
      wordWrap={resolvedWordWrap}
      lineHeight={codeLineHeight(codeFontScale)}
      maxHeight={maxHeight}
      editable={!readOnly}
      onChange={onChange}
      showRetry={false}
      onRetry={onRetry}
    />
  )
  const errorFallback = (
    <PlainCodeFallback
      code={code}
      wordWrap={resolvedWordWrap}
      lineHeight={codeLineHeight(codeFontScale)}
      maxHeight={maxHeight}
      editable={!readOnly}
      onChange={onChange}
      showRetry
      onRetry={onRetry}
    />
  )

  // Plain-text previews (e.g. questionnaire overflow titles) never need the
  // editor: render the fallback directly without triggering the CM chunk.
  if (language === 'text' && readOnly) return fallback

  // Editable mode renders through EditableCodePreview below: the ancestor
  // chain above the fallback textarea never changes type (a root-level
  // focused/not-focused switch would unmount the textarea on focus),
  // so focus/cursor survive the deferred CM swap once the user blurs.
  if (!readOnly) {
    return (
      <EditableCodePreview
        key={retryKey}
        {...editorProps}
        wordWrap={resolvedWordWrap}
        lineHeight={codeLineHeight(codeFontScale)}
        onRetry={onRetry}
      />
    )
  }

  return (
    <LazyChunkBoundary key={retryKey} fallback={errorFallback}>
      <Suspense fallback={fallback}>
        <CodeMirrorReadonly {...editorProps} />
      </Suspense>
    </LazyChunkBoundary>
  )
}

// Editable surface with a stable ancestor chain. Load state is owned here:
// dynamic import in an effect (no Suspense above the textarea), and the
// fallback always renders at the same position until the editor is loaded
// AND the textarea has blurred — so the focus-state flip never changes an
// ancestor type and React never unmounts the focused textarea. Draft text
// is single-owned by the caller via code/onChange in both surfaces.
function EditableCodePreview({
  wordWrap,
  lineHeight,
  onRetry,
  ...editorProps
}: CodeMirrorReadonlyProps & { wordWrap: boolean; lineHeight: number; onRetry: () => void }) {
  const [LoadedEditor, setLoadedEditor] = useState<ComponentType<CodeMirrorReadonlyProps> | null>(null)
  const [failed, setFailed] = useState(false)
  const [focused, setFocused] = useState(false)

  useEffect(() => {
    let cancelled = false
    import('./CodeMirrorReadonly')
      .then((module) => {
        if (!cancelled) setLoadedEditor(() => module.CodeMirrorReadonly)
      })
      .catch(() => {
        if (!cancelled) setFailed(true)
      })
    return () => {
      cancelled = true
    }
  }, [])

  if (failed) {
    return (
      <PlainCodeFallback
        code={editorProps.code}
        wordWrap={wordWrap}
        lineHeight={lineHeight}
        maxHeight={editorProps.maxHeight}
        editable
        onChange={editorProps.onChange}
        showRetry
        onRetry={onRetry}
      />
    )
  }

  if (LoadedEditor && !focused) {
    return <LoadedEditor {...editorProps} wordWrap={wordWrap} lineHeight={lineHeight} />
  }

  return (
    <PlainCodeFallback
      code={editorProps.code}
      wordWrap={wordWrap}
      lineHeight={lineHeight}
      maxHeight={editorProps.maxHeight}
      editable
      onChange={editorProps.onChange}
      showRetry={false}
      onFocusChange={setFocused}
      onRetry={onRetry}
    />
  )
}

// Contains a failed deferred-chunk load to this code block: the plain-text
// fallback (with retry) renders instead of the root app error page.
class LazyChunkBoundary extends Component<
  { children: ReactNode; fallback: ReactNode },
  { failed: boolean }
> {
  state = { failed: false }

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true }
  }

  render(): ReactNode {
    return this.state.failed ? this.props.fallback : this.props.children
  }
}

function PlainCodeFallback({
  code,
  wordWrap,
  lineHeight,
  maxHeight,
  editable,
  onChange,
  showRetry,
  onFocusChange,
  onRetry,
}: {
  code: string
  wordWrap: boolean
  lineHeight: number
  maxHeight?: number
  editable: boolean
  onChange?: (value: string) => void
  showRetry: boolean
  onFocusChange?: (focused: boolean) => void
  onRetry: () => void
}) {
  const scrollStyle = maxHeight !== undefined ? { maxHeight, lineHeight: `${lineHeight}px` } : { lineHeight: `${lineHeight}px` }
  const wrapClass = wordWrap ? 'whitespace-pre-wrap break-words' : 'whitespace-pre'

  if (editable) {
    return (
      <div className="w-full" style={maxHeight !== undefined ? { maxHeight } : undefined}>
        <textarea
          aria-label="Code"
          className={`block w-full resize-none overflow-auto bg-transparent px-4 font-mono text-[length:var(--fs-code)] text-text-100 outline-none ${wrapClass}`}
          style={scrollStyle}
          value={code}
          onChange={(event) => onChange?.(event.target.value)}
          onFocus={() => onFocusChange?.(true)}
          onBlur={() => onFocusChange?.(false)}
          spellCheck={false}
        />
        {showRetry && <LazyRetryButton onRetry={onRetry} />}
      </div>
    )
  }

  return (
    <div className="w-full">
      <pre
        className={`overflow-auto px-4 font-mono text-[length:var(--fs-code)] text-text-100 ${wrapClass}`}
        style={scrollStyle}
      >
        {code}
      </pre>
      {showRetry && <LazyRetryButton onRetry={onRetry} />}
    </div>
  )
}

function LazyRetryButton({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="flex justify-end px-2 py-1">
      <button
        type="button"
        className="rounded px-2 py-0.5 text-[length:var(--fs-xs)] text-text-400 hover:text-text-100"
        onClick={onRetry}
      >
        Retry loading editor
      </button>
    </div>
  )
}
