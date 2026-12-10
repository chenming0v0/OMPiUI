import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import {
  generateTunnelKey,
  loadRelayConfig,
  validateRelayConfig,
  writeInitialConfig,
} from "./config.ts"

describe("validateRelayConfig", () => {
  const key = generateTunnelKey()

  it("fills defaults and normalizes fields", () => {
    const config = validateRelayConfig({ tunnels: [{ id: "Ompiui", key: ` ${key} ` }] })
    assert.equal(config.port, 8443)
    assert.equal(config.host, undefined)
    assert.deepEqual(config.tunnels, [{ id: "ompiui", key }])
  })

  it("accepts optional routing and tls blocks", () => {
    const config = validateRelayConfig({
      port: 443,
      host: "0.0.0.0",
      publicUrl: "https://relay.example.com/",
      domain: "Relay.Example.com",
      tls: { cert: "/certs/full.pem", key: "/certs/key.pem" },
      tunnels: [{ id: "pc1", key, host: "PC1.relay.example.com" }],
    })
    assert.equal(config.publicUrl, "https://relay.example.com")
    assert.equal(config.domain, "relay.example.com")
    assert.deepEqual(config.tunnels[0], { id: "pc1", key, host: "pc1.relay.example.com" })
  })

  it("rejects malformed configs with actionable messages", () => {
    assert.throws(() => validateRelayConfig(null), /top level/)
    assert.throws(() => validateRelayConfig({ tunnels: [] }), /non-empty array/)
    assert.throws(() => validateRelayConfig({ port: 70000, tunnels: [{ id: "a", key }] }), /port/)
    assert.throws(() => validateRelayConfig({ port: 8443, tunnels: [{ id: "Bad_Id", key }] }), /tunnels\[0\]\.id/)
    for (const invalidKey of ["tiny", "has spaces and is definitely long enough"]) {
      assert.throws(() => validateRelayConfig({ port: 8443, tunnels: [{ id: "a", key: invalidKey }] }), /tunnels\[0\]\.key/)
    }
    assert.throws(
      () => validateRelayConfig({ port: 8443, tunnels: [{ id: "a", key }, { id: "a", key }] }),
      /duplicate tunnel id "a"/,
    )
    assert.throws(
      () => validateRelayConfig({ port: 8443, publicUrl: "ftp://x", tunnels: [{ id: "a", key }] }),
      /publicUrl/,
    )
    assert.throws(
      () => validateRelayConfig({ port: 8443, tls: { cert: "a" }, tunnels: [{ id: "a", key }] }),
      /tls\.cert and tls\.key/,
    )
  })
})

describe("writeInitialConfig / loadRelayConfig", () => {
  it("writes a config that loads back and refuses to overwrite", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-relay-test-"))
    const path = join(dir, "relay.config.json")
    try {
      const config = writeInitialConfig(path, { port: 9443, id: "mypc" })
      assert.equal(config.port, 9443)
      assert.equal(config.tunnels[0]!.id, "mypc")
      assert.equal(config.tunnels[0]!.key.length, 43)
      const loaded = loadRelayConfig(path)
      assert.equal(loaded.tunnels[0]!.key, config.tunnels[0]!.key)
      assert.throws(() => writeInitialConfig(path), /refusing to overwrite/)
      assert.throws(() => loadRelayConfig(join(dir, "missing.json")), /not found/)
      assert.equal(writeInitialConfig(join(dir, "default.json")).tunnels[0]!.id, "ompiui")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
