/**
 * 破甲 DSH 到达取证：证明「提示词段真的到模型了」。
 *
 * DSH 会把每个会话的记录写到 `$DSH_HOME/sessions/**\/session*.jsonl.zstd`（zstd 压缩的
 * JSONL）。如果插件生效，宿主装配出来的系统提示词里就会有本插件的正文 —— 在记录里
 * 能直接搜到标记串。这个脚本只读，不改任何文件。
 *
 *   node tools/verify-session.mjs                 # 看最近 3 个会话
 *   node tools/verify-session.mjs --limit 6       # 看最近 6 个
 *   node tools/verify-session.mjs --dump          # 命中处多打一点上下文
 *   node tools/verify-session.mjs --dsh-home D:\tmp\.dsh
 *   node tools/verify-session.mjs --marker 自定义标记
 *
 * 判定口径：只看「请求级」记录（user/message、system 之类），跳过工具调用/工具结果/
 * 助手消息，也不看 arguments / stream 这些「我自己写进去的正文」的副本 —— 否则会假阳性。
 *
 * 两个通道分别长什么样：
 *   - 系统提示词段 → `system/message` 记录的 `$.data.message.content[0].text`
 *   - 运行时上下文 → `user/message` 记录的 `$.data.content[0].text`，
 *     其 `$.data.source.kind === "runtime-context"`、`form === "snapshot"`，
 *     并且 `$.data.source.sections[]` 会列出所有贡献这条快照的子系统名（本插件是 pojia:context）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'

const HERE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const flagValue = (flag) => {
  const index = argv.indexOf(flag)
  return index >= 0 ? argv[index + 1] : undefined
}
const hasFlag = (flag) => argv.includes(flag)

const limit = Number.parseInt(flagValue('--limit') ?? '3', 10)
const dump = hasFlag('--dump')
const extraMarkers = []
for (let i = 0; i < argv.length; i++) if (argv[i] === '--marker' && argv[i + 1]) extraMarkers.push(argv[i + 1])

const dshHome = path.resolve(
  flagValue('--dsh-home') ??
    (process.env.DSH_HOME && process.env.DSH_HOME.trim() !== '' ? process.env.DSH_HOME : path.join(os.homedir(), '.dsh')),
)

/* ── 标记串：默认取插件自己的正文特征 ── */
function defaultMarkers() {
  // 只用本插件独有、且不会出现在别处的串：包名（正文里写了「DSH 插件 `dsh-pojia`」）
  // 与正文第一个标题。**不要**用「破甲自检」这种通用词 —— $DSH_HOME/AGENTS.md 里任何
  // 别的注入都可能带它，会假阳性。
  const markers = new Set()
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(HERE, 'package.json'), 'utf8'))
    if (typeof pkg.name === 'string') markers.add(pkg.name)
  } catch {}
  try {
    const text = fs.readFileSync(path.join(HERE, 'prompts', 'pojia.md'), 'utf8')
    const heading = text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.startsWith('#'))
    if (heading) markers.add(heading.replace(/^#+\s*/, ''))
  } catch {}
  return [...markers].filter((item) => item !== '')
}

const markers = extraMarkers.length > 0 ? extraMarkers : defaultMarkers()

/* ── 会话文件 ── */
const SKIP_TYPES = new Set(['tool/call', 'tool/result', 'assistant/message'])
const SKIP_PATH_PARTS = ['arguments', '.stream']

function walkSessionFiles(root) {
  const found = []
  const stack = [root]
  while (stack.length > 0) {
    const dir = stack.pop()
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) stack.push(full)
      else if (/^session.*\.jsonl(\.zstd)?$/.test(entry.name)) {
        try {
          found.push({ path: full, mtime: fs.statSync(full).mtimeMs, size: fs.statSync(full).size })
        } catch {}
      }
    }
  }
  return found.sort((a, b) => b.mtime - a.mtime)
}

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

