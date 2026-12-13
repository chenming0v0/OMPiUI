import { useCallback, useEffect, useState } from 'react'
import { uiErrorHandler } from '../utils/errorHandling'

// Each mounted view has one stable module loader. Deactivation ignores an
// unfinished import but retains a loaded view through its close animation.
export function useDeferredModule<T extends object>(load: () => Promise<T>, operation: string, active = true) {
  const [view, setView] = useState<T>()
  const [failed, setFailed] = useState(false)
  const retry = useCallback(() => setFailed(false), [])

  useEffect(() => {
    if (!active || view || failed) return
    let disposed = false
    void load().then(
      module => { if (!disposed) setView(module) },
      error => {
        if (disposed) return
        uiErrorHandler(operation, error)
        setFailed(true)
      },
    )
    return () => { disposed = true }
  }, [active, load, operation, view, failed])

  return { view, failed, retry }
}
