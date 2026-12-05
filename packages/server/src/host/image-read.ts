import { createHash } from "node:crypto"
import { constants, type Stats } from "node:fs"
import { open, realpath, stat } from "node:fs/promises"
import path from "node:path"
import type { FileReadResponse } from "@ompiui/protocol"
import { workspacePathKey, type WorkspaceRecord } from "./workspace-store.ts"

const MAX_IMAGE_BYTES = 8 * 1024 * 1024
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

function imageError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code })
}

function sameFile(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino
}

function sameSnapshot(left: Stats, right: Stats): boolean {
  return sameFile(left, right) && left.size === right.size &&
    left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs
}

function samePath(left: string, right: string): boolean {
  return workspacePathKey(left) === workspacePathKey(right)
}

function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target)
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

// Trust file signatures, never extensions or a caller-provided MIME type. SVG is
// deliberately excluded: approval must not turn this into an arbitrary file API.
function imageMimeType(bytes: Buffer): string | undefined {
  if (bytes.length >= 24 && bytes.subarray(0, 8).equals(PNG_SIGNATURE) &&
    bytes.toString("latin1", 12, 16) === "IHDR") return "image/png"
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg"
  if (bytes.length >= 13 && ["GIF87a", "GIF89a"].includes(bytes.toString("latin1", 0, 6))) return "image/gif"
  if (bytes.length >= 16 && bytes.toString("latin1", 0, 4) === "RIFF" &&
    bytes.toString("latin1", 8, 12) === "WEBP" &&
    ["VP8 ", "VP8L", "VP8X"].includes(bytes.toString("latin1", 12, 16))) return "image/webp"
  if (bytes.length >= 26 && bytes[0] === 0x42 && bytes[1] === 0x4d &&
    [12, 40, 52, 56, 64, 108, 124].includes(bytes.readUInt32LE(14))) return "image/bmp"
  if (bytes.length >= 22 && bytes.readUInt32LE(0) === 0x00010000 &&
    bytes.readUInt16LE(4) > 0) return "image/x-icon"
  return undefined
}

/** Authenticated image-only read; outside-workspace approval applies to this request only. */
export async function readImage(
  ws: WorkspaceRecord,
  input: string,
  allowOutsideWorkspace = false,
): Promise<FileReadResponse> {
  if (!input || input.includes("\0") ||
    /^[a-zA-Z]:(?![\\/])/.test(input) ||
    (process.platform !== "win32" && /^[a-zA-Z]:[\\/]/.test(input))) {
    throw imageError("INVALID_REQUEST", "image path must be a native absolute or workspace-relative path")
  }
  const requested = path.resolve(ws.canonicalRoot, input.replace(/\\/g, "/"))
  try {
    const root = await realpath(ws.canonicalRoot)
    const rootBefore = await stat(root)
    if (!samePath(root, ws.canonicalRoot) || !rootBefore.isDirectory() ||
      (ws.rootIdentity !== undefined && `${rootBefore.dev}:${rootBefore.ino}` !== ws.rootIdentity)) {
      throw imageError("WORKSPACE_REPLACED", "workspace root changed")
    }
    const canonical = await realpath(requested)
    if (!isInside(root, canonical) && !allowOutsideWorkspace) {
      throw imageError("IMAGE_APPROVAL_REQUIRED", "image is outside the workspace and requires approval")
    }
    const before = await stat(canonical)
    if (!before.isFile()) throw imageError("INVALID_REQUEST", "image path is not an ordinary file")
    if (before.size > MAX_IMAGE_BYTES) throw imageError("FILE_TOO_LARGE", "image exceeds the 8 MiB limit")

    // Nonblocking prevents a replacement FIFO from hanging open; NOFOLLOW stops
    // a final-component symlink swap where the platform supports it.
    const handle = await open(canonical, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0))
    try {
      const opened = await handle.stat()
      if (!opened.isFile() || !sameSnapshot(before, opened)) {
        throw imageError("FILE_CHANGED", "image target changed before reading")
      }
      // A single extra byte detects growth without ever reading an unbounded file.
      const buffer = Buffer.allocUnsafe(opened.size + 1)
      let length = 0
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length)
        if (bytesRead === 0) break
        length += bytesRead
      }
      if (length > MAX_IMAGE_BYTES) throw imageError("FILE_TOO_LARGE", "image exceeds the 8 MiB limit")
      const after = await handle.stat()
      const verified = await realpath(requested)
      const current = await stat(verified)
      const rootAfter = await realpath(ws.canonicalRoot)
      if (!samePath(root, rootAfter) || !sameFile(rootBefore, await stat(rootAfter))) {
        throw imageError("WORKSPACE_REPLACED", "workspace root changed during image read")
      }
      if (!samePath(canonical, verified) || !current.isFile() ||
        !sameSnapshot(opened, after) || !sameSnapshot(after, current) || length !== opened.size) {
        throw imageError("FILE_CHANGED", "image target changed during reading")
      }
      const bytes = buffer.subarray(0, length)
      const mimeType = imageMimeType(bytes)
      if (!mimeType) throw imageError("UNSUPPORTED_IMAGE_TYPE", "file is not a supported raster image")
      return {
        path: input,
        content: bytes.toString("base64"),
        encoding: "base64",
        type: "binary",
        mimeType,
        size: length,
        etag: createHash("sha256").update(bytes).digest("hex").slice(0, 16),
      }
    } finally {
      await handle.close()
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ENOENT" || code === "ENOTDIR") throw imageError("FILE_NOT_FOUND", "image file does not exist")
    if (code === "EACCES" || code === "EPERM") throw imageError("PERMISSION_DENIED", "permission denied reading image")
    if (code === "ELOOP") throw imageError("FILE_CHANGED", "image path contains a symlink loop or changed during reading")
    throw error
  }
}
