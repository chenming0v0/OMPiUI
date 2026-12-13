import { useImperativeHandle, useMemo, type Ref } from 'react'
import { useFullscreenLayer, type FullscreenLayer } from '../contexts'
import { DiffViewer, useDiffViewerData, type ViewMode } from './DiffViewer'

interface ContentBlockDiffProps {
  before: string
  after: string
  language: string
  maxHeight: number
  viewMode: ViewMode
  fullscreenMode: ViewMode
  stateKey?: string
  layer: FullscreenLayer
  openRef: Ref<() => void>
}

export function ContentBlockDiff({
  before, after, language, maxHeight, viewMode, fullscreenMode, stateKey, layer, openRef,
}: ContentBlockDiffProps) {
  const data = useDiffViewerData(before, after, language)
  const fullscreenLayer = useMemo(() => ({
    ...layer,
    content: (
      <DiffViewer
        before={before}
        after={after}
        language={language}
        viewMode={fullscreenMode}
        data={data}
        stateKey={stateKey ? `${stateKey}:fullscreen-diff` : undefined}
      />
    ),
  }), [after, before, data, fullscreenMode, language, layer, stateKey])
  const { open } = useFullscreenLayer(fullscreenLayer)
  useImperativeHandle(openRef, () => open, [open])

  return (
    <DiffViewer
      before={before}
      after={after}
      language={language}
      viewMode={viewMode}
      maxHeight={maxHeight}
      data={data}
      stateKey={stateKey ? `${stateKey}:diff` : undefined}
    />
  )
}
