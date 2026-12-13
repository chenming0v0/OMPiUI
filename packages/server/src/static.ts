import { createReadStream, existsSync, realpathSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { extname, join, normalize, resolve, sep } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createGzip } from "node:zlib";
import { pipeline } from "node:stream";
import { selectHttpEncoding, compressHttpJson, type HttpContentEncoding } from "./http-output.js";

/**
 * Static hosting for the web client — lets a browser (desktop or phone) hit
 * the server directly. API routes stay under /api; everything else falls back
 * to index.html so the SPA router keeps working on refresh.
 */

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".map": "application/json",
  ".webmanifest": "application/manifest+json",
};

function contentType(path: string): string {
  return MIME_TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";
}

// Bounded compressed-result cache: at most 8 MiB of compressed buffers
// and at most 64 entries, keyed by path+size+mtime+encoding so a changed
// file never serves stale bytes. Insertion-order eviction; entries larger
// than the byte cap are served but never stored. Compression itself is
// async (single-flight per key, at most 4 flights in total) so a cold
// cache never blocks the event loop or spawns unbounded concurrent
// reads/compressions on first-open chunk bursts; excess requests use the
// streaming finish path. Files above the cacheable size stream.
const COMPRESSED_CACHE_MAX_BYTES = 8 * 1024 * 1024;
const COMPRESSED_CACHE_MAX_ENTRIES = 64;
const COMPRESSED_CACHE_MAX_FILE_BYTES = 8 * 1024 * 1024;
const compressedCache = new Map<string, Buffer>();
let compressedCacheBytes = 0;
const compressedFlights = new Map<string, Promise<Buffer | undefined>>();
const COMPRESSED_MAX_FLIGHTS = 4;

function cachePutCompressed(key: string, value: Buffer): void {
  if (value.length > COMPRESSED_CACHE_MAX_BYTES) return;
  const previous = compressedCache.get(key);
  if (previous) {
    compressedCacheBytes -= previous.length;
    compressedCache.delete(key);
  }
  while (
    compressedCache.size >= COMPRESSED_CACHE_MAX_ENTRIES ||
    compressedCacheBytes + value.length > COMPRESSED_CACHE_MAX_BYTES
  ) {
    const oldest = compressedCache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    compressedCacheBytes -= compressedCache.get(oldest)!.length;
    compressedCache.delete(oldest);
  }
  compressedCache.set(key, value);
  compressedCacheBytes += value.length;
}

/** Resolve a URL path inside root; returns undefined for traversal attempts. */
export function resolveStaticPath(
  root: string,
  urlPath: string,
): string | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return undefined;
  }
  if (decoded.includes("\0")) return undefined;
  const absolute = resolve(root, `.${normalize(decoded)}`);
  const rootWithSep = resolve(root) + sep;
  if (absolute !== resolve(root) && !absolute.startsWith(rootWithSep))
    return undefined;
  return absolute;
}

export interface StaticServer {
  /** True when the request was handled (file or SPA fallback served). */
  serve(req: IncomingMessage, res: ServerResponse, urlPath: string): boolean;
}

export function createStaticServer(root: string): StaticServer | undefined {
  const indexHtml = join(root, "index.html");
  if (!existsSync(indexHtml)) return undefined;
  const canonicalRoot = realpathSync.native(root);
  const canonicalIndex = realpathSync.native(indexHtml);

  const isInsideRoot = (candidate: string): boolean => {
    const rootWithSep = canonicalRoot.endsWith(sep)
      ? canonicalRoot
      : canonicalRoot + sep;
    return candidate === canonicalRoot || candidate.startsWith(rootWithSep);
  };

  if (!isInsideRoot(canonicalIndex)) return undefined;

  const sendFile = (
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    headOnly: boolean,
    cache: boolean,
  ): boolean => {
    const stat = statSync(path);
    const compressible =
      !req.headers.range &&
      /\.(html|[cm]?js|css|json|svg|map|webmanifest|wasm)$/.test(path) &&
      stat.size >= 1024;
    const encoding: HttpContentEncoding | undefined = compressible
      ? selectHttpEncoding(req.headers["accept-encoding"])
      : undefined;
    const oversized = stat.size > COMPRESSED_CACHE_MAX_FILE_BYTES;
    const cacheKey = encoding && !oversized
      ? `${path}|${stat.size}|${stat.mtimeMs}|${encoding}`
      : undefined;
    const hit = cacheKey ? compressedCache.get(cacheKey) : undefined;
    let flight = cacheKey ? compressedFlights.get(cacheKey) : undefined;
    const overflow = !hit && !flight && compressedFlights.size >= COMPRESSED_MAX_FLIGHTS;
    // 超出整文件预算时只允许流式 gzip 或原文；不能用首选 br 标记降级响应。
    const acceptsGzip = encoding === "gzip" || (encoding === "br" &&
      selectHttpEncoding((req.headers["accept-encoding"] ?? "") + ", br;q=0") === "gzip");
    const streaming = oversized || overflow;
    const selected = streaming ? (acceptsGzip ? "gzip" : undefined) : encoding;
    const coldHead = headOnly && !hit && !streaming && !!encoding;
    const etagFor = (variant: HttpContentEncoding | "gzip-stream" | undefined): string =>
      `W/"${stat.size.toString(16)}-${stat.mtimeMs.toString(16)}${variant === "gzip-stream" ? "-gzip-gzip" : variant ? `-${variant}` : ""}"`;
    const etag = etagFor(oversized && selected === "gzip" ? "gzip-stream" : selected);
    const identity = etagFor(undefined);
    const headers: Record<string, string | number> = {
      "content-type": contentType(path),
      "cache-control": cache
        ? "public, max-age=31536000, immutable"
        : "no-cache",
      etag,
      "last-modified": stat.mtime.toUTCString(),
      vary: "Accept-Encoding",
      "accept-ranges": "bytes",
    };
    // 在读盘前复验当前变体，也接受旧的单后缀 gzip 标签和曾因并发限制降级的变体。
    const ifNoneMatch = req.headers["if-none-match"]?.split(",").map(value => value.trim());
    const matched = ifNoneMatch && [
      etag,
      encoding === "br" && !oversized ? etagFor("br") : undefined,
      acceptsGzip ? etagFor("gzip") : undefined,
      identity,
    ].find(tag => tag && ifNoneMatch.includes(tag));
    const ims = req.headers["if-modified-since"];
    if (matched || ifNoneMatch?.includes("*") || (!ifNoneMatch && ims && stat.mtimeMs < Date.parse(ims) + 1000)) {
      headers.etag = matched ?? etag;
      if (headers.etag !== identity && (matched || !coldHead))
        headers["content-encoding"] = headers.etag === etagFor("br") ? "br" : "gzip";
      res.writeHead(304, headers);
      res.end();
      return true;
    }
    if (res.destroyed || res.headersSent) return true;
    let start = 0;
    let end = stat.size - 1;
    let status = 200;
    if (
      req.headers.range &&
      (!req.headers["if-range"] ||
        req.headers["if-range"] === headers["last-modified"])
    ) {
      if (req.headers.range.includes(",")) {
        const rawRanges = req.headers.range.slice("bytes=".length).split(",");
        let malformed = !req.headers.range.startsWith("bytes=");
        const ranges = rawRanges.map(part => {
          const match = /^(\d*)-(\d*)$/.exec(part.trim());
          if (!match || (!match[1] && !match[2])) {
            malformed = true;
            return undefined;
          }
          const start = match[1] ? Number(match[1]) : Math.max(0, stat.size - Number(match[2]));
          const end = match[1] && match[2] ? Math.min(stat.size - 1, Number(match[2])) : stat.size - 1;
          return start <= end && start < stat.size ? { start, end } : undefined;
        }).filter((range): range is { start: number; end: number } => !!range);
        if (malformed || ranges.length === 0 || rawRanges.length > 16) {
          res.writeHead(416, { ...headers, "content-range": `bytes */${stat.size}` });
          res.end();
          return true;
        }
        const boundary = `ompiui-${Math.random().toString(16).slice(2)}`;
        const parts = ranges
          .sort((a, b) => a.start - b.start)
          .reduce<Array<{ start: number; end: number }>>((merged, range) => {
            const previous = merged.at(-1);
            if (previous && range.start <= previous.end) {
              previous.end = Math.max(previous.end, range.end);
            } else {
              merged.push({ ...range });
            }
            return merged;
          }, []);
        const partHeaders = parts.map(range => `--${boundary}\r\nContent-Type: ${contentType(path)}\r\nContent-Range: bytes ${range.start}-${range.end}/${stat.size}\r\n\r\n`);
        const length = parts.reduce((total, range, index) => total + Buffer.byteLength(partHeaders[index]!) + range.end - range.start + 1 + 2, 0) + Buffer.byteLength(`--${boundary}--\r\n`);
        res.writeHead(206, { ...headers, "content-type": `multipart/byteranges; boundary=${boundary}`, "content-length": length });
        if (headOnly) {
          res.end();
          return true;
        }
        pipeline(async function* (options: { signal?: AbortSignal } = {}) {
          const signal = options.signal!;
          for (let index = 0; index < parts.length; index++) {
            signal.throwIfAborted();
            yield partHeaders[index]!;
            signal.throwIfAborted();
            const range = parts[index]!;
            const source = createReadStream(path, { start: range.start, end: range.end, signal });
            try {
              yield* source;
            } finally {
              source.destroy();
            }
            yield "\r\n";
          }
          signal.throwIfAborted();
          yield `--${boundary}--\r\n`;
        }, res, error => {
          if (error) res.destroy(error);
        });
        return true;
      }
      const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
      if (!range || (!range[1] && !range[2])) {
        res.writeHead(416, {
          ...headers,
          "content-range": `bytes */${stat.size}`,
        });
        res.end();
        return true;
      }
      start = range[1]
        ? Number(range[1])
        : Math.max(0, stat.size - Number(range[2]));
      end = range[1] && range[2] ? Math.min(end, Number(range[2])) : end;
      if (start > end || start >= stat.size) {
        res.writeHead(416, {
          ...headers,
          "content-range": `bytes */${stat.size}`,
        });
        res.end();
        return true;
      }
      status = 206;
      headers["content-range"] = `bytes ${start}-${end}/${stat.size}`;
    }
    const finish = (compressed?: Buffer): void => {
      if (res.destroyed || res.headersSent) return;
      // 冷 HEAD 使用 GET 的弱标签，不为确定编码和长度启动压缩。
      // 压缩失败或无收益的 GET 则按实际发送的原文设置验证标签。
      const servedEncoding = compressed || streaming ? selected : undefined;
      if (servedEncoding) headers["content-encoding"] = servedEncoding;
      else if (!coldHead) {
        headers.etag = identity;
        headers["content-length"] = Math.max(0, end - start + 1);
      }
      if (compressed) headers["content-length"] = compressed.length;
      res.writeHead(status, headers);
      if (headOnly || compressed) {
        res.end(headOnly ? undefined : compressed);
        return;
      }
      const source = createReadStream(path, stat.size ? { start, end } : undefined);
      const failed = (error: NodeJS.ErrnoException | null) => {
        if (error) res.destroy(error);
      };
      if (servedEncoding === "gzip") pipeline(source, createGzip(), res, failed);
      else pipeline(source, res, failed);
    };
    if (!encoding || !cacheKey || streaming || coldHead) {
      finish();
      return true;
    }
    if (hit) {
      // FIFO 命中刷新序：热点条目不因插入序淘汰而被误逐（键/字节预算不变）。
      compressedCache.delete(cacheKey);
      compressedCache.set(cacheKey, hit);
      finish(hit);
      return true;
    }
    if (!flight) {
      flight = (async (): Promise<Buffer | undefined> => {
        try {
          const raw = await readFile(path);
          const result = await compressHttpJson(raw, encoding, 4);
          if (result.length < stat.size) {
            cachePutCompressed(cacheKey, result);
            return result;
          }
        } catch {
          return undefined;
        }
        return undefined;
      })();
      compressedFlights.set(cacheKey, flight);
      void flight.finally(() => {
        if (compressedFlights.get(cacheKey) === flight) compressedFlights.delete(cacheKey);
      });
    }
    void flight
      .then(finish, () => finish())
      .catch((error: unknown) => res.destroy(error instanceof Error ? error : undefined));
    return true;
  };

  return {
    serve(req, res, urlPath) {
      const headOnly = req.method === "HEAD";
      const resolved = resolveStaticPath(root, urlPath);
      if (resolved) {
        let isFile = false;
        try {
          isFile = statSync(resolved).isFile();
        } catch {
          isFile = false;
        }
        if (isFile) {
          let physicalPath: string;
          try {
            physicalPath = realpathSync.native(resolved);
          } catch {
            return false;
          }
          if (!isInsideRoot(physicalPath)) return false;
          const fingerprinted =
            /[.-][0-9a-zA-Z_-]{8,}\.(js|css|woff2?|png|jpg|svg|webp|mjs|jpeg|gif|ico)$/.test(
              physicalPath,
            ) || /[\\/]assets[\\/][^\\/]+-[0-9a-zA-Z_-]{8}\.wasm$/.test(physicalPath);
          return sendFile(req, res, physicalPath, headOnly, fingerprinted);
        }
      }
      // SPA fallback：客户端路由的路径都回 index.html
      if (!extname(urlPath)) {
        return sendFile(req, res, canonicalIndex, headOnly, false);
      }
      return false;
    },
  };
}
