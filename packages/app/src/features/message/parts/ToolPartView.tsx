import type { ReactNode } from 'react'
import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { diffLines } from 'diff'
import { ChevronDownIcon, ChevronRightIcon } from '../../../components/Icons'
import type { PiToolExecution } from '../../../omp/domain/index.js'
import { getToolExecutionStatus } from '../../../omp/domain/index.js'
import { useCompositorExpand, useDisclosureScrollLock } from '../../../hooks'
import { useNow } from '../../../hooks/useNow'
import { serverStore } from '../../../store/serverStore'
import { useSessionNavigation } from '../../../contexts/SessionNavigationContext'
import { useTheme } from '../../../hooks/useTheme'
import { formatToolName, formatDuration } from '../../../utils/formatUtils'
import { useUiDisclosureState } from '../../../utils/uiDisclosureState'
import {
  getToolIcon,
  extractToolData,
  defaultExtractData,
  getToolConfig,
  isYieldTool,
  DefaultRenderer,
  TodoRenderer,
  TaskRenderer,
  hasTodos,
} from '../tools'
import { MSG_SPACING } from '../messageSpacing'
import { MessageExpandPanel, useMessageExpandRender } from '../messageExpand'
import { ToolResultImages, ToolResultNotice } from '../tools/renderers/DefaultRenderer'
import { findAsyncTaskResult, indexAsyncTaskResults, isAsyncTaskDispatch, resolveTaskExecution } from '../tools/taskToolData'
import { getTaskExecutionOutcome, taskResultDetails } from '../../../omp/taskOutcome'
import { piBranchStore } from '../../../omp/state/index.js'
import { useTaskRuntimeStopped } from '../tools/useTaskRuntimeStopped'
import { ompSubagentStore } from '../../../omp/ompSubagentStore'
import { NativeAskSlot, useInlineAskRequest } from '../../chat/InlineAskRequests'

// ============================================
// ToolPartView - 单个工具调用
// ============================================

interface ToolPartViewProps {
  execution: PiToolExecution
  /** Fallback disclosure identity for surfaces without a session context. */
  partKey: string
  isFirst?: boolean
  isLast?: boolean
  /** Compact layout: icon inline with text (14px column), no timeline connectors.
   *  Used for single-tool groups to align with ReasoningPartView. */
  compact?: boolean
  /** Descriptive steps mode: no icon/timeline, flat rows aligned with step summary. */
  descriptive?: boolean
  /** Parent assistant message is still streaming. */
  isStreaming?: boolean
  /** 初始即展开（用户发起的 bash 等：发命令就是为了看输出）。仅影响初始
   *  状态；用户手动折叠后保持折叠（respectUser）。 */
  defaultExpanded?: boolean
  /** 批量 task 拆行：本行对应的子任务序号与标题 */
  taskSlotIndex?: number
  taskSlotTitle?: string
}

