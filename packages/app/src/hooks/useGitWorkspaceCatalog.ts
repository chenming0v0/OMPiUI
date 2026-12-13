import { useCallback, useEffect, useEffectEvent, useId, useRef, useState } from 'react'
import { getCurrentProject } from '../api'
import { getHostGitWorktrees } from '../omp/transport'
import { subscribeToConnectionState } from '../api/events'
import { serverStore } from '../store/serverStore'
import { isSameDirectory, normalizeToForwardSlash } from '../utils'
import { piEventStream } from '../omp/eventStream.js'
import { resolveWorkspacePath } from '../omp/workspaces'
import { useServerStore } from './useServerStore'
import { registerSessionConsumer } from './useGlobalEvents'

/** One subscription per primary checkout covers the catalog of all its linked worktrees. */
export function useWorktreeCatalogEvents(rootsKey: string, refresh: () => void) {
  const { activeServerGeneration } = useServerStore()
  const consumerId = useId()
  const reload = useEffectEvent(refresh)
  useEffect(() => {
    if (!rootsKey) return
    const roots = new Set<string>()
    let disposed = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const schedule = () => {
      timer ??= setTimeout(() => { timer = undefined; reload() }, 300)
    }
    for (const root of rootsKey.split('\0')) {
      void resolveWorkspacePath(root).then(canonical => {
        if (disposed || !canonical || roots.has(canonical)) return
        roots.add(canonical)
        piEventStream.connectWorkspace(canonical)
        // Cover changes between the initial catalog read and subscription.
        schedule()
      }).catch(() => undefined)
    }
    const onGit = (event: Event) => {
      const detail = (event as CustomEvent<{ workspacePath: string; catalogChanged?: boolean }>).detail
      // A workspace resync has no flag. Ordinary source/index changes explicitly set false.
      if (!detail || detail.catalogChanged === false || ![...roots].some(root => isSameDirectory(root, detail.workspacePath))) return
      schedule()
    }
    const unregister = registerSessionConsumer(`worktree-catalog-${consumerId}`, null, { onReconnected: schedule })
    window.addEventListener('ompiui:workspace-git-updated', onGit)
    return () => {
      disposed = true
      unregister()
      clearTimeout(timer)
      window.removeEventListener('ompiui:workspace-git-updated', onGit)
      for (const root of roots) piEventStream.disconnectWorkspace(root)
    }
  }, [rootsKey, activeServerGeneration, consumerId])
}

export interface GitWorkspaceMeta {
  isGit: boolean
  rootDirectory: string
  // root workspace 放第一位，后面才是 sandbox worktree
  workspaces: string[]
  // 目录 → 分支名。来自同一次 `git worktree list`，避免侧边栏为每个
  // worktree 单独发起 git 读取。
  workspaceBranches: Map<string, string>
}

export type GitWorkspaceCatalog = Map<string, GitWorkspaceMeta>

type RefreshListener = () => void

const refreshListeners = new Set<RefreshListener>()

export function requestGitWorkspaceCatalogRefresh() {
  refreshListeners.forEach(listener => listener())
}

