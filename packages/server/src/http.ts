import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { networkInterfaces } from "node:os";
import {
  PROTOCOL_VERSION,
  hostCommandBodyLimit,
  UI_HISTORY_PATH,
  isErrorCode,
  jsonByteSize,
  problem,
  problemFromError,
  type HealthResponse,
  type JsonObject,
  type PairInviteInfo,
  type PairRedeemResult,
  type ShareInfo,
  type TunnelStatus,
} from "@ompiui/protocol";
import { inspectOmpRuntimes } from "@ompiui/omp-worker";
import { EventHub } from "./event-hub.ts";
import { UiHistory, historyScope } from "./host/ui-history.ts";
import { RuntimeSupervisor } from "./omp/supervisor.ts";
import { SessionHost } from "./omp/session-host.ts";
import { readonlyReasoningSource } from './omp/reasoning-source.ts';
import { ReasoningTranslations, translationIntent, translationReading } from './omp/reasoning-translations.ts';
import type { ReasoningTranslationSnapshot } from '@ompiui/protocol';
import { WorkspaceStore } from "./host/workspace-store.ts";
import { WorkspaceWatcher } from "./host/workspace-watcher.ts";
import {
  MAX_JSON_BODY_BYTES,
  MAX_PROMPT_BODY_BYTES,
  TUNNEL_FORWARDING_HEADER,
  isAllowedLocalOrigin,
  pairingClientKey,
  requestHasAllowedOrigin,
  requestHasValidToken,
  timingSafeTokenEquals,
} from "./host/security.ts";
import { resolveAuthToken } from "./host/auth-token.ts";
import { PathSafetyError } from "./host/path-safety.ts";
import { defaultWorkspaceRoot, HostRuntime } from "./host/command-table.ts";
import { TerminalManager, type TerminalManagerOptions } from "./host/terminal-manager.ts";
import { TERMINAL_SECRET_HEADER, terminalOwnerFromRequest } from './host/terminal-auth.ts';
import { PairingStore, type PairRedeemFailure } from "./host/pairing.ts";
import { listLanInterfaces } from "./host/network.ts";
import type { TailscaleManager } from "./host/tailscale.ts";
import type { DshHostedManager } from "./tunnel/dsh-hosted-manager.ts";
import { createStaticServer } from "./static.ts";
import { FaultReportService } from "./diagnostics/fault-reports.ts";
import type { TrustedProxies } from "@ompiui/relay";
import {
  compressHttpJson,
  httpPayloadBytes,
  reserveHttpOutput,
  selectHttpEncoding,
  writeHttpOutput,
  type HttpContentEncoding,
} from "./http-output.ts";
import {
  ToolInteractionProxy,
  registerToolInteractionProxy,
  toolInteractionAuthScope,
} from "./omp/tool-interaction-proxy.ts";

const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-methods": "GET,HEAD,POST,PUT,PATCH,DELETE,OPTIONS",
  "access-control-allow-headers": `content-type,authorization,if-match,if-none-match,${TERMINAL_SECRET_HEADER}`,
};
const MAX_PENDING_HTTP_INPUT_BYTES = 64 * 1024 * 1024;
const businessInput = { bytes: 0, limit: MAX_PENDING_HTTP_INPUT_BYTES };
const pairingInput = { bytes: 0, limit: 4 * 1024 * 1024 };

// 1 KiB 起尝试压缩：压缩结果不小于原文时仍回退原文，小载荷只多一次
// 有界压缩尝试，永不因压缩而变大。
const JSON_COMPRESSION_MIN_BYTES = 1024;

function sendJson(res: ServerResponse, status: number, body: unknown): boolean {
  if (res.destroyed || res.writableEnded) return false;
  // 先有界预检并预留（全局满时零整串分配）再单次序列化编码复用：
  // 预检高估值直接作预留，序列化后同一 Buffer 供压缩/写出共用。
  const bytes = jsonByteSize(body, 64 * 1024 * 1024);
  const reservation = bytes <= 64 * 1024 * 1024 ? reserveHttpOutput(res, bytes) : undefined;
  if (!reservation) {
    res.writeHead(503, { "content-type": "application/json; charset=utf-8", ...CORS_HEADERS });
    res.end(JSON.stringify({ code: "RATE_LIMITED", message: "HTTP response capacity reached" }));
    return false;
  }
  const data = JSON.stringify(body);
  const buffer = Buffer.from(data);
  const uncompressedBytes = buffer.length;
  const finish = (payload: string | Buffer, encoding?: "br" | "gzip") => {
    if (res.destroyed || res.writableEnded) return false;
    try {
      res.writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "content-length": httpPayloadBytes(payload),
        vary: res.getHeader("vary") ? "Origin, Accept-Encoding" : "Accept-Encoding",
        ...(encoding ? { "content-encoding": encoding } : {}),
        ...CORS_HEADERS,
      });
      if ((status === 413 || status === 503) && !res.req.complete) {
        // 先交付拒绝正文，再结束仍有上传字节的连接，避免 RST 吞掉错误响应。
        res.write(payload);
        const req = res.req;
        const cleanup = () => {
          clearTimeout(timer);
          req.removeListener("end", finish);
          req.removeListener("aborted", finish);
          req.removeListener("error", finish);
        };
        const finish = () => {
          cleanup();
          if (!res.destroyed && !res.writableEnded) res.end();
        };
        const timer = setTimeout(finish, 1000);
        timer.unref();
        req.once("end", finish);
        req.once("aborted", finish);
        req.once("error", finish);
        res.once("close", cleanup);
        req.resume();
      } else writeHttpOutput(res, payload);
      return true;
    } catch {
      return false;
    }
  };
  const encoding = selectHttpEncoding(res.req.headers["accept-encoding"]);
  if (encoding && uncompressedBytes >= JSON_COMPRESSION_MIN_BYTES) {
    const encodingDone = reservation.hold();
    void compressHttpJson(buffer, encoding)
      .then(compressed => {
        const smaller = compressed.length < uncompressedBytes;
        finish(smaller ? compressed : buffer, smaller ? encoding : undefined);
      }, () => finish(buffer))
      .finally(encodingDone);
    return true;
  }
  return finish(buffer);
}

function sendProblem(
  res: ServerResponse,
  status: number,
  error: unknown,
): boolean {
  const p = problemFromError(error);
  return sendJson(
    res,
    status,
    problem(isErrorCode(p.code) ? p.code : "INTERNAL", p.message, { retryable: p.retryable }),
  );
}

const REGISTRY_CACHE_CONTROL = "private, no-cache";

/** 弱 ETag 由正文内容哈希派生：内容变则标签变，编码变体共用同一弱标签。 */
function registryEtag(raw: Buffer): string {
  return `W/"${createHash("sha256").update(raw).digest("hex").slice(0, 32)}"`;
}

function ifNoneMatchMatches(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  const wanted = etag.replace(/^W\//, "");
  for (const candidate of header.split(",")) {
    const tag = candidate.trim();
    if (tag === "*") return true;
    if (tag.replace(/^W\//, "") === wanted) return true;
  }
  return false;
}

/**
 * 注册表快照按内容缓存序列化结果与各编码压缩变体：重复拉取命中
 * If-None-Match 直接 304（省整个正文），未命中也免去重复压缩 CPU。
 * 快照仍每次由调用方实时取（worker 未就绪/就绪切换、reload 后 revision
 * 变化都会改变内容哈希并自动换缓存），取数失败不回退旧缓存。
 */
function createRegistryJsonResponder() {
  let entry:
    | { etag: string; raw: Buffer; variants: Map<HttpContentEncoding, Buffer | null> }
    | undefined;
  return async function respondRegistryJson(
    req: IncomingMessage,
    res: ServerResponse,
    body: unknown,
  ): Promise<boolean> {
    if (res.destroyed || res.writableEnded) return false;
    if (jsonByteSize(body, 64 * 1024 * 1024) > 64 * 1024 * 1024) {
      return sendJson(res, 200, body);
    }
    const raw = Buffer.from(JSON.stringify(body));
    const etag = registryEtag(raw);
    if (!entry || entry.etag !== etag) {
      entry = { etag, raw, variants: new Map() };
    }
    const current = entry;
    const vary = res.getHeader("vary") ? "Origin, Accept-Encoding" : "Accept-Encoding";
    const cacheControl = res.getHeader("cache-control")
      ? {}
      : { "cache-control": REGISTRY_CACHE_CONTROL };
    if (ifNoneMatchMatches(req.headers["if-none-match"], etag)) {
      res.writeHead(304, { etag, vary, ...cacheControl, ...CORS_HEADERS });
      res.end();
      return true;
    }
    const reservation = reserveHttpOutput(res, raw.length);
    if (!reservation) {
      res.writeHead(503, { "content-type": "application/json; charset=utf-8", ...CORS_HEADERS });
      res.end(JSON.stringify({ code: "RATE_LIMITED", message: "HTTP response capacity reached" }));
      return false;
    }
    const encoding = selectHttpEncoding(req.headers["accept-encoding"]);
    let payload: Buffer = current.raw;
    let chosen: HttpContentEncoding | undefined;
    if (encoding) {
      if (!current.variants.has(encoding)) {
        const done = reservation.hold();
        try {
          const compressed = await compressHttpJson(current.raw, encoding);
          current.variants.set(encoding, compressed.length < current.raw.length ? compressed : null);
        } catch {
          current.variants.set(encoding, null);
        } finally {
          done();
        }
      }
      const variant = current.variants.get(encoding);
      if (variant) {
        payload = variant;
        chosen = encoding;
      }
    }
    if (res.destroyed || res.writableEnded) return false;
    try {
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "content-length": httpPayloadBytes(payload),
        vary,
        etag,
        ...cacheControl,
        ...(chosen ? { "content-encoding": chosen } : {}),
        ...CORS_HEADERS,
      });
    } catch {
      return false;
    }
    writeHttpOutput(res, payload);
    return true;
  };
}

export async function readBody(
  req: IncomingMessage,
  signal?: AbortSignal,
  maxBytes = MAX_JSON_BODY_BYTES,
  pool = businessInput,
): Promise<JsonObject> {
  const chunks: Buffer[] = [];
  let size = 0;
  throwIfAborted(signal);
  const declared = Number(req.headers["content-length"]);
  let accounted = 0;
  const reserve = (bytes: number) => {
    if (pool.bytes + bytes > pool.limit) {
      req.pause();
      throw Object.assign(new Error("HTTP input capacity reached"), {
        code: "RATE_LIMITED",
        bodyTooLarge: true,
        retryable: true,
      });
    }
    pool.bytes += bytes;
    accounted += bytes;
  };
  try {
    if (Number.isFinite(declared) && declared > maxBytes) {
      req.pause();
      throw Object.assign(new Error("request body too large"), {
        code: "FILE_TOO_LARGE",
        bodyTooLarge: true,
      });
    }
    if (Number.isFinite(declared) && declared > 0) reserve(declared);
    // 不从 IncomingMessage 异步迭代器抛出异常：Node 与 Bun
    // 销毁请求的方式不同，可能导致 413 响应本身被丢弃。
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        req.removeListener("data", onData);
        req.removeListener("end", onEnd);
        req.removeListener("error", onError);
        req.removeListener("aborted", onAbort);
        signal?.removeEventListener("abort", onAbort);
      };
      const onError = (error: Error) => {
        req.pause();
        cleanup();
        reject(error);
      };
      const onAbort = () =>
        onError(
          Object.assign(new Error("request aborted"), {
            code: "REQUEST_ABORTED",
          }),
        );
      const onData = (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBytes) {
          onError(
            Object.assign(new Error("request body too large"), {
              code: "FILE_TOO_LARGE",
              bodyTooLarge: true,
            }),
          );
          return;
        }
        try {
          if (size > accounted) reserve(size - accounted);
        } catch (error) {
          onError(error as Error);
          return;
        }
        chunks.push(chunk);
      };
      const onEnd = () => {
        cleanup();
        resolve();
      };
      req.on("data", onData);
      req.once("end", onEnd);
      req.once("error", onError);
      req.once("aborted", onAbort);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();
    });
    const raw = Buffer.concat(chunks, size).toString("utf8");
    let body: unknown;
    try {
      body = JSON.parse(raw || "{}");
    } catch {
      throw Object.assign(new Error("invalid json"), { code: "INVALID_REQUEST" });
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw Object.assign(new Error("json body must be an object"), {
        code: "INVALID_REQUEST",
      });
    }
    return body as JsonObject;
  } finally {
    pool.bytes -= accounted;
  }
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  throw Object.assign(new Error("request aborted"), {
    code: "REQUEST_ABORTED",
  });
}

function requestScope(
  req: IncomingMessage,
  res: ServerResponse,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  let responseFinished = false;
  const abort = () => controller.abort();
  const abortIncompleteRequest = () => {
    if (!req.complete) controller.abort();
  };
  const abortIncompleteResponse = () => {
    if (!responseFinished && !res.writableFinished) controller.abort();
  };
  const markFinished = () => {
    responseFinished = true;
  };
  req.once("aborted", abort);
  req.once("close", abortIncompleteRequest);
  res.once("finish", markFinished);
  res.once("close", abortIncompleteResponse);
  return {
    signal: controller.signal,
    cleanup: () => {
      req.removeListener("aborted", abort);
      req.removeListener("close", abortIncompleteRequest);
      res.removeListener("finish", markFinished);
      res.removeListener("close", abortIncompleteResponse);
    },
  };
}

