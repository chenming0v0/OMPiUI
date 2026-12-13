import type {
  JsonObject,
  JsonValue,
  ExtensionUiDialogResponse,
  HealthResponse,
  HostCommandParams,
  PiCommandName,
  PiCommandParams,
  PiGlobalCommandName,
  PiParamsFor,
  ShareInfo,
  PiRegistrySnapshot,
  CommandRecord,
  GitDiffMode,
  GitDiffResponse,
  GitFileDiffResponse,
  GitInfoResponse,
  GitStatusResponse,
  GitWorktreeCatalog,
  FileCreateRequest,
  FileListResponse,
  FileMoveRequest,
  FileNameSearchResponse,
  FileOperationResponse,
  FileReadResponse,
  FileTextSearchResponse,
  ImageInput,
  FollowUpParams,
  PromptParams,
  SendUserMessageParams,
  SendQueuedMessageParams,
  SetSharedComposerDraftParams,
  SharedComposerDraft,
  SetModelParams,
  SetThinkingLevelParams,
  SteerParams,
  SubagentSteerParams,
  TerminalCreateParams,
  TerminalShell,
  TerminalInfo,
  TerminalUpdateParams,
} from '@ompiui/protocol'
import {
  HOST_COMMAND_SPECS,
  PI_COMMAND_SPECS,
  validateParams,
  subagentDigest,
  isJsonObject,
  type HostCommandSpec,
  type PiCommandSpec,
} from '@ompiui/protocol'
import type { SessionInfo, SessionTreeNode, Skill, PromptTemplate } from '../vendor/pi-coding-agent'
import type {
  PiBranchPage,
  PiPackagesSnapshot,
  OmpResolvedPackageResources,
  PiModelProviderConfig,
  PiModelProviderFetchResult,
  PiModelProvidersSnapshot,
  PiModelsDevLookupResult,
  PiModelRuntimeSnapshot,
  PiPackageUpdate,
  PiProviderAuthInfo,
  PiSettingsSnapshot,
} from '../domain/index.js'
import { getApiBase, getPiAuthToken, piFetch, type PiRequestInit } from '../httpClient.js'
import { getTerminalSecret, TERMINAL_SECRET_HEADER } from '../terminalIdentity'
import { piCommandStore } from '../state/index.js'
import { serverStore } from '../../store/serverStore'
import { readSubagentTranscript } from '../subagentTranscript'
import { retryDelay, waitNetworkDelay } from '../networkRetry'
import { getHttpFetch } from '../../utils/tauri'
import { auditHttpRequest } from '../trafficAudit/http'
import { clearHydratedEntryCache, hydrateEntryContent } from '../entryContent'
import { TERMINAL_STREAM_PROTOCOL_VERSION } from '@ompiui/protocol'
import { resolveTailscaleUrl } from '../../utils/tailscaleRoute'
import type { HostNetworkInfo, PairInviteInfo, PairRedeemResult, TunnelStatus } from '@ompiui/protocol'

// Response types
export type PiCommandResponse<T = JsonValue | undefined> = {
  data?: T extends undefined ? null : T
  // Serialized commands are accepted with 202 and carry the command record
  // instead of data; the result lands later (poll waitHostCommand).
  command?: CommandRecord
}

export type PiSessionOpenResult = {
  sessionId: string
  sessionFile?: string | null
  sessionFileReady?: boolean
  cwd?: string
  state?: JsonValue
  eventCursor?: { epoch: string; sequence: number }
  [key: string]: JsonValue | undefined
}

export type PiBranchGetParams = {
  includeLiveMessage?: boolean
  cursor?: string
  limit?: number
  maxBytes?: number
  syncCursor?: string
  beforeId?: string
}

export type PiSessionListParams = {
  cwd: string
}

export type PiSessionOpenParams = {
  cwd: string
  sessionFile?: string
  reuseFromSessionId?: string
}

export type PiSessionPreviewResult = {
  state: JsonObject
  branch: PiBranchPage
}

// Command result types
export type PiSessionListResult = SessionInfo[]

export type PiSessionCreateResult = {
  sessionId: string
  sessionFile?: string | null
  cwd: string
}

// Transport layer - raw API calls
export async function fetchHostHealth(signal?: AbortSignal): Promise<HealthResponse> {
  return readJson<HealthResponse>(`${getApiBase()}/api/v1/host/health`, { signal })
}

export async function fetchHostShare(signal?: AbortSignal): Promise<ShareInfo> {
  return readJson<ShareInfo>(`${getApiBase()}/api/v1/host/share`, { signal })
}

// 自建中转隧道的运行状态（GET /api/v1/host/tunnel）
export async function fetchHostTunnel(signal?: AbortSignal): Promise<TunnelStatus> {
  return readJson<TunnelStatus>(`${getApiBase()}/api/v1/host/tunnel`, { signal })
}

// 手机远程：可达网卡列表（含 Tailscale 接口）
export async function fetchHostNetwork(signal?: AbortSignal): Promise<HostNetworkInfo> {
  return readJson<HostNetworkInfo>(`${getApiBase()}/api/v1/host/network`, { signal })
}

// 手机远程：一次性配对邀请（GET 触发生成；「换一个」就再请求一次）
export async function mintPairInvite(signal?: AbortSignal): Promise<PairInviteInfo> {
  return readJson<PairInviteInfo>(`${getApiBase()}/api/v1/host/pair/invite`, { signal, retry: false })
}

export async function fetchPairInvite(id: string, signal?: AbortSignal): Promise<PairInviteInfo> {
  return readJson<PairInviteInfo>(`${getApiBase()}/api/v1/host/pair/invite/${encodeURIComponent(id)}`, { signal })
}

/** 无鉴权：手机扫码后兑换访问令牌（服务端一次性 + 频控）。 */
export function redeemPairCode(pair: string, origin: string, signal?: AbortSignal): Promise<PairRedeemResult> {
  return redeemPairing({ pair }, origin, signal)
}

export function redeemDisplayCode(code: string, origin: string, signal?: AbortSignal): Promise<PairRedeemResult> {
  return redeemPairing({ code }, origin, signal)
}

async function redeemPairing(input: { pair: string } | { code: string }, origin: string, signal?: AbortSignal): Promise<PairRedeemResult> {
  const f = await getHttpFetch()
  const url = await resolveTailscaleUrl(`${origin}/api/v1/host/pair/redeem`)
  const init: RequestInit = {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
    signal,
  }
  const response = await auditHttpRequest(`${origin}/api/v1/host/pair/redeem`, init, () => f(url, init))
  if (!response.ok) {
    const message = await response.text().catch(() => '')
    throw Object.assign(new Error(`pair redeem failed: ${response.status}${message ? ` ${message}` : ''}`), {
      status: response.status,
    })
  }
  return (await response.json()) as PairRedeemResult
}

// 内置 Tailscale：状态 / 安装 / 发起登录
export async function fetchTailscale(signal?: AbortSignal): Promise<import('@ompiui/protocol').TailscaleInfo> {
  return readJson<import('@ompiui/protocol').TailscaleInfo>(`${getApiBase()}/api/v1/host/tailscale`, { signal })
}

export async function startTailscaleInstall(): Promise<void> {
  await readJson<{ ok: boolean }>(`${getApiBase()}/api/v1/host/tailscale/install`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })
}

export async function startTailscaleLogin(): Promise<{ ok: boolean; authUrl?: string | null }> {
  return await readJson<{ ok: boolean; authUrl?: string | null }>(`${getApiBase()}/api/v1/host/tailscale/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })
}

export async function disconnectTailscale(): Promise<void> {
  await readJson<{ ok: boolean }>(`${getApiBase()}/api/v1/host/tailscale/disconnect`, { method: 'POST', body: '{}' })
}

// Registry ETag cache: keyed by (serverGeneration, baseUrl, tokenDigest) so a
// server switch / generation bump / credential change never reuses another
// server's snapshot. The server answers If-None-Match with a bodiless 304.
let piRegistryCache: {
  key: string
  etag: string
  registry: PiRegistrySnapshot
} | null = null

export async function fetchPiRegistry(signal?: AbortSignal): Promise<PiRegistrySnapshot> {
  const baseUrl = getApiBase()
  const key = JSON.stringify([
    serverStore.getActiveServerGeneration(),
    baseUrl,
    subagentDigest(getPiAuthToken() ?? ''),
  ])
  if (piRegistryCache && piRegistryCache.key !== key) piRegistryCache = null
  const cached = piRegistryCache
  const response = await piFetch(`${baseUrl}/api/v1/pi/registry`, {
    signal,
    headers: cached ? { 'if-none-match': cached.etag } : undefined,
  })
  if (response.status === 304) {
    // 304 has no body and `ok` is false, so this must short-circuit before
    // any readJson-style `!response.ok` throw. Only a cache we sent a
    // matching tag for can be returned; a stray 304 without one is an error.
    if (cached && piRegistryCache === cached) return cached.registry
    throw Object.assign(new Error('registry unchanged without a cached snapshot'), { status: 304 })
  }
  if (!response.ok) {
    // Auth failures invalidate the cached snapshot: a later retry may carry
    // different credentials against the same server generation.
    if (response.status === 401 || response.status === 403) piRegistryCache = null
    const message = await response.text().catch(() => '')
    throw Object.assign(new Error(`${baseUrl}/api/v1/pi/registry ${response.status}${message ? ` ${message}` : ''}`), {
      status: response.status,
    })
  }
  const registry = (await response.json()) as PiRegistrySnapshot
  // Re-derive the key at store time: if the active server switched while the
  // request was in flight, this snapshot belongs to the old server and must
  // not be cached under the new server's identity.
  const etag = response.headers.get('etag')
  const currentKey = JSON.stringify([
    serverStore.getActiveServerGeneration(),
    getApiBase(),
    subagentDigest(getPiAuthToken() ?? ''),
  ])
  if (currentKey === key) {
    piRegistryCache = etag ? { key, etag, registry } : null
  } else if (piRegistryCache?.key === key) {
    piRegistryCache = null
  }
  return registry
}

function commandBody(params: unknown, schema?: JsonObject): string {
  validateParams(schema, params ?? {})
  const body = JSON.stringify(params ?? {})
  const limit = typeof schema?.maxBodyBytes === 'number' ? schema.maxBodyBytes : 24 * 1024 * 1024
  if (new TextEncoder().encode(body).byteLength > limit) {
    throw Object.assign(new Error('Command body exceeds its byte limit'), { code: 'FILE_TOO_LARGE' })
  }
  return body
}

export async function postPiGlobalCommand<
  T = JsonValue | undefined,
  K extends PiGlobalCommandName = PiGlobalCommandName,
>(name: K, params?: PiParamsFor<K>, signal?: AbortSignal): Promise<T extends undefined ? null : T> {
  const body = commandBody(
    params,
    (PI_COMMAND_SPECS.find(spec => spec.name === name) as PiCommandSpec | undefined)?.paramsSchema,
  )
  const response = await readJson<PiCommandResponse<T>>(
    `${getApiBase()}/api/v1/pi/commands/${encodeURIComponent(name)}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      signal,
    },
  )
  if (response.command) piCommandStore.upsert(response.command)
  return (response.data !== undefined ? response.data : response.command) as T extends undefined ? null : T
}

type ServerSessionCommandName = 'controls.get' | 'session.initialize' | 'toolOutput.get' | 'composerDraft.get' | 'composerDraft.set'

type ServerSessionCommandParams = {
  'composerDraft.set': SetSharedComposerDraftParams
  'toolOutput.get': { artifactId: string; offset: number; revision?: string }
}

export async function postPiSessionCommand<T = JsonValue | undefined, K extends PiCommandName | ServerSessionCommandName = PiCommandName | ServerSessionCommandName>(
  sessionId: string,
  name: K,
  params?: K extends PiCommandName ? PiParamsFor<K> : K extends keyof ServerSessionCommandParams ? ServerSessionCommandParams[K] : Record<string, never>,
  signal?: AbortSignal,
  timeoutMs?: number,
): Promise<T extends undefined ? null : T> {
  const body = commandBody(
    params,
    (PI_COMMAND_SPECS.find(spec => spec.name === name) as PiCommandSpec | undefined)?.paramsSchema,
  )
  const response = await readJson<PiCommandResponse<T>>(
    `${getApiBase()}/api/v1/pi/sessions/${encodeURIComponent(sessionId)}/commands/${encodeURIComponent(name)}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      signal,
      timeoutMs,
    },
  )
  if (response.command) piCommandStore.upsert(response.command)
  return (response.data !== undefined ? response.data : response.command) as T extends undefined ? null : T
}

// Host commands (workspaces / files / git), POST /api/v1/host/commands/:name
type HostReadFlight = {
  fileWorkspace?: string
  promise: Promise<unknown>
  controller: AbortController
  consumers: number
  settled: boolean
}
const hostReadFlights = new Map<string, HostReadFlight>()

export function invalidateHostFileReadFlights(workspacePath: string): void {
  for (const [key, flight] of hostReadFlights) {
    if (flight.fileWorkspace === workspacePath) hostReadFlights.delete(key)
  }
}
const SHARED_HOST_READS: Partial<Record<keyof HostCommandParams, true>> = {
  'git.info': true,
  'git.status': true,
  'git.diff': true,
  'git.fileDiff': true,
  'files.list': true,
  'files.read': true,
  'files.readImage': true,
  'files.revisions': true,
  'files.searchName': true,
  'files.searchText': true,
}
export async function postHostCommand<
  T = JsonValue | undefined,
  K extends keyof HostCommandParams = keyof HostCommandParams,
>(name: K, params?: HostCommandParams[K], signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted()
  const body = commandBody(
    params,
    (HOST_COMMAND_SPECS.find(spec => spec.name === name) as HostCommandSpec | undefined)?.paramsSchema,
  )
  const key = JSON.stringify([serverStore.getActiveServerGeneration(), name, body])
  const share = SHARED_HOST_READS[name] === true
  let flight = share ? hostReadFlights.get(key) : undefined
  if (!flight) {
    const controller = share ? new AbortController() : undefined
    const request = readJson<{ data: T }>(`${getApiBase()}/api/v1/host/commands/${encodeURIComponent(name)}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(name.startsWith('terminals.') || name === 'workspaces.close'
          ? { [TERMINAL_SECRET_HEADER]: getTerminalSecret() } : {}),
      },
      body,
      signal: controller?.signal ?? signal,
    }).then(response => response.data)
    if (!controller) return request
    const created: HostReadFlight = {
      fileWorkspace: name.startsWith('files.') ? (params as { workspacePath?: string } | undefined)?.workspacePath : undefined,
      controller,
      consumers: 0,
      settled: false,
      promise: request.finally(() => {
        created.settled = true
        if (hostReadFlights.get(key) === created) hostReadFlights.delete(key)
      }),
    }
    hostReadFlights.set(key, created)
    flight = created
  }
  const shared = flight
  shared.consumers += 1
  return new Promise<T>((resolve, reject) => {
    let done = false
    const release = () => {
      if (done) return false
      done = true
      signal?.removeEventListener('abort', abort)
      shared.consumers -= 1
      return true
    }
    const abort = () => {
      if (!release()) return
      reject(signal?.reason ?? new DOMException('The operation was aborted', 'AbortError'))
      if (shared.consumers === 0 && !shared.settled) {
        // 先移除共享请求再中止，使后续调用立即启动新请求；
        // 废弃的请求仍可能正在结算拒绝。
        if (hostReadFlights.get(key) === shared) hostReadFlights.delete(key)
        shared.controller.abort()
      }
    }
    if (signal?.aborted) abort()
    else signal?.addEventListener('abort', abort, { once: true })
    shared.promise.then(
      value => { if (release()) resolve(value as T) },
      error => { if (release()) reject(error) },
    )
  })
}

// Host git commands (git.*), workspace-scoped
export function getHostGitInfo(workspacePath: string, signal?: AbortSignal): Promise<GitInfoResponse> {
  return postHostCommand('git.info', { workspacePath }, signal)
}

export function getHostGitWorktrees(workspacePath: string, signal?: AbortSignal): Promise<GitWorktreeCatalog> {
  return postHostCommand('git.worktrees', { workspacePath }, signal)
}
export function createHostGitWorktree(workspacePath: string, path: string, branch: string): Promise<GitWorktreeCatalog> {
  return postHostCommand('git.worktreeCreate', { workspacePath, path, branch })
}
export function removeHostGitWorktree(workspacePath: string, path: string): Promise<GitWorktreeCatalog> {
  return postHostCommand('git.worktreeRemove', { workspacePath, path })
}

export function getHostGitStatus(workspacePath: string, signal?: AbortSignal): Promise<GitStatusResponse> {
  return postHostCommand('git.status', { workspacePath }, signal)
}

export function getHostGitDiff(
  workspacePath: string,
  mode: GitDiffMode,
  signal?: AbortSignal,
): Promise<GitDiffResponse> {
  return postHostCommand('git.diff', { workspacePath, mode }, signal)
}

export function getHostGitFileDiff(
  workspacePath: string,
  path: string,
  mode: GitDiffMode,
  signal?: AbortSignal,
): Promise<GitFileDiffResponse> {
  return postHostCommand('git.fileDiff', { workspacePath, path, mode }, signal)
}

// Host file commands (files.*), workspace-scoped
export function listHostFiles(
  workspacePath: string,
  params?: { path?: string; limit?: number; cursor?: string },
  signal?: AbortSignal,
): Promise<FileListResponse> {
  return postHostCommand('files.list', { workspacePath, ...params }, signal)
}

export function readHostFile(workspacePath: string, path: string, signal?: AbortSignal, ifNoneMatch?: string, maxBytes?: number): Promise<FileReadResponse> {
  return postHostCommand('files.read', { workspacePath, path, ifNoneMatch, maxBytes }, signal)
}

export function writeHostFile(
  workspacePath: string,
  path: string,
  content: string,
  options?: { ifMatch?: string; encoding?: 'utf-8' | 'base64'; returnContent?: boolean },
  signal?: AbortSignal,
): Promise<FileReadResponse> {
  return postHostCommand('files.write', { workspacePath, path, content, ...options }, signal)
}

export function createHostFileEntry(
  workspacePath: string,
  request: FileCreateRequest,
  signal?: AbortSignal,
): Promise<FileOperationResponse> {
  return postHostCommand('files.create', { workspacePath, ...request }, signal)
}

export function moveHostFileEntry(
  workspacePath: string,
  request: FileMoveRequest,
  signal?: AbortSignal,
): Promise<FileOperationResponse> {
  return postHostCommand('files.move', { workspacePath, ...request }, signal)
}

export function deleteHostFileEntry(
  workspacePath: string,
  path: string,
  recursive = false,
  signal?: AbortSignal,
): Promise<{ ok: boolean }> {
  return postHostCommand('files.delete', { workspacePath, path, recursive }, signal)
}

export function searchHostFilesByName(
  workspacePath: string,
  query: string,
  options?: { type?: 'file' | 'directory'; limit?: number },
  signal?: AbortSignal,
): Promise<FileNameSearchResponse> {
  return postHostCommand('files.searchName', { workspacePath, query, ...options }, signal)
}

export function searchHostFilesText(
  workspacePath: string,
  query: string,
  limit?: number,
  signal?: AbortSignal,
): Promise<FileTextSearchResponse> {
  return postHostCommand('files.searchText', { workspacePath, query, limit }, signal)
}

// Custom model providers (`~/.omp/agent/models.yml`), host-scoped OMP config.
export function listModelProviders(signal?: AbortSignal): Promise<PiModelProvidersSnapshot> {
  return postHostCommand<PiModelProvidersSnapshot>('models.providers.get', {}, signal)
}

export function saveModelProvider(
  provider: PiModelProviderConfig,
  signal?: AbortSignal,
): Promise<PiModelProvidersSnapshot> {
  return postHostCommand<PiModelProvidersSnapshot>('models.providers.save', { provider }, signal)
}

export function deleteModelProvider(
  providerId: string,
  signal?: AbortSignal,
): Promise<PiModelProvidersSnapshot> {
  return postHostCommand<PiModelProvidersSnapshot>('models.providers.delete', { providerId }, signal)
}

export function fetchModelProviderModels(
  params: { baseUrl: string; api: string; apiKey?: string; knownModelIds?: string[] },
  signal?: AbortSignal,
): Promise<PiModelProviderFetchResult> {
  return postHostCommand<PiModelProviderFetchResult>('models.providers.fetch', params, signal)
}

export function lookupModelsDevModel(
  params: { modelId: string; providerHint?: string; api?: string },
  signal?: AbortSignal,
): Promise<PiModelsDevLookupResult> {
  return postHostCommand<PiModelsDevLookupResult>('models.dev.lookup', params, signal)
}

// Host terminal commands. Terminal output itself uses a dedicated WebSocket stream.
export function listHostShells(signal?: AbortSignal): Promise<{ shells: TerminalShell[] }> {
  return postHostCommand('terminals.shells', {}, signal)
}

export function listHostTerminals(workspacePath: string, signal?: AbortSignal): Promise<{ terminals: TerminalInfo[] }> {
  return postHostCommand('terminals.list', { workspacePath }, signal)
}

export function createHostTerminal(
  workspacePath: string,
  params: TerminalCreateParams = {},
  signal?: AbortSignal,
): Promise<TerminalInfo> {
  return postHostCommand('terminals.create', { workspacePath, ...params }, signal)
}

