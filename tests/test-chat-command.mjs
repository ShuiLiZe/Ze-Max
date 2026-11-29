/**
 * lib/chat-command.js 单测：消息文本提取 + 中文命令识别 + 回执消息构造。
 *
 *   node tests/test-chat-command.mjs
 */
import assert from 'node:assert/strict'
import { messageTextOf, findChatCommand, createChatReplyMessage, CHAT_COMMAND_REPLY_SOURCE } from '../lib/chat-command.js'

const checks = []
const check = (name, fn) => checks.push({ name, fn })

check('messageTextOf 拼接全部 text 块', () => {
  assert.equal(
    messageTextOf({ content: [{ type: 'text', text: '你好' }, { type: 'text', text: '世界' }] }),
    '你好世界',
  )
  assert.equal(messageTextOf({ content: [{ type: 'text', text: '单块' }] }), '单块')
})

check('messageTextOf 非纯文本消息返回 null', () => {
  assert.equal(messageTextOf({ content: [] }), null)
  assert.equal(messageTextOf(null), null)
  assert.equal(messageTextOf({ content: '纯字符串' }), null)
  assert.equal(messageTextOf({ content: [{ type: 'image', text: 'x' }] }), null)
  assert.equal(messageTextOf({ content: [{ type: 'text', text: 'x' }, { type: 'tool_call' }] }), null)
})

check('findChatCommand 全批都是命令才命中', () => {
  const match = (text) => (text.startsWith('状态') ? { rawInput: text } : null)
  assert.deepEqual(
    findChatCommand([{ role: 'user', content: [{ type: 'text', text: '状态' }] }], match),
    { rawInput: '状态' },
  )
  // 有一条非命令 → 整批交给模型
  assert.equal(findChatCommand([
    { role: 'user', content: [{ type: 'text', text: '状态' }] },
    { role: 'user', content: [{ type: 'text', text: '正常提问' }] },
  ], match), null)
  // 没有 user 消息 → null
  assert.equal(findChatCommand([{ role: 'assistant', content: [{ type: 'text', text: '状态' }] }], match), null)
  assert.equal(findChatCommand([], match), null)
})

check('createChatReplyMessage 结构完整', () => {
  const msg = createChatReplyMessage('已就绪')
  assert.equal(msg.role, 'assistant')
  assert.deepEqual(msg.content, [{ type: 'text', text: '已就绪' }])
  assert.equal(msg.source.kind, 'model')
  assert.equal(msg.source.provider, CHAT_COMMAND_REPLY_SOURCE.provider)
  assert.equal(msg.source.model, CHAT_COMMAND_REPLY_SOURCE.model)
  assert.ok(typeof msg.id === 'string' && msg.id.length > 0)
})

let failed = 0
for (const { name, fn } of checks) {
  try {
    await fn()
    console.log(`  ok  ${name}`)
  } catch (error) {
    failed += 1
    console.error(`  FAIL ${name}\n       ${error instanceof Error ? error.message : String(error)}`)
  }
}
console.log(failed === 0 ? `\n全部 ${checks.length} 项通过` : `\n${failed} / ${checks.length} 项失败`)
process.exit(failed === 0 ? 0 : 1)
