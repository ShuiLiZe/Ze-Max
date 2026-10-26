#!/usr/bin/env node
/**
 * 重抓 `tools/fixtures/rendered-pojia-brief-head.txt`（真实外部样本的「已插值」头部）。
 *
 *   node scratch/gen-fixture.mjs [行数=4]
 *
 * 为什么要它：`tools/retry-proxy-selftest.mjs` 的场景 15 拿这份夹具当**真实请求里的文本**，
 * 而夹具必须与「现行 brief + package.json 里的版本号」逐字对齐：
 *   - 改了 `prompts/pojia-brief.md`（标题、措辞、条目）→ 夹具前缀变了 → 必须重抓；
 *   - 改了 `package.json` 的 `version`（`{{pojia_version}}` 的渲染值）→ 同样必须重抓。
 * 不重抓的症状：代理按**现行** brief 算出来的注入签名在夹具里检不到 ⇒ 注入正文被当成
 * 用户的话 ⇒ 场景 15 一次红 8 条（那是夹具过期，不是代理坏了）。见 hotfix5 的 C1 与 hotfix23。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const lines = Math.max(1, Number(process.argv[2] ?? 4) || 4)

const version = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version
const raw = readFileSync(join(ROOT, 'prompts', 'pojia-brief.md'), 'utf8')
// 宿主插值的同一套规则：{{pojia_version}} → 包版本号（见 lib/directive.js 的 registerVariable）。
const rendered = raw.replace(/\{\{pojia_version\}\}/g, version)
const head = `${rendered.split('\n').slice(0, lines).join('\n')}\n`

const out = join(ROOT, 'tools', 'fixtures', 'rendered-pojia-brief-head.txt')
mkdirSync(dirname(out), { recursive: true })
writeFileSync(out, head, 'utf8')

console.log(`已写入 ${out}`)
console.log(`${Buffer.byteLength(head)} 字节 / ${head.length} 字符 / ${lines} 行 · 版本 ${version}`)
console.log(`首行：${head.split('\n')[0]}`)
