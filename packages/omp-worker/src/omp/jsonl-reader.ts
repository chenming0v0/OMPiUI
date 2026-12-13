import { open } from "node:fs/promises";
import { createHash } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { isJsonObject, type JsonObject } from "@ompiui/protocol";

export interface JsonlPosition {
  offset: number;
  size: number;
  modified: number;
  changed: number;
  fingerprint: string;
  inode: number;
  device: number;
}

/** 只扫描新读入的块；完整行才拼接一次，避免长行反复全缓冲扫描。 */
export async function* jsonlEntries(
  file: FileHandle,
  start: number,
  size: number,
): AsyncGenerator<{
  entry: unknown;
  bytes: number;
  newline: boolean;
  valid: boolean;
}> {
  const decoder = new StringDecoder("utf8");
  const buffer = Buffer.alloc(64 * 1024);
  let fragments: string[] = [];
  let bytes = 0;
  let offset = start;
  while (offset < size) {
    const read = await file.read(
      buffer,
      0,
      Math.min(buffer.length, size - offset),
      offset,
    );
    if (!read.bytesRead) break;
    offset += read.bytesRead;
    const parts = decoder.write(buffer.subarray(0, read.bytesRead)).split("\n");
    for (let index = 0; index < parts.length; index++) {
      fragments.push(parts[index]!);
      bytes += Buffer.byteLength(parts[index]!);
      if (bytes > 64 * 1024 * 1024)
        throw Object.assign(new Error("session line exceeds 64 MiB"), {
          code: "FILE_TOO_LARGE",
        });
      if (index === parts.length - 1) continue;
      const line = fragments.join("");
      let entry: unknown;
      let valid = true;
      try {
        entry = JSON.parse(line);
      } catch {
        valid = false;
      }
      yield { entry, bytes: bytes + 1, newline: true, valid };
      fragments = [];
      bytes = 0;
    }
  }
  const tail = decoder.end();
  fragments.push(tail);
  bytes += Buffer.byteLength(tail);
  if (bytes) {
    const line = fragments.join("");
    let entry: unknown;
    let valid = true;
    try {
      entry = JSON.parse(line);
    } catch {
      valid = false;
    }
    yield { entry, bytes, newline: false, valid };
  }
}

/** 固定头改变、原地改写或截短时重读；追加时仅解析新完整行。
 * 冷扫/重置一遍流式读同时算 sha256 与分类交付；增量先验 inode/device
 * 并比旧前缀指纹，命中才对 [previous.offset, stat.size) 单次分类消费，
 * 不一致回绕全量重读。 */
