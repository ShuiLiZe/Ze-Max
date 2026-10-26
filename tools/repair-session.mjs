/**
 * 修复被 hotfix14 的「无斜杠中文命令」写坏的会话日志（hotfix15/hotfix16 的收尾动作）。
 *
 * 症状：打开会话报
 *   `历史加载失败：failed to project session "…": Cannot read properties of undefined
 *    (reading 'length')`（gateway/internal）
 * 或者修好第一处后又冒：
 *   `token meter: assistant/message at seq N has no matching step/start event`
 *
 * 根因（两处，都是「回执只写了一条光杆 assistant/message」造成的）：
 *   1. `dsh-token-meter/lib/index.js:390` —— `usage === void 0` 时落到 `:392`
 *      `lastAssistantStreamChunk(event.data.stream, "usage")`，该函数第一行是
 *      `dsh-llm/lib/index.js:1412` 的 `stream.length` → `reading 'length'`。
 *   2. `dsh-token-meter/lib/index.js:766` —— 每条 `assistant/message` 必须有同
 *      `{turn,step}` 的 `step/start` 兜着（`:754` 还禁止前一步没 `step/end` 就重开）。
 *
 * 本脚本把一个坏 turn 补成宿主正常形状（照抄
 * `dsh-agent-loop/lib/index.js:968/1061/1144/992`）：
 *   step/start → user/message × N → assistant/message(+stream:[]) → step/end
 * 其中 user/message 用 `agent/inbox/spliced` 的 `inserted` 与 `removedCount`
 * 做 FIFO 配对捞回（消息被 claim 掉之后，日志里就只剩这一处副本了）。
 *
 * ⚠ 帧布局（hotfix17 的教训，务必保持）：会话文件是一串拼接的 zstd 帧，
 *   宿主要求 **第一帧的明文正好是头那一行**（`assertIndependentHeaderFrame`，
 *   dsh-session-persistence-jsonl/lib/index.js:1892）。早先的版本把整份日志压成
 *   一个帧写回，宿主的 `listArtifacts()`（:3031-3057 对 Corpus 错误 `continue`）
 *   就再也不会列出这个会话 —— 侧栏里它会直接消失（既不报错也不提示）。
 *   写盘一律走 `writeSessionFile()`：首帧=头行，其余每帧 ≤64 条事件。
 *   只坏布局、事件好时走 `rewriteFrames()`（逐字节搬事件体，连 seq 都不动）。
 *
 * 用法：
 *   node tools\repair-session.mjs <session.v4.jsonl.zstd> [--dry] [--check] [--quiet]
 *   --dry    只打印将要写入的内容，不落盘
 *   --check  只体检（坏就退出码 2，好就 0），给批量扫描用
 *   --quiet  少打印（批量扫描时用）
 *   --min-age 60   文件 mtime 比这个秒数还新就跳过（默认 0；批量扫描/看门狗用）
 *
 * 退出码：0 好/已修 · 2 需要修（--check）· 3 文件读不开 · 4 修完仍不合形状（拒绝写盘）
 *         · 5 太新跳过（--min-age）
 */
import { readFileSync, writeFileSync, copyFileSync, existsSync, statSync } from 'node:fs'
import { zstdCompressSync, zstdDecompressSync, constants } from 'node:zlib'

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

/** 逐帧解 zstd（宿主的会话文件是「每次 flush 追加一帧」的拼接流）。 */
export function readFrames(path) {
  const buf = readFileSync(path)
  const texts = []
  let off = 0
  let frame = 0
  while (off < buf.length) {
    if (!buf.subarray(off, off + 4).equals(MAGIC)) {
      // 有些版本的文件不是帧拼接（单一 zstd 流）；退化为整文件解一次
      if (frame === 0) return zstdDecompressSync(buf).toString('utf8')
      throw new Error(`第 ${off} 字节起不是 zstd 帧头`)
    }
    let end = buf.indexOf(MAGIC, off + 4)
    if (end < 0) end = buf.length
    texts.push(zstdDecompressSync(buf.subarray(off, end)).toString('utf8'))
    off = end
    frame += 1
  }
  return texts.join('')
}

