import { beforeEach,describe,expect,it } from "vitest"
import { getPiCapabilities } from "./capabilities"
import { piNativeStatusForTest } from "./nativeStatus"

describe("OMP capability registry", () => {
  beforeEach(() => piNativeStatusForTest(undefined))

  it("derives capabilities from registry commands natively", () => {
    piNativeStatusForTest({
      sessionCommands: [
        { name: "fork", scope: "session", source: "omp-rpc" },
        { name: "setSessionName", scope: "session", source: "omp-rpc" },
      ],
      globalCommands: [{ name: "session.delete", scope: "global", source: "omp-rpc" }],
    })

    const caps = getPiCapabilities()
    expect(caps.fork).toBe(true)
    expect(caps.sessionRename).toBe(true)
    expect(caps.sessionDelete).toBe(true)
    expect(caps.sessionTree).toBe(false)
    expect(caps.pty).toBe(false)
  })

  it("advertises cold configuration and initialization only when supported", () => {
    piNativeStatusForTest({ sessionCommands: [], globalCommands: [] })
    expect(getPiCapabilities().sessionControlsRead).toBe(false)
    expect(getPiCapabilities().sessionInitialize).toBe(false)

    piNativeStatusForTest({
      sessionCommands: [
        { name: "controls.get", scope: "session", source: "ompiui-adapter" },
        { name: "session.initialize", scope: "session", source: "ompiui-adapter" },
      ],
      globalCommands: [],
    })
    expect(getPiCapabilities().sessionControlsRead).toBe(true)
    expect(getPiCapabilities().sessionInitialize).toBe(true)
  })

})
