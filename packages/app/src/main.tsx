// 必须排在所有 store/App 相关 import 之前：改名迁移要在任何 localStorage 读取前完成
import './utils/migrateLegacyStorage'
import { StrictMode, Suspense } from 'react'
import { createRoot } from 'react-dom/client'
import 'katex/dist/katex.min.css'
import './index.css'
import './i18n'
import { i18nReady } from './i18n'
import { initOverlayScrollbars } from './lib/overlayScrollbar'
import App from './App.tsx'
import { ErrorBoundary } from './components/ErrorBoundary'
import { DirectoryProvider, FullscreenProvider, SessionProvider } from './contexts'
import { themeStore } from './store/themeStore'
import { applyUrlTokenParam, serverStore } from './store/serverStore'
import type { OpenDirectoryRequest } from './contexts/DirectoryContext.shared'
import { isTauri, isTauriMobile } from './utils/tauri'
import { globalErrorHandler } from './utils/errorHandling'
import { serviceStore } from './store/serviceStore'
import { startDesktopServiceIfAllowed } from './services/desktopService'
import { restorePaneRoute } from './store/restorePaneRoute'
import { startAndroidTailscaleRecovery } from './services/androidTailscaleRecovery'
import { restoreDshServer } from './services/dshServerConnection'

// Polyfill: randomUUID 在非 HTTPS 环境可能缺失（如局域网 HTTP）
// 统一补齐，避免业务层 scattered fallback。
function ensureRandomUUID() {
  const cryptoObj = globalThis.crypto as Crypto & { randomUUID?: () => string }
  if (!cryptoObj || typeof cryptoObj.getRandomValues !== 'function') return
  if (typeof cryptoObj.randomUUID === 'function') return

  cryptoObj.randomUUID = () => {
    const bytes = new Uint8Array(16)
    cryptoObj.getRandomValues(bytes)
    // RFC 4122 v4
    bytes[6] = (bytes[6] & 0x0f) | 0x40
    bytes[8] = (bytes[8] & 0x3f) | 0x80

    const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0'))
    return `${hex.slice(0, 4).join('')}-${hex.slice(4, 6).join('')}-${hex.slice(6, 8).join('')}-${hex.slice(8, 10).join('')}-${hex.slice(10).join('')}`
  }
}

ensureRandomUUID()

// 服务器托管页面的入口链接带 ?token=（局域网/纯网页访问），落进 serverStore
// 后立刻从地址栏抹掉，token 不留在历史和书签里
if (applyUrlTokenParam(window.location.search, window.location.origin)) {
  window.history.replaceState(null, '', window.location.pathname)
}

// 禁用浏览器的 scroll restoration（刷新时不恢复旧 scrollTop），
// 由 ChatArea 自行控制定位
if ('scrollRestoration' in history) {
  history.scrollRestoration = 'manual'
}

// 初始化主题系统（在 React 渲染前注入 CSS 变量，避免闪烁）
themeStore.init()

// 全局 overlay 滚动条 — 等 DOM 就绪后启动
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initOverlayScrollbars)
} else {
  // DOM 已就绪（defer script 或者 module）
  requestAnimationFrame(initOverlayScrollbars)
}

const isNativeTauri = isTauri()

function configureNativeShell() {
  if (!isNativeTauri) return

  // 添加 CSS class 用于 safe-area 适配
  document.documentElement.classList.add('tauri-app')

  // 确保 viewport meta 包含 viewport-fit=cover（用于状态栏沉浸式）
  const viewportMeta = document.querySelector('meta[name="viewport"]')
  if (!viewportMeta) return

  const content = viewportMeta.getAttribute('content') || ''
  if (!content.includes('viewport-fit=cover')) {
    viewportMeta.setAttribute('content', content + ', viewport-fit=cover')
  }
}

configureNativeShell()

// 全局错误处理 - 防止未捕获错误导致页面刷新
window.addEventListener('error', event => {
  globalErrorHandler('uncaught error', event.error)
  event.preventDefault()
})

window.addEventListener('unhandledrejection', event => {
  globalErrorHandler('unhandled promise rejection', event.reason)
  event.preventDefault()
})

const root = createRoot(document.getElementById('root')!)

function bootstrap(startupDirectory: OpenDirectoryRequest | null) {
  root.render(
    <StrictMode>
      <Suspense fallback={null}>
        {/* 根级兜底：任何渲染崩溃都落在错误页而不是白屏 */}
        <ErrorBoundary>
          <DirectoryProvider startupDirectory={startupDirectory}>
            <SessionProvider>
              <FullscreenProvider>
                <App />
              </FullscreenProvider>
            </SessionProvider>
          </DirectoryProvider>
        </ErrorBoundary>
      </Suspense>
    </StrictMode>,
  )
}

async function startNativeOmpiUiService(): Promise<void> {
  if (!isNativeTauri || isTauriMobile() || !serviceStore.autoStart) return
  const outcome = await startDesktopServiceIfAllowed()
  if (!outcome) return
  const { result } = outcome
  console.info(`[OMPiUI] local server ${result.started ? 'started by app' : 'already running'} at ${result.url}`)
}

async function startApp() {
  // First-screen locale namespaces must be in before the first frame;
  // remaining namespaces load lazily behind the fallback (see i18n.ts).
  await i18nReady.catch(() => undefined)
  // 手机远程扫码入口：先兑换一次性配对码（失败也不阻塞启动），再渲染，
  // 避免先闪一次未授权状态。兑换成功后地址栏参数已被抹掉。
  const startupParams = new URLSearchParams(window.location.search)
  const pairParam = startupParams.get('pair')
  if (pairParam) {
    const { applyPairParam } = await import('./store/serverStore')
    await applyPairParam(pairParam, window.location.origin, startupParams.get('server') ?? undefined).catch(() => false)
  }

  // Match the desktop shell behavior: render immediately, then bring the
  // managed service up in the background. Backend bootstrap retries while the
  // service starts and server changes trigger an immediate reconnect.
  const startupDirectory = isNativeTauri && !isTauriMobile()
    ? await import('@tauri-apps/api/core')
      .then(({ invoke }) => invoke<OpenDirectoryRequest | null>('get_cli_directory'))
      .catch(() => null)
    : null
  // Project windows explicitly inherit the initiating backend, not the last
  // window that happened to switch servers. Verify the saved endpoint first.
  if (startupDirectory?.source === 'backend' &&
      serverStore.matchesSavedBackend(startupDirectory.serverId, startupDirectory.serverUrl)) {
    serverStore.setActiveServer(startupDirectory.serverId, 'window')
  }
  restorePaneRoute()
  bootstrap(startupDirectory)

  const { initializePiBackend, installPiBackendServerSwitch } = await import('./omp/bootstrapMockChat')
  installPiBackendServerSwitch()
  void restoreDshServer()
  startAndroidTailscaleRecovery()

  if (isNativeTauri && !isTauriMobile()) {
    void startNativeOmpiUiService().catch(error => {
      console.error('[OMPiUI] auto-start local server failed:', error)
    })
  }

  const backend = await initializePiBackend()
  if (isNativeTauri) {
    console.info('[OMPiUI] native shell — OMPiUI server lifecycle is managed by Tauri')
  } else if (!backend.available) {
    console.info('[OMPiUI] browser shell — OMPiUI server unavailable')
  }
}

void startApp()
