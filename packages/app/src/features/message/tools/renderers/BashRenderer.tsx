/**
 * BashRenderer - Bash 工具专用渲染器
 *
 * 终端风格：
 * - $ prompt + 命令（Shiki 高亮，点击复制）
 * - 输出支持 ANSI 颜色
 * - 运行中光标闪烁
 * - exit code 内联在输出末尾
 */

import { Component, Suspense, lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { MaximizeIcon, MinimizeIcon } from '../../../../components/Icons'
import { CopyButton } from '../../../../components/ui'
import { useFullscreen } from '../../../../contexts'
import { useSyntaxHighlight } from '../../../../hooks/useSyntaxHighlight'
import { useResponsiveMaxHeight } from '../../../../hooks/useResponsiveMaxHeight'
import { parseAnsi, type AnsiSegment } from '../../../../utils/ansiUtils'
import { copyTextToClipboard, clipboardErrorHandler } from '../../../../utils'
import { useLiveToolOutput } from '../../../../omp/liveToolOutput'
import { getToolExecutionStatus } from '../../../../omp/domain/index.js'
import type { ToolRendererProps } from '../types'
import { useSessionNavigation } from '../../../../contexts/SessionNavigationContext'
import { serverStore } from '../../../../store/serverStore'
import { descriptorFromDetails, listToolInteractions } from '../../../../omp/toolInteraction'
import { toolInteractionStore, useToolInteractionDescriptor } from '../../../../omp/toolInteractionStore'
import { FullOutputControl } from './FullOutputControl'

function createToolInteractionTerminal() {
  return lazy(() =>
    import('./ToolInteractionTerminal').then((module) => ({ default: module.ToolInteractionTerminal })),
  )
}

// Per-instance lazy type: React.lazy caches a rejected load on the type
// itself, so each retry must build a FRESH per-instance lazy type (useMemo
// keyed by retryKey below) — never a module-global holder, which would
// remount every other terminal instance on any single retry.

// ============================================
// Main
// ============================================

export function BashRenderer(props: ToolRendererProps) {
  const { execution, onFullscreenChange } = props
  const { currentSessionId } = useSessionNavigation()
  const serverId = useSyncExternalStore(
    listener => serverStore.subscribe(listener), () => serverStore.getActiveServerId() ?? '',
  )
  const live = useToolInteractionDescriptor(serverId, currentSessionId, execution.call.id)
  const completed = !!execution.result || getToolExecutionStatus(execution) === 'completed'
  const saved = currentSessionId ? descriptorFromDetails(execution.result?.details, currentSessionId, execution.call.id) : undefined
  const descriptor = completed ? saved : live
  const [replay, setReplay] = useState(false)
  const { t } = useTranslation('message')
  const args = execution.call.arguments as { pty?: unknown } | undefined
  const probe = !!currentSessionId && !completed && !execution.argumentsUnknown &&
    getToolExecutionStatus(execution) === 'running' && args?.pty === true && !live

  useEffect(() => {
    if (!probe || !currentSessionId) return
    const abort = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    let attempts = 0
    const poll = async () => {
      try {
        const snapshot = await listToolInteractions(currentSessionId, abort.signal)
        if (abort.signal.aborted || !snapshot.available) return
        const registered = snapshot.executions.find(item => item.toolCallId === execution.call.id &&
          item.sessionId === currentSessionId && item.runtimeId === snapshot.runtimeId)
        if (registered) { toolInteractionStore.set(execution.call.id, currentSessionId, registered, serverId); return }
        if (++attempts < 30) timer = setTimeout(() => { void poll() }, 1000)
      } catch { /* Unsupported/cold sessions never spawn or retry a failed command. */ }
    }
    void poll()
    return () => { abort.abort(); clearTimeout(timer) }
  }, [currentSessionId, execution.call.id, probe, serverId])

  // A result is static by default, even when its preserved descriptor describes a former PTY.
  // A terminal already attached while running may drain its exit replay without being remounted.
  const [attachedIdentity, setAttachedIdentity] = useState<string | null>(null)
  const identity = descriptor ? `${serverId}:${descriptor.executionId}` : null
  const showTerminal = !!descriptor && (!completed || replay || attachedIdentity === identity)
  // Record the attach identity during render so the terminal survives without
  // an effect-driven extra render.
  if (showTerminal && identity && attachedIdentity !== identity) setAttachedIdentity(identity)
  if (showTerminal && descriptor) return <>
    <LazyToolTerminal
      key={`${serverId}:${descriptor.executionId}`}
      descriptor={descriptor}
      serverId={serverId}
      readOnly={completed}
      onFullscreenChange={onFullscreenChange}
      fallback={<StaticBashRenderer {...props} onFullscreenChange={undefined} />}
    />
    {completed && <StaticBashRenderer {...props} onFullscreenChange={undefined} />}
  </>
  return <>
    <StaticBashRenderer {...props} />
    {saved && <button type="button" className="mt-1 text-[length:var(--fs-xs)] text-text-500 hover:text-text-100" onClick={() => setReplay(true)}>{t('toolInteraction.replay')}</button>}
  </>
}

type ToolInteractionTerminalProps = {
  descriptor: import('@ompiui/protocol').ToolInteractionDescriptor
  serverId: string
  readOnly?: boolean
  onFullscreenChange?: (open: boolean) => void
}

// Deferred xterm chunk: while it loads (or if it fails) the static bash
// surface shows the same command/output, so nothing is hidden and a chunk
// failure never reaches the root error page. The PTY itself keeps running
// server-side; attaching late replays from the cursor, so no output is lost.
function LazyToolTerminal(props: ToolInteractionTerminalProps & { fallback: ReactNode }) {
  const [retryKey, setRetryKey] = useState(0)
  const ToolInteractionTerminal = useMemo(() => createToolInteractionTerminal(), [retryKey])
  const { fallback, ...terminalProps } = props
  const retryFallback = (
    <>
      {fallback}
      <button
        type="button"
        className="mt-1 text-[length:var(--fs-xs)] text-text-500 hover:text-text-100"
        onClick={() => setRetryKey((key) => key + 1)}
      >
        Retry loading terminal
      </button>
    </>
  )
  return (
    <LazyChunkBoundary key={retryKey} fallback={retryFallback}>
      <Suspense fallback={fallback}>
        <ToolInteractionTerminal {...terminalProps} />
      </Suspense>
    </LazyChunkBoundary>
  )
}

class LazyChunkBoundary extends Component<{ children: ReactNode; fallback: ReactNode }, { failed: boolean }> {
  state = { failed: false }

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true }
  }

  render(): ReactNode {
    return this.state.failed ? this.props.fallback : this.props.children
  }
}