function parseUrl(req: IncomingMessage): URL | null {
  const host = req.headers.host ?? "127.0.0.1";
  try {
    return new URL(req.url ?? "/", `http://${host}`);
  } catch {
    // Malformed Host header (e.g. invalid port) or invalid URL -> 400.
    return null;
  }
}

function invalidRequest(message: string): Error {
  return Object.assign(new Error(message), { code: "INVALID_REQUEST" });
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    // Malformed percent-encoding -> treat as an invalid request.
    throw invalidRequest(`malformed percent-encoding in path segment`);
  }
}

export function firstLanAddress(): string | undefined {
  for (const infos of Object.values(networkInterfaces())) {
    for (const info of infos ?? []) {
      if (info.family === "IPv4" && !info.internal) return info.address;
    }
  }
  return undefined;
}

/**
 * 公网基址规范化（OMPIUI_PUBLIC_BASE_URL / --public-base-url）：trim、去结尾
 * 斜杠、丢弃 query/hash，只接受 http(s)。非法或为空返回 null——调用方凭
 * 原始输入非空但结果为空来识别「配置了但无效」，决定告警。
 */
export function normalizePublicBaseUrl(
  input: string | null | undefined,
): string | null {
  const trimmed = input?.trim().replace(/\/+$/, "");
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:")
      return null;
    return parsed.origin + (parsed.pathname === "/" ? "" : parsed.pathname);
  } catch {
    return null;
  }
}
// 仅允许 Host 为私网/CGNAT(Tailscale)/MagicDNS/.local 或已配置的分享主机;回环与任意公网名一律不信任
const TRUSTED_FALLBACK_IPV4 =
  /^(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}|169\.254\.\d{1,3}\.\d{1,3})$/;

/**
 * 配对兑换在未配置公网基址时的回退地址。协议只接受精确的 https,其它一律 http;
 * Host 必须是可信的非回环主机,否则返回本机可达的 localBase,不把请求头原样下发。
 */
function pairFallbackBase(
  req: IncomingMessage,
  localBase: string,
  shareHost?: string,
): string {
  const proto = req.headers["x-forwarded-proto"] === "https" ? "https" : "http";
  const host = req.headers.host;
  if (typeof host !== "string") return localBase;
  try {
    const parsed = new URL(`${proto}://${host}`);
    if (parsed.username || parsed.password || parsed.pathname !== "/")
      return localBase;
    const name = parsed.hostname;
    const trusted =
      TRUSTED_FALLBACK_IPV4.test(name) ||
      name.endsWith(".ts.net") ||
      name.endsWith(".local") ||
      (!!shareHost &&
        shareHost !== "0.0.0.0" &&
        shareHost !== "::" &&
        name === shareHost &&
        name !== "localhost" &&
        name !== "127.0.0.1");
    return trusted ? `${proto}://${parsed.host}` : localBase;
  } catch {
    return localBase;
  }
}

function commandParams(body: JsonObject): JsonObject | undefined {
  if (
    body.params &&
    typeof body.params === "object" &&
    !Array.isArray(body.params)
  ) {
    return body.params as JsonObject;
  }
  const { id: _id, ...params } = body;
  return Object.keys(params).length > 0 ? params : undefined;
}

function isSubmittedCommand(
  value: unknown,
): value is { record: unknown; promise: Promise<unknown> } {
  return (
    !!value &&
    typeof value === "object" &&
    "record" in value &&
    "promise" in value
  );
}

export interface CreateAppServerOptions {
  supervisor?: RuntimeSupervisor;
  sessionHost?: SessionHost;
  /** Backend-owned translation service; injectable for CI fixtures. */
  reasoningTranslations?: ReasoningTranslations;
  /** Deterministic terminal transport injection for CI owner-isolation fixtures. */
  terminalSpawn?: TerminalManagerOptions['spawn'];
  eventHub?: EventHub;
  /** Notification state for the authenticated host identity, not a device ID. */
  notificationsFile?: string;
  authToken?: string | null;
  /**
   * Bind address, used to build the share link other clients connect with.
   * `publicBaseUrl`（OMPIUI_PUBLIC_BASE_URL / --public-base-url）存在时优先
   * 于绑定的局域网地址：分享链接、启动日志和 Origin 白名单都以运营者显式
   * 声明的对外入口为准（反向代理 / 隧道后的地址，如 https://panel.example.com）。
   */
  share?: { host: string; port: number; publicBaseUrl?: string | null };
  /**
   * 自建中转隧道连上后上报的公网入口 getter。优先级低于 share.publicBaseUrl
   * （显式配置的公网基址永远赢）：用于 Origin 白名单、share 链接和启动日志
   * ——隧道是动态上线/掉线的，只能在运行时取。
   */
  getPublicBaseUrl?: () => string | null;
  /** Active, per-connection hosted browser origins; never used as a global share address. */
  getHostedOrigins?: () => Iterable<string>;
  hostedRemote?: DshHostedManager;
  dshManagementToken?: string;
  /** 自建中转隧道运行状态 getter（GET /api/v1/host/tunnel）。 */
  getTunnelStatus?: () => TunnelStatus | null;
  /** 手机远程一次性配对（invite/redeem）；缺省时配对接口不可用。 */
  pairing?: PairingStore;
  /** Per-start secret shared only with the embedded TunnelClient, not API auth. */
  tunnelForwardingToken?: string;
  /** 可信反向代理(由 start 从 OMPIUI_TRUSTED_PROXIES 解析)。缺省为空:忽略所有 XFF。 */
  trustedProxies?: TrustedProxies;
  /** 内置 Tailscale 客户端管理；缺省时 tailscale 接口不可用。 */
  tailscale?: TailscaleManager;
  /** Web client build directory; when it exists the server hosts the SPA. */
  staticRoot?: string;
  faultReports?: FaultReportService;
  /**
   * Invoked by POST /api/v1/host/shutdown after the response is flushed.
   * Hosts wire this to their graceful stop (close listeners, drain
   * connections, dispose workers) so Windows taskkill /F fallback is only a
   * last resort — a force kill leaves orphaned TCP sockets bound to the port.
   */
  onShutdown?: () => void | Promise<void>;
}

export interface AppServer {
  server: Server;
  eventHub: EventHub;
  sessionHost: SessionHost;
  supervisor: RuntimeSupervisor;
  terminals: TerminalManager;
  toolInteractions: ToolInteractionProxy;
  dispose(): Promise<void>;
}