export const ToolPartView = memo(function ToolPartView({
  execution: rawExecution,
  partKey: fallbackPartKey,
  isFirst = false,
  isLast = false,
  compact = false,
  descriptive = false,
  isStreaming = false,
  defaultExpanded = false,
  taskSlotIndex,
  taskSlotTitle,
}: ToolPartViewProps) {
  const { t } = useTranslation('message')
  const { currentSessionId } = useSessionNavigation()
  // Ownership/grouping changes as history loads; disclosure belongs to the call.
  const partKey = currentSessionId
    ? `${serverStore.getActiveServerId()}:session:${currentSessionId}:tool:${rawExecution.call.id}${taskSlotIndex === undefined ? '' : `:slot:${taskSlotIndex}`}`
    : fallbackPartKey
  const execution = useMemo(() => resolveTaskExecution(rawExecution), [rawExecution])
  const { call, result } = execution
  const pendingAsk = useInlineAskRequest(call.id)
  const toolName = call.name
  const getLiveRun = useCallback(() => {
    if (toolName !== 'task') return undefined
    const runs = ompSubagentStore.getRunsForToolCall(call.id, currentSessionId)
    return taskSlotIndex !== undefined ? runs.find(run => run.index === taskSlotIndex) : runs.length === 1 ? runs[0] : undefined
  }, [toolName, call.id, currentSessionId, taskSlotIndex])
  const liveRun = useSyncExternalStore(ompSubagentStore.subscribe, getLiveRun, getLiveRun)
  const runtimeStopped = useTaskRuntimeStopped(toolName === 'task')
  const getDelivery = useCallback(() => {
    if (toolName !== 'task' || !currentSessionId || !isAsyncTaskDispatch(taskResultDetails(execution))) return undefined
    const tasks = call.arguments.tasks
    const input = Array.isArray(tasks) ? tasks[taskSlotIndex ?? 0] : call.arguments
    const id = input && typeof input === 'object' && 'name' in input && typeof input.name === 'string' ? input.name : liveRun?.id
    return id ? findAsyncTaskResult(indexAsyncTaskResults(piBranchStore.getData(currentSessionId)?.items ?? []), id, result?.timestamp) : undefined
  }, [toolName, currentSessionId, execution, call.arguments, taskSlotIndex, liveRun?.id, result?.timestamp])
  const delivery = useSyncExternalStore(piBranchStore.subscribe, getDelivery, getDelivery)
  const status = toolName === 'task'
    ? getTaskExecutionOutcome(execution, { slotIndex: taskSlotIndex, liveRun, result: delivery?.details, runtimeStopped }).presentationStatus
    : getToolExecutionStatus(execution)
  // title 显示工具调用实质（命令/路径/模式），而不是重复工具名——
  // OMP RPC 的工具调用事件只有 toolName + args，没有工具描述字段；
  // formatToolName(toolName) 已展示工具名，title 再显示同名就是冗余。
  // 批量 task 拆行时用子任务标题；上游的 argumentsUnknown 提示优先于空白标题。
  const title = taskSlotTitle ?? (execution.argumentsUnknown ? t('toolPart.argumentsUnknown') : extractToolTitle(toolName, execution))

  const isActive = status === 'running'
  const isTask = toolName === 'task'
  const taskColor = isTask ? isActive ? 'text-accent-main-100' : status === 'completed' ? 'text-accent-secondary-100' : undefined : undefined
  const isQueued = status === 'pending'
  const isError = status === 'error'
  const failureLabel = t(!result && execution.interruption === 'cancelled' ? 'toolPart.cancelled' : !result && execution.interruption === 'unknown' ? 'toolPart.unknown' : 'toolPart.failed')
  // Yield 完成工具：行名直接展示任务状态（提交中/完成/失败），不显示工具名
  const isYield = !execution.argumentsUnknown && isYieldTool(toolName)
  // 后台任务投递合成的执行：行首显示「后台任务」，不显示合成的内部工具名
  const displayName = rawExecution.backgroundJob
    ? t('system.jobLabel')
    : isYield && !isQueued
      ? isActive
        ? t('yield.submitting')
        : isError
          ? t('yield.failed')
          : t('yield.completed')
      : formatToolName(toolName)
  const now = useNow(250, isActive)
  const startTime = execution.startedAt
  const calibratedNow = isActive ? serverStore.getActiveCalibratedNow() : undefined
  // Completion evidence belongs to this call; later result delivery must not extend it.
  const endTime = execution.completedAt ?? result?.timestamp ?? execution.endedAt ?? (isActive ? (calibratedNow ?? now) : undefined)
  const rawDuration = startTime !== undefined && endTime !== undefined ? endTime - startTime : undefined
  const duration = rawDuration !== undefined && isActive ? Math.max(0, rawDuration) : rawDuration
  const { immersiveMode } = useTheme()
  const isReadable = isReadableTool(toolName)
  const shouldStartExpanded =
    defaultExpanded || isActive || (immersiveMode && descriptive && isStreaming && isReadable && isQueued)

  const [expanded, setExpanded] = useUiDisclosureState(`message:${partKey}`, shouldStartExpanded)
  const hasAutoExpandedRef = useRef(shouldStartExpanded && !defaultExpanded)
  const [isChildFullscreen, setIsChildFullscreen] = useState(false)
  const { rootRef, headerRef, withScrollLock } = useDisclosureScrollLock()
  const effectiveExpanded = expanded || isChildFullscreen
  // Android expand: instant layout + max-height fake; collapse: original grid-rows.
  const { contentRef: expandContentRef, layoutOpen, keepMounted, panelClassName } =
    useCompositorExpand(effectiveExpanded)
  // 展开即挂 body：默认展开的工具 header/body 同帧，不再先 header 后 body
  const shouldRenderBody = useMessageExpandRender(keepMounted)
  const toggleExpanded = useCallback(() => {
    withScrollLock(() => setExpanded(!expanded))
  }, [expanded, setExpanded, withScrollLock])

  useEffect(() => {
    let frameId: number | null = null

    if (isActive) {
      if (!defaultExpanded) hasAutoExpandedRef.current = true
      frameId = requestAnimationFrame(() => {
        setExpanded(true, { touched: false, respectUser: true })
      })
    } else if ((status === 'completed' || isError) && hasAutoExpandedRef.current && !defaultExpanded && !pendingAsk && !isChildFullscreen) {
      frameId = requestAnimationFrame(() => {
        setExpanded(false, { touched: false, respectUser: true })
        hasAutoExpandedRef.current = false
      })
    } else if (isQueued && immersiveMode && descriptive && isStreaming && isReadable && !hasAutoExpandedRef.current) {
      hasAutoExpandedRef.current = true
      frameId = requestAnimationFrame(() => {
        setExpanded(true, { touched: false, respectUser: true })
      })
    }

    return () => {
      if (frameId !== null) cancelAnimationFrame(frameId)
    }
  }, [
    isActive,
    status,
    isError,
    isQueued,
    defaultExpanded,
    pendingAsk,
    isChildFullscreen,
    immersiveMode,
    descriptive,
    isStreaming,
    isReadable,
    setExpanded,
  ])

  // Shared icon element
  const toolIcon = (
    <div
      className={`
      relative flex items-center justify-center transition-colors duration-200
      ${taskColor ?? (isActive ? 'text-text-300' : '')}
      ${isError ? 'text-danger-100' : ''}
      ${status === 'completed' && !isTask ? (isYield ? 'text-success-100 group-hover:text-success-100' : 'text-text-400 group-hover:text-text-300') : ''}
    `}
    >
      {getToolIcon(toolName)}
    </div>
  )

  // Memoize once — shared by both the descriptive header (diffStats) and ToolBody.
  const toolData = useMemo(() => execution.argumentsUnknown ? defaultExtractData(execution) : extractToolData(execution), [execution])

  const handleFullscreenChange = useCallback((isFullscreen: boolean) => {
    setIsChildFullscreen(isFullscreen)
  }, [])

  const bodyContent = (
    <>
      {pendingAsk && effectiveExpanded
        ? <NativeAskSlot request={pendingAsk} inline />
        : <ToolBody execution={rawExecution} partKey={partKey} data={toolData} onFullscreenChange={handleFullscreenChange} taskSlotIndex={taskSlotIndex} />}
    </>
  )

  const expandBody = (padClass: string) => (
    <MessageExpandPanel
      open={layoutOpen}
      panelClassName={panelClassName}
      contentRef={expandContentRef}
      innerClassName="overflow-hidden min-h-0"
      contentClassName={padClass}
    >
      {shouldRenderBody && bodyContent}
    </MessageExpandPanel>
  )

  if (descriptive) {
    const hasDiffFiles = !!toolData.files?.length
    // diffStats 可能从 metadata 来，也可能需要从 diff 数据计算
    const diffStats = toolData.diffStats || computeDiffStatsFromData(toolData)

    return (
      <div ref={rootRef} className={`group ${MSG_SPACING.item}`}>
        <button
          type="button"
          ref={headerRef}
          aria-expanded={effectiveExpanded}
          className={`flex w-full items-center gap-3 rounded-md px-0 ${MSG_SPACING.header} text-left hover:bg-bg-200/30 transition-colors group/header`}
          onClick={toggleExpanded}
        >
          <div className="flex min-w-0 flex-1 items-baseline gap-2 overflow-hidden">
            <span
              className={`shrink-0 font-medium text-[length:var(--fs-md)] leading-tight ${
                isActive
                  ? 'reasoning-shimmer-text'
                  : isError
                    ? 'text-danger-100'
                    : isYield && status === 'completed'
                      ? 'text-success-100 group-hover/header:text-success-100'
                      : 'text-text-200 group-hover/header:text-text-100'
              }`}
            >
              {displayName}
            </span>

            {title && (
              <span
                className={`min-w-0 truncate font-mono text-[length:var(--fs-code)] ${
                  isActive ? 'reasoning-shimmer-text' : isError ? 'text-danger-100/80' : 'text-text-400'
                }`}
              >
                {title}
              </span>
            )}

            {/* Diff stats — 紧跟 title，收起时且非失败时显示 */}
            {!effectiveExpanded && !isActive && !isError && (diffStats || hasDiffFiles) && (
              <span className="shrink-0 flex items-center gap-1 text-[length:var(--fs-xxs)] font-mono font-medium tabular-nums">
                {(diffStats?.additions ?? 0) > 0 && <span className="text-success-100">+{diffStats!.additions}</span>}
                {(diffStats?.deletions ?? 0) > 0 && <span className="text-danger-100">-{diffStats!.deletions}</span>}
              </span>
            )}
          </div>

          <div className="ml-auto flex shrink-0 items-center gap-2">
            {!isTask && (isQueued || isActive) && <span className="text-[length:var(--fs-xxs)] text-text-400">{t(isQueued ? 'toolPart.pending' : 'toolPart.running')}</span>}
            {!isTask && isError && <span className="text-[length:var(--fs-xxs)] text-danger-100" title={execution.error}>{failureLabel}</span>}
            {duration !== undefined && !isQueued && (
              <span
                className={`text-[length:var(--fs-xxs)] font-mono tabular-nums ${isError ? 'text-danger-100/70' : isActive ? 'reasoning-shimmer-text' : 'text-text-500'}`}
              >
                {formatDuration(duration)}
              </span>
            )}
          </div>
        </button>

        {expandBody(MSG_SPACING.body)}
      </div>
    )
  }

  // ── Compact layout (single-tool, no timeline) ──
  // Grid: [14px icon] [gap 6px] [content] — mirrors ReasoningPartView alignment
  if (compact) {
    return (
      <div ref={rootRef} className={`group relative grid grid-cols-[14px_minmax(0,1fr)] gap-x-1.5 items-start ${MSG_SPACING.item}`}>
        {/* Icon column — fixed, outside of interactive area */}
        <span className="inline-flex h-9 w-[14px] items-center justify-center shrink-0">{toolIcon}</span>

        {/* Content column */}
        <div className="min-w-0">
          <button
            type="button"
            ref={headerRef}
            aria-expanded={effectiveExpanded}
            className="flex items-center gap-2 w-full h-9 text-left pl-2 pr-0 hover:bg-bg-200/40 rounded-sm transition-colors group/header"
            onClick={toggleExpanded}
          >
            <div className="flex items-baseline gap-2 overflow-hidden flex-1 min-w-0">
              <span
                className={`font-medium text-[length:var(--fs-md)] leading-tight transition-colors duration-300 shrink-0 ${
                  isActive
                    ? 'reasoning-shimmer-text'
                    : isError
                      ? 'text-danger-100'
                      : isYield && status === 'completed'
                        ? 'text-success-100 group-hover/header:text-success-100'
                        : 'text-text-200 group-hover/header:text-text-100'
                }`}
              >
                {displayName}
              </span>
              {title && (
                <span
                  className={`text-[length:var(--fs-sm)] truncate min-w-0 flex-1 font-mono ${
                    isActive ? 'reasoning-shimmer-text' : 'text-text-400 opacity-70'
                  }`}
                >
                  {title}
                </span>
              )}
            </div>
            <div className="flex items-center gap-2 ml-auto shrink-0">
              {duration !== undefined && !isQueued && (
                <span
                  className={`text-[length:var(--fs-xxs)] font-mono tabular-nums ${
                    isActive ? 'reasoning-shimmer-text' : 'text-text-500'
                  }`}
                >
                  {formatDuration(duration)}
                </span>
              )}
              {!isTask && <span
                className={`text-[length:var(--fs-xxs)] font-medium transition-all duration-300 ${
                  isActive || isQueued ? 'opacity-100 text-text-400' : 'opacity-0 w-0 overflow-hidden'
                }`}
              >
                {t(isQueued ? 'toolPart.pending' : 'toolPart.running')}
              </span>}
              {!isTask && <span
                className={`text-[length:var(--fs-xxs)] font-medium transition-all duration-300 ${
                  isError ? 'opacity-100 text-danger-100' : 'opacity-0 w-0 overflow-hidden'
                }`}
              >
                {failureLabel}
              </span>}
              <span className="text-text-500">
                {effectiveExpanded ? <ChevronDownIcon size={12} /> : <ChevronRightIcon size={12} />}
              </span>
            </div>
          </button>

          {expandBody(MSG_SPACING.toolBodyInset)}
        </div>
      </div>
    )
  }

  // ── Timeline layout (multi-tool groups) ──
  // 根节点不加垂直 padding，连接线要贴 icon
  return (
    <div ref={rootRef} className="group relative flex min-w-0">
      {/* Timeline Column */}
      <div className="w-8 shrink-0 relative">
        {/* Top connector — 留 4px gap 到 icon */}
        {!isFirst && <div className="absolute left-1/2 -translate-x-1/2 top-0 h-[7px] w-px bg-border-300/40" />}

        {/* Tool icon — h-9 和右侧 header 等高，flex 自然居中 */}
        <div className="h-9 flex items-center justify-center relative z-10">{toolIcon}</div>

        {/* Bottom connector — 留 4px gap 到 icon */}
        {!isLast && <div className="absolute left-1/2 -translate-x-1/2 top-[29px] bottom-0 w-px bg-border-300/40" />}
      </div>

      {/* Content Column */}
      <div className="flex-1 min-w-0">
        {/* Header - h-9 和 timeline 图标行等高 */}
        <button
          type="button"
          ref={headerRef}
          aria-expanded={effectiveExpanded}
          className="flex items-center gap-2.5 w-full h-9 text-left pl-2 pr-0 hover:bg-bg-200/40 rounded-sm transition-colors group/header"
          onClick={toggleExpanded}
        >
          <div className="flex items-baseline gap-2 overflow-hidden flex-1 min-w-0">
            <span
              className={`font-medium text-[length:var(--fs-md)] leading-tight transition-colors duration-300 shrink-0 ${
                isActive
                  ? 'reasoning-shimmer-text'
                  : isError
                    ? 'text-danger-100'
                    : isYield && status === 'completed'
                      ? 'text-success-100 group-hover/header:text-success-100'
                      : 'text-text-200 group-hover/header:text-text-100'
              }`}
            >
              {displayName}
            </span>

            {title && (
              <span
                className={`text-[length:var(--fs-sm)] truncate min-w-0 flex-1 font-mono ${
                  isActive ? 'reasoning-shimmer-text' : 'text-text-400 opacity-70'
                }`}
              >
                {title}
              </span>
            )}
          </div>

          <div className="flex items-center gap-2 ml-auto shrink-0">
            {duration !== undefined && !isQueued && (
              <span
                className={`text-[length:var(--fs-xxs)] font-mono tabular-nums transition-opacity duration-300 ${
                  isActive ? 'reasoning-shimmer-text' : 'text-text-500'
                }`}
              >
                {formatDuration(duration)}
              </span>
            )}
            {!isTask && <span
              className={`text-[length:var(--fs-xxs)] font-medium transition-all duration-300 ${
                isActive || isQueued ? 'opacity-100 text-text-400' : 'opacity-0 w-0 overflow-hidden'
              }`}
            >
              {t(isQueued ? 'toolPart.pending' : 'toolPart.running')}
            </span>}
            {!isTask && <span
              className={`text-[length:var(--fs-xxs)] font-medium transition-all duration-300 ${
                isError ? 'opacity-100 text-danger-100' : 'opacity-0 w-0 overflow-hidden'
              }`}
            >
              {failureLabel}
            </span>}
            <span className="text-text-500">
              {effectiveExpanded ? <ChevronDownIcon size={12} /> : <ChevronRightIcon size={12} />}
            </span>
          </div>
        </button>

        {expandBody(MSG_SPACING.toolBodyInset)}
      </div>
    </div>
  )
})