function StaticBashRenderer({ execution, partKey, data, onFullscreenChange }: ToolRendererProps) {
  const { t } = useTranslation(['components'])
  const isActive = getToolExecutionStatus(execution) === 'running'
  const hasError = !!data.error
  const command = data.input?.trim()
  // 运行中优先显示 Pi 流式推送的实时输出（partialResult 累积文本）
  const liveOutput = useLiveToolOutput(execution.call.id)
  const output = data.output ?? liveOutput
  const cwd = data.cwd?.trim()
  const exitCode = data.exitCode
  const maxHeight = useResponsiveMaxHeight()
  const fullscreenId = `bash:${partKey}:${execution.call.id}`
  const { activeId, openFullscreen, updateFullscreen, closeFullscreen } = useFullscreen()
  const fullscreenOpen = activeId === fullscreenId

  // 全屏状态变化时通知父级，防止自动折叠
  useEffect(() => {
    onFullscreenChange?.(fullscreenOpen)
    return () => {
      if (fullscreenOpen) onFullscreenChange?.(false)
    }
  }, [fullscreenOpen, onFullscreenChange])

  // 解析 ANSI
  const outputSegments = useMemo(() => {
    if (!output) return null
    return parseAnsi(output)
  }, [output])

  const hasOutput = !!(outputSegments && outputSegments.length > 0)
  const isDone = Boolean(execution.result)

  const handleCloseFullscreen = useCallback(() => {
    closeFullscreen(fullscreenId)
  }, [closeFullscreen, fullscreenId])

  const fullscreenContent = useMemo(
    () => (
      <div className="h-full p-4">
        <TerminalSurface
          command={command}
          cwd={cwd}
          outputSegments={outputSegments}
          isActive={isActive}
          hasOutput={hasOutput}
          hasError={hasError}
          error={data.error}
          isDone={isDone}
          exitCode={exitCode}
          outputKey={output ?? ''}
          fullHeight
          isFullscreen
          onToggleFullscreen={handleCloseFullscreen}
          exitCodeLabel={exitCode !== undefined ? t('contentBlock.exitCode', { code: exitCode }) : undefined}
          truncated={data.truncated}
          fullOutputArtifactId={data.fullOutputArtifactId}
        />
      </div>
    ),
    [
      command,
      cwd,
      data.error,
      data.truncated,
      data.fullOutputArtifactId,
      exitCode,
      handleCloseFullscreen,
      hasError,
      hasOutput,
      isActive,
      isDone,
      output,
      outputSegments,
      t,
    ],
  )

  const handleToggleFullscreen = useCallback(() => {
    if (fullscreenOpen) {
      closeFullscreen(fullscreenId)
      return
    }

    openFullscreen({ id: fullscreenId, showHeader: false, content: fullscreenContent })
  }, [closeFullscreen, fullscreenContent, fullscreenId, fullscreenOpen, openFullscreen])

  useEffect(() => {
    if (!fullscreenOpen) return
    updateFullscreen({ id: fullscreenId, showHeader: false, content: fullscreenContent })
  }, [fullscreenContent, fullscreenId, fullscreenOpen, updateFullscreen])

  const surface = (isFullscreen: boolean) => (
    <TerminalSurface
      command={command}
      cwd={cwd}
      outputSegments={outputSegments}
      isActive={isActive}
      hasOutput={hasOutput}
      hasError={hasError}
      error={data.error}
      isDone={isDone}
      exitCode={exitCode}
      outputKey={output ?? ''}
      maxHeight={isFullscreen ? undefined : maxHeight}
      fullHeight={isFullscreen}
      isFullscreen={isFullscreen}
      onToggleFullscreen={handleToggleFullscreen}
      exitCodeLabel={exitCode !== undefined ? t('contentBlock.exitCode', { code: exitCode }) : undefined}
      truncated={data.truncated}
      fullOutputArtifactId={data.fullOutputArtifactId}
    />
  )

  // 空状态
  if (!isActive && !hasError && !command && !output) {
    return null
  }

  return surface(false)
}