export function createAppServer(
  options: CreateAppServerOptions = {},
): AppServer {
  const store = new WorkspaceStore();
  const hub = options.eventHub ?? new EventHub();
  const supervisor = options.supervisor ?? new RuntimeSupervisor();
  const sessions = options.sessionHost ?? new SessionHost(supervisor, hub, new UiHistory(hub, options.notificationsFile));
  const reasoningTranslations = options.reasoningTranslations ?? new ReasoningTranslations({ readSource: readonlyReasoningSource(sessions) });
  const toolInteractions = new ToolInteractionProxy(sessions);
  const reportClients = new Map<string, number>();
  const watcher = new WorkspaceWatcher(hub);
  const terminals = new TerminalManager({
    spawn: options.terminalSpawn,
    publish: (workspacePath, channel, payload, owner) => {
      hub.publish({ kind: "workspace", id: workspacePath }, channel, payload, owner);
    },
  });
  const host = new HostRuntime({ store, watcher, sessions, terminals });
  const authToken =
    options.authToken === undefined ? resolveAuthToken() : options.authToken;
  const staticServer = options.staticRoot
    ? createStaticServer(options.staticRoot)
    : undefined;
  const hostRegistryResponder = createRegistryJsonResponder();
  const piRegistryResponder = createRegistryJsonResponder();
  const faultReports = options.faultReports ?? new FaultReportService();
  // 生效的公网入口：显式公网基址优先，其次自建中转隧道上报的地址（两者都
  // 可能缺席）。Origin 白名单、share 链接都以它为准。
  const effectivePublicBaseUrl = (): string | null => {
    const explicit = normalizePublicBaseUrl(options.share?.publicBaseUrl);
    if (explicit) return explicit;
    return normalizePublicBaseUrl(options.getPublicBaseUrl?.());
  };
  // 配置了公网入口时，其 Origin 一并放行（反向代理/隧道改写 Host 的场景）
  const allowedOrigin = () => [effectivePublicBaseUrl(), ...options.getHostedOrigins?.() ?? []];
  let disposal: Promise<void> | undefined;
  const pairingReads = new Map<string, number>();
  let pairingReadCount = 0;

  const closeHttpServer = (): Promise<void> => {
    if (!server.listening) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  };

  const server = createServer(async (req, res) => {
    const scope = requestScope(req, res);
    try {
      const url = parseUrl(req);
      if (!url) {
        return sendProblem(
          res,
          400,
          Object.assign(new Error("malformed request URL"), {
            code: "INVALID_REQUEST",
          }),
        );
      }
      const method = req.method ?? "GET";
      const p = url.pathname;

      // Web 客户端静态托管：/api 之外的 GET/HEAD 不走 token——页面本身必须
      // 公开可达，鉴权由 API 层把守（token 通过分享链接带进客户端）
      if (
        staticServer &&
        (method === "GET" || method === "HEAD") &&
        p !== "/api" &&
        !p.startsWith("/api/")
      ) {
        if (staticServer.serve(req, res, p)) return;
        return sendProblem(
          res,
          404,
          Object.assign(new Error("not found"), { code: "NOT_FOUND" }),
        );
      }

      // 静态前端可以部署在任意域名：API 不再把 Origin 当作访问边界。
      // 鉴权靠 Bearer（不是 Cookie），未鉴权的配对兑换仍在各自路由里单独校验。
      const isApiRequest = p === "/api" || p.startsWith("/api/");
      if (isApiRequest) {
        if (typeof req.headers.origin === "string") {
          res.setHeader("access-control-allow-origin", req.headers.origin);
          res.setHeader("vary", "Origin");
        }
        // Chrome/Edge 的 Private Network Access：公网页面访问本机回环时的预检。
        if (req.headers["access-control-request-private-network"] === "true") {
          res.setHeader("access-control-allow-private-network", "true");
        }
      }
      if (method === "OPTIONS") {
        if (!isApiRequest && !requestHasAllowedOrigin(req, allowedOrigin)) {
          return sendProblem(
            res,
            403,
            Object.assign(new Error("origin not allowed"), { code: "FORBIDDEN" }),
          );
        }
        res.writeHead(204, CORS_HEADERS);
        res.end();
        return;
      }
      if (!isApiRequest && !requestHasAllowedOrigin(req, allowedOrigin)) {
        return sendProblem(
          res,
          403,
          Object.assign(new Error("origin not allowed"), { code: "FORBIDDEN" }),
        );
      }

      // 手机远程的一次性兑换：必须无鉴权（手机此刻还没有 token），且排在
      // token 校验之前。Origin 校验已在上面完成（CSRF 防线），失败有频控。
      if (
        method === "POST" &&
        p === "/api/v1/host/pair/redeem" &&
        options.pairing
      ) {
        if (!requestHasAllowedOrigin(req, allowedOrigin)) {
          return sendProblem(
            res,
            403,
            Object.assign(new Error("origin not allowed"), { code: "FORBIDDEN" }),
          );
        }
        if (!authToken) {
          return sendProblem(
            res,
            501,
            Object.assign(new Error("sharing is unavailable"), {
              code: "CAPABILITY_DISABLED",
            }),
          );
        }
        const clientKey = pairingClientKey(
          req,
          options.tunnelForwardingToken,
          options.trustedProxies,
        );
        const pairingRateLimited = options.pairing.isRateLimited(clientKey);
        if (pairingRateLimited ||
          (pairingReads.get(clientKey) ?? 0) >= 2 || pairingReadCount >= 32) {
          req.pause();
          res.setHeader("connection", "close");
          return sendProblem(res, 429, Object.assign(new Error(pairingRateLimited
            ? "too many failed attempts; try again later" : "too many pending pairing attempts"), { code: "PAIR_RATE_LIMITED" }));
        }
        pairingReadCount++;
        pairingReads.set(clientKey, (pairingReads.get(clientKey) ?? 0) + 1);
        let body: JsonObject;
        const bodyDeadline = AbortSignal.timeout(15_000);
        try {
          body = await readBody(req, AbortSignal.any([scope.signal, bodyDeadline]), MAX_JSON_BODY_BYTES, pairingInput);
        } catch (error) {
          if (!bodyDeadline.aborted || scope.signal.aborted) throw error;
          res.setHeader("connection", "close");
          return sendProblem(res, 408, Object.assign(new Error("pairing body read timed out"), { code: "REQUEST_ABORTED" }));
        } finally {
          pairingReadCount--;
          const remaining = (pairingReads.get(clientKey) ?? 1) - 1;
          if (remaining) pairingReads.set(clientKey, remaining);
          else pairingReads.delete(clientKey);
        }
        const outcome = options.pairing.redeem(
          {
            pair: typeof body.pair === "string" ? body.pair : undefined,
            code: typeof body.code === "string" ? body.code : undefined,
          },
          clientKey,
        );
        if (!outcome.ok) {
          const [code, message]: [string, string] =
            outcome.reason === "USED"
              ? ["PAIR_USED", "this pairing code has already been used"]
              : outcome.reason === "RATE_LIMITED"
                ? [
                    "PAIR_RATE_LIMITED",
                    "too many failed attempts; try again later",
                  ]
                : [
                    "PAIR_INVALID",
                    "invalid, expired or already used pairing code",
                  ];
          return sendProblem(
            res,
            pairErrorStatus(outcome.reason),
            Object.assign(new Error(message), { code }),
          );
        }
        // 生效公网入口优先(与 share 一致);未配置时才回退到请求头推导,且回退值须经协议白名单与可信主机校验
        const address = server.address();
        const boundPort =
          address && typeof address === "object" ? address.port : undefined;
        const localHost =
          options.share &&
          options.share.host !== "0.0.0.0" &&
          options.share.host !== "::"
            ? options.share.host
            : (firstLanAddress() ?? "127.0.0.1");
        const localPort = options.share?.port ?? boundPort;
        const localBase = localPort
          ? `http://${localHost}:${localPort}`
          : `http://${localHost}`;
        // Unlike a self-hosted tunnel, this URL only works for the browser that exchanged its grant.
        const loopback = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '');
        const hosted = loopback ? [...options.getHostedOrigins?.() ?? []].find(origin => new URL(origin).host === req.headers.host) : undefined;
        const url = hosted ?? effectivePublicBaseUrl() ?? pairFallbackBase(req, localBase, options.share?.host);
        const redeemBody: PairRedeemResult = {
          url,
          token: authToken,
          link: `ompiui://connect?url=${encodeURIComponent(url)}&token=${encodeURIComponent(authToken)}`,
        };
        return sendJson(res, 200, redeemBody);
      }

      if (!requestHasValidToken(req, authToken)) {
        return sendProblem(
          res,
          401,
          Object.assign(new Error("missing or invalid authorization token"), {
            code: "UNAUTHORIZED",
          }),
        );
      }

      if (p === UI_HISTORY_PATH && (method === "GET" || method === "POST")) {
        const address = historyScope(url.searchParams.get("kind"), url.searchParams.get("sessionId"));
        res.setHeader("cache-control", "no-store");
        if (method === "POST") {
          sessions.uiHistory.change(address, await readBody(req, scope.signal, 4096));
          return sendJson(res, 200, { ok: true });
        }
        return sendJson(res, 200, { entries: sessions.uiHistory.read(address) });
      }

      if (method === "GET" && p === "/api/v1/host/diagnostics/status") {
        return sendJson(res, 200, {
          ...faultReports.status(),
          activeSessionCount: Object.keys(
            sessions.getActivitySnapshot().sessions,
          ).length,
        });
      }
      if (method === "GET" && p === "/api/v1/host/diagnostics/report") {
        const client = pairingClientKey(req, options.tunnelForwardingToken, options.trustedProxies);
        const now = Date.now();
        for (const [key, time] of reportClients) {
          if (now - time >= 30_000) reportClients.delete(key);
        }
        const last = reportClients.get(client) ?? 0;
        if (now - last < 30_000 || reportClients.size >= 256)
          return sendProblem(
            res,
            429,
            Object.assign(new Error("report collection rate limited"), {
              code: "RATE_LIMITED",
            }),
          );
        reportClients.set(client, now);
        return sendJson(res, 200, (await faultReports.collect()).report);
      }

      if (method === "GET" && p === "/api/v1/host/health") {
        // health 是高频只读探测：只读现有 worker 握手快照。没有握手或
        // 实际版本未知时返回 null，绝不在请求路径上孵化/等待 worker。
        // worker 就绪不代表已打开会话，也不代表已验证 OMP 运行时兼容性。
        const handshake = await supervisor
          .peekCatalogHandshake()
          .catch(() => undefined);
        const body: HealthResponse = {
          ok: true,
          protocolVersion: PROTOCOL_VERSION,
          service: "ompiui-server",
          ompVersion: handshake?.ompVersion ?? null,
          processId: process.pid,
          workerReady: !!handshake,
          startedAt: Math.round(Date.now() - process.uptime() * 1000),
        };
        return sendJson(res, 200, body);
      }

      if (method === "GET" && p === "/api/v1/host/omp-runtime") {
        // 当前后端自身的 env/cwd；不读取待生效配置，也不孵化 worker。
        return sendJson(res, 200, await inspectOmpRuntimes({ ...process.env }));
      }

      if (method === "POST" && p === "/api/v1/host/shutdown") {
        // 先 flush 响应再触发关闭：进程退出不能让客户端读不到 200。
        sendJson(res, 200, { ok: true });
        if (options.onShutdown) {
          setImmediate(() => {
            Promise.resolve(options.onShutdown!()).catch((error) => {
              console.error(
                "[ompiui-server] graceful shutdown hook failed",
                error,
              );
              process.kill(process.pid, "SIGTERM");
            });
          });
        } else {
          setImmediate(() => process.kill(process.pid, "SIGTERM"));
        }
        return;
      }

      if (method === "GET" && p === "/api/v1/host/share") {
        if (!options.share || !authToken) {
          return sendProblem(
            res,
            501,
            Object.assign(new Error("sharing is unavailable"), {
              code: "CAPABILITY_DISABLED",
            }),
          );
        }
        const shareHost = options.share.host;
        const lan =
          shareHost !== "127.0.0.1" &&
          shareHost !== "::1" &&
          shareHost !== "localhost";
        // 公网入口优先：显式公网基址 > 自建中转隧道上报的地址；绑 0.0.0.0 时
        // 第一块局域网 IPv4 在公网不可达，对外声明的入口才是能打开的地址
        const publicBase = effectivePublicBaseUrl();
        const urlHost = publicBase
          ? undefined
          : shareHost === "0.0.0.0" || shareHost === "::"
            ? (firstLanAddress() ?? shareHost)
            : shareHost;
        const url = publicBase ?? `http://${urlHost}:${options.share.port}`;
        const link = `ompiui://connect?url=${encodeURIComponent(url)}&token=${encodeURIComponent(authToken)}`;
        const tunnelStatus = options.getTunnelStatus?.() ?? null;
        const tunnel = tunnelStatus?.enabled
          ? {
              connected: tunnelStatus.state === "connected",
              ...(tunnelStatus.publicUrl
                ? { publicUrl: tunnelStatus.publicUrl }
                : {}),
              ...(tunnelStatus.relayUrl
                ? { relayUrl: tunnelStatus.relayUrl }
                : {}),
            }
          : undefined;
        const body: ShareInfo = {
          url,
          token: authToken,
          link,
          lan: lan || Boolean(publicBase),
          ...(publicBase ? { public: true } : {}),
          ...(tunnel ? { tunnel } : {}),
        };
        return sendJson(res, 200, body);
      }

      if (p === '/api/v1/host/dsh-remote' && (method === 'GET' || method === 'POST')) {
        const address = server.address();
        const port = typeof address === 'object' && address?.port;
        const origin = req.headers.origin;
        const localHost = port && [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`].includes(req.headers.host ?? '');
        const credential = req.headers['x-ompiui-dsh-management'];
        if (!options.hostedRemote || !options.dshManagementToken || typeof credential !== 'string'
          || !timingSafeTokenEquals(credential, options.dshManagementToken) || !localHost
          || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '')
          || req.headers[TUNNEL_FORWARDING_HEADER] !== undefined || req.headers.forwarded !== undefined
          || Object.keys(req.headers).some(name => name.startsWith('x-forwarded-'))
          || (origin !== undefined && !isAllowedLocalOrigin(origin))) {
          return sendProblem(res, 403, Object.assign(new Error('DS Harness Remote can only be managed from this computer'), { code: 'FORBIDDEN' }));
        }
        try {
          if (method === 'POST') {
            const body = await readBody(req, AbortSignal.any([scope.signal, AbortSignal.timeout(5_000)]), 2048);
            await options.hostedRemote.manage(body.action, body.code);
          }
          res.setHeader('cache-control', 'no-store');
          return sendJson(res, 200, await options.hostedRemote.status());
        } catch (error) {
          // Keep the host's error code (DSH_CODE_EXPIRED, DSH_OPERATION_IN_PROGRESS, ...)
          // so the settings panel can localize it instead of parsing English text.
          const raw = (error as { code?: unknown } | null)?.code;
          const code = typeof raw === 'string' && /^DSH_[A-Z_]{1,48}$/.test(raw) ? raw : 'DSH_HOST_OPERATION_FAILED';
          const message = error instanceof Error ? error.message : 'DS Harness Remote host operation failed';
          return sendJson(res, 409, { error: { code, message } });
        }
      }

      if (method === "GET" && p === "/api/v1/host/tunnel") {
        const status = options.getTunnelStatus?.();
        const body: TunnelStatus = status ?? {
          enabled: false,
          state: "disabled",
          relayUrl: null,
          tunnelId: null,
          publicUrl: null,
          lastError: null,
          reconnectAttempts: 0,
        };
        return sendJson(res, 200, body);
      }

      if (method === "GET" && p === "/api/v1/host/network") {
        const address = server.address();
        const port =
          address && typeof address === "object"
            ? address.port
            : options.share?.port;
        const host =
          address && typeof address === "object" ? address.address : undefined;
        return sendJson(res, 200, {
          interfaces: listLanInterfaces(),
          ...(port ? { port } : {}),
          ...(host ? { host } : {}),
        });
      }

      if (
        method === "GET" &&
        p === "/api/v1/host/pair/invite" &&
        options.pairing
      ) {
        const invite = options.pairing.mint();
        return sendJson(res, 200, pairInviteInfo(invite));
      }

      const pairInviteMatch = p.match(
        /^\/api\/v1\/host\/pair\/invite\/([^/]+)$/,
      );
      if (pairInviteMatch && method === "GET" && options.pairing) {
        const invite = options.pairing.find(safeDecode(pairInviteMatch[1]!));
        if (!invite) {
          return sendProblem(
            res,
            404,
            Object.assign(new Error("pairing invite not found or expired"), {
              code: "NOT_FOUND",
            }),
          );
        }
        return sendJson(res, 200, pairInviteInfo(invite));
      }

      if (method === "GET" && p === "/api/v1/host/tailscale") {
        const body = options.tailscale
          ? await options.tailscale.detailStatus()
          : null;
        if (!body) {
          return sendProblem(
            res,
            501,
            Object.assign(new Error("tailscale management is unavailable"), {
              code: "CAPABILITY_DISABLED",
            }),
          );
        }
        return sendJson(res, 200, body);
      }

      if (method === "POST" && p === "/api/v1/host/tailscale/install") {
        if (!options.tailscale) {
          return sendProblem(
            res,
            501,
            Object.assign(new Error("tailscale management is unavailable"), {
              code: "CAPABILITY_DISABLED",
            }),
          );
        }
        // 异步执行：前端轮询 GET /api/v1/host/tailscale 看进度
        void options.tailscale.install();
        return sendJson(res, 202, { ok: true });
      }

      if (method === "POST" && p === "/api/v1/host/tailscale/login") {
        if (!options.tailscale) {
          return sendProblem(
            res,
            501,
            Object.assign(new Error("tailscale management is unavailable"), {
              code: "CAPABILITY_DISABLED",
            }),
          );
        }
        const result = await options.tailscale.startLogin();
        if (!result.ok) {
          return sendProblem(
            res,
            409,
            Object.assign(
              new Error(result.error ?? "无法发起 Tailscale 登录"),
              { code: "TAILSCALE_LOGIN_FAILED" },
            ),
          );
        }
        return sendJson(res, 200, { ok: true, authUrl: result.authUrl ?? null });
      }

      if (method === "POST" && p === "/api/v1/host/tailscale/disconnect") {
        if (!options.tailscale) {
          return sendProblem(
            res,
            501,
            Object.assign(new Error("tailscale management is unavailable"), {
              code: "CAPABILITY_DISABLED",
            }),
          );
        }
        await options.tailscale.disconnect();
        return sendJson(res, 200, { ok: true });
      }

      if (
        method === "POST" &&
        (p === "/api/v1/host/tailscale/route" || p === "/api/v1/host/tailscale/discover")
      ) {
        if (!options.tailscale) {
          return sendProblem(
            res,
            501,
            Object.assign(new Error("tailscale management is unavailable"), {
              code: "CAPABILITY_DISABLED",
            }),
          );
        }
        // 回环路由和对端发现只服务这台电脑上的客户端；经隧道或 Tailnet 网关转进来的请求不放行。
        if (
          !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress ?? "") ||
          req.headers[TUNNEL_FORWARDING_HEADER] !== undefined ||
          req.headers.forwarded !== undefined ||
          Object.keys(req.headers).some((name) => name.startsWith("x-forwarded-"))
        ) {
          return sendProblem(
            res,
            403,
            Object.assign(new Error("Tailscale outbound access is only available on this computer"), {
              code: "FORBIDDEN",
            }),
          );
        }
        if (p === "/api/v1/host/tailscale/route") {
          const body = await readBody(req, AbortSignal.any([scope.signal, AbortSignal.timeout(5_000)]), 2048);
          if (typeof body.origin !== "string") throw invalidRequest("origin is required");
          const url = await options.tailscale.openRoute(body.origin);
          if (!url) return sendProblem(res, 409, new Error("Tailscale is not running"));
          res.setHeader("cache-control", "no-store");
          return sendJson(res, 200, { url });
        }
        try {
          const devices = await options.tailscale.discover(scope.signal);
          res.setHeader("cache-control", "no-store");
          return sendJson(res, 200, { devices });
        } catch (error) {
          if (scope.signal.aborted) throw error;
          return sendProblem(res, 409, error);
        }
      }

      if (method === "GET" && p === "/api/v1/host/registry") {
        return hostRegistryResponder(req, res, host.registry());
      }

      if (method === "GET" && p === "/api/v1/pi/registry") {
        return piRegistryResponder(req, res, await sessions.piRegistry(scope.signal));
      }

      const interactionTicketMatch = p.match(
        /^\/api\/v1\/sessions\/([^/]+)\/tool-interactions\/([^/]+)\/stream-ticket$/,
      );
      if (interactionTicketMatch && method === "POST") {
        const body = await readBody(req, scope.signal, 4096);
        const identity = {
          sessionId: safeDecode(interactionTicketMatch[1]!),
          executionId: safeDecode(interactionTicketMatch[2]!),
          runtimeId: typeof body.runtimeId === "string" ? body.runtimeId : "",
          toolCallId: typeof body.toolCallId === "string" ? body.toolCallId : "",
        };
        const ticket = await toolInteractions.issueTicket(identity, toolInteractionAuthScope(authToken));
        res.setHeader("cache-control", "no-store");
        return sendJson(res, 200, ticket);
      }

      if (p === '/api/v1/pi/reasoning/config') {
        if (method === 'GET') return sendJson(res, 200, await reasoningTranslations.getConfig());
        if (method === 'POST') return sendJson(res, 200, await reasoningTranslations.setConfig(await readBody(req, scope.signal, 4096)));
      }
      if (method === 'POST' && p === '/api/v1/pi/reasoning/reading') {
        const reading = translationReading(await readBody(req, scope.signal, 4096));
        if (reading.active) await sessions.sessionQuery(reading.sessionId, 'branch.get', { limit: 1, maxBytes: 4096 }, scope.signal);
        await reasoningTranslations.reading(reading);
        return sendJson(res, 200, { ok: true });
      }
      if (method === "POST" && p === "/api/v1/pi/reasoning/translate") {
        let subscription: Awaited<ReturnType<ReasoningTranslations['subscribe']>> | undefined;
        let latest: ReasoningTranslationSnapshot | undefined;
        let writing = false;
        let finish = () => {};
        const closed = new Promise<void>(resolve => { finish = resolve; });
        const onAbort = () => { subscription?.detach(); finish(); };
        scope.signal.addEventListener('abort', onAbort, { once: true });
        const flush = async () => {
          if (writing) return;
          writing = true;
          try {
            while (latest && !scope.signal.aborted && !res.destroyed && !res.writableEnded) {
              const snapshot = latest; latest = undefined;
              if (!res.headersSent) {
                res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store, no-transform' });
                res.flushHeaders();
              }
              if (!res.write(JSON.stringify({ snapshot }) + '\n')) await once(res, 'drain', { signal: scope.signal });
            }
          } catch { onAbort(); }
          finally { writing = false; }
        };
        try {
          const intent = translationIntent(await readBody(req, scope.signal, 4096));
          scope.signal.throwIfAborted();
          subscription = await reasoningTranslations.subscribe(intent, snapshot => {
            if (scope.signal.aborted) throw new Error('Translation demand detached');
            latest = snapshot;
            void flush();
          }, () => { if (!res.destroyed && !res.writableEnded) res.end(); finish(); });
          if (scope.signal.aborted) onAbort();
          await closed;
        } catch {
          if (!res.destroyed && !res.writableEnded) {
            if (res.headersSent) res.end('{"error":true}\n');
            else sendJson(res, 400, { error: true });
          }
        } finally {
          subscription?.detach();
          scope.signal.removeEventListener('abort', onAbort);
        }
        return;
      }

      const piCommandMatch = p.match(/^\/api\/v1\/pi\/commands\/([^/]+)$/);
      if (piCommandMatch && method === "POST") {
        const body = await readBody(req, scope.signal, MAX_PROMPT_BODY_BYTES);
        const name = safeDecode(piCommandMatch[1]!);
        const data = await sessions.executeGlobalCommand(
          name,
          body,
          { signal: scope.signal },
        );
        return sendJson(res, 200, { data: data ?? null });
      }

      const piSessionCommandMatch = p.match(
        /^\/api\/v1\/pi\/sessions\/([^/]+)\/commands\/([^/]+)$/,
      );
      if (piSessionCommandMatch && method === "POST") {
        const body = await readBody(req, scope.signal, MAX_PROMPT_BODY_BYTES);
        const sessionId = safeDecode(piSessionCommandMatch[1]!);
        const name = safeDecode(piSessionCommandMatch[2]!);
        const id = typeof body.id === "string" && body.id ? body.id : undefined;
        const result = await sessions.executeSessionCommand(
          sessionId,
          name,
          commandParams(body),
          id,
          { signal: scope.signal },
        );
        if (isSubmittedCommand(result)) {
          void result.promise.catch(() => undefined);
          return sendJson(res, 202, { command: result.record });
        }
        return sendJson(res, 200, { data: result ?? null });
      }

      const commandMatch = p.match(/^\/api\/v1\/host\/commands\/([^/]+)$/);
      if (commandMatch && method === "GET") {
        const data = await host.execute(
          "commands.get",
          { id: safeDecode(commandMatch[1]!) },
          { signal: scope.signal, terminalOwner: terminalOwnerFromRequest(req) },
        );
        return sendJson(res, 200, data ?? null);
      }
      if (commandMatch && method === "POST") {
        const name = safeDecode(commandMatch[1]!);
        const body = await readBody(
          req,
          scope.signal,
          hostCommandBodyLimit(name) ?? MAX_PROMPT_BODY_BYTES,
        );
        const data = await host.execute(name, commandParams(body) ?? {}, {
          signal: scope.signal,
          terminalOwner: terminalOwnerFromRequest(req),
        });
        if (name === 'models.providers.save' || name === 'models.providers.delete') {
          // A cold management-only backend may not have a worker models.yml watcher yet.
          hub.publish({ kind: 'server', id: 'server' }, 'models.updated', { command: name });
        }
        return sendJson(res, 200, { data: data ?? null });
      }

      const allowedMethods = allowedMethodsForPath(p);
      if (allowedMethods) {
        res.setHeader("allow", allowedMethods);
        return sendProblem(
          res,
          405,
          Object.assign(new Error("method not allowed"), {
            code: "METHOD_NOT_ALLOWED",
          }),
        );
      }
      return sendProblem(
        res,
        404,
        Object.assign(new Error("not found"), { code: "NOT_FOUND" }),
      );
    } catch (error) {
      if (res.destroyed || res.writableEnded) return;
      // 主动拒绝读取仍须交付 413/503 并关闭连接，不能当作客户端取消而吞掉响应。
      const tooLarge =
        !!error &&
        typeof error === "object" &&
        "bodyTooLarge" in error &&
        error.bodyTooLarge === true;
      if (scope.signal.aborted && !tooLarge) return;
      if (tooLarge) res.setHeader("connection", "close");
      const status = statusForError(error);
      return sendProblem(res, status, error);
    } finally {
      scope.cleanup();
    }
  });

  // 弱网/隧道下长开连接省重复 TCP（+TLS）握手的多个 RTT；Node 默认仅 5s。
  // headersTimeout 须大于 keepAliveTimeout，否则空闲连接会被先行收掉。
  server.keepAliveTimeout = 60_000;
  server.headersTimeout = 65_000;
  registerToolInteractionProxy(server, toolInteractions);
  return {
    server,
    eventHub: hub,
    sessionHost: sessions,
    supervisor,
    terminals,
    toolInteractions,
    dispose: async () => {
      if (disposal) return disposal;
      disposal = (async () => {
        // 活跃终端流是 HTTP upgrade 连接：先终结终端让它们的流自然收尾，
        // 再等 server.close()。反过来的顺序会互相吊住——杀终端的 dispose 排在
        // 等待之后，而等待又在等终端流结束（Windows CI 上实测挂死 8 分钟）。
        // shutdown() 同步杀终端，真实 PTY 退出稍后才兑现；等真实 PTY 退出后再释放 supervisor，避免孤儿进程。
        // 立即挂 catch，避免 10s 超时在被 await 前变成未处理拒绝。
        toolInteractions.dispose();
        const terminalsDown = terminals.shutdown().catch((error) => {
          console.error("[ompiui-server] owned terminals did not exit cleanly", error);
        });
        await reasoningTranslations.dispose();
        await closeHttpServer();
        await watcher.dispose();
        sessions.dispose();
        await terminalsDown;
        await supervisor.dispose();
      })();
      return disposal;
    },
  };
}

function allowedMethodsForPath(pathname: string): string | undefined {
  if (pathname === UI_HISTORY_PATH || pathname === '/api/v1/pi/reasoning/config') return 'GET, POST';
  if (
    pathname === "/api/v1/host/health" ||
    pathname === "/api/v1/host/omp-runtime" ||
    pathname === "/api/v1/host/share" ||
    pathname === "/api/v1/host/tunnel" ||
    pathname === "/api/v1/host/network" ||
    pathname === "/api/v1/host/pair/invite" ||
    /^\/api\/v1\/host\/pair\/invite\/[^/]+$/.test(pathname) ||
    pathname === "/api/v1/host/tailscale" ||
    pathname === "/api/v1/host/registry" ||
    pathname === "/api/v1/pi/registry"
  )
    return "GET";
  if (
    pathname === "/api/v1/host/shutdown" ||
    pathname === "/api/v1/pi/reasoning/translate" ||
    pathname === '/api/v1/pi/reasoning/reading' ||
    pathname === "/api/v1/host/pair/redeem" ||
    pathname === "/api/v1/host/tailscale/install" ||
    pathname === "/api/v1/host/tailscale/login" ||
    pathname === "/api/v1/host/tailscale/disconnect" ||
    pathname === "/api/v1/host/tailscale/route" ||
    pathname === "/api/v1/host/tailscale/discover"
  )
    return "POST";
  if (
    /^\/api\/v1\/sessions\/[^/]+\/tool-interactions\/[^/]+\/stream-ticket$/.test(pathname) ||
    /^\/api\/v1\/pi\/commands\/[^/]+$/.test(pathname) ||
    /^\/api\/v1\/pi\/sessions\/[^/]+\/commands\/[^/]+$/.test(pathname)
  )
    return "POST";
  if (/^\/api\/v1\/host\/commands\/[^/]+$/.test(pathname)) return "GET, POST";
  return undefined;
}

function pairInviteInfo(invite: {
  id: string;
  secret: string;
  code: string;
  expiresAt: number;
  redeemed: boolean;
}): PairInviteInfo {
  return {
    id: invite.id,
    code: invite.code,
    pair: `${invite.id}.${invite.secret}`,
    expiresAt: invite.expiresAt,
    redeemed: invite.redeemed,
  };
}

function pairErrorStatus(reason: PairRedeemFailure): number {
  switch (reason) {
    case "USED":
      return 409;
    case "RATE_LIMITED":
      return 429;
    default:
      return 400;
  }
}

export function statusForError(error: unknown): number {
  if (error instanceof PathSafetyError) {
    return error.code === "INVALID_REQUEST" ? 400 : 403;
  }
  const code =
    error && typeof error === "object" && "code" in error
      ? String(error.code)
      : "INTERNAL";
  switch (code) {
    case "INVALID_REQUEST":
    case "STALE_CURSOR":
      return 400;
    case "UNAUTHORIZED":
    case "AUTH_REQUIRED":
      return 401;
    case "FORBIDDEN":
    case "PATH_OUTSIDE_WORKSPACE":
    case "SYMLINK_ESCAPE":
    case "PROJECT_TRUST_REQUIRED":
    case "IMAGE_APPROVAL_REQUIRED":
    case "PERMISSION_DENIED":
      return 403;
    case "NOT_FOUND":
    case "UNKNOWN_COMMAND":
    case "SESSION_NOT_FOUND":
    case "WORKSPACE_NOT_FOUND":
    case "TERMINAL_NOT_FOUND":
    case "FILE_NOT_FOUND":
      return 404;
    case "TERMINAL_CURSOR_EXPIRED":
      return 409;
    case "TERMINAL_EXITED":
      return 409;
    case "TERMINAL_LIMIT_REACHED":
    case "TERMINAL_START_FAILED":
      return 503;
    case "FILE_TOO_LARGE":
    case "GIT_OUTPUT_LIMIT":
      return 413;
    case "UNSUPPORTED_IMAGE_TYPE":
      return 415;
    case "GIT_TIMEOUT":
      return 504;
    case "GIT_BASE_NOT_FOUND":
    case "EXTENSION_UI_CANCELLED":
      return 409;
    case "EXTENSION_UI_TUI_ONLY":
      return 501;
    case "HOST_CALL_TIMEOUT":
      return 504;
    case "REGISTRY_UNAVAILABLE":
    case "RATE_LIMITED":
    case "DRIVER_UNAVAILABLE":
    case "OMP_VERSION_PROBE_FAILED":
    case "WORKER_RESULT_UNKNOWN":
      return 503;
    case "METHOD_NOT_ALLOWED":
      return 405;
    case "SESSION_BUSY":
    case "SESSION_READ_ONLY":
    case "WORKSPACE_BUSY":
    case "COMMAND_ALREADY_ACCEPTED":
    case "FILE_CONFLICT":
    case "FILE_CHANGED":
    case "SESSION_CONFLICT":
    case "SESSION_IDENTITY_MISMATCH":
    case "RUNTIME_REPLACED":
    case "RUNTIME_CLOSING":
    case "WORKSPACE_REPLACED":
    case "STALE_REVISION":
    case "SYNC_SNAPSHOT_EXPIRED":
      return 409;
    case "CAPABILITY_DISABLED":
      return 501;
    default:
      return 500;
  }
}