// ============================================
// Helpers
// ============================================

/** 用户需要阅读/交互的工具 */
const READABLE_TOOL_PATTERNS = /bash|\bsh\b|cmd|terminal|shell|write|save|edit|replace|patch|todo|question|ask/i

function isReadableTool(toolName: string): boolean {
  return READABLE_TOOL_PATTERNS.test(toolName.toLowerCase())
}

/** 从 diff 数据计算 diffStats（当 metadata 没给 diffStats 时用） */
function computeDiffStatsFromData(data: {
  diff?: { before: string; after: string } | string
  files?: Array<{ before?: string; after?: string; additions?: number; deletions?: number }>
}): { additions: number; deletions: number } | undefined {
  // 多文件
  if (data.files?.length) {
    let additions = 0,
      deletions = 0
    for (const f of data.files) {
      if (f.additions !== undefined) additions += f.additions
      if (f.deletions !== undefined) deletions += f.deletions
      if (f.additions === undefined && f.before !== undefined && f.after !== undefined) {
        const s = computeDiffPair(f.before, f.after)
        additions += s.additions
        deletions += s.deletions
      }
    }
    return additions || deletions ? { additions, deletions } : undefined
  }

  // 单个 diff
  if (data.diff && typeof data.diff === 'object') {
    const s = computeDiffPair(data.diff.before, data.diff.after)
    return s.additions || s.deletions ? s : undefined
  }

  return undefined
}