/** 把会话文件读成一串记录（第 0 条是 `session` 头）。读不开就抛。 */
export function readRecords(path) {
  return readFrames(path)
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line))
}

/** 逐帧解 zstd，**保留帧边界**（每帧一份明文）。非帧拼接时退化为整文件解一次。 */
export function readFrameChunks(path) {
  const buf = readFileSync(path)
  const chunks = []
  let off = 0
  while (off < buf.length) {
    if (!buf.subarray(off, off + 4).equals(MAGIC)) {
      if (chunks.length === 0) return [zstdDecompressSync(buf).toString('utf8')]
      throw new Error(`第 ${off} 字节起不是 zstd 帧头`)
    }
    let end = buf.indexOf(MAGIC, off + 4)
    if (end < 0) end = buf.length
    chunks.push(zstdDecompressSync(buf.subarray(off, end)).toString('utf8'))
    off = end
  }
  return chunks
}

/**
 * 只解**第一帧**（体检时用：一个会话库几百个文件，全解一遍没必要）。
 * 非帧拼接时退化为整文件解一次 —— 那正是要抓的 hotfix16 形态。
 */
export function readFirstFrame(path) {
  const buf = readFileSync(path)
  if (buf.length === 0) return ''
  if (!buf.subarray(0, 4).equals(MAGIC)) return zstdDecompressSync(buf).toString('utf8')
  let end = buf.indexOf(MAGIC, 4)
  if (end < 0) end = buf.length
  return zstdDecompressSync(buf.subarray(0, end)).toString('utf8')
}

/**
 * 宿主的硬不变量：**第一帧必须正好是头那一行**（`assertIndependentHeaderFrame`，
 * dsh-session-persistence-jsonl/lib/index.js:1892）。违反它的文件会被
 * `listArtifacts()`（:3031-3057 对 Corpus 错误直接 `continue`）**静默跳过** ——
 * 会话就从 `session/list` 和工作区台账里彻底消失（hotfix16 的教训）。
 * @param options.countFrames - false 时只解第一帧（快；`frames` 报 null）
 */
export function checkHeaderFrame(path, options = {}) {
  const { countFrames = true } = options
  const chunks = countFrames ? readFrameChunks(path) : [readFirstFrame(path)]
  const first = chunks[0] ?? ''
  return {
    ok: first.length > 0 && first.indexOf('\n') === first.length - 1,
    frames: countFrames ? chunks.length : null,
    firstLine: first.slice(0, first.indexOf('\n') < 0 ? first.length : first.indexOf('\n')).slice(0, 120),
    firstBytes: Buffer.byteLength(first),
  }
}

/** 按宿主格式写盘：第一帧只装头行，其余每帧装一批事件行（每帧明文都以换行收尾）。 */
export function writeSessionFile(path, header, events, options = {}) {
  const { batchLines = 64, level = 3 } = options
  const compress = (text) =>
    zstdCompressSync(Buffer.from(text, 'utf8'), { params: { [constants.ZSTD_c_compressionLevel]: level } })
  const frames = [compress(`${JSON.stringify(header)}\n`)]
  for (let index = 0; index < events.length; index += batchLines) {
    frames.push(compress(`${events.slice(index, index + batchLines).map((event) => JSON.stringify(event)).join('\n')}\n`))
  }
  const bytes = Buffer.concat(frames)
  writeFileSync(path, bytes)
  return { frames: frames.length, bytes: bytes.length }
}

/**
 * **只重排帧边界，一个字符都不改**：第一帧 = 原来那一行头，其余行按批装帧。
 * 专治 hotfix16 的「整文件一帧」写法（`assertIndependentHeaderFrame` 不认它），
 * 事件体原样搬运 —— 不走 `planRepair`，所以 `seq` 也不会被重排。
 */
