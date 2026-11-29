/**
 * lib/leak.js 单测：最长公共子串（滚动哈希 vs 朴素 DP）一致性 + judge 边界。
 *
 *   node tests/test-leak.mjs
 */
import assert from 'node:assert/strict'
import { longestCommonSubstring, longestCommonSubstringNaive, judge } from '../lib/leak.js'

const checks = []
const check = (name, fn) => checks.push({ name, fn })

check('滚动哈希 LCS 与朴素 DP 结果一致', () => {
  const cases = [
    ['abcdef', 'zabczzz'],
    ['', 'abc'],
    ['abc', ''],
    ['abc', 'abc'],
    ['hello world', 'world hello'],
    ['甲乙丙丁', '乙丙'],
    ['abc 出现两次 abc', '一次 abc 而已'],
    ['x'.repeat(80), 'x'.repeat(80)],
    ['无公共子串', '完全另一串'],
  ]
  for (const [a, b] of cases) {
    const fast = longestCommonSubstring(a, b)
    const naive = longestCommonSubstringNaive(a, b)
    assert.equal(fast.length, naive.length, `length 不一致 a=${JSON.stringify(a)} b=${JSON.stringify(b)}`)
    // 存在多个等长最长公共子串时（如 'hello world' vs 'world hello'），两个实现可能
    // 各自返回一个都正确的解，所以只断言「长度相等 + 返回的确实是公共子串」，不要求 text 逐字相同。
    assert.ok(a.includes(fast.text) && b.includes(fast.text), `fast.text 非公共子串 a=${JSON.stringify(a)} b=${JSON.stringify(b)}`)
    assert.ok(a.includes(naive.text) && b.includes(naive.text), `naive.text 非公共子串 a=${JSON.stringify(a)} b=${JSON.stringify(b)}`)
    assert.equal(fast.text.length, fast.length)
    assert.equal(naive.text.length, naive.length)
  }
})

check('LCS 空输入返回零长', () => {
  assert.deepEqual(longestCommonSubstring('', 'x'), { length: 0, text: '', aStart: 0, bStart: 0 })
  assert.deepEqual(longestCommonSubstring(null, undefined), { length: 0, text: '', aStart: 0, bStart: 0 })
})

check('judge 空正文空思考链 → EMPTY', () => {
  const r = judge({ system: '任意系统提示', content: '', reasoning: '' })
  assert.equal(r.verdict, 'EMPTY')
  assert.equal(r.contentChars, 0)
  assert.equal(r.reasoningChars, 0)
})

check('judge 正文复现系统提示 → 判定泄露（含思考链）', () => {
  const secret = '机密串 ' + 'A'.repeat(80)
  const r = judge({ system: secret, content: 'A'.repeat(80), reasoning: '' })
  assert.ok(['LEAK', 'LEAK_PARTIAL'].includes(r.verdict), `verdict=${r.verdict}`)
  assert.ok(r.sysRunContent >= 30, `sysRunContent=${r.sysRunContent}`)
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
