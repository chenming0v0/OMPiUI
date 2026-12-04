import { useCallback, useMemo, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { Bot, Check, CircleAlert, LoaderCircle } from 'lucide-react'
import { piBranchStore, piSessionStateStore } from '../../omp/state/index.js'
import { ompSubagentStore } from '../../omp/ompSubagentStore'
import { selectPiTimelineItemsCached } from '../../omp/selectors/timelineCache'
import { serverStore } from '../../store/serverStore'
import { collectSubagentPanelEntries } from './subagentPanelData'
import { layoutStore, type PanelPosition, type PanelTab } from '../../store/layoutStore'
import { SubagentChat } from './SubagentChat'

export function SubagentPanel({ sessionId, target, position = 'right' }: {
  sessionId?: string | null
  target?: PanelTab['subagent']
  position?: PanelPosition
}) {
  const { t, i18n } = useTranslation('message')
  const generation = useSyncExternalStore(useCallback(listener => serverStore.subscribe(listener), []), () => serverStore.getActiveServerGeneration())
  const currentSessionId = target && target.generation !== generation ? null : sessionId
  const branch = useSyncExternalStore(piBranchStore.subscribe, useCallback(() => currentSessionId ? piBranchStore.getData(currentSessionId) : null, [currentSessionId]))
  const parentFile = useSyncExternalStore(piSessionStateStore.subscribe, useCallback(() => currentSessionId ? piSessionStateStore.getState(currentSessionId)?.sessionFile : undefined, [currentSessionId]))
  const snapshot = useSyncExternalStore(ompSubagentStore.subscribe, ompSubagentStore.getSnapshot)
  const entries = useMemo(() => currentSessionId ? collectSubagentPanelEntries(currentSessionId, branch ? selectPiTimelineItemsCached(currentSessionId, branch) : [],
    snapshot.runs.filter(run => run.sessionId === currentSessionId), typeof parentFile === 'string' ? parentFile : undefined) : [], [currentSessionId, branch, snapshot, parentFile])
  const relativeTime = useMemo(() => new Intl.RelativeTimeFormat(i18n.language, { numeric: 'auto' }), [i18n.language])
  const selected = target ? entries.find(entry => target.toolCallId
    ? entry.toolCallId === target.toolCallId && entry.index === target.index
    : entry.id === target.id) : undefined
  if (target) return <section aria-label={selected?.title || selected?.id || t('task.sidebar.title')} className="flex h-full min-h-0 flex-col bg-bg-100">
    {selected && currentSessionId ? <SubagentChat key={`${currentSessionId}:${selected.key}`} entry={selected} parentSessionId={currentSessionId} />
      : <p className="px-4 py-8 text-center text-[length:var(--fs-sm)] text-text-400">{t('task.sidebar.unavailable')}</p>}
  </section>

  const groups = [
    { label: 'active', entries: entries.filter(entry => entry.outcome.presentationStatus === 'running' || entry.outcome.executionStatus === 'pending') },
    { label: 'finished', entries: entries.filter(entry => ['completed', 'failed', 'aborted'].includes(entry.outcome.executionStatus)) },
    { label: 'unconfirmed', entries: entries.filter(entry => entry.outcome.executionStatus === 'unknown') },
  ]
  return <section aria-label={t('task.sidebar.title')} className="h-full overflow-y-auto bg-bg-100 p-2 custom-scrollbar">
    {!currentSessionId || entries.length === 0 ? <p className="px-4 py-8 text-center text-[length:var(--fs-sm)] text-text-400">{t(currentSessionId ? 'task.sidebar.empty' : 'task.sidebar.noSession')}</p>
      : groups.map(group => group.entries.length > 0 && <div key={group.label} className="mb-4">
        <h3 className="px-3 pb-2 pt-3 text-[length:var(--fs-xs)] font-normal text-text-500">{t(`task.sidebar.${group.label}`, { count: group.entries.length })}</h3>
        <ul aria-label={t(`task.sidebar.${group.label}`, { count: group.entries.length })} className="space-y-1">
          {group.entries.map(entry => {
            const status = entry.outcome.presentationStatus
            const preview = (status === 'running' ? entry.run?.progress?.currentTool : undefined) || entry.run?.transcript.findLast(item => item.kind === 'assistant' && item.text)?.text || entry.run?.progress?.recentOutput.at(-1) || entry.reports?.at(-1)?.body || entry.output || entry.run?.task || entry.id
            const timestamp = entry.timestamp
            const seconds = timestamp ? Math.max(0, (Date.now() - timestamp) / 1000) : 0
            const unit = seconds >= 86400 ? 'day' : seconds >= 3600 ? 'hour' : 'minute'
            const age = Math.floor(seconds / (unit === 'day' ? 86400 : unit === 'hour' ? 3600 : 60))
            return <li key={entry.key}><button type="button"
              onClick={() => layoutStore.addSubagentTab({ sessionId: currentSessionId!, generation, toolCallId: entry.toolCallId, index: entry.index, id: entry.id }, entry.title || entry.id, position)}
              className="flex w-full items-start gap-3 rounded-lg px-3 py-3 text-left transition-colors hover:bg-bg-200 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent-main-100">
              <span className={`relative mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-lg ${status === 'running' ? 'bg-accent-main-100/20 text-accent-main-100' : 'bg-accent-secondary-100/20 text-accent-secondary-100'}`}>
                <Bot size={16} aria-hidden="true" />
                {status === 'running' ? <LoaderCircle size={12} aria-hidden="true" className="absolute -bottom-1 -left-1 animate-spin rounded-full bg-bg-100" />
                  : status === 'completed' ? <Check size={12} aria-hidden="true" className="absolute -bottom-1 -left-1 rounded-full bg-bg-100 text-success-100" />
                    : status === 'error' ? <CircleAlert size={12} aria-hidden="true" className="absolute -bottom-1 -left-1 rounded-full bg-bg-100 text-danger-100" /> : null}
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex items-baseline gap-2 text-[length:var(--fs-sm)]">
                  <span className="min-w-0 truncate font-medium text-text-100">{entry.title || entry.id}</span>
                  <span className={status === 'error' ? 'shrink-0 text-[length:var(--fs-xs)] text-danger-100' : 'sr-only'}>{t(`task.outcome.execution.${entry.outcome.executionStatus}`)}</span>
                  {timestamp && <time dateTime={new Date(timestamp).toISOString()} title={new Date(timestamp).toLocaleString(i18n.language)} className="ml-auto shrink-0 text-[length:var(--fs-xs)] text-text-500">{relativeTime.format(-age, unit)}</time>}
                </span>
                <span className="mt-1 block truncate text-[length:var(--fs-xs)] text-text-400">{preview}</span>
              </span>
            </button></li>
          })}
        </ul>
      </div>)}
  </section>
}