export function rewriteFrames(path, options = {}) {
  const { batchLines = 64, level = 3 } = options
  const raw = readFrames(path)
  const cut = raw.indexOf('\n')
  if (cut < 0) throw new Error('会话文件里没有换行（读不出头行）')
  const compress = (text) =>
    zstdCompressSync(Buffer.from(text, 'utf8'), { params: { [constants.ZSTD_c_compressionLevel]: level } })
  const frames = [compress(raw.slice(0, cut + 1))]
  const lines = raw.slice(cut + 1).split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  for (let index = 0; index < lines.length; index += batchLines) {
    frames.push(compress(`${lines.slice(index, index + batchLines).join('\n')}\n`))
  }
  const bytes = Buffer.concat(frames)
  writeFileSync(path, bytes)
  return { frames: frames.length, bytes: bytes.length }
}

/**
 * 体检 + 规划修复（纯函数，不碰盘）。
 * @returns {{ header, events, broken, plan, usersRecovered }}
 *   broken: [{ index, event, needStream, needStepStart, users }]
 *   plan: 逐条「要写进文件」的记录（seq 已重排）
 */
export function planRepair(records) {
  const header = records[0]
  if (header?.type !== 'session') throw new Error('第一行不是 session 头')
  const events = records.slice(1)

  // 已在日志里的 user/message，用来给捞回的消息去重
  const presentUserIds = new Set()
  for (const e of events) if (e.type === 'user/message' && e.data?.id !== undefined) presentUserIds.add(e.data.id)

  const pending = [] // 被 splice 进来、还没被消费的用户消息
  const broken = []
  let openStep
  let consumed = []

  events.forEach((event, index) => {
    const d = event.data ?? {}
    switch (event.type) {
      case 'agent/inbox/spliced': {
        for (const m of d.inserted ?? []) if (m?.role === 'user') pending.push(m)
        if (Number.isInteger(d.removedCount) && d.removedCount > 0) consumed = pending.splice(0, d.removedCount)
        break
      }
      case 'step/start':
        openStep = { turn: d.turn, step: d.step }
        break
      case 'step/end':
        openStep = undefined
        break
      case 'assistant/message': {
        const needStream = !Array.isArray(d.stream)
        const needStepStart = !(openStep !== undefined && openStep.turn === d.turn && openStep.step === d.step)
        if (!needStream && !needStepStart) break
        // 捞回用户那句：优先用「刚刚被消费掉的那批」，没有再退化成「inbox 里还挂着的」
        const pool = consumed.length > 0 ? consumed : pending.splice(0)
        const users = []
        for (const m of pool) {
          if (presentUserIds.has(m?.id)) continue
          if (m?.id !== undefined) presentUserIds.add(m.id)
          users.push(m)
        }
        consumed = []
        broken.push({ index, event, needStream, needStepStart, users })
        break
      }
      default:
        break
    }
  })

  const out = []
  const brokenByIndex = new Map(broken.map((b) => [b.index, b]))
  events.forEach((event, index) => {
    const fix = brokenByIndex.get(index)
    if (fix === undefined) {
      out.push(event)
      return
    }
    const d = event.data ?? {}
    const time = Number.isFinite(event.time) ? event.time : Date.now()
    if (fix.needStepStart) out.push({ type: 'step/start', time: time - 2, data: { turn: d.turn, step: d.step } })
    for (const message of fix.users) {
      out.push({ type: 'user/message', time: time - 1, data: message, surfaceOp: 'append' })
    }
    out.push({
      type: 'assistant/message',
      time,
      data: { ...d, stream: Array.isArray(d.stream) ? d.stream : [] },
      surfaceOp: event.surfaceOp ?? 'append',
    })
    if (fix.needStepStart) out.push({ type: 'step/end', time: time + 1, data: { turn: d.turn, step: d.step } })
  })

  out.forEach((e, index) => {
    e.seq = index
  })

  return {
    header,
    events,
    broken,
    plan: out,
    usersRecovered: broken.reduce((n, b) => n + b.users.length, 0),
  }
}