export async function scanJsonl(
  path: string,
  previous: JsonlPosition | undefined,
  consume: (entry: JsonObject, reset: boolean, hintType?: string) => void,
  onReset: () => void,
  classify?: (hintType: string | undefined) => boolean,
): Promise<JsonlPosition> {
  const file = await open(path, "r");
  try {
    const stat = await file.stat();
    if (
      previous &&
      previous.size === stat.size &&
      previous.modified === stat.mtimeMs &&
      previous.changed === stat.ctimeMs &&
      previous.inode === stat.ino &&
      previous.device === stat.dev
    )
      return previous;
    const sameFile = !!previous && previous.inode === stat.ino && previous.device === stat.dev;
    let lines = 0;
    const deliver = (lineBytes: Buffer, hintType: string | undefined, reset: boolean) => {
      if (classify && !classify(hintType)) return;
      const decoded = decodedLine(lineBytes);
      if (decoded) consume(decoded, reset, hintType);
      lines += 1;
    };
    if (previous && sameFile && stat.size > previous.size) {
      // 增量：只流式哈希旧前缀验明追加，命中后单次消费尾部（块内定界，不重读前缀交付）。
      const hash = createHash("sha256");
      const buffer = Buffer.alloc(256 * 1024);
      let hashed = 0;
      while (hashed < previous.size) {
        const read = await file.read(buffer, 0, Math.min(buffer.length, previous.size - hashed), hashed);
        if (!read.bytesRead) throw new Error("Session changed during history fingerprint read");
        hash.update(buffer.subarray(0, read.bytesRead));
        hashed += read.bytesRead;
      }
      const prefixOk = hash.copy().digest("hex") === previous.fingerprint;
      if (prefixOk) {
        // 尾部哈希与分类在同一次范围读内完成，不重读前缀。
        const tailHash = hash;
        let offset = previous.offset;
        const tailBuffer = Buffer.alloc(256 * 1024);
        let readAt = previous.size;
        let fragments: Buffer[] = [];
        let lineBytesCount = 0;
        if (previous.offset < previous.size) {
          const pending = Buffer.alloc(previous.size - previous.offset);
          const { bytesRead } = await file.read(pending, 0, pending.length, previous.offset);
          if (bytesRead) {
            fragments.push(pending.subarray(0, bytesRead));
            lineBytesCount += bytesRead;
            if (lineBytesCount > 64 * 1024 * 1024) throw Object.assign(new Error('session line exceeds 64 MiB'), { code: 'FILE_TOO_LARGE' });
          }
        }
        const flushTail = (newline: boolean): boolean => {
          if (!newline) {
            if (!lineBytesCount) return false;
            const line = fragments.length === 1 ? fragments[0]! : Buffer.concat(fragments);
            try { JSON.parse(line.toString("utf8")); } catch {
              fragments = []; lineBytesCount = 0; return false;
            }
            deliver(line, classifiedType(line), false);
            const total = lineBytesCount;
            fragments = []; lineBytesCount = 0;
            offset += total;
            return true;
          }
          if (lineBytesCount > 64 * 1024 * 1024)
            throw Object.assign(new Error("session line exceeds 64 MiB"), { code: "FILE_TOO_LARGE" });
          const line = fragments.length === 1 ? fragments[0]! : Buffer.concat(fragments);
          deliver(line, classifiedType(line), false);
          fragments = [];
          const total = lineBytesCount;
          lineBytesCount = 0;
          offset += total + 1;
          return true;
        };
        while (readAt < stat.size) {
          const read = await file.read(tailBuffer, 0, Math.min(tailBuffer.length, stat.size - readAt), readAt);
          if (!read.bytesRead) break;
          const chunk = Buffer.from(tailBuffer.subarray(0, read.bytesRead));
          tailHash.update(chunk);
          readAt += read.bytesRead;
          let at = 0;
          for (;;) {
            const newlineAt = chunk.indexOf(0x0a, at);
            if (newlineAt < 0) {
              if (at < chunk.length) {
                fragments.push(Buffer.from(chunk.subarray(at)));
                lineBytesCount += chunk.length - at;
            if (lineBytesCount > 64 * 1024 * 1024) throw Object.assign(new Error('session line exceeds 64 MiB'), { code: 'FILE_TOO_LARGE' });
              }
              break;
            }
            const segment = chunk.subarray(at, newlineAt);
            fragments.push(segment.length ? Buffer.from(segment) : Buffer.alloc(0));
            lineBytesCount += segment.length;
          if (lineBytesCount > 64 * 1024 * 1024) throw Object.assign(new Error('session line exceeds 64 MiB'), { code: 'FILE_TOO_LARGE' });
            flushTail(true);
            if (lines % 128 === 0 && lines) await yieldTurn();
            at = newlineAt + 1;
          }
        }
        flushTail(false);
        return {
          offset,
          size: stat.size,
          modified: stat.mtimeMs,
          changed: stat.ctimeMs,
          fingerprint: tailHash.digest("hex"),
          inode: stat.ino,
          device: stat.dev,
        };
      }
      // 前缀不符：回绕全量重读（罕见）。
      onReset();
      return await finishFullScan(file, stat, deliver, () => { lines += 1; });
    }
    // 冷扫/换文件/截短：reset 一遍流式交付。
    onReset();
    return await finishFullScan(file, stat, deliver, () => { lines += 1; });
  } finally {
    await file.close();
  }
}

/** 全量一遍：同一块更新 sha256 并按字节定界交付完整行；返回新 position。 */
async function finishFullScan(
  file: FileHandle,
  stat: { size: number; mtimeMs: number; ctimeMs: number; ino: number; dev: number },
  deliver: (lineBytes: Buffer, hintType: string | undefined, reset: boolean) => void,
  onLine: () => void,
): Promise<JsonlPosition> {
  const hash = createHash("sha256");
  const buffer = Buffer.alloc(256 * 1024);
  let offset = 0;
  let fragments: Buffer[] = [];
  let lineBytesCount = 0;
  let lines = 0;
  const flush = (newline: boolean): boolean => {
    if (!newline) {
      if (!lineBytesCount) return false;
      const line = fragments.length === 1 ? fragments[0]! : Buffer.concat(fragments);
      try { JSON.parse(line.toString("utf8")); } catch {
        fragments = []; lineBytesCount = 0; return false;
      }
      deliver(line, classifiedType(line), true);
      lines += 1; onLine();
      const total = lineBytesCount;
      fragments = []; lineBytesCount = 0;
      offset += total;
      return true;
    }
    if (lineBytesCount > 64 * 1024 * 1024)
      throw Object.assign(new Error("session line exceeds 64 MiB"), { code: "FILE_TOO_LARGE" });
    const line = fragments.length === 1 ? fragments[0]! : Buffer.concat(fragments);
    deliver(line, classifiedType(line), true);
    lines += 1; onLine();
    fragments = [];
    const total = lineBytesCount;
    lineBytesCount = 0;
    offset += total + 1;
    return true;
  };
  let readAt = 0;
  while (readAt < stat.size) {
    const read = await file.read(buffer, 0, Math.min(buffer.length, stat.size - readAt), readAt);
    if (!read.bytesRead) break;
    const chunk = Buffer.from(buffer.subarray(0, read.bytesRead));
    hash.update(chunk);
    readAt += read.bytesRead;
    let at = 0;
    for (;;) {
      const newlineAt = chunk.indexOf(0x0a, at);
      if (newlineAt < 0) {
        if (at < chunk.length) {
          fragments.push(Buffer.from(chunk.subarray(at)));
          lineBytesCount += chunk.length - at;
            if (lineBytesCount > 64 * 1024 * 1024) throw Object.assign(new Error('session line exceeds 64 MiB'), { code: 'FILE_TOO_LARGE' });
        }
        break;
      }
      const segment = chunk.subarray(at, newlineAt);
      fragments.push(segment.length ? Buffer.from(segment) : Buffer.alloc(0));
      lineBytesCount += segment.length;
          if (lineBytesCount > 64 * 1024 * 1024) throw Object.assign(new Error('session line exceeds 64 MiB'), { code: 'FILE_TOO_LARGE' });
      flush(true);
      if (lines % 128 === 0 && lines) await yieldTurn();
      at = newlineAt + 1;
    }
  }
  flush(false);
  return {
    offset,
    size: stat.size,
    modified: stat.mtimeMs,
    changed: stat.ctimeMs,
    fingerprint: hash.digest("hex"),
    inode: stat.ino,
    device: stat.dev,
  };
}
/** 仅顶层对象首字段为明文 "type":"..." 时返回类型串；其余（含嵌套 type、键序非首）
 * 返回 undefined，调用方必须回退全 parse。引号在 JSON 字符串内必转义，故字面
 * `"type"` 不可伪造；但首个命中可能是嵌套对象的 type（#259），故只认首字段。 */
function classifiedType(line: Buffer): string | undefined {
  const head = line.length <= 256 ? line : line.subarray(0, 256);
  const text = head.toString("utf8");
  let i = 0;
  while (i < text.length && (text.charCodeAt(i) === 0x20 || text.charCodeAt(i) === 0x09)) i++;
  if (text.charCodeAt(i) !== 0x7b) return undefined;
  i++;
  while (i < text.length && (text.charCodeAt(i) === 0x20 || text.charCodeAt(i) === 0x09)) i++;
  if (!text.startsWith('"type"', i)) return undefined;
  i += 6;
  while (i < text.length && (text.charCodeAt(i) === 0x20 || text.charCodeAt(i) === 0x09)) i++;
  if (text.charCodeAt(i) !== 0x3a) return undefined;
  i++;
  while (i < text.length && (text.charCodeAt(i) === 0x20 || text.charCodeAt(i) === 0x09)) i++;
  if (text.charCodeAt(i) !== 0x22) return undefined;
  const end = text.indexOf('"', i + 1);
  if (end < 0) return undefined;
  return text.slice(i + 1, end);
}
function decodedLine(line: Buffer): JsonObject | undefined {
  try {
    const parsed: unknown = JSON.parse(line.toString("utf8"));
    return isJsonObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export async function mapLimited<T, R>(
  items: readonly T[],
  work: (item: T) => Promise<R>,
  concurrency = 8,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      for (;;) {
        const index = next++;
        if (index >= items.length) return;
        results[index] = await work(items[index]!);
      }
    }),
  );
  return results;
}
