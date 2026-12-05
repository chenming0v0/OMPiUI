import assert from "node:assert/strict"
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, it } from "node:test"
import { readImage } from "./image-read.ts"
import { WorkspaceStore } from "./workspace-store.ts"

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64")
const JPEG = Buffer.from("/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAAAAX/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCwAB//2Q==", "base64")
const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function fixture() {
  const parent = mkdtempSync(path.join(tmpdir(), "ompiui-image-"))
  roots.push(parent)
  const root = path.join(parent, "workspace")
  mkdirSync(root)
  return { parent, root, workspace: new WorkspaceStore().resolve(root) }
}

describe("authenticated raster image reads", () => {
  it("reads relative and native absolute workspace images with spaces and Chinese characters", async () => {
    const { root, workspace } = fixture()
    mkdirSync(path.join(root, "图片 folder"))
    const relative = "图片 folder/测试 image.jpg"
    writeFileSync(path.join(root, relative), JPEG)
    for (const input of [relative, `./${relative}`, path.join(root, relative), path.join(root, relative).replace(/\\/g, "/")]) {
      const result = await readImage(workspace, input)
      assert.equal(result.encoding, "base64")
      assert.equal(result.type, "binary")
      assert.equal(result.mimeType, "image/jpeg")
      assert.equal(result.size, JPEG.length)
      assert.equal(result.path, input)
      assert.match(result.etag, /^[a-f0-9]{16}$/)
      assert.deepEqual(Buffer.from(result.content, "base64"), JPEG)
    }
  })

  it("requires per-request approval for absolute and escaped outside JPEG paths", async () => {
    const { parent, root, workspace } = fixture()
    const outside = path.join(parent, "临时 image.jpg")
    writeFileSync(outside, JPEG)
    for (const input of [outside.replace(/\\/g, "/"), path.relative(root, outside)]) {
      await assert.rejects(readImage(workspace, input), { code: "IMAGE_APPROVAL_REQUIRED" })
      await assert.rejects(readImage(workspace, input, false), { code: "IMAGE_APPROVAL_REQUIRED" })
      const approved = await readImage(workspace, input, true)
      assert.equal(approved.mimeType, "image/jpeg")
      assert.deepEqual(Buffer.from(approved.content, "base64"), JPEG)
      await assert.rejects(readImage(workspace, input), { code: "IMAGE_APPROVAL_REQUIRED" })
    }
  })

  it("authorizes the canonical target of symlinks, not a lexical workspace prefix", async () => {
    const { parent, root, workspace } = fixture()
    const outside = path.join(parent, "workspace-other")
    mkdirSync(outside)
    writeFileSync(path.join(outside, "image.png"), PNG)
    symlinkSync(outside, path.join(root, "external"), process.platform === "win32" ? "junction" : "dir")
    await assert.rejects(readImage(workspace, "external/image.png"), { code: "IMAGE_APPROVAL_REQUIRED" })
    assert.equal((await readImage(workspace, "external/image.png", true)).mimeType, "image/png")
    await assert.rejects(readImage(workspace, path.join(outside, "image.png")), { code: "IMAGE_APPROVAL_REQUIRED" })
    mkdirSync(path.join(root, "inside"))
    writeFileSync(path.join(root, "inside", "image.png"), PNG)
    symlinkSync(path.join(root, "inside"), path.join(root, "alias"), process.platform === "win32" ? "junction" : "dir")
    assert.equal((await readImage(workspace, "alias/image.png")).mimeType, "image/png")
  })

  it("uses image signatures rather than filenames and supports only the raster whitelist", async () => {
    const { root, workspace } = fixture()
    const bmp = Buffer.alloc(26)
    bmp.write("BM")
    bmp.writeUInt32LE(12, 14)
    const ico = Buffer.alloc(22)
    ico.writeUInt32LE(0x00010000)
    ico.writeUInt16LE(1, 4)
    const cases: Array<[Buffer, string]> = [
      [PNG, "image/png"], [JPEG, "image/jpeg"],
      [Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00\x00"), "image/gif"],
      [Buffer.from("GIF87a\x01\x00\x01\x00\x00\x00\x00"), "image/gif"],
      [Buffer.from("RIFF\x08\x00\x00\x00WEBPVP8 "), "image/webp"],
      [bmp, "image/bmp"], [ico, "image/x-icon"],
    ]
    for (const [bytes, expected] of cases) {
      writeFileSync(path.join(root, "misnamed.txt"), bytes)
      const result = await readImage(workspace, "misnamed.txt")
      assert.equal(result.mimeType, expected)
      assert.deepEqual(Buffer.from(result.content, "base64"), bytes)
    }
  })

  it("never returns non-image bytes or SVG, even after outside approval", async () => {
    const { parent, workspace } = fixture()
    const outside = path.join(parent, "secret.png")
    for (const bytes of [Buffer.from("secret credentials"), Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), Buffer.alloc(0), PNG.subarray(0, 7)]) {
      writeFileSync(outside, bytes)
      await assert.rejects(readImage(workspace, outside), { code: "IMAGE_APPROVAL_REQUIRED" })
      await assert.rejects(readImage(workspace, outside, true), { code: "UNSUPPORTED_IMAGE_TYPE" })
    }
  })

  it("reports missing files, non-files, invalid paths and oversized images explicitly", async () => {
    const { root, workspace } = fixture()
    await assert.rejects(readImage(workspace, "missing.png"), { code: "FILE_NOT_FOUND" })
    await assert.rejects(readImage(workspace, "."), { code: "INVALID_REQUEST" })
    for (const input of ["", "bad\0.png", "C:relative.png"]) {
      await assert.rejects(readImage(workspace, input), { code: "INVALID_REQUEST" })
    }
    const large = path.join(root, "large.png")
    writeFileSync(large, PNG)
    truncateSync(large, 8 * 1024 * 1024 + 1)
    await assert.rejects(readImage(workspace, "large.png"), { code: "FILE_TOO_LARGE" })
    await assert.rejects(readImage(workspace, "large.png", true), { code: "FILE_TOO_LARGE" })
  })

  it("reports permission errors without returning file bytes", {
    skip: process.platform === "win32" || process.getuid?.() === 0,
  }, async () => {
    const { root, workspace } = fixture()
    const target = path.join(root, "private.png")
    writeFileSync(target, PNG)
    chmodSync(target, 0)
    try {
      await assert.rejects(readImage(workspace, "private.png"), { code: "PERMISSION_DENIED" })
    } finally {
      chmodSync(target, 0o600)
    }
  })

  it("rejects a replaced workspace root even when the replacement contains an image", async () => {
    const { parent, root, workspace } = fixture()
    renameSync(root, path.join(parent, "previous-workspace"))
    mkdirSync(root)
    writeFileSync(path.join(root, "image.png"), PNG)
    await assert.rejects(readImage(workspace, "image.png"), { code: "WORKSPACE_REPLACED" })
  })
})
