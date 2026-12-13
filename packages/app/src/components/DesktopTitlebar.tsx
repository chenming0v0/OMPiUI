import { memo, useCallback, useEffect, useMemo, useState } from 'react'
import {
  DESKTOP_MACOS_TRAFFIC_LIGHTS_WIDTH,
  DESKTOP_TITLEBAR_HEIGHT,
  DESKTOP_TITLEBAR_Z_INDEX,
} from '../constants'
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  FolderOpenIcon,
  SettingsIcon,
  AppWindowIcon,
  MinusIcon,
  SquareIcon,
  CopyIcon,
  CloseIcon,
  RetryIcon,
  SpinnerIcon,
} from './Icons'
import { useTranslation } from 'react-i18next'
import { useTheme } from '../hooks/useTheme'
import { getDesktopPlatform, isTauri, usesCustomDesktopTitlebar } from '../utils/tauri'
import { useUpdateStore, hasUpdateAvailable } from '../store/updateStore'
import { uiErrorHandler } from '../utils/errorHandling'
import { serverStore } from '../store/serverStore'

/* 标题栏图标按钮通用样式 — Windows 和 macOS 视觉节奏不同，按钮尺寸分开控制 */
const TB_BTN =
  'inline-flex h-full w-8 items-center justify-center text-text-300 transition-colors hover:bg-bg-200/70 hover:text-text-100'
const TB_BTN_MAC =
  'inline-flex h-7 w-7 items-center justify-center rounded-md text-text-300 transition-colors hover:bg-bg-200/70 hover:text-text-100'
const TB_BTN_MAC_UPDATE =
  'inline-flex h-7 w-7 items-center justify-center rounded-md text-accent-main-100 transition-colors hover:bg-accent-main-100/10'

// 只在桌面标题栏挂载时加载本地服务和运行时面板。加载失败仅重试这一处。
function DesktopServiceStatus() {
  const { t } = useTranslation('components')
  const [view, setView] = useState<typeof import('./DesktopServiceStatus') | 'failed' | null>(null)

  useEffect(() => {
    if (view !== null) return
    let active = true
    void import('./DesktopServiceStatus').then(
      module => { if (active) setView(module) },
      error => {
        if (!active) return
        uiErrorHandler('load desktop service status', error)
        setView('failed')
      },
    )
    return () => { active = false }
  }, [view])

  if (view === null) {
    return (
      <span role="status" aria-label={t('common:loading')} className="mx-2 inline-flex h-7 w-7 items-center justify-center text-text-300">
        <SpinnerIcon size={12} className="animate-spin" />
      </span>
    )
  }
  if (view === 'failed') {
    const retry = `${t('desktopService.title')} · ${t('errorBoundary.tryAgain')}`
    return (
      <button type="button" className={`mx-2 ${TB_BTN_MAC}`} title={retry} aria-label={retry} onClick={() => setView(null)}>
        <RetryIcon size={14} />
      </button>
    )
  }
  return <view.DesktopServiceStatus />
}

/**
 * Windows 窗口控制按钮（最小化 / 最大化还原 / 关闭）。
 *
 * 之前依赖 decorum 的 create_overlay_titlebar() 注入 JS 按钮，按钮容器被 React
 * 搬进标题栏 DOM；运行中（重渲染 / 容器搬移 / 窗口状态变化）按钮经常丢失。
 * 现在改为 React 自绘，直接调用 Tauri window API，与左侧设置 / 新建窗口按钮一致。
 */