export function updateHostTerminal(
  workspacePath: string,
  terminalId: string,
  params: TerminalUpdateParams,
  signal?: AbortSignal,
): Promise<TerminalInfo> {
  return postHostCommand('terminals.update', { workspacePath, terminalId, ...params }, signal)
}

export function removeHostTerminal(
  workspacePath: string,
  terminalId: string,
  signal?: AbortSignal,
): Promise<{ ok: boolean }> {
  return postHostCommand('terminals.remove', { workspacePath, terminalId }, signal)
}

export function issueHostTerminalToken(
  workspacePath: string,
  terminalId: string,
  signal?: AbortSignal,
): Promise<{ token: string; expiresIn: number }> {
  return postHostCommand('terminals.connectToken', { workspacePath, terminalId }, signal)
}

export function getHostTerminalWebSocketUrl(terminalId: string, ticket: string, cursor?: number): string {
  const base = getApiBase() || (typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:8787')
  const url = new URL(`${base.replace(/^http/, 'ws')}/api/v1/host/terminals/${encodeURIComponent(terminalId)}/stream`)
  url.searchParams.set('ticket', ticket)
  url.searchParams.set('protocolVersion', String(TERMINAL_STREAM_PROTOCOL_VERSION))
  // undefined 从最早保留的输出开始；-1 显式请求当前尾部，非负值恢复已知位置。
  if (cursor !== undefined && Number.isSafeInteger(cursor) && cursor >= -1)
    url.searchParams.set('cursor', String(cursor))
  // The short-lived single-use ticket is the private stream capability. Neither
  // the shared host bearer nor the durable private credential belongs in a URL.
  return url.toString()
}

// Global Pi commands (settings / providers / model runtime / packages)
export function getPiSettings(cwd: string, signal?: AbortSignal): Promise<PiSettingsSnapshot> {
  return postPiGlobalCommand('settings.get', { cwd }, signal)
}

export function patchPiSettings(cwd: string, patch: JsonObject, signal?: AbortSignal): Promise<PiSettingsSnapshot> {
  return postPiGlobalCommand('settings.patch', { cwd, patch }, signal)
}

export function listPiProviders(signal?: AbortSignal): Promise<PiProviderAuthInfo[]> {
  return postPiGlobalCommand('providers.list', undefined, signal)
}

/** In-flight provider auth flows (refresh/reconnect recovery). */
export function listActiveProviderFlows(signal?: AbortSignal): Promise<JsonValue> {
  return postPiGlobalCommand('providers.activeFlows', undefined, signal)
}

export function startProviderAuth(
  providerId: string,
  authType?: 'api_key' | 'oauth',
  signal?: AbortSignal,
): Promise<{ flowId: string }> {
  return postPiGlobalCommand('providers.startAuth', { providerId, authType }, signal)
}

export function respondProviderAuth(
  flowId: string,
  promptId: string,
  value: string,
  signal?: AbortSignal,
): Promise<JsonValue> {
  return postPiGlobalCommand('providers.respondAuth', { flowId, promptId, value }, signal)
}

export function cancelProviderAuth(flowId: string, signal?: AbortSignal): Promise<JsonValue> {
  return postPiGlobalCommand('providers.cancelAuth', { flowId }, signal)
}

export function logoutProvider(providerId: string, signal?: AbortSignal): Promise<JsonValue> {
  return postPiGlobalCommand('providers.logout', { providerId }, signal)
}

export function inspectModelRuntime(signal?: AbortSignal): Promise<PiModelRuntimeSnapshot> {
  return postPiGlobalCommand('modelRuntime.inspect', undefined, signal)
}

export function getPiModelRoles(signal?: AbortSignal): Promise<Record<string, string>> {
  return postPiGlobalCommand<Record<string, string>>('modelRoles.get', undefined, signal)
}

export function setPiModelRoles(roles: Record<string, string>, signal?: AbortSignal): Promise<Record<string, string>> {
  return postPiGlobalCommand<Record<string, string>>('modelRoles.set', { roles }, signal)
}

export function setProviderApiKey(providerId: string, apiKey: string, signal?: AbortSignal): Promise<JsonValue> {
  return postPiGlobalCommand('modelRuntime.setApiKey', { providerId, apiKey }, signal)
}

export function removeProviderApiKey(providerId: string, signal?: AbortSignal): Promise<JsonValue> {
  return postPiGlobalCommand('modelRuntime.removeApiKey', { providerId }, signal)
}

export function reloadModelRuntime(signal?: AbortSignal): Promise<JsonValue> {
  return postPiGlobalCommand('modelRuntime.reload', undefined, signal)
}

export function refreshModelRuntime(options?: JsonObject, signal?: AbortSignal): Promise<JsonValue> {
  return postPiGlobalCommand('modelRuntime.refresh', options ? { options } : undefined, signal)
}

export function listPiPackages(cwd: string, signal?: AbortSignal): Promise<PiPackagesSnapshot> {
  return postPiGlobalCommand('packages.list', { cwd }, signal)
}

export function managePiPackage(
  cwd: string,
  params: {
    commandId: string
    action: 'install' | 'link' | 'remove' | 'update' | 'enable' | 'disable'
    source?: string
    local?: boolean
  },
  signal?: AbortSignal,
): Promise<PiPackagesSnapshot> {
  return postPiGlobalCommand('packages.manage', { cwd, ...params }, signal)
}

export function resolvePiPackages(
  cwd: string,
  signal?: AbortSignal,
): Promise<OmpResolvedPackageResources> {
  return postPiGlobalCommand('packages.resolve', { cwd }, signal)
}

export function resolvePiExtensionSources(
  cwd: string,
  sources: string[],
  options?: { local?: boolean },
  signal?: AbortSignal,
): Promise<OmpResolvedPackageResources> {
  return postPiGlobalCommand('packages.resolveSources', { cwd, sources, ...options }, signal)
}

export function changePiPackageSource(
  cwd: string,
  source: string,
  operation: 'add' | 'remove',
  signal?: AbortSignal,
): Promise<PiPackagesSnapshot & { changed: boolean }> {
  return postPiGlobalCommand('packages.changeSource', { cwd, source, operation, commandId: crypto.randomUUID() }, signal)
}

export function getPiPackageInstalledPath(
  cwd: string,
  source: string,
  scope: 'user' | 'project',
  signal?: AbortSignal,
): Promise<string> {
  return postPiGlobalCommand('packages.installedPath', { cwd, source, scope }, signal)
}

export function checkPiPackageUpdates(cwd: string, signal?: AbortSignal): Promise<PiPackageUpdate[]> {
  return postPiGlobalCommand('packages.checkUpdates', { cwd }, signal)
}
export function listPiSessions(params: PiSessionListParams, signal?: AbortSignal): Promise<PiSessionListResult> {
  return postPiGlobalCommand<PiSessionListResult>('session.list', params, signal)
}

export function listAllPiSessions(signal?: AbortSignal): Promise<PiSessionListResult> {
  return postPiGlobalCommand<PiSessionListResult>('session.listAll', undefined, signal)
}

export function createPiSession(cwd: string, signal?: AbortSignal): Promise<PiSessionCreateResult> {
  return postPiGlobalCommand<PiSessionCreateResult>('session.create', { cwd }, signal)
}

export async function previewPiSession(
  sessionId: string,
  params: PiBranchGetParams = {},
  signal?: AbortSignal,
): Promise<PiSessionPreviewResult> {
  const generation = serverStore.getActiveServerGeneration()
  const result = await postPiGlobalCommand<PiSessionPreviewResult>('session.preview', { sessionId, ...params }, signal)
  return { ...result, branch: await hydratePiEntryPage(sessionId, result.branch, result.state.diskPreview === true ? 'disk' : 'session', signal, generation) }
}

export function openPiSession(params: PiSessionOpenParams, signal?: AbortSignal): Promise<PiSessionOpenResult> {
  return postPiGlobalCommand<PiSessionOpenResult>('session.open', params, signal)
}

export function deletePiSession(cwd: string, sessionFile: string, signal?: AbortSignal): Promise<null> {
  return postPiGlobalCommand('session.delete', { cwd, sessionFile }, signal)
}

// Catalog commands
export function listPiModels(signal?: AbortSignal): Promise<JsonValue> {
  return postPiGlobalCommand<JsonValue>('models.list', undefined, signal)
}

// State commands
export function getPiSessionState(sessionId: string, signal?: AbortSignal): Promise<JsonValue> {
  return postPiSessionCommand(sessionId, 'state.get', undefined, signal)
}

/** Deliver only to the parent's running native child; never retry as a parent prompt. */
export function steerOmpSubagent(
  sessionId: string,
  params: SubagentSteerParams,
  signal?: AbortSignal,
): Promise<JsonValue> {
  return postPiSessionCommand(sessionId, 'subagent.steer', params, signal, 330_000)
}

/**
 * 读取 OMP 子代理历史；只读路由不启动父会话 runtime。
 * 持久缓存按服务器、凭据身份和会话文件隔离。
 */
export async function getOmpSubagentMessages(
  sessionId: string,
  params: { subagentId?: string; sessionFile?: string; fromByte?: number } | undefined,
  signal?: AbortSignal,
): Promise<JsonValue> {
  const generation = serverStore.getActiveServerGeneration()
  const key = JSON.stringify([generation, sessionId, params?.sessionFile, params?.subagentId])
  const base = getApiBase()
  const server = serverStore.getActiveServer()
  const persistentKey = JSON.stringify([
    server?.id ?? '', base || window.location.origin,
    subagentDigest(getPiAuthToken() ?? ''),
    params?.sessionFile ?? [sessionId, params?.subagentId],
  ])
  return readSubagentTranscript(
    key,
    params?.fromByte,
    async (cursor, sharedSignal, sync) => {
      if (getApiBase() !== base || serverStore.getActiveServerGeneration() !== generation)
        throw new DOMException('Server changed', 'AbortError')
      const page = await postPiSessionCommand(
        sessionId,
        'subagent.messages',
        { ...params, fromByte: cursor, ...(sync && params?.sessionFile ? { sync } : {}) },
        sharedSignal,
      )
      if (serverStore.getActiveServerGeneration() !== generation) throw new DOMException('Server changed', 'AbortError')
      return page
    },
    signal,
    params?.sessionFile ? persistentKey : undefined,
  )
}

/** 列出父会话文件旁嵌套的 OMP 子代理会话（OpenCodeUI children 语义） */
export function listPiChildSessions(parentSessionFile: string, signal?: AbortSignal): Promise<JsonValue> {
  return postPiGlobalCommand<JsonValue>('session.children', { sessionFile: parentSessionFile }, signal)
}

/** 按会话文件直查磁盘身份（不扫兄弟子会话、不读父会话） */
export function findPiSessionByFile(sessionFile: string, signal?: AbortSignal): Promise<JsonValue> {
  return postPiGlobalCommand<JsonValue>('session.findByFile', { sessionFile }, signal)
}

export async function getPiBranchPage(
  sessionId: string,
  params: PiBranchGetParams,
  signal?: AbortSignal,
  hydrate = true,
): Promise<PiBranchPage> {
  const generation = serverStore.getActiveServerGeneration()
  const page = await postPiSessionCommand<PiBranchPage>(sessionId, 'branch.get', params, signal)
  return hydrate ? hydratePiBranchPage(sessionId, page, signal, generation) : page
}

export function hydratePiBranchPage(sessionId: string, page: PiBranchPage, signal?: AbortSignal, generation = serverStore.getActiveServerGeneration()): Promise<PiBranchPage> {
  return hydratePiEntryPage(sessionId, page, 'session', signal, generation)
}

function hydratePiEntryPage(sessionId: string, page: PiBranchPage, source: 'session' | 'disk', signal: AbortSignal | undefined, generation: number): Promise<PiBranchPage> {
  const base = getApiBase()
  if (serverStore.getActiveServerGeneration() !== generation) return Promise.reject(new DOMException('Server changed', 'AbortError'))
  return hydrateEntryContent(page, async (entryId, offset, etag, sharedSignal) => {
    if (getApiBase() !== base || serverStore.getActiveServerGeneration() !== generation) throw new DOMException('Server changed', 'AbortError')
    try {
      return source === 'disk'
        ? await postPiGlobalCommand<JsonObject>('session.read', { sessionId, query: 'entry.get', params: { entryId, offset, etag } }, sharedSignal)
        : await postPiSessionCommand<JsonObject>(sessionId, 'entry.get', { entryId, offset, etag }, sharedSignal)
    } catch (error) {
      // 水合分片错误与页预算 FILE_TOO_LARGE 区分来源，供 readHistoryPage 分流。
      if (error && typeof error === 'object' && 'code' in error && !('source' in error)) Object.assign(error, { source: 'entry' })
      throw error
    }
  }, signal, { generation, sessionId, source, serverIdentity: base })
}

/** Tree pages contain previews only; selected details use bounded session entry reads. */
export async function getPiEntry(sessionId: string, entryId: string, signal?: AbortSignal): Promise<PiBranchPage['items'][number]> {
  const generation = serverStore.getActiveServerGeneration()
  const first = await postPiSessionCommand<JsonObject>(sessionId, 'entry.get', { entryId, offset: 0 }, signal)
  const base = getApiBase()
  const page = await hydrateEntryContent({ items: [{ type: 'ompiui.entry_ref', id: entryId, contentRef: { etag: first.etag, totalChars: first.totalChars } }] } as unknown as PiBranchPage, async (id, offset, etag, sharedSignal) => {
    if (getApiBase() !== base || serverStore.getActiveServerGeneration() !== generation) throw new DOMException('Server changed', 'AbortError')
    return offset === 0 ? first : postPiSessionCommand<JsonObject>(sessionId, 'entry.get', { entryId: id, offset, etag }, sharedSignal)
  }, signal, { generation, sessionId, source: 'session', serverIdentity: base })
  return page.items[0]!
}

export async function getPiTree(sessionId: string, signal?: AbortSignal): Promise<SessionTreeNode[]> {
  const generation = serverStore.getActiveServerGeneration()
  const pages: SessionTreeNode[][] = []
  let cursor: string | undefined
  let pageCount = 0
  do {
    signal?.throwIfAborted()
    if (serverStore.getActiveServerGeneration() !== generation) throw new DOMException('Server changed', 'AbortError')
    const page = await postPiSessionCommand<SessionTreeNode[] | { items: SessionTreeNode[]; beforeCursor?: string; hasMore: boolean }>(
      sessionId, 'tree.get', { cursor, limit: 200, maxBytes: 1024 * 1024 }, signal,
    )
    if (Array.isArray(page)) { pages.push(page); break }
    pages.push(page.items)
    cursor = page.hasMore ? page.beforeCursor : undefined
    pageCount++
  } while (cursor && pageCount < 64)
  const nodes = pages.reverse().flat()
  if (nodes.some(node => node.children?.length)) return nodes
  const byId = new Map(nodes.map(node => [node.entry.id, { ...node, children: [] as SessionTreeNode[] }]))
  const roots: SessionTreeNode[] = []
  for (const node of byId.values()) {
    const parentId = node.entry.parentId
    const parent = parentId ? byId.get(parentId) : undefined
    if (parent && parent !== node) parent.children.push(node)
    else roots.push(node)
  }
  return roots
}

export function getPiSessionRegistry(sessionId: string, signal?: AbortSignal): Promise<JsonValue> {
  return postPiSessionCommand(sessionId, 'registry.get', undefined, signal)
}

export async function getPiResourceVersion(sessionId: string, signal?: AbortSignal): Promise<string> {
  const data = await postPiSessionCommand(sessionId, 'resources.version', undefined, signal)
  if (!isJsonObject(data) || typeof data.resources !== 'string') throw new Error('Invalid session resource version')
  return data.resources
}

export function getPiSkills(sessionId: string, signal?: AbortSignal): Promise<Skill[]> {
  return postPiSessionCommand(sessionId, 'skills.list', undefined, signal)
}

export function getPiSkillDetails(sessionId: string, skill: Pick<Skill, 'name' | 'filePath'>, signal?: AbortSignal): Promise<{ frontmatter: JsonObject }> {
  return postPiSessionCommand(sessionId, 'skills.get', { name: skill.name, filePath: skill.filePath }, signal)
}

export function getPiSessionControls(sessionId: string, signal?: AbortSignal): Promise<JsonObject> {
  return postPiSessionCommand(sessionId, 'controls.get', undefined, signal)
}

export function initializePiSession(sessionId: string, signal?: AbortSignal): Promise<JsonObject> {
  return postPiSessionCommand(sessionId, 'session.initialize', undefined, signal)
}

export function getPiAsyncJobs(sessionId: string, signal?: AbortSignal): Promise<JsonValue> {
  return postPiSessionCommand(sessionId, 'asyncJobs.get', undefined, signal)
}

export function inspectPiAsyncJob(sessionId: string, id: string, signal?: AbortSignal): Promise<JsonValue> {
  return postPiSessionCommand(sessionId, 'asyncJobs.inspect', { jobId: id }, signal)
}

export function cancelPiAsyncJob(sessionId: string, id: string, signal?: AbortSignal): Promise<JsonValue> {
  return postPiSessionCommand(sessionId, 'asyncJobs.cancel', { jobId: id }, signal)
}

export function getPiPrompts(sessionId: string, signal?: AbortSignal): Promise<PromptTemplate[]> {
  return postPiSessionCommand(sessionId, 'prompts.list', undefined, signal)
}

export function getPiAgentsFiles(
  sessionId: string,
  signal?: AbortSignal,
): Promise<Array<{ path: string; content: string }>> {
  return postPiSessionCommand(sessionId, 'agentsFiles.list', undefined, signal)
}

// Action commands
export function promptPi(sessionId: string, params: PromptParams, signal?: AbortSignal): Promise<CommandRecord> {
  return postPiSessionCommand(sessionId, 'prompt', params, signal, params.text.startsWith('/') ? 330_000 : undefined)
}

export function steerPi(sessionId: string, params: SteerParams, signal?: AbortSignal): Promise<JsonValue> {
  return postPiSessionCommand(sessionId, 'steer', params, signal)
}

export function followUpPi(sessionId: string, params: FollowUpParams, signal?: AbortSignal): Promise<JsonValue> {
  return postPiSessionCommand(sessionId, 'followUp', params, signal)
}

export function abortPi(sessionId: string, signal?: AbortSignal): Promise<JsonValue> {
  return postPiSessionCommand(sessionId, 'abort', undefined, signal)
}

export function compactPi(
  sessionId: string,
  customInstructions?: string,
  signal?: AbortSignal,
  mode?: PiCommandParams['compact']['mode'],
): Promise<CommandRecord> {
  return postPiSessionCommand(sessionId, 'compact', { ...(customInstructions ? { customInstructions } : {}), ...(mode ? { mode } : {}) }, signal)
}

export function reloadPiSession(sessionId: string, signal?: AbortSignal): Promise<CommandRecord> {
  return postPiSessionCommand(sessionId, 'reload', undefined, signal)
}

export function newPiSession(sessionId: string, parentSession?: string, signal?: AbortSignal): Promise<CommandRecord> {
  return postPiSessionCommand(sessionId, 'newSession', parentSession ? { parentSession } : undefined, signal)
}

export function setPiScopedModels(sessionId: string, patterns: string[], signal?: AbortSignal): Promise<CommandRecord> {
  return postPiSessionCommand(sessionId, 'setScopedModels', { patterns }, signal)
}

export function executePiBash(
  sessionId: string,
  command: string,
  excludeFromContext?: boolean,
  clientId?: string,
  signal?: AbortSignal,
): Promise<CommandRecord> {
  return postPiSessionCommand(sessionId, 'bash', { command, excludeFromContext, clientId }, signal)
}

export function abortPiBash(sessionId: string, signal?: AbortSignal): Promise<JsonValue> {
  return postPiSessionCommand(sessionId, 'abortBash', undefined, signal)
}

export function exportPiSessionHtml(
  sessionId: string,
  outputPath: string,
  signal?: AbortSignal,
): Promise<CommandRecord> {
  return postPiSessionCommand(sessionId, 'exportHtml', { outputPath }, signal)
}

export function exportPiSessionJsonl(
  sessionId: string,
  outputPath: string,
  signal?: AbortSignal,
): Promise<CommandRecord> {
  return postPiSessionCommand(sessionId, 'exportJsonl', { outputPath }, signal)
}

export function waitPiForIdle(sessionId: string, signal?: AbortSignal): Promise<CommandRecord> {
  return postPiSessionCommand(sessionId, 'waitForIdle', undefined, signal)
}

export type PiCustomMessageContent = Array<
  { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }
>

export function sendPiCustomMessage(
  sessionId: string,
  params: {
    customType: string
    content: PiCustomMessageContent
    display: boolean
    details?: JsonValue
    triggerTurn?: boolean
    deliverAs?: 'steer' | 'followUp' | 'nextTurn'
  },
  signal?: AbortSignal,
): Promise<CommandRecord> {
  return postPiSessionCommand(sessionId, 'sendCustomMessage', params, signal)
}

export function appendPiCustomEntry(
  sessionId: string,
  customType: string,
  data: JsonValue,
  signal?: AbortSignal,
): Promise<CommandRecord> {
  return postPiSessionCommand(
    sessionId,
    'appendCustomEntry',
    { customType, data: data === undefined ? null : data },
    signal,
  )
}

export type PiImageInput = ImageInput

export function sendPiUserMessage(
  sessionId: string,
  params: SendUserMessageParams,
  signal?: AbortSignal,
): Promise<JsonValue> {
  // Slash commands can await native dialogs before their correlated
  // prompt_result. Keep HTTP alive through the native 300s deadline.
  return postPiSessionCommand(sessionId, 'sendUserMessage', params, signal, params.text.startsWith('/') ? 330_000 : undefined)
}

export function setPiSessionName(sessionId: string, name: string, signal?: AbortSignal): Promise<CommandRecord> {
  return postPiSessionCommand(sessionId, 'setSessionName', { name }, signal)
}

export function respondPiExtensionUi(
  sessionId: string,
  requestId: string,
  response: ExtensionUiDialogResponse,
  signal?: AbortSignal,
): Promise<JsonValue> {
  return postPiSessionCommand(sessionId, 'respondExtensionUi', { requestId, response }, signal)
}

export function getSharedComposerDraft(sessionId: string, signal?: AbortSignal) {
  return postPiSessionCommand<SharedComposerDraft, 'composerDraft.get'>(sessionId, 'composerDraft.get', undefined, signal)
}

export function setSharedComposerDraft(sessionId: string, params: SetSharedComposerDraftParams, signal?: AbortSignal) {
  return postPiSessionCommand<{ applied: boolean; version: string | null }, 'composerDraft.set'>(sessionId, 'composerDraft.set', params, signal)
}

const editorSyncs = new Map<string, { text: string; active: boolean; flight: Promise<JsonValue> }>()
serverStore.onServerChange(() => { editorSyncs.clear(); clearHydratedEntryCache() })

export function setPiExtensionEditorState(sessionId: string, text: string, signal?: AbortSignal): Promise<JsonValue> {
  // 超限草稿仍留在本地，不为恢复镜像反复上传大段日志。
  if (text.length > 256 * 1024 || new TextEncoder().encode(text).byteLength > 256 * 1024) return Promise.resolve(null)
  const previous = editorSyncs.get(sessionId)
  if (previous?.text === text) return previous.flight
  if (previous?.active) {
    previous.text = text
    return previous.flight
  }
  const entry = { text, active: true, flight: Promise.resolve(null) as Promise<JsonValue> }
  const flight = Promise.resolve().then(async () => {
    let result: JsonValue = null
    while (editorSyncs.get(sessionId) === entry) {
      const latest = entry.text
      result = await postPiSessionCommand<JsonValue>(sessionId, 'setExtensionEditorState', { text: latest }, signal)
      if (entry.text === latest) break
    }
    entry.active = false
    return result
  })
    .catch(error => {
      if (editorSyncs.get(sessionId)?.flight === flight) editorSyncs.delete(sessionId)
      throw error
    })
  editorSyncs.delete(sessionId)
  entry.flight = flight
  editorSyncs.set(sessionId, entry)
  if (editorSyncs.size > 64) editorSyncs.delete(editorSyncs.keys().next().value!)
  return flight
}

// Extension TUI mirror commands (offscreen pi-tui hosted by the worker)
export function sendExtensionTuiInput(sessionId: string, data: string, signal?: AbortSignal): Promise<JsonValue> {
  return postPiSessionCommand(sessionId, 'extensionUi.tuiInput', { data }, signal)
}

export function sendExtensionTuiResize(
  sessionId: string,
  cols: number,
  rows: number,
  signal?: AbortSignal,
): Promise<JsonValue> {
  return postPiSessionCommand(sessionId, 'extensionUi.tuiResize', { cols, rows }, signal)
}

export function sendExtensionTuiRedraw(sessionId: string, signal?: AbortSignal): Promise<JsonValue> {
  return postPiSessionCommand(sessionId, 'extensionUi.tuiRedraw', undefined, signal)
}

/** Invoke a registered Pi slash command by name (extension commands). */
export function invokePiCommand(sessionId: string, name: string, args = '', signal?: AbortSignal): Promise<JsonValue> {
  return postPiSessionCommand(sessionId, 'invokeCommand', { name, args }, signal)
}

/** Manage the official native goal, with no worker-local goal or continuation. */
export function manageSessionGoal(
  sessionId: string,
  op: PiCommandParams['goal']['op'],
  options: Omit<PiCommandParams['goal'], 'op'> = {},
  signal?: AbortSignal,
): Promise<CommandRecord> {
  return postPiSessionCommand<CommandRecord>(
    sessionId,
    'goal',
    { ...options, op },
    signal,
  )
}

/**
 * Resolve argument completions for a registered Pi slash command — pi TUI
 * `getArgumentCompletions(prefix)` parity. Resolves with
 * `Array<{ value: string; label: string; description?: string }>` or undefined.
 */
export function getPiCommandCompletions(
  sessionId: string,
  name: string,
  prefix: string,
  signal?: AbortSignal,
): Promise<JsonValue> {
  return postPiSessionCommand(sessionId, 'commands.completions', { name, prefix }, signal)
}

export type PiForkResult = {
  operation?: string
  sourceSessionId?: string
  targetSessionId?: string
  targetSessionFile?: string | null
  targetCwd?: string
  cancelled?: boolean
  aborted?: boolean
  selectedText?: string | null
  selectedImages?: PiImageInput[]
  projectionError?: string
  [key: string]: JsonValue | undefined
}

export async function movePiSessionWorktree(sessionId: string, path: string): Promise<PiForkResult> {
  const command = await postPiSessionCommand<CommandRecord>(sessionId, 'moveSession', { path })
  return (await waitHostCommand(command.id) ?? {}) as PiForkResult
}

export function forkPiSession(
  sessionId: string,
  params: { entryId: string; position?: 'before' | 'at' },
  signal?: AbortSignal,
): Promise<CommandRecord> {
  return postPiSessionCommand(sessionId, 'fork', params, signal)
}

export type PiNavigateTreeParams = {
  entryId: string
  summarize?: boolean
  customInstructions?: string
  trackRedo?: boolean
  redoPlanId?: string
}

export type PiNavigateTreeResult = {
  editorText?: string | null
  editorImages?: PiImageInput[]
  cancelled?: boolean
  aborted?: boolean
  noOp?: boolean
  projectionError?: string
}

export function navigatePiTree(
  sessionId: string,
  params: PiNavigateTreeParams,
  signal?: AbortSignal,
): Promise<CommandRecord> {
  return postPiSessionCommand(sessionId, 'navigateTree', params, signal)
}

export function importPiSession(
  sessionId: string,
  inputPath: string,
  cwdOverride?: string,
  signal?: AbortSignal,
): Promise<CommandRecord> {
  return postPiSessionCommand(sessionId, 'importSession', { inputPath, cwdOverride }, signal)
}

export function setPiLabel(
  sessionId: string,
  entryId: string,
  label?: string,
  signal?: AbortSignal,
): Promise<CommandRecord> {
  return postPiSessionCommand(sessionId, 'setLabel', { entryId, label }, signal)
}

export function setPiActiveTools(sessionId: string, toolNames: string[], signal?: AbortSignal): Promise<CommandRecord> {
  return postPiSessionCommand(sessionId, 'setActiveTools', { toolNames }, signal)
}

export function setPiAutoCompaction(sessionId: string, enabled: boolean, signal?: AbortSignal): Promise<CommandRecord> {
  return postPiSessionCommand(sessionId, 'setAutoCompaction', { enabled }, signal)
}

export function setPiAutoRetry(sessionId: string, enabled: boolean, signal?: AbortSignal): Promise<CommandRecord> {
  return postPiSessionCommand(sessionId, 'setAutoRetry', { enabled }, signal)
}

// Immediate runtime commands (200 data responses)
export function abortPiCompaction(sessionId: string, signal?: AbortSignal): Promise<JsonValue> {
  return postPiSessionCommand(sessionId, 'abortCompaction', undefined, signal)
}

export function abortPiBranchSummary(sessionId: string, signal?: AbortSignal): Promise<JsonValue> {
  return postPiSessionCommand(sessionId, 'abortBranchSummary', undefined, signal)
}

export function abortPiRetry(sessionId: string, signal?: AbortSignal): Promise<JsonValue> {
  return postPiSessionCommand(sessionId, 'abortRetry', undefined, signal)
}

export function clearPiQueue(sessionId: string, signal?: AbortSignal): Promise<JsonValue> {
  return postPiSessionCommand(sessionId, 'clearQueue', undefined, signal)
}

/**
 * 立即提交队列里的某一条（原子操作，worker 端从队列取出后按真实 OMP
 * steering / prompt 语义投递）。前端不得用 clearQueue + 重放来模拟。
 */
export function sendQueuedMessage(
  sessionId: string,
  params: SendQueuedMessageParams,
  signal?: AbortSignal,
): Promise<JsonValue> {
  return postPiSessionCommand(sessionId, 'sendQueuedMessage', params, signal)
}

export function removeQueuedMessage(
  sessionId: string,
  params: { kind: 'steering' | 'followUp'; index: number; entryId: string },
  signal?: AbortSignal,
): Promise<{ text: string; images?: PiImageInput[] }> {
  return postPiSessionCommand(sessionId, 'removeQueuedMessage', params, signal)
}

/** 直接删除仅返回确认；取回编辑仍使用 removeQueuedMessage 的完整结果。 */
export function discardQueuedMessage(
  sessionId: string,
  params: { kind: 'steering' | 'followUp'; index: number; entryId: string },
  signal?: AbortSignal,
): Promise<{ removed: true }> {
  return postPiSessionCommand(sessionId, 'removeQueuedMessage', { ...params, returnContent: false }, signal)
}

export function setPiSteeringMode(
  sessionId: string,
  mode: 'all' | 'one-at-a-time',
  signal?: AbortSignal,
): Promise<JsonValue> {
  return postPiSessionCommand(sessionId, 'setSteeringMode', { mode }, signal)
}

export function setPiFollowUpMode(
  sessionId: string,
  mode: 'all' | 'one-at-a-time',
  signal?: AbortSignal,
): Promise<JsonValue> {
  return postPiSessionCommand(sessionId, 'setFollowUpMode', { mode }, signal)
}

export function setPiInterruptMode(
  sessionId: string,
  mode: 'immediate' | 'wait',
  signal?: AbortSignal,
): Promise<JsonValue> {
  return postPiSessionCommand(sessionId, 'setInterruptMode', { mode }, signal)
}

/**
 * One atomic native interruption: abort the current work and deliver the
 * message in the same official abort_and_prompt command (#360). The backend
 * decides admission; the client must not emulate it with abort + prompt.
 */
export function abortAndPromptPi(
  sessionId: string,
  params: { text: string; images?: PiImageInput[]; composerDraftVersion?: string },
  signal?: AbortSignal,
): Promise<JsonValue> {
  // Native prompt_result can follow a long turn; the ordinary 20s HTTP
  // deadline would incorrectly retain an already-admitted draft as a failure.
  return postPiSessionCommand(sessionId, 'abortAndPrompt', params, signal, 330_000)
}

/**
 * Poll a submitted command until it completes/fails (serialized commands
 * like fork return 'accepted' immediately; the result lands later).
 */
export async function waitHostCommand(commandId: string, signal?: AbortSignal, timeoutMs = 30_000): Promise<JsonValue> {
  const deadline = Date.now() + timeoutMs
  const timeoutController = new AbortController()
  const timeoutTimer = setTimeout(() => timeoutController.abort(new Error('Command timed out')), timeoutMs)
  let attempt = 0
  try {
    for (;;) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new Error('Command timed out')
      const pollSignal = signal ? AbortSignal.any([signal, timeoutController.signal]) : timeoutController.signal
      const cached = piCommandStore.get(commandId)
      const record =
        cached && ['completed', 'failed', 'cancelled', 'unknown_after_crash'].includes(cached.status)
          ? { command: cached }
          : await readJson<{ command: CommandRecord }>(
              `${getApiBase()}/api/v1/host/commands/${encodeURIComponent(commandId)}`,
              { signal: pollSignal, timeoutMs: remaining },
            )
      const status = record.command.status
      if (status === 'completed') return record.command.result ?? null
      if (status === 'failed') {
        throw Object.assign(new Error(record.command.error?.message ?? 'Command failed'), {
          code: record.command.error?.code,
        })
      }
      if (status === 'cancelled' || status === 'unknown_after_crash') {
        throw Object.assign(new Error(record.command.error?.message ?? `Command ${status}`), {
          code: record.command.error?.code ?? 'SESSION_RUNTIME_CRASHED',
          retryable: record.command.error?.retryable,
        })
      }
      await waitNetworkDelay(Math.min(remaining, retryDelay(attempt++, 250, 3000)), pollSignal)
    }
  } catch (error) {
    if (timeoutController.signal.aborted && !signal?.aborted) throw new Error('Command timed out')
    throw error
  } finally {
    clearTimeout(timeoutTimer)
  }
}

