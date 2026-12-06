// @vitest-environment node
import { describe,expect,it } from 'vitest'
import { appendSubmittedUserMessages } from './submittedMessages.js'

const imageLabel = (count: number) => `${count} image(s)`
const record = {
  id: 'submitted:one',
  message: { role: 'user', timestamp: 123456, content: [
    { type: 'text', text: '现在发送' }, { type: 'image', data: 'AA==', mimeType: 'image/png' },
  ] },
}

describe('submitted user message projection', () => {
  it('uses a localized attachment count instead of empty image thumbnails before persistence', () => {
    const submitted = { ...record, message: { ...record.message, content: [
      { type: 'image', data: '', mimeType: 'image/png', dataOmitted: true },
    ] } }
    const [item] = appendSubmittedUserMessages([], [submitted], imageLabel)
    expect(item).toMatchObject({ blocks: [{ type: 'text', text: '1 image(s)' }] })
    expect(item.kind === 'user_message' && item.message.content).toEqual([{ type: 'text', text: '1 image(s)' }])
  })

})
