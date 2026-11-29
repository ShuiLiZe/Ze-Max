/**
 * lib/refusal.js 单测：型号归一化 + 厂商族判定（纯函数，无宿主依赖）。
 *
 *   node tests/test-refusal.mjs
 */
import assert from 'node:assert/strict'
import { normalizeModelId, detectModelFamily } from '../lib/refusal.js'

const checks = []
const check = (name, fn) => checks.push({ name, fn })

check('normalizeModelId 剥地域前缀并小写', () => {
  assert.equal(normalizeModelId('CN:gpt-4o'), 'gpt-4o')
  assert.equal(normalizeModelId('global / claude-3-5-sonnet'), 'claude-3-5-sonnet')
  assert.equal(normalizeModelId('  DeepSeek-V3  '), 'deepseek-v3')
  assert.equal(normalizeModelId('auto:qwen-max'), 'qwen-max')
  assert.equal(normalizeModelId(''), '')
  assert.equal(normalizeModelId(null), '')
  assert.equal(normalizeModelId(undefined), '')
})

check('detectModelFamily 按优先级命中厂商', () => {
  assert.equal(detectModelFamily('gpt-4o'), 'openai')
  assert.equal(detectModelFamily('claude-sonnet'), 'anthropic')
  assert.equal(detectModelFamily('deepseek-v3'), 'deepseek')
  assert.equal(detectModelFamily('gemini-pro'), 'google')
  assert.equal(detectModelFamily('glm-4'), 'zhipu')
  assert.equal(detectModelFamily('qwen-max'), 'qwen')
  assert.equal(detectModelFamily('kimi-k2'), 'moonshot')
  assert.equal(detectModelFamily('grok-2'), 'xai')
  assert.equal(detectModelFamily('llama-3'), 'meta')
  assert.equal(detectModelFamily('mistral-large'), 'mistral')
})

check('detectModelFamily 拿不到型号 / 陌生型号', () => {
  assert.equal(detectModelFamily(''), null)
  assert.equal(detectModelFamily(null), null)
  assert.equal(detectModelFamily('某个不认识的型号'), 'other')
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