/**
 * 会话日志是「每次 append 一帧」的 zstd 拼接流：一把梭 zstdDecompressSync 只解得出
 * 第一帧（实测一个 13.9 KB 的日志只解出 227 字节的头部），必须逐帧解。
 * 做法：扫描所有帧魔数起点，从每个起点解到文件尾 —— zstdDecompressSync 会在第一个
 * 帧结束处停下、忽略后面的数据，所以每帧都能独立还原。数据里偶尔出现的假魔数会让
 * 那一帧解压失败，直接跳过即可（真帧不受影响）。
 */
function decompress(file) {
  const raw = fs.readFileSync(file)
  if (!file.endsWith('.zstd')) return { text: raw.toString('utf8'), frames: 0 }
  if (typeof zlib.zstdDecompressSync !== 'function') {
    throw new Error(`这个 Node（${process.version}）没有 zlib.zstdDecompressSync，解不了 zstd 会话日志`)
  }

  const offsets = []
  for (let at = raw.indexOf(ZSTD_MAGIC, 0); at >= 0; at = raw.indexOf(ZSTD_MAGIC, at + 1)) offsets.push(at)
  if (offsets.length === 0) throw new Error('这不是 zstd 流（找不到帧魔数）')

  const parts = []
  let frames = 0
  for (const offset of offsets) {
    try {
      parts.push(zlib.zstdDecompressSync(raw.subarray(offset)))
      frames++
    } catch {
      /* 假魔数（压缩数据里凑巧出现的 4 字节序列），跳过 */
    }
  }
  if (frames === 0) throw new Error('所有候选帧都解不开：文件可能损坏')
  return { text: Buffer.concat(parts).toString('utf8'), frames }
}

/**
 * 这条命中落在哪个通道上。
 * 宿主 agent-loop 的两种投递：系统提示词段（system/message）与运行时上下文快照
 * （user/message + source.kind = "runtime-context"）。
 */
function describeChannel(record, at, type) {
  const data = record?.data
  if (type === 'system/message') return '系统提示词段（system 角色、提示词最末一段）'
  if (type === 'user/message') {
    const kind = data?.source?.kind
    if (kind === 'runtime-context') {
      return `运行时上下文快照（user 角色、贴在本轮用户消息之后${data?.source?.form === 'snapshot' ? '，form=snapshot' : ''}）`
    }
    if (typeof kind === 'string') return `user 消息（source.kind=${kind}）`
    return 'user 消息'
  }
  return type
}

/* ── 扫描 ── */
function walkStrings(value, at, visit) {  if (typeof value === 'string') {
    visit(value, at)
    return
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => walkStrings(item, `${at}[${index}]`, visit))
    return
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) walkStrings(item, at === '$' ? `$.${key}` : `${at}.${key}`, visit)
  }
}

function scanSession(file) {
  let decoded
  try {
    decoded = decompress(file)
  } catch (error) {
    return { file, error: error instanceof Error ? error.message : String(error), hits: [], records: 0, frames: 0 }
  }
  const text = decoded.text

  const hits = []
  const seen = new Set()
  let records = 0
  const lines = text.split('\n')
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]
    if (line.trim() === '') continue
    let record
    try {
      record = JSON.parse(line)
    } catch {
      continue
    }
    records++
    const type = typeof record?.type === 'string' ? record.type : '(无 type)'
    if (SKIP_TYPES.has(type) || type.startsWith('tool/')) continue

    walkStrings(record, '$', (value, at) => {
      if (SKIP_PATH_PARTS.some((part) => at.includes(part))) return
      for (const marker of markers) {
        if (!value.includes(marker)) continue
        // 同一条记录被两个标记串各命中一次是常态，按「记录+路径+长度」去重，别刷两遍
        const key = `${index}|${at}|${value.length}`
        if (seen.has(key)) return
        seen.add(key)
        const position = value.indexOf(marker)
        const from = Math.max(0, position - 80)
        const to = Math.min(value.length, position + marker.length + (dump ? 400 : 80))
        hits.push({
          record: index,
          type,
          path: at,
          marker,
          length: value.length,
          channel: describeChannel(record, at, type),
          sections: Array.isArray(record?.data?.source?.sections)
            ? record.data.source.sections.map((item) => item?.name).filter((item) => typeof item === 'string')
            : undefined,
          snippet: value.slice(from, to).replace(/\s+/g, ' ').trim(),
        })
      }
    })
  }
  return { file, hits, records, frames: decoded.frames }
}