function computeDiffPair(before: string, after: string): { additions: number; deletions: number } {
  const changes = diffLines(before, after)
  let additions = 0,
    deletions = 0
  for (const c of changes) {
    if (c.added) additions += c.count || 0
    if (c.removed) deletions += c.count || 0
  }
  return { additions, deletions }
}

// ============================================
// ToolBody - 根据工具类型选择渲染器
// ============================================

const ToolBody = memo(function ToolBody({
  execution,
  partKey,
  data,
  onFullscreenChange,
  taskSlotIndex,
}: {
  execution: PiToolExecution
  partKey: string
  data: ReturnType<typeof extractToolData>
  onFullscreenChange?: (isFullscreen: boolean) => void
  taskSlotIndex?: number
}) {
  const tool = resolveTaskExecution(execution).call.name
  const lowerTool = tool.toLowerCase()
  // Without the original call, specialized views must not infer its target
  // or substitute a success summary for the actual orphan output.
  if (execution.argumentsUnknown) {
    return <DefaultRenderer execution={execution} partKey={partKey} data={data} onFullscreenChange={onFullscreenChange} />
  }
  // A specialized success view must never hide the original failure payload.
  if ((data.error || getToolExecutionStatus(execution) === 'error') && lowerTool !== 'task') {
    return <DefaultRenderer execution={execution} partKey={partKey} data={data} onFullscreenChange={onFullscreenChange} />
  }
  const specialized = (content: ReactNode) => <>{content}<ToolResultNotice data={data} /><ToolResultImages tool={tool} partKey={partKey} data={data} onFullscreenChange={onFullscreenChange} /></>

  if (lowerTool === 'task') {
    return specialized(<TaskRenderer execution={execution} partKey={partKey} data={data} onFullscreenChange={onFullscreenChange} taskSlotIndex={taskSlotIndex} />)
  }

  if (lowerTool.includes('todo') && hasTodos(execution)) {
    return specialized(<TodoRenderer execution={execution} partKey={partKey} data={data} onFullscreenChange={onFullscreenChange} />)
  }

  const config = getToolConfig(tool)
  if (config?.renderer) {
    const CustomRenderer = config.renderer
    return specialized(<CustomRenderer execution={execution} partKey={partKey} data={data} onFullscreenChange={onFullscreenChange} />)
  }

  return <DefaultRenderer execution={execution} partKey={partKey} data={data} onFullscreenChange={onFullscreenChange} />
})