export function useGitWorkspaceCatalog(directories: string[]) {
  const [catalog, setCatalog] = useState<GitWorkspaceCatalog>(new Map())
  const [isLoading, setIsLoading] = useState(false)
  const mountedRef = useRef(true)
  const versionRef = useRef(0)
  const catalogRef = useRef<GitWorkspaceCatalog>(new Map())

  const setCatalogState = useCallback((nextCatalog: GitWorkspaceCatalog) => {
    catalogRef.current = nextCatalog
    setCatalog(nextCatalog)
  }, [])

  const refresh = useCallback(async () => {
    const version = ++versionRef.current
    const normalizedDirectorySet = new Set(
      directories.filter(Boolean).map(directory => normalizeToForwardSlash(directory)),
    )
    const normalizedDirectories = Array.from(normalizedDirectorySet)

    if (normalizedDirectories.length === 0) {
      setIsLoading(false)
      setCatalogState(new Map())
      return
    }

    setIsLoading(true)
    const previousCatalog = catalogRef.current

    try {
      const projectResults = await Promise.allSettled(
        normalizedDirectories.map(async directory => {
          const project = await getCurrentProject(directory)
          const git = project.gitRoot && project.path && mountedRef.current && version === versionRef.current
            ? await getHostGitWorktrees(directory).catch(() => null)
            : null
          return { directory, project, git }
        }),
      )

      if (!mountedRef.current || version !== versionRef.current) return

      const rootDirectories = new Set<string>()
      const directoryToRoot = new Map<string, string>()
      const nextCatalog: GitWorkspaceCatalog = new Map()
      const previousWorkspacesByRoot = new Map<string, string[]>()

      for (const [directory, meta] of previousCatalog) {
        if (meta.isGit) {
          previousWorkspacesByRoot.set(meta.rootDirectory, meta.workspaces)
        }

        if (normalizedDirectorySet.has(directory)) {
          nextCatalog.set(directory, meta)
        }
      }

      for (let index = 0; index < projectResults.length; index++) {
        const result = projectResults[index]
        const directory = normalizedDirectories[index]

        if (result.status !== 'fulfilled') {
          const previousMeta = previousCatalog.get(directory)
          if (previousMeta?.isGit) {
            rootDirectories.add(previousMeta.rootDirectory)
            directoryToRoot.set(directory, previousMeta.rootDirectory)
          }
          continue
        }

        const { project, git } = result.value

        if (project.gitRoot && project.path) {
          const rootDirectory = normalizeToForwardSlash(git?.primaryRoot ?? project.path)
          rootDirectories.add(rootDirectory)
          directoryToRoot.set(directory, rootDirectory)
        } else {
          nextCatalog.set(directory, {
            isGit: false,
            rootDirectory: directory,
            workspaces: [directory],
            workspaceBranches: new Map(),
          })
        }
      }

      const rootToWorkspaces = new Map<string, string[]>()
      const rootToBranches = new Map<string, Map<string, string>>()
      for (const rootDirectory of rootDirectories) {
        const native = projectResults.find(result => result.status === 'fulfilled' &&
          result.value.git && normalizeToForwardSlash(result.value.git.primaryRoot) === rootDirectory)
        const trees = native?.status === 'fulfilled' && native.value.git
          ? native.value.git.worktrees.filter(tree => !tree.bare && !tree.prunable)
          : null

        if (trees) {
          rootToWorkspaces.set(rootDirectory, trees.map(tree => normalizeToForwardSlash(tree.path)))
          rootToBranches.set(
            rootDirectory,
            new Map(
              trees.map(tree => [
                normalizeToForwardSlash(tree.path),
                (tree.branch ?? '').replace(/^refs\/heads\//, '') || (tree.head ? tree.head.slice(0, 8) : ''),
              ] as [string, string]),
            ),
          )
        } else {
          const fallback = previousWorkspacesByRoot.get(rootDirectory) ?? [rootDirectory]
          rootToWorkspaces.set(rootDirectory, fallback)
          rootToBranches.set(rootDirectory, new Map(fallback.map(path => [normalizeToForwardSlash(path), ''] as [string, string])))
        }
      }

      for (const [directory, rootDirectory] of directoryToRoot) {
        nextCatalog.set(directory, {
          isGit: true,
          rootDirectory,
          workspaces: rootToWorkspaces.get(rootDirectory) ?? [rootDirectory],
          workspaceBranches: rootToBranches.get(rootDirectory) ?? new Map(),
        })
      }

      setCatalogState(nextCatalog)
    } finally {
      if (mountedRef.current && version === versionRef.current) {
        setIsLoading(false)
      }
    }
  }, [directories, setCatalogState])

  // 工作区目录变化时刷新：请求-响应模式，loading 与请求同步设置
  /* eslint-disable react-hooks/set-state-in-effect */
  useEffect(() => {
    mountedRef.current = true
    void refresh()
    return () => {
      mountedRef.current = false
    }
  }, [refresh])
  /* eslint-enable react-hooks/set-state-in-effect */

  useEffect(() => {
    let previousState: string | null = null
    return subscribeToConnectionState(info => {
      const wasConnected = previousState === 'connected'
      previousState = info.state
      // 断线重连（非主动切换 server）后刷新工作区
      if (!wasConnected && info.state === 'connected' && info.reconnectReason !== 'server-switch') {
        void refresh()
      }
    })
  }, [refresh])

  useEffect(() => {
    const listener = () => void refresh()
    refreshListeners.add(listener)
    return () => {
      refreshListeners.delete(listener)
    }
  }, [refresh])

  useEffect(() => {
    return serverStore.onServerChange(() => void refresh())
  }, [refresh])

  const rootsKey = [...new Set([...catalog.values()].filter(meta => meta.isGit).map(meta => meta.rootDirectory))].sort().join('\0')
  const refreshCatalog = useCallback(() => void refresh(), [refresh])
  useWorktreeCatalogEvents(rootsKey, refreshCatalog)

  return {
    catalog,
    isLoading,
    refresh,
  }
}