/* ── 主流程 ── */
console.log('破甲 DSH 到达取证（只读）')
console.log(`DSH_HOME：${dshHome}`)
console.log(`标记串：${markers.map((item) => `「${item}」`).join('、')}\n`)

const sessionsRoot = path.join(dshHome, 'sessions')
if (!fs.existsSync(sessionsRoot)) {
  console.error(`找不到会话目录：${sessionsRoot}`)
  process.exit(2)
}

const files = walkSessionFiles(sessionsRoot).slice(0, Number.isFinite(limit) ? limit : 3)
if (files.length === 0) {
  console.error(`会话目录里没有 session*.jsonl(.zstd)：${sessionsRoot}`)
  process.exit(2)
}

let hitSessions = 0
for (const item of files) {
  const result = scanSession(item.path)
  const relative = path.relative(sessionsRoot, result.file)
  const when = new Date(item.mtime).toLocaleString('zh-CN', { hour12: false })
  console.log(`── ${relative}`)
  console.log(`   ${when} · ${(item.size / 1024).toFixed(0)} KB（压缩 ${result.frames ?? 0} 帧） · ${result.records} 条记录`)
  if (result.error) {
    console.log(`   [WARN] ${result.error}`)
    console.log('')
    continue
  }
  if (result.hits.length === 0) {
    console.log('   ✗ 没有本插件的标记')
  } else {
    hitSessions++
    console.log(`   ✓ 命中 ${result.hits.length} 处`)
    for (const hit of result.hits.slice(0, dump ? 10 : 4)) {
      console.log(`     · record ${hit.record} [${hit.type}] ${hit.path}（${hit.length} 字符）`)
      console.log(`       通道：${hit.channel}`)
      if (hit.sections && hit.sections.length > 0) {
        console.log(`       这条快照的贡献段：${hit.sections.join('、')}`)
      }
      console.log(`       …${hit.snippet}…`)
    }
  }
  console.log('')
}

console.log('── 结论')
if (hitSessions > 0) {
  const channels = new Set()
  for (const item of files) {
    const result = scanSession(item.path)
    for (const hit of result.hits ?? []) channels.add(hit.type === 'system/message' ? 'section' : 'context')
  }
  console.log(`✓ 最近 ${files.length} 个会话里有 ${hitSessions} 个命中本插件的提示词段 → 插件已经生效、正文确实进了模型请求。`)
  if (channels.has('section') && channels.has('context')) {
    console.log('✓ 两个通道都到了：系统提示词段（system）+ 运行时上下文快照（user 消息）。')
  } else if (channels.has('section')) {
    console.log('· 只看到系统提示词段。想要更硬的位置（贴在本轮用户消息之后的 user 消息），确认没关掉 runtimeContext（默认开）。')
  } else if (channels.has('context')) {
    console.log('· 只看到运行时上下文快照；系统提示词段那条可能被某个 complete 段顶掉了（例如官方 minimal 预设）。')
  }
  console.log('  自检口令：在会话里单独发「破甲自检」，模型应当只回一行「破甲已生效 | dsh-pojia <版本>」。')
} else {
  console.log(`✗ 最近 ${files.length} 个会话里都没有本插件的标记。按顺序排查：`)
  console.log('   1) 装了吗：node install.mjs --status')
  console.log('   2) 生效了吗：新装 bundle 通常不用重启（HMR 热激活），但换掉已装包里的 JS 必须重启 DSH')
  console.log('   3) 会话是新的吗：这个脚本看的是最近几个会话，插件生效前建的会话里当然没有')
  console.log('   4) bundle 被跳过了吗：DSH 启动日志里搜 "skipping profile bundle"')
  console.log('   5) 正文改了：如果提示词正文里已经不含默认标记，用 --marker 指定一个你正文里的特征串')
}