function TerminalSurface({
  command,
  cwd,
  outputSegments,
  isActive,
  hasOutput,
  hasError,
  error,
  isDone,
  exitCode,
  outputKey,
  maxHeight,
  fullHeight = false,
  isFullscreen = false,
  onToggleFullscreen,
  exitCodeLabel,
  truncated,
  fullOutputArtifactId,
}: {
  command?: string
  cwd?: string
  outputSegments: AnsiSegment[] | null
  isActive: boolean
  hasOutput: boolean
  hasError: boolean
  error?: string
  isDone: boolean
  exitCode?: number
  outputKey: string
  maxHeight?: number | string
  fullHeight?: boolean
  isFullscreen?: boolean
  onToggleFullscreen?: () => void
  exitCodeLabel?: string
  truncated?: boolean
  fullOutputArtifactId?: string
}) {
  const { t } = useTranslation(['components'])
  const fullscreenLabel = isFullscreen ? t('contentBlock.exitFullscreen') : t('contentBlock.fullscreen')

  const scrollRef = useRef<HTMLDivElement>(null)
  const isAtBottomRef = useRef(true)
  // 仅本轮流式会话跟随：历史打开已完成工具不贴底（默认从顶部看命令）
  const shouldFollowRef = useRef(false)

  const handleScroll = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    isAtBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60
  }, [])

  // 流式中贴底；刚结束时 exit code/error 不是 output chunk，再贴一次。
  // 不在「已完成工具重新展开/刷新打开」时贴底。
  useLayoutEffect(() => {
    if (isActive) shouldFollowRef.current = true

    const el = scrollRef.current
    if (!el || !shouldFollowRef.current || !isAtBottomRef.current) return
    el.scrollTop = el.scrollHeight
  }, [isActive, outputKey, isDone, exitCode, hasError, error, exitCodeLabel])

  return (
    <div
      className={`rounded-md border border-border-200/40 bg-bg-100 overflow-hidden font-mono text-[length:var(--fs-code)] leading-[1.6] ${
        fullHeight ? 'h-full flex flex-col' : ''
      }`}
    >
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className={`px-3 py-2 overflow-y-auto custom-scrollbar ${fullHeight ? 'flex-1 min-h-0' : ''}`}
        style={fullHeight ? undefined : { maxHeight }}
      >
        <div className="flex min-w-0 items-baseline gap-2">
          {cwd && <WorkingDirectoryPrompt cwd={cwd} />}
          {(outputKey || error) && <CopyButton text={error || outputKey} position="static" className="ml-auto" />}
          {onToggleFullscreen && (
            <button
              type="button"
              onClick={onToggleFullscreen}
              className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-text-500 transition-colors hover:bg-bg-200/60 hover:text-text-100"
              title={fullscreenLabel}
              aria-label={fullscreenLabel}
            >
              {isFullscreen ? <MinimizeIcon size={12} /> : <MaximizeIcon size={12} />}
            </button>
          )}
        </div>

        {command && <ClickToCopyCommand command={command} />}

        {isActive && !hasOutput && !hasError && (
          <div className="mt-0.5">
            <TerminalCursor />
          </div>
        )}

        {hasOutput && (
          <div className="text-text-300 whitespace-pre-wrap break-all mt-0.5">
            <AnsiOutput segments={outputSegments!} />
            {isActive && <TerminalCursor />}
          </div>
        )}

        {hasError && <div className="text-danger-100 whitespace-pre-wrap break-all mt-0.5">{error}</div>}

        {isDone && exitCode !== undefined && (
          <div
            className={`mt-0.5 text-[length:var(--fs-xxs)] font-medium ${
              exitCode === 0 ? 'text-accent-secondary-100' : 'text-warning-100'
            }`}
          >
            {exitCodeLabel}
          </div>
        )}

        {truncated && fullOutputArtifactId && <FullOutputControl artifactId={fullOutputArtifactId} />}
      </div>
    </div>
  )
}

