import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { FileReadResponse } from '@ompiui/protocol'
import { useSessionNavigation } from '../contexts/SessionNavigationContext'
import { useServerStore } from '../hooks/useServerStore'
import { postHostCommand } from '../omp/transport/index.js'
import { getLocalMarkdownImagePath } from './markdownImagePath'
import { inferImageDimensions } from './imageDimensions'

type ImageResult = { url: string } | { error: string; approval: boolean; unsupportedBackend: boolean }

export function MarkdownImage({ src, alt, title }: { src: string; alt: string; title?: string }) {
  const { currentDirectory, currentSessionId } = useSessionNavigation()
  const { activeServerGeneration } = useServerStore()
  const path = getLocalMarkdownImagePath(src)
  // Remount drops both permission and resources when the backend or session changes.
  const scope = JSON.stringify([activeServerGeneration, currentSessionId, currentDirectory, src])
  return <ScopedMarkdownImage key={scope} src={src} path={path} directory={currentDirectory} alt={alt} title={title} />
}

function ScopedMarkdownImage({ src, path, directory, alt, title }: {
  src: string; path: string | null; directory?: string; alt: string; title?: string
}) {
  const { t } = useTranslation('components')
  const [approved, setApproved] = useState(false)
  const [result, setResult] = useState<ImageResult | null>(null)
  const [decodeFailed, setDecodeFailed] = useState(false)

  useEffect(() => {
    if (!path || !directory) return
    const controller = new AbortController()
    let objectUrl: string | undefined
    void postHostCommand<FileReadResponse>('files.readImage', {
      workspacePath: directory,
      path,
      ...(approved ? { allowOutsideWorkspace: true } : {}),
    }, controller.signal).then(file => {
      if (controller.signal.aborted) return
      if (file.encoding !== 'base64' || !/^image\/(?:jpeg|png|gif|webp|bmp|x-icon|vnd\.microsoft\.icon)$/.test(file.mimeType ?? '')) {
        throw new Error(t('markdown.imageUnsupported'))
      }
      const binary = atob(file.content)
      const bytes = new Uint8Array(binary.length)
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
      objectUrl = URL.createObjectURL(new Blob([bytes], { type: file.mimeType }))
      setResult({ url: objectUrl })
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return
      setResult({
        error: error instanceof Error ? error.message : String(error),
        approval: !!error && typeof error === 'object' && 'code' in error && error.code === 'IMAGE_APPROVAL_REQUIRED',
        unsupportedBackend: !!error && typeof error === 'object' && 'code' in error && error.code === 'UNKNOWN_COMMAND',
      })
    })
    return () => {
      controller.abort()
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [path, directory, approved, t])

  if (path && !directory) return <span role="alert">{t('markdown.imageNoWorkspace')} {alt}</span>
  if (decodeFailed || (result && 'error' in result && !result.approval)) {
    return <span role="alert" className="inline-block max-w-full break-words text-text-400" title={path ?? src}>
      {t(result && 'error' in result && result.unsupportedBackend ? 'markdown.imageBackendUnsupported' : 'markdown.imageFailed')} {alt}{result && 'error' in result ? ` — ${result.error}` : ''}
    </span>
  }
  if (result && 'error' in result && result.approval) {
    return <span className="inline-flex max-w-full flex-col items-start gap-1 text-text-400">
      <span>{t('markdown.imageApprovalRequired')}</span>
      <code className="max-w-full break-all">{path}</code>
      <button type="button" className="text-accent-main-100 underline underline-offset-2" onClick={() => {
        setResult(null)
        setApproved(true)
      }}>{t('markdown.imageApprove')}</button>
    </span>
  }
  const url = path ? (result && 'url' in result ? result.url : undefined) : src
  if (!url) return <span role="status">{t('markdown.imageLoading')} {alt}</span>
  const dimensions = inferImageDimensions(src)
  return <a href={url} target="_blank" rel="noopener noreferrer" title={title || alt || undefined} className="inline-block max-w-full align-top">
    <img src={url} alt={alt} title={title} width={dimensions?.width} height={dimensions?.height}
      loading="eager" decoding="async" className="block max-w-full rounded-md" onError={() => setDecodeFailed(true)} />
  </a>
}