// Model commands
export function setPiModel(sessionId: string, params: SetModelParams, signal?: AbortSignal): Promise<CommandRecord> {
  return postPiSessionCommand(sessionId, 'setModel', params, signal)
}

export function cyclePiModel(
  sessionId: string,
  direction?: 'forward' | 'backward',
  signal?: AbortSignal,
): Promise<CommandRecord> {
  return postPiSessionCommand(sessionId, 'cycleModel', direction ? { direction } : undefined, signal)
}

export function setPiThinkingLevel(
  sessionId: string,
  params: SetThinkingLevelParams,
  signal?: AbortSignal,
): Promise<CommandRecord> {
  return postPiSessionCommand(sessionId, 'setThinkingLevel', params, signal)
}

export function cyclePiThinkingLevel(sessionId: string, signal?: AbortSignal): Promise<CommandRecord> {
  return postPiSessionCommand(sessionId, 'cycleThinkingLevel', undefined, signal)
}

// Helper
async function readJson<T>(url: string, init?: PiRequestInit): Promise<T> {
  const response = await piFetch(url, init)
  if (!response.ok) {
    const message = await response.text().catch(() => '')
    let code: string | undefined
    try {
      const body = JSON.parse(message) as { code?: unknown }
      if (typeof body.code === 'string') code = body.code
    } catch {
      // Keep non-JSON error detail in the message.
    }
    throw Object.assign(new Error(`${url} ${response.status}${message ? ` ${message}` : ''}`), {
      status: response.status,
      code,
    })
  }
  return (await response.json()) as T
}
