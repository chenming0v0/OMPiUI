import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
if (process.env.CI !== 'true' || process.env.GITHUB_ACTIONS !== 'true') throw new Error('GitHub Actions only')
const protocol = await import(pathToFileURL(path.resolve('packages/protocol/dist/index.js')).href)
const { createToolUpdateDeltaEncoder: encoderFactory, createToolUpdateDeltaDecoder: decoderFactory, ToolDeltaGapError } = protocol
if (!encoderFactory) { console.log('Baseline has no negotiated codec; compatibility is exercised by wire evaluation.'); process.exit(0) }
const full = (sequence, text, options = {}) => ({ channel: 'event', event: {
  protocolVersion: protocol.PROTOCOL_VERSION, stream: { kind: 'session', id: options.session || 'session-1' },
  cursor: { epoch: options.epoch || 'epoch-1', sequence }, eventId: `event-${sequence}`, timestamp: `2026-11-01T00:00:${String(sequence % 60).padStart(2, '0')}.000Z`,
  channel: 'pi.event', payload: { event: { type: 'tool_execution_update', toolCallId: options.tool || 'tool-1', toolName: 'bash',
    partialResult: { content: [{ type: 'text', text, annotation: `annotation-${sequence}` }], details: { progress: sequence } } },
    meta: { sessionId: options.session || 'session-1', sequence, source: 'unchanged' }, sharedHistory: true, additional: { preserve: ['CJK中文', true, 7, null] } }
} })
let enc, dec, count = 0
const reset = () => { enc = encoderFactory(); dec = decoderFactory() }
const roundtrip = input => {
  const before = JSON.stringify(input)
  const prepared = enc.prepare(input)
  assert.equal(JSON.stringify(input), before, 'Encoder changed input content')
  if (prepared.frame.channel === 'tool_delta') assert.ok(Buffer.byteLength(JSON.stringify(prepared.frame)) < Buffer.byteLength(before), 'Delta must reduce complete serialized frame')
  prepared.commit()
  assert.deepEqual(dec.decode(JSON.parse(JSON.stringify(prepared.frame))), input, 'All envelope fields and content must roundtrip')
  assert.equal(JSON.stringify(input), before)
  count++
  return prepared.frame
}
reset()
for (const control of [{ type: 'hello', protocolVersion: protocol.PROTOCOL_VERSION, service: 'ompiui-server', subprotocol: protocol.EVENT_WS_SUBPROTOCOL }, { type: 'pong', protocolVersion: protocol.PROTOCOL_VERSION, t: 4 }]) assert.deepEqual(dec.decode(control), control)
const code = 'const message = "保持所有内容\\nUnicode🙂";\n' + Array.from({ length: 40 }, (_, i) => `export const value${i} = ${i * 17};`).join('\n')
roundtrip(full(1, code))
roundtrip(full(2, code + '\nsecond'))
roundtrip(full(3, code + '\nsecond')) // unchanged text, changed metadata + sequence
assert.equal(roundtrip(full(4, code + '\nsecond\nthird')).channel, 'tool_delta')
roundtrip(full(5, 'rewritten ' + code))
roundtrip(full(6, 'rewritten ' + code + '\nmore'))
roundtrip(full(7, code, { session: 'session-2' }))
roundtrip(full(8, code + ' independent', { session: 'session-2' }))
roundtrip(full(9, code + ' original', { session: 'session-1' }))
roundtrip(full(10, code, { epoch: 'epoch-2' }))
roundtrip(full(11, code + ' epoch2', { epoch: 'epoch-2' }))
// An unadmitted prepare must never advance state.
reset(); roundtrip(full(1, code))
enc.prepare(full(2, code + ' rejected by send budget'))
roundtrip(full(3, code + ' delivered instead'))
// Decoder detects a lost base, and a new connection seeds a complete frame.
reset(); roundtrip(full(1, code))
const lost = enc.prepare(full(2, code + ' lost')); lost.commit()
const afterGap = enc.prepare(full(3, code + ' lost then new')); afterGap.commit()
assert.throws(() => dec.decode(afterGap.frame), ToolDeltaGapError)
reset(); assert.equal(roundtrip(full(3, code + ' lost then new')).channel, 'event')
// More than 64 active keys: deterministic eviction cannot produce a false base.
reset()
for (let i = 0; i < 70; i++) roundtrip(full(i + 1, code, { tool: `tool-${i}` }))
for (let i = 69; i >= 0; i--) roundtrip(full(100 + i, code + ' tail', { tool: `tool-${i}` }))
// Total byte limit, Unicode boundary and rolling-window rewrites are lossless full fallbacks.
reset()
const nearLimit = '中'.repeat(86000) + '🙂'
roundtrip(full(1, nearLimit))
roundtrip(full(2, nearLimit + 'ok'))
assert.equal(roundtrip(full(3, nearLimit.slice(3) + 'shifted')).channel, 'event')
assert.equal(roundtrip(full(4, nearLimit + '中'.repeat(2000))).channel, 'event')
roundtrip(full(5, code)); roundtrip(full(6, code + 'back'))
// Unknown block shapes pass through, without fields disappearing.
const mixed = full(7, code); mixed.event.payload.event.partialResult.content.push({ type: 'image', data: 'AA==', mimeType: 'image/png' })
assert.equal(roundtrip(mixed).channel, 'event')
const end = full(8, code); end.event.payload.event = { type: 'tool_execution_end', toolCallId: 'tool-1', result: { content: [{ type: 'text', text: code }] } }
roundtrip(end)
assert.equal(roundtrip(full(9, code + 'new run')).channel, 'event')
// End-result deltas must reconstruct the complete final result before clearing state.
const toolEnd = (sequence, text) => {
  const message = full(sequence, text)
  message.event.payload.event = { type: 'tool_execution_end', toolCallId: 'tool-1', toolName: 'bash',
    result: { content: [{ type: 'text', text }], details: { preserve: true } }, isError: false }
  return message
}
reset(); roundtrip(full(1, code))
roundtrip(toolEnd(2, code))
assert.equal(roundtrip(full(3, code + ' fresh')).channel, 'event')
roundtrip(toolEnd(4, code + ' fresh final suffix'))
reset(); roundtrip(full(1, code))
assert.equal(roundtrip(toolEnd(2, 'different final result')).channel, 'event')
reset(); assert.equal(roundtrip(toolEnd(1, code)).channel, 'event')
reset(); roundtrip(full(1, code)); enc.prepare(toolEnd(2, code))
roundtrip(full(3, code + ' end not admitted'))
console.log(`PASS coordinator-owned lossless codec regressions: ${count} exact envelope roundtrips plus gap/admission assertions`)
