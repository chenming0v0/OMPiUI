import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { compareOmpVersions, isOmpVersionSupported, parseOmpVersion } from './omp-version.js'

describe("omp-version", () => {
  it("parses semver out of --version output", () => {
    assert.equal(parseOmpVersion("18.4.4"), "18.4.4")
    assert.equal(parseOmpVersion("omp 18.4.4 (commit abc1234)"), "18.4.4")
    assert.equal(parseOmpVersion("v18.2.11-beta.1\nbuilt with bun"), "18.2.11-beta.1")
    assert.equal(parseOmpVersion("no version here"), null)
    assert.equal(parseOmpVersion(""), null)
  })

  it("compares versions numerically, ignoring prerelease suffixes", () => {
    assert.equal(compareOmpVersions("18.0.6", "18.2.11") < 0, true)
    assert.equal(compareOmpVersions("18.2.10", "18.2.11") < 0, true)
    assert.equal(compareOmpVersions("18.2.11", "18.2.11"), 0)
    assert.equal(compareOmpVersions("18.4.4", "18.2.11") > 0, true)
    assert.equal(compareOmpVersions("19.0.0", "18.99.99") > 0, true)
    assert.equal(compareOmpVersions("18.2.11-beta.1", "18.2.11"), 0)
  })

  it('rejects runtimes before the native client-owned queue continuation gate', () => {
    assert.equal(isOmpVersionSupported('18.12.5'), false)
    assert.equal(isOmpVersionSupported('18.12.6'), true)
    assert.equal(isOmpVersionSupported('19.0.0'), true)
  })
})