/**
 * 校验一份事件序列是否满足宿主投影的硬契约。
 * 三条都来自真源码：`dsh-session/lib/index.js` 的 `assertAssistantSettlementShape`
 * （`Array.isArray(data.stream)`）与 `dsh-token-meter/lib/index.js:754/758/766` 的配对检查。
 * @returns 问题描述数组（空数组 = 合形状）
 */
export function verify(events) {
  const problems = []
  let openStep
  for (const e of events) {
    const d = e.data ?? {}
    if (e.type === 'step/start') {
      if (openStep !== undefined) problems.push(`seq${e.seq} step/start 前一步 ${openStep.turn}/${openStep.step} 没有 step/end`)
      openStep = { turn: d.turn, step: d.step }
    } else if (e.type === 'step/end') {
      if (openStep === undefined || openStep.turn !== d.turn || openStep.step !== d.step) problems.push(`seq${e.seq} step/end 没有配对 step/start`)
      openStep = undefined
    } else if (e.type === 'assistant/message') {
      if (!Array.isArray(d.stream)) problems.push(`seq${e.seq} assistant/message 缺 stream 数组`)
      if (openStep === undefined || openStep.turn !== d.turn || openStep.step !== d.step) problems.push(`seq${e.seq} assistant/message 没有配对 step/start`)
    }
  }
  return problems
}

/**
 * 修一个会话文件（体检 → 规划 → 备份 → 写回）。
 * @param path - `session*.jsonl.zstd`
 * @param options.dry - 只规划不写盘
 * @param options.check - 只体检（返回 status 'ok' / 'needs-repair'），不写盘
 * @param options.minAgeSeconds - 文件 mtime 比这还新就跳过（防止和正在写的宿主抢文件）
 * @returns {{
 *   status: 'ok'|'needs-repair'|'repaired'|'would-repair'|'unreadable'|'too-young'|'unsafe',
 *   path, broken, usersRecovered, problems, backup, bytes, reason, records
 * }}
 */
export function repairFile(path, options = {}) {
  const { dry = false, check = false, minAgeSeconds = 0 } = options
  const base = { path, broken: 0, usersRecovered: 0, problems: [], backup: null, bytes: 0, reason: null, records: 0 }

  if (!existsSync(path)) return { ...base, status: 'unreadable', reason: '文件不存在' }
  if (minAgeSeconds > 0) {
    const ageSeconds = (Date.now() - statSync(path).mtimeMs) / 1000
    if (ageSeconds < minAgeSeconds) return { ...base, status: 'too-young', reason: `mtime 只有 ${ageSeconds.toFixed(1)}s` }
  }

  let records
  try {
    records = readRecords(path)
  } catch (error) {
    return { ...base, status: 'unreadable', reason: error.message }
  }

  let planned
  try {
    planned = planRepair(records)
  } catch (error) {
    return { ...base, status: 'unreadable', reason: error.message, records: records.length - 1 }
  }

  const { broken, plan, usersRecovered } = planned
  const problems = verify(plan)
  const result = {
    ...base,
    broken: broken.length,
    usersRecovered,
    problems,
    records: records.length - 1,
    detail: broken.map((b) => ({
      seq: b.event.seq,
      turn: b.event.data?.turn,
      step: b.event.data?.step,
      needStream: b.needStream,
      needStepStart: b.needStepStart,
      users: b.users.length,
    })),
  }

  const layout = checkHeaderFrame(path)
  const eventsOk = broken.length === 0 && problems.length === 0
  const layoutReason = layout.ok ? null : `第一帧不是头行（当前 ${layout.frames} 帧，首帧 ${layout.firstBytes} 字节）`

  if (eventsOk && layout.ok) return { ...result, status: 'ok', frames: layout.frames }
  if (!eventsOk && broken.length === 0) return { ...result, status: 'unsafe', reason: `形状问题 ${problems.length} 处` }
  if (check) return { ...result, status: 'needs-repair', reason: layoutReason, frames: layout.frames }
  if (!eventsOk && problems.length > 0) return { ...result, status: 'unsafe', reason: '修完仍不合形状，拒绝写盘' }
  if (dry) return { ...result, status: 'would-repair', reason: layoutReason, frames: layout.frames }

  const stamp = new Date().toISOString().replace(/[:.]/gu, '-')
  const backup = `${path}.bak-hotfix15-${stamp}`
  copyFileSync(path, backup)
  /* 只坏布局 → 事件体逐字节搬运（连 seq 都不动）；事件也坏 → 写 plan（seq 已重排）。 */
  const written = eventsOk ? rewriteFrames(path, options) : writeSessionFile(path, records[0], plan)
  return {
    ...result,
    status: 'repaired',
    backup,
    bytes: written.bytes,
    frames: written.frames,
    reason: layoutReason,
  }
}

