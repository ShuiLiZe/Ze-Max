/**
 * 新增命令面的自测（不需要宿主，纯函数 + 只读盘）。
 *
 *   node tests/test-command-surface.mjs
 */
import assert from 'node:assert/strict'
import { parseCommandInput, formatStatus, COMMAND_HINT, USAGE } from '../lib/command.js'
import { formatVerbose, listRules, ruleInfo, parseEgress } from '../lib/report.js'
import { turnBoundaries, formatBoundaries } from '../lib/rewind.js'
import { egressStatus, clearEgressCache } from '../lib/egress.js'
import { normalizeConfig } from '../lib/directive.js'

const checks = []
const check = (name, fn) => checks.push({ name, fn })

check('hint/usage 提到新增子命令', () => {
  for (const word of ['规则', '撤销', '出口']) {
    assert.ok(COMMAND_HINT.includes(word), `hint 缺 ${word}`)
    assert.ok(USAGE.includes(word), `usage 缺 ${word}`)
  }
})

check('parse：规则', () => {
  assert.deepEqual(parseCommandInput('规则'), { action: 'rules', sub: 'list' })
  assert.deepEqual(parseCommandInput('rule 重置'), { action: 'rules', sub: 'reset' })
  assert.deepEqual(parseCommandInput('正文 ze-max-stealth.md'), { action: 'rules', sub: 'switch', value: 'ze-max-stealth.md' })
})

check('parse：撤销', () => {
  assert.deepEqual(parseCommandInput('撤销'), { action: 'rewind', count: 1 })
  assert.deepEqual(parseCommandInput('rewind 3'), { action: 'rewind', count: 3 })
  assert.deepEqual(parseCommandInput('撤销 列表'), { action: 'rewind', sub: 'list' })
  /* 上限夹逼 */
  assert.equal(parseCommandInput('撤销 999').count, 50)
  assert.equal(parseCommandInput('撤销 0').action, 'error')
})

check('parse：出口', () => {
  assert.deepEqual(parseCommandInput('出口'), { action: 'egress', sub: 'check' })
  assert.deepEqual(parseCommandInput('egress 状态'), { action: 'egress', sub: 'status' })
})

check('parse：状态分 verbose / 一行', () => {
  assert.equal(parseCommandInput('状态').verbose, true)
  assert.equal(parseCommandInput('').verbose, undefined)
  assert.equal(parseCommandInput('自检').verbose, false)
})

check('formatStatus 分两档', () => {
  const one = formatStatus({ version: '1.0.0' })
  assert.equal(one, 'Ze Max 已就绪 | v1.0.0')
  assert.equal(formatStatus({ version: '1.0.0', verbose: false }), 'Ze Max 已就绪 | v1.0.0')
  const many = formatStatus({ version: '1.0.0', verbose: true, dshVersion: '0.2.0', textChars: 3287, sectionName: 'ze-max:directive', order: 10300 })
  assert.ok(many.includes('DSH 0.2.0'), many)
  assert.ok(many.includes('3,287'), many)
  assert.ok(many.split('\n').length > 3, many)
})

check('自证口令仍然只回一行（行为契约不变）', () => {
  assert.equal(parseCommandInput('自检').verbose, false)
  assert.equal(formatStatus({ version: '1.0.0', verbose: false, textChars: 999 }), 'Ze Max 已就绪 | v1.0.0')
})

check('listRules 读到 prompts/*.md 且不含 reframes', () => {
  const list = listRules()
  assert.equal(list.error, null, String(list.error))
  assert.ok(list.files.length >= 4, `只读到 ${list.files.length} 份`)
  assert.ok(list.files.every((item) => item.name.endsWith('.md')))
  assert.ok(list.files.some((item) => item.name === 'ze-max-stealth.md'))
  assert.ok(!list.files.some((item) => item.name.includes('/') || item.name.includes('\\')))
})

check('ruleInfo 标出当前生效那一份', () => {
  const config = normalizeConfig({ textFile: './prompts/ze-max-stealth.md' })
  const info = ruleInfo(config)
  const active = info.files.filter((item) => item.active)
  assert.equal(active.length, 1, JSON.stringify(info.files.map((f) => [f.name, f.active])))
  assert.equal(active[0].name, 'ze-max-stealth.md')
})

check('ruleInfo 支持运行期覆盖', () => {
  const config = normalizeConfig({ textFile: './prompts/ze-max-stealth.md' })
  const info = ruleInfo(config, 'prompts/ze-max.md')
  assert.equal(info.overrideFile, 'prompts/ze-max.md')
  const active = info.files.filter((item) => item.active)
  assert.equal(active.length, 1)
  assert.equal(active[0].name, 'ze-max.md')
})

check('formatVerbose 摊开新增三块', () => {
  const text = formatVerbose({
    version: '1.0.0',
    textChars: 100,
    sectionName: 'ze-max:directive',
    order: 10300,
    rule: { files: [{ name: 'a' }, { name: 'b' }], activeFile: 'C:/x/a.md', overrideFile: 'C:/x/b.md' },
    rewind: '可用（已撤销 0 次）',
    egress: '未检测',
  })
  assert.ok(text.includes('规则集：2 份候选'), text)
  assert.ok(text.includes('运行期临时覆盖：C:/x/b.md'), text)
  assert.ok(text.includes('撤销：可用'), text)
  assert.ok(text.includes('出口闸门：未检测'), text)
})

check('parseEgress 认 PASS / FAIL / BLOCKED', () => {
  const pass = parseEgress('PASS 出口校验通过：直连=1.2.3.4 代理=5.6.7.8 无 v6 泄露\n', '', 0)
  assert.equal(pass.ok, true)
  assert.equal(pass.pass, true)
  const fail = parseEgress('FAIL 代理不可用\n', '', 3)
  assert.equal(fail.ok, false)
  assert.equal(fail.fail, true)
  const blocked = parseEgress('BLOCKED · 拒绝执行\n', '', 4)
  assert.equal(blocked.blocked, true)
  assert.equal(blocked.ok, false)
  const empty = parseEgress('', '', 1)
  assert.equal(empty.ok, false)
  assert.equal(empty.verdict, '（脚本没有输出）')
})

check('egressStatus 未检测时给提示', () => {
  clearEgressCache()
  assert.ok(egressStatus().includes('未检测'), egressStatus())
})

check('turnBoundaries 对非法输入不抛', () => {
  const bad = turnBoundaries('', null)
  assert.equal(bad.error, '没有会话 id')
  assert.deepEqual(bad.boundaries, [])
  const missing = turnBoundaries('session-does-not-exist', undefined)
  assert.ok(typeof missing.error === 'string')
  assert.ok(formatBoundaries(missing).includes('读不到'))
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