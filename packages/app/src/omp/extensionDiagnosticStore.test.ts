// @vitest-environment node
import { beforeEach,describe,expect,it,vi } from 'vitest'
import { extensionDiagnosticStore } from './extensionDiagnosticStore'

const payload = (error: string, runtimeId = 'runtime-a') => ({
  workerGeneration: 'worker-a', runtimeId,
  frame: { type: 'extension_error', extensionPath: '<timer>', event: 'timeout_callback', error },
})

describe('extension host diagnostics', () => {
  beforeEach(() => extensionDiagnosticStore.reset())

  it('still records distinct entries on non-secure HTTP hosts without randomUUID', () => {
    vi.stubGlobal('crypto', {})
    try {
      const first = extensionDiagnosticStore.addNativeEvent(payload('first'))
      const second = extensionDiagnosticStore.addNativeEvent(payload('second'))
      expect(first?.id).toBeTruthy()
      expect(first?.id).not.toBe(second?.id)
    } finally {
      vi.unstubAllGlobals()
    }
  })

})