/**
 * 从工具调用参数提取有信息量的 title（header 副标题）。
 * OMP RPC 调用事件不携带工具描述（只有 toolName + args），工具定义的
 * label/description 也不随调用下发，因此按内置工具提取实质内容：
 * bash→命令、read/write/edit/ls→路径、grep/find→模式；
 * 自定义工具 fallback 到 agent 可能传入的 description 参数。
 */
function extractToolTitle(toolName: string, execution: PiToolExecution): string | undefined {
  const input = execution.call.arguments
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined
  const args = input as Record<string, unknown>
  switch (toolName) {
    case 'bash':
      return typeof args.command === 'string' && args.command ? args.command : undefined
    case 'read':
    case 'write':
    case 'edit':
    case 'ls':
      return typeof args.path === 'string' ? args.path : undefined
    case 'grep':
    case 'find':
      if (typeof args.pattern === 'string' && args.pattern) {
        return typeof args.path === 'string' ? `${args.pattern} · ${args.path}` : args.pattern
      }
      return undefined
    case 'yield': {
      // 结果预览：优先取 summary 类可读字段，其次结果负载本身；失败态不显示
      if (getToolExecutionStatus(execution) === 'error') return undefined
      const details = execution.result?.details
      const detailData = details && typeof details === 'object' && !Array.isArray(details)
        ? (details as Record<string, unknown>).data
        : undefined
      const value = detailData ?? args.data
      if (value === undefined || value === null) return undefined
      const preview = typeof value === 'string'
        ? value
        : typeof value === 'object' && value !== null && !Array.isArray(value)
          ? ['summary', 'result', 'message', 'report', 'description']
              .map(key => (value as Record<string, unknown>)[key])
              .find(item => typeof item === 'string' && item.trim())
          : undefined
      const text = typeof preview === 'string' && preview.trim() ? preview : JSON.stringify(value)
      return text.length > 100 ? `${text.slice(0, 97)}…` : text
    }
    default:
      return typeof args.description === 'string' ? args.description : undefined
  }
}

// ============================================
// Helpers
// ============================================
