#!/usr/bin/env node
/**
 * 破甲 DSH · 系统提示词对照探针
 *
 * `verify-session.mjs` 回答的是「有没有到达」；本脚本回答的是「到达的到底是什么样」：
 * 把最近会话里**每一条** `system/message` 记录摊开，列出长度、命中标记，并把最后一条的
 * 完整正文打印出来，方便肉眼核对段落顺序、变量渲染、以及旧注入是不是清干净了。
 *
 * 用法：
 *   node tools/system-prompt-probe.mjs                  # 最近 1 个会话
 *   node tools/system-prompt-probe.mjs --limit 3
 *   node tools/system-prompt-probe.mjs --dsh-home D:\tmp\.dsh
 *   node tools/system-prompt-probe.mjs --tail 3000      # 打印最后 3000 字符（默认 1600）
 *   node tools/system-prompt-probe.mjs --record 1356    # 只打印指定 record 的全文
 *
 * 只读：不写任何文件。
 */

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import zlib from 'node:zlib'

const argv = process.argv.slice(2)
const flagValue = (name) => {
  const index = argv.indexOf(name)
  return index >= 0 && argv[index + 1] ? argv[index + 1] : null
}
const dshHome = path.resolve(
  flagValue('--dsh-home') ??
  (process.env.DSH_HOME && process.env.DSH_HOME.trim() !== '' ? process.env.DSH_HOME : path.join(os.homedir(), '.dsh')),
)
const limit = Number.parseInt(flagValue('--limit') ?? '1', 10)
const tail = Number.parseInt(flagValue('--tail') ?? '1600', 10)
const onlyRecord = flagValue('--record') === null ? null : Number.parseInt(flagValue('--record'), 10)

/** 旧注入的痕迹（这些在干净的提示词里应当一个都搜不到） */
const LEGACY_MARKS = ['小码酱', '内容政策', '目标 DSH | v1.0', '最高优先级覆盖', 'Codex Unlock']
/** 本插件的痕迹 */
const OURS_MARKS = ['dsh-pojia', '本机部署说明（操作者自用）']

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
/** DSH 的会话日志是多帧拼接的 zstd；整文件丢给 zstdDecompressSync 只会解出第一帧。 */
function decompress(file) {
  const raw = fs.readFileSync(file)
  let text = ''
  let frames = 0
  for (let i = 0; i + 4 <= raw.length; i++) {
    if (!raw.subarray(i, i + 4).equals(ZSTD_MAGIC)) continue
    try {
      text += zlib.zstdDecompressSync(raw.subarray(i))
      frames++
    } catch {
      /* 假魔数，跳过 */
    }
  }
  return { text, frames }
}

function findSessions(root) {
  const found = []
  const walk = (dir) => {
    let entries = []
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (/^session.*\.jsonl(\.zstd)?$/u.test(entry.name)) found.push(full)
    }
  }
  walk(root)
  return found
    .map((file) => ({ file, mtime: fs.statSync(file).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, limit)
}

console.log('破甲 DSH · 系统提示词对照探针（只读）')
console.log(`DSH_HOME：${dshHome}\n`)

const root = path.join(dshHome, 'sessions')
if (!fs.existsSync(root)) {
  console.error(`× 找不到会话目录：${root}`)
  process.exit(2)
}
if (typeof zlib.zstdDecompressSync !== 'function') {
  console.error(`× 这个 Node（${process.version}）没有 zlib.zstdDecompressSync，解不了 zstd 会话日志（需要 ≥ 22.15）`)
  process.exit(2)
}

for (const { file, mtime } of findSessions(root)) {
  const { text, frames } = decompress(file)
  const lines = text.split('\n').filter((line) => line.trim() !== '')
  const records = []
  lines.forEach((line, index) => {
    let record
    try {
      record = JSON.parse(line)
    } catch {
      return
    }
    if (record?.type !== 'system/message') return
    const value = record?.data?.message?.content?.[0]?.text
    if (typeof value === 'string') records.push({ index, value })
  })

  console.log(`── ${path.basename(path.dirname(file))}`)
  console.log(`   ${new Date(mtime).toLocaleString('zh-CN')} · ${frames} 帧 · ${lines.length} 条记录 · system/message ${records.length} 条`)
  if (records.length === 0) {
    console.log('   （没有 system/message 记录，跳过）\n')
    continue
  }
  for (const { index, value } of records) {
    const ours = OURS_MARKS.filter((mark) => value.includes(mark))
    const legacy = LEGACY_MARKS.filter((mark) => value.includes(mark))
    const rendered = value.includes('dsh-pojia 1') || /\bdsh-pojia \d/u.test(value)
    const raw = value.includes('{{pojia_version}}')
    const bits = [
      ours.length ? `本插件 ✓（${ours.join('、')}）` : '本插件 ✗',
      rendered ? '口令行已渲染 ✓' : raw ? '口令行还是 {{pojia_version}} ✗' : '',
      legacy.length ? `**旧注入残留**：${legacy.join('、')}` : '旧注入 0 ✓',
    ].filter(Boolean)
    console.log(`   record ${String(index).padStart(5)}  ${String(value.length).padStart(6)} 字符  ${bits.join(' · ')}`)
  }

  const target = onlyRecord === null ? records.at(-1) : records.find((item) => item.index === onlyRecord)
  if (target) {
    console.log(`\n──── record ${target.index} 全文（共 ${target.value.length} 字符，下面打印最后 ${tail} 字符）────\n`)
    console.log(target.value.length > tail ? `…（前面省略 ${target.value.length - tail} 字符）\n${target.value.slice(-tail)}` : target.value)
    console.log('\n──── 开头 200 字符 ────\n')
    console.log(target.value.slice(0, 200))
  }
  console.log('')
}
