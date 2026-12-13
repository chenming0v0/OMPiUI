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
 * 指纹在同一遍流式读内计算：前缀字节只哈希不解码，到 previous.size 边界
 * 比对不一致才回绕重读（罕见），与旧两遍口径一致地防 compaction 原地
 * 改写后追加；冷扫一遍完成哈希与分类消费，不再整文件读两遍。 */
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
    const hash = createHash("sha256");
    const buffer = Buffer.alloc(256 * 1024);
    let hashed = 0;
    let prefixMatches = previous?.size === 0;
    let prefixChecked = !previous || previous.size === 0;
    let lines = 0;
    let offset = previous?.offset ?? 0;
    const checkPrefix = () => {
      prefixMatches = hash.copy().digest("hex") === previous!.fingerprint;
      prefixChecked = true;
    };
    // 单遍流式：前缀只哈希；到 previous.size 边界且校验命中后才分类消费，
    // 校验未命中则不消费、最终回绕重读（罕见 reset）。
    while (hashed < stat.size) {
      const boundary = previous && hashed < previous.size
        ? Math.min(previous.size, stat.size) : stat.size;
      const read = await file.read(buffer, 0, Math.min(buffer.length, boundary - hashed), hashed);
      if (!read.bytesRead) throw new Error("Session changed during history fingerprint read");
      const chunk = Buffer.from(buffer.subarray(0, read.bytesRead));
      hash.update(chunk);
      hashed += read.bytesRead;
      if (previous && !prefixChecked && hashed === previous.size) checkPrefix();
      if (previous && prefixChecked && prefixMatches && hashed > offset) {
        offset = await scanRange(file, offset, hashed, (lineBytes, hintType) => {
          if (classify && !classify(hintType)) return;
          consume(decodedLine(lineBytes), false, hintType);
          lines += 1;
        });
        if (lines % 128 === 0 && lines) await yieldTurn();
      }
    }
    if (previous && !prefixChecked) checkPrefix();
    const fingerprint = hash.digest("hex");
    const reset = !previous || previous.inode !== stat.ino || previous.device !== stat.dev ||
      stat.size <= previous.size || !prefixMatches;
    if (reset) {
      onReset();
      offset = await scanRange(file, 0, stat.size, (lineBytes, hintType) => {
        if (classify && !classify(hintType)) return;
        consume(decodedLine(lineBytes), true, hintType);
        lines += 1;
        if (lines % 512 === 0) void yieldTurn();
      });
    }
    return {
      offset,
      size: stat.size,
      modified: stat.mtimeMs,
      changed: stat.ctimeMs,
      fingerprint,
      inode: stat.ino,
      device: stat.dev,
    };
  } finally {
    await file.close();
  }
}

/** 按字节定界分类一段范围；返回已消费完整行的字节终点（与旧解码路径口径一致）。 */
async function scanRange(
  file: FileHandle,
  from: number,
  to: number,
  consume: (line: Buffer, type: string | undefined) => void,
): Promise<number> {
  let fragments: Buffer[] = [];
  let bytes = 0;
  let offset = from;
  const buffer = Buffer.alloc(256 * 1024);
  const flush = (newline: boolean): boolean => {
    if (!newline) {
      if (!bytes) return false;
      const line = fragments.length === 1 ? fragments[0]! : Buffer.concat(fragments);
      try {
        JSON.parse(line.toString("utf8"));
      } catch {
        fragments = [];
        bytes = 0;
        return false;
      }
      consume(line, classifiedType(line));
      const total = bytes;
      fragments = [];
      bytes = 0;
      offset += total;
      return true;
    }
    if (bytes > 64 * 1024 * 1024)
      throw Object.assign(new Error("session line exceeds 64 MiB"), { code: "FILE_TOO_LARGE" });
    const line = fragments.length === 1 ? fragments[0]! : Buffer.concat(fragments);
    consume(line, classifiedType(line));
    fragments = [];
    const total = bytes;
    bytes = 0;
    offset += total + 1;
    return true;
  };
  let readAt = from;
  while (readAt < to) {
    const read = await file.read(buffer, 0, Math.min(buffer.length, to - readAt), readAt);
    if (!read.bytesRead) break;
    readAt += read.bytesRead;
    const chunk = buffer.subarray(0, read.bytesRead);
    let at = 0;
    for (;;) {
      const newlineAt = chunk.indexOf(0x0a, at);
      if (newlineAt < 0) {
        if (at < chunk.length) {
          fragments.push(Buffer.from(chunk.subarray(at)));
          bytes += chunk.length - at;
        }
        break;
      }
      const segment = chunk.subarray(at, newlineAt);
      fragments.push(segment.length ? Buffer.from(segment) : Buffer.alloc(0));
      bytes += segment.length;
      flush(true);
      at = newlineAt + 1;
    }
  }
  flush(false);
  return offset;
}
/** 行首 256B 内定位 "type":"..."（键序不限）：找到返回类型串，未找到返回 undefined。
 * 引号在 JSON 字符串内必转义，故字面 `"type"` 不可伪造；未找到不等于非目标，
 * 调用方必须回退全 parse，不得仅凭未命中跳过（假阴性边界见 catalog-a-check-2 #107）。 */
function classifiedType(line: Buffer): string | undefined {
  const head = line.length <= 256 ? line : line.subarray(0, 256);
  const text = head.toString("utf8");
  const at = text.indexOf('"type"');
  if (at < 0) return undefined;
  let i = at + 6;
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