const WindowsControls = memo(function WindowsControls() {
  const { t } = useTranslation('components')
  const [maximized, setMaximized] = useState(false)

  useEffect(() => {
    let cancelled = false
    let unlistenResize: (() => void) | undefined
    let win: Awaited<ReturnType<typeof import('@tauri-apps/api/window').getCurrentWindow>> | undefined

    void import('@tauri-apps/api/window').then(({ getCurrentWindow }) => {
      if (cancelled) return
      win = getCurrentWindow()
      const current = win
      void current
        .isMaximized()
        .then(m => {
          if (!cancelled) setMaximized(m)
        })
        .catch(() => {
          // best effort
        })

      void current
        .onResized(() => {
          void current
            .isMaximized()
            .then(m => {
              if (!cancelled) setMaximized(m)
            })
            .catch(() => {})
        })
        .then(fn => {
          unlistenResize = fn
        })
        .catch(() => {})
    }).catch(() => {})

    return () => {
      cancelled = true
      unlistenResize?.()
    }
  }, [])

  const handleMinimize = useCallback(() => {
    void import('@tauri-apps/api/window').then(({ getCurrentWindow }) => getCurrentWindow().minimize()).catch(() => {})
  }, [])

  const handleToggleMaximize = useCallback(() => {
    void import('@tauri-apps/api/window').then(({ getCurrentWindow }) => getCurrentWindow().toggleMaximize()).catch(() => {})
  }, [])

  const handleClose = useCallback(() => {
    // 走 close-requested 流程：Rust 端拦截并 emit 事件，前端确认框处理后再真正关闭
    void import('@tauri-apps/api/window').then(({ getCurrentWindow }) => getCurrentWindow().close()).catch(() => {})
  }, [])

  return (
    <div className="flex h-full shrink-0 items-stretch">
      <button
        type="button"
        onClick={handleMinimize}
        className={TB_BTN}
        title={t('desktopTitlebar.minimize')}
        aria-label={t('desktopTitlebar.minimize')}
      >
        <MinusIcon size={14} />
      </button>
      <button
        type="button"
        onClick={handleToggleMaximize}
        className={TB_BTN}
        title={maximized ? t('desktopTitlebar.restore') : t('desktopTitlebar.maximize')}
        aria-label={maximized ? t('desktopTitlebar.restore') : t('desktopTitlebar.maximize')}
      >
        {maximized ? <CopyIcon size={12} /> : <SquareIcon size={12} />}
      </button>
      <button
        type="button"
        onClick={handleClose}
        className={`${TB_BTN} hover:bg-danger-100 hover:text-white`}
        title={t('desktopTitlebar.close')}
        aria-label={t('desktopTitlebar.close')}
      >
        <CloseIcon size={14} />
      </button>
    </div>
  )
})