const isMain = process.argv[1] !== undefined && import.meta.url === new URL(`file:///${process.argv[1].replace(/\\/gu, '/')}`).href
if (isMain) {
  const path = process.argv[2]
  const dry = process.argv.includes('--dry')
  const check = process.argv.includes('--check')
  const quiet = process.argv.includes('--quiet')
  const minAgeIndex = process.argv.indexOf('--min-age')
  const minAgeSeconds = minAgeIndex >= 0 ? Number.parseFloat(process.argv[minAgeIndex + 1] ?? '0') : 0
  if (!path || path.startsWith('--')) throw new Error('用法：node tools\\repair-session.mjs <session.v4.jsonl.zstd> [--dry] [--check] [--quiet] [--min-age 秒]')

  const r = repairFile(path, { dry, check, minAgeSeconds })

  if (!quiet) {
    console.log(`文件：${r.path}`)
    if (r.status === 'unreadable') console.log(`❗ 读不开：${r.reason}`)
    else {
      console.log(`事件 ${r.records} 条 / 待修 assistant/message ${r.broken} 条 / 捞回用户消息 ${r.usersRecovered} 条`)
      for (const d of r.detail ?? []) {
        console.log(
          `  seq${d.seq} turn:step=${d.turn}:${d.step} 缺${[d.needStream ? 'stream' : '', d.needStepStart ? 'step/start' : ''].filter(Boolean).join('+')} 捞回用户消息 ${d.users} 条`,
        )
      }
      for (const p of r.problems.slice(0, 20)) console.log(`  ⚠ ${p}`)
    }
  }

  switch (r.status) {
    case 'ok':
      if (!quiet) console.log(`✅ 形状合法、帧布局合法（${r.frames} 帧），无需修复`)
      process.exit(0)
    case 'repaired':
      if (r.reason) console.log(`⚠ 帧布局不合法：${r.reason}`)
      console.log(`已备份 → ${r.backup}`)
      console.log(`已写回 → ${r.path}（${r.bytes} 字节 / ${r.frames} 帧：首帧=头行，其余每帧最多 64 条事件）`)
      process.exit(0)
    case 'would-repair':
      console.log(`--dry：没有写盘（${r.reason ?? `将写入约 ${r.records + r.broken * 3} 条记录`}）`)
      process.exit(check ? 2 : 0)
    case 'needs-repair':
      console.log(
        `❗ 需要修复：${r.path}（坏记录 ${r.broken} 条${r.problems.length > 0 ? `，另有形状问题 ${r.problems.length} 条` : ''}${r.reason ? `；${r.reason}` : ''}）`,
      )
      process.exit(2)
    case 'too-young':
      console.log(`⏭ 跳过（${r.reason}，--min-age ${minAgeSeconds}）：${r.path}`)
      process.exit(5)
    case 'unsafe':
      console.log(`❗ 拒绝写盘：${r.reason}（${r.path}）`)
      process.exit(4)
    default:
      console.log(`❗ 读不开：${r.reason}（${r.path}）`)
      process.exit(3)
  }
}
