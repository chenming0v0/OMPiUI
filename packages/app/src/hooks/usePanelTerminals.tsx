import { createContext, useCallback, useContext, useEffect, useMemo, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { useTerminalSessionRestore } from './useTerminalSessionRestore'
import { createHostTerminal } from '../omp/transport/index.js'
import { resolveWorkspacePath } from '../omp/workspaces'
import { layoutStore } from '../store/layoutStore'
import { notificationStore } from '../store/notificationStore'
import { serverStore } from '../store/serverStore'
import { serverStorage, uiErrorHandler } from '../utils'

type PanelTerminals = ReturnType<typeof useTerminalSessionRestore> & {
  newBottomTerminal: () => Promise<void>
}

const PanelTerminalsContext = createContext<PanelTerminals | null>(null)

// Both panels use the focused workspace. Keep a single restore subscription and
// the keyboard shortcut alive even before either panel has been downloaded.
export function PanelTerminalsProvider({ directory, children }: { directory: string; children: ReactNode }) {
  const { t } = useTranslation('components')
  const { isRestoring, normalizedDirectory, workspacePath } = useTerminalSessionRestore(directory)
  const newBottomTerminal = useCallback(async () => {
    const generation = serverStore.getActiveServerGeneration()
    try {
      const path = await resolveWorkspacePath(normalizedDirectory)
      if (generation !== serverStore.getActiveServerGeneration()) return
      if (!path) throw new Error('no workspace available')
      const shell = serverStorage.get('ompiui-terminal-shell') || undefined
      const terminal = await createHostTerminal(path, { shell })
      if (generation !== serverStore.getActiveServerGeneration()) return
      layoutStore.addTerminalTab({
        id: terminal.id,
        title: terminal.title,
        shell: terminal.shell,
        cwd: terminal.cwd,
        status: 'connecting',
      })
    } catch (error) {
      if (generation !== serverStore.getActiveServerGeneration()) return
      uiErrorHandler('create terminal', error)
      notificationStore.push('error', t('terminal.createTerminalFailed'), error instanceof Error ? error.message : String(error), '')
    }
  }, [normalizedDirectory, t])

  useEffect(() => {
    const handler = () => void newBottomTerminal()
    window.addEventListener('ompiui:new-terminal', handler)
    return () => window.removeEventListener('ompiui:new-terminal', handler)
  }, [newBottomTerminal])

  const value = useMemo(() => ({ isRestoring, normalizedDirectory, workspacePath, newBottomTerminal }),
    [isRestoring, normalizedDirectory, workspacePath, newBottomTerminal])
  return <PanelTerminalsContext.Provider value={value}>{children}</PanelTerminalsContext.Provider>
}

export function usePanelTerminals() {
  const value = useContext(PanelTerminalsContext)
  if (!value) throw new Error('usePanelTerminals requires PanelTerminalsProvider')
  return value
}
