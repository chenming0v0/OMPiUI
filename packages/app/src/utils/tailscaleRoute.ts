import { isAndroidTailscalePlatform, isTailnetUrl, resolveAndroidTailscaleUrl } from './androidTailscale'
import { isDesktopTailscalePlatform, resolveDesktopTailscaleUrl } from './desktopTailscale'

/**
 * 发请求前把 Tailnet 地址映射到应用内置节点的回环路由。
 * 手机走原生桥，桌面走本机后端；浏览器和非 Tailnet 地址原样返回。
 *
 * 快路径对所有调用方生效：绝对 http/https/ws/wss 且非 Tailnet 的 URL、
 * 相对路径与 dsh: 都会在同步判定后原样返回，调用方无需等一轮异步。
 * dsh: 的拒绝仍由上层负责（piFetch / getDshTunnelSocketAuth 在解析前
 * 已拦截），这里不改变其语义。
 */
export function resolveTailscaleUrl(input: string): Promise<string> {
  if (!isTailnetUrl(input)) return Promise.resolve(input)
  if (isAndroidTailscalePlatform()) return resolveAndroidTailscaleUrl(input)
  if (isDesktopTailscalePlatform()) return resolveDesktopTailscaleUrl(input)
  return Promise.resolve(input)
}