export function DesktopTitlebar({ directory }: { directory?: string }) {
  const { t } = useTranslation('components')
  const { mode, resolvedTheme } = useTheme()
  const updateState = useUpdateStore()
  const hasUpdate = hasUpdateAvailable(updateState)
  const platform = useMemo(() => getDesktopPlatform(), [])
  const isDesktopChrome = useMemo(() => usesCustomDesktopTitlebar(), [])
  const titlebarButtonClass = platform === 'macos' ? TB_BTN_MAC : TB_BTN

  /* ---- 原生主题同步 ---- */
  useEffect(() => {
    if (!isDesktopChrome) return
    // 让 overlay 侧边栏知道标题栏高度
    document.documentElement.style.setProperty('--desktop-titlebar-height', `${DESKTOP_TITLEBAR_HEIGHT}px`)
    return () => {
      document.documentElement.style.removeProperty('--desktop-titlebar-height')
    }
  }, [isDesktopChrome])

  useEffect(() => {
    if (!isDesktopChrome) return

    let cancelled = false
    const theme = mode === 'system' ? null : resolvedTheme

    void import('@tauri-apps/api/window').then(async ({ getCurrentWindow }) => {
      if (cancelled) return
      try {
        await getCurrentWindow().setTheme(theme)
      } catch {
        // best effort
      }
    })

    return () => {
      cancelled = true
    }
  }, [isDesktopChrome, mode, resolvedTheme])

  /* ---- 导航 ---- */
  const handleBack = useCallback(() => {
    window.history.back()
  }, [])

  const handleForward = useCallback(() => {
    window.history.forward()
  }, [])

  /* ---- 功能操作 ---- */
  const handleOpenProject = useCallback(() => {
    window.dispatchEvent(new CustomEvent('titlebar:open-project'))
  }, [])

  const handleOpenSettings = useCallback(() => {
    window.dispatchEvent(new CustomEvent('titlebar:open-settings'))
  }, [])

  const handleNewWindow = useCallback(() => {
    if (!isTauri()) return
    const serverId = serverStore.getActiveServerId()
    const savedBackend = serverStore.getStoredServers().find(server => server.id === serverId)
    void import('@tauri-apps/api/core').then(({ invoke }) => {
      invoke('open_new_window', directory && savedBackend
        ? { directory, serverId, serverUrl: savedBackend.url }
        : { directory: null }).catch(() => {
        // 静默
      })
    })
  }, [directory])

  if (!isDesktopChrome) {
    return platform === 'linux' ? (
      <div className="flex h-9 shrink-0 items-center justify-end border-b border-border-200 bg-bg-100">
        <DesktopServiceStatus />
      </div>
    ) : null
  }

  return (
    <header
      className="desktop-titlebar relative grid shrink-0 grid-cols-[auto_minmax(0,1fr)_auto] items-center bg-bg-100"
      style={{ height: DESKTOP_TITLEBAR_HEIGHT, zIndex: DESKTOP_TITLEBAR_Z_INDEX }}
    >
      {/* ---- 左侧：平台占位 + 导航 + 分隔 + 功能按钮 ---- */}
      <div className={`flex h-full shrink-0 ${platform === 'macos' ? 'items-center gap-1' : 'items-stretch'}`}>
        {platform === 'macos' ? (
          <div className="h-full shrink-0" style={{ width: DESKTOP_MACOS_TRAFFIC_LIGHTS_WIDTH }} />
        ) : (
          <div className="h-full shrink-0 w-1" />
        )}

        {/* 后退 / 前进 */}
        <button
          type="button"
          onClick={handleBack}
          className={titlebarButtonClass}
          title={t('desktopTitlebar.goBack')}
          aria-label={t('desktopTitlebar.goBack')}
        >
          <ChevronLeftIcon size={14} />
        </button>
        <button
          type="button"
          onClick={handleForward}
          className={titlebarButtonClass}
          title={t('desktopTitlebar.goForward')}
          aria-label={t('desktopTitlebar.goForward')}
        >
          <ChevronRightIcon size={14} />
        </button>

        {/* 打开项目 */}
        <button
          type="button"
          onClick={handleOpenProject}
          className={titlebarButtonClass}
          title={t('desktopTitlebar.openProject')}
          aria-label={t('desktopTitlebar.openProject')}
        >
          <FolderOpenIcon size={14} />
        </button>

        {/* 设置 */}
        <button
          type="button"
          onClick={handleOpenSettings}
          className={
            hasUpdate
              ? platform === 'macos'
                ? TB_BTN_MAC_UPDATE
                : 'inline-flex h-full w-8 items-center justify-center text-accent-main-100 transition-colors hover:bg-accent-main-100/10'
              : titlebarButtonClass
          }
          title={hasUpdate ? t('desktopTitlebar.settingsUpdate') : t('desktopTitlebar.openSettings')}
          aria-label={hasUpdate ? t('desktopTitlebar.settingsUpdate') : t('desktopTitlebar.openSettings')}
        >
          <SettingsIcon size={14} />
        </button>

        {/* 新建窗口 */}
        <button
          type="button"
          onClick={handleNewWindow}
          className={titlebarButtonClass}
          title={t('desktopTitlebar.newWindow')}
          aria-label={t('desktopTitlebar.newWindow')}
        >
          <AppWindowIcon size={14} />
        </button>
      </div>

      {/* ---- 中间：拖拽区 ---- */}
      <div data-tauri-drag-region className="h-full min-w-0" />

      {/* ---- 右侧：本地后端状态 + 平台窗口控制 ---- */}
      <div className="flex h-full shrink-0 items-center">
        <DesktopServiceStatus />
        {platform === 'windows' ? <WindowsControls /> : <div data-tauri-drag-region className="h-full w-3 shrink-0" />}
      </div>
    </header>
  )
}