function WorkingDirectoryPrompt({ cwd }: { cwd: string }) {
  const { t } = useTranslation(['components', 'common'])
  const [copied, setCopied] = useState(false)
  const displayPath = useMemo(() => truncatePromptPath(cwd), [cwd])

  const handleClick = useCallback(async () => {
    try {
      await copyTextToClipboard(cwd)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch (err) {
      clipboardErrorHandler('copy cwd', err)
    }
  }, [cwd])

  return (
    <div className="group/cwd mb-0.5 flex min-w-0 flex-1 items-baseline whitespace-nowrap">
      <button
        type="button"
        onClick={handleClick}
        className={`min-w-0 max-w-full truncate text-left font-mono transition-colors ${
          copied ? 'text-success-100' : 'text-accent-main-100 hover:text-text-100'
        }`}
        title={copied ? t('common:copied') : t('contentBlock.clickToCopyWithPath', { path: cwd })}
        style={{ direction: 'rtl' }}
      >
        <bdi>{displayPath}</bdi>
      </button>
    </div>
  )
}

/**
 * 中间省略路径，保留根和最后两段。
 * 例如 /a/b/c/d/e -> /a/…/d/e, E:\a\b\c\d -> E:\…\c\d
 */
function truncatePromptPath(path: string): string {
  const separator = path.includes('\\') ? '\\' : '/'
  const segments = path.split(/[\\/]+/).filter(Boolean)
  if (segments.length <= 4) return path

  const isAbsolute = path.startsWith('/') || path.startsWith('\\')
  const root = isAbsolute ? separator : segments[0]
  const tail = segments.slice(-2).join(separator)
  const rootWithSep = root.endsWith(separator) ? root : `${root}${separator}`
  return `${rootWithSep}…${separator}${tail}`
}

// ============================================
// Click-to-Copy Command
// ============================================

function ClickToCopyCommand({ command }: { command: string }) {
  const { t } = useTranslation(['components', 'common'])
  const [copied, setCopied] = useState(false)

  const handleClick = useCallback(async () => {
    try {
      await copyTextToClipboard(command)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch (err) {
      clipboardErrorHandler('copy', err)
    }
  }, [command])

  return (
    <div
      className="cursor-pointer group/cmd whitespace-pre-wrap break-all"
      onClick={handleClick}
      title={copied ? t('common:copied') : t('contentBlock.clickToCopy')}
    >
      <span className="inline-block w-[1ch] text-center text-accent-main-100 select-none font-semibold">
        {copied ? '✓' : '$'}
      </span>{' '}
      <HighlightedCommand command={command} />
    </div>
  )
}

// ============================================
// Highlighted Command (Shiki)
// ============================================

function HighlightedCommand({ command }: { command: string }) {
  const { output: tokens } = useSyntaxHighlight(command, { lang: 'bash', mode: 'tokens' })

  if (tokens) {
    return (
      <span className="text-text-100 whitespace-pre-wrap break-all [overflow-wrap:anywhere]">
        {tokens.map((line, lineIndex) => (
          <span key={lineIndex}>
            {line.map((token, tokenIndex) => (
              <span key={tokenIndex} style={token.color ? { color: token.color } : undefined}>
                {token.content}
              </span>
            ))}
            {lineIndex < tokens.length - 1 ? '\n' : null}
          </span>
        ))}
      </span>
    )
  }

  return <span className="text-text-100 whitespace-pre-wrap break-all [overflow-wrap:anywhere]">{command}</span>
}

// ============================================
// Terminal Cursor
// ============================================

function TerminalCursor() {
  return (
    <span
      className="inline-block w-[6px] h-[14px] bg-text-300 rounded-[1px] align-middle ml-px"
      style={{ animation: 'terminal-blink 1s step-end infinite' }}
    />
  )
}

// ============================================
// ANSI Output
// ============================================

function AnsiOutput({ segments }: { segments: AnsiSegment[] }) {
  return (
    <>
      {segments.map((seg, i) => {
        if (!seg.fg && !seg.bold && !seg.dim && !seg.italic) {
          return <span key={i}>{seg.text}</span>
        }

        const style: React.CSSProperties = {}
        if (seg.fg) style.color = seg.fg
        if (seg.bold) style.fontWeight = 600
        if (seg.dim) style.opacity = 0.6
        if (seg.italic) style.fontStyle = 'italic'

        return (
          <span key={i} style={style}>
            {seg.text}
          </span>
        )
      })}
    </>
  )
}
