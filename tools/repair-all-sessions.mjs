/**
 * 批量修会话日志：把被 hotfix14「无斜杠中文命令」写坏的会话一次全找出来修掉。
 *
 * 为什么要有这个：hotfix15 改的是**已装包里的 JS**，DSH 不重启就还是旧代码在跑
 * —— 也就是说「重启前再发一次破甲，就会再写坏一个会话」。在重启之前，这个脚本
 * 可以随时把已经坏掉的会话扫回来（也可以在 `--watch` 下挂着当看门狗）。
 *
 *   node tools\repair-all-sessions.mjs                 # 扫全部会话，坏的就修（自动备份）
 *   node tools\repair-all-sessions.mjs --check         # 只体检，列出坏的，不动盘
 *   node tools\repair-all-sessions.mjs --dry           # 看将被写回什么，不动盘
 *   node tools\repair-all-sessions.mjs --min-age 60    # 只碰 mtime 超过 60 秒的文件（默认 30）
 *   node tools\repair-all-sessions.mjs --watch --interval 30   # 每 30 秒扫一次，当看门狗
 *   node tools\repair-all-sessions.mjs --root D:\tmp\.dsh      # 换 DSH 主目录
 *
 * 安全：① 只碰 `session*.jsonl[.zstd]`（`.bak-*` 不在匹配里）② 写回前一律
 * `copyFileSync` 到 `.bak-hotfix15-<时间戳>` ③ `--min-age` 挡住正在被宿主写的
 * 文件（正在写的会话 mtime 是刚刚）④ 修完 `verify()` 不过就拒绝写盘。
 */
import { dshHome, sessionFiles } from '../lib/ui.js'
import { repairFile } from './repair-session.mjs'

/**
 * 扫一遍所有会话并按需修复。
 * @param options.root - DSH 主目录（默认 `dshHome()`）
 * @param options.dry - 只规划不写盘
 * @param options.check - 只体检
 * @param options.minAgeSeconds - 跳过太新的文件（默认 30 秒）
 * @param options.log - 逐条输出出口
 * @returns {{ scanned, ok, repaired, wouldRepair, tooYoung, unreadable, unsafe, entries }}
 */
export function repairAllSessions(options = {}) {
  const { root = dshHome(), dry = false, check = false, minAgeSeconds = 30, log = () => {} } = options
  const files = sessionFiles(root, Number.MAX_SAFE_INTEGER)
  const summary = { scanned: files.length, ok: 0, repaired: 0, wouldRepair: 0, tooYoung: 0, unreadable: 0, unsafe: 0, entries: [] }

  for (const file of files) {
    const r = repairFile(file.path, { dry, check, minAgeSeconds })
    const entry = { path: file.path, id: file.id, mtime: file.mtime, status: r.status, broken: r.broken, users: r.usersRecovered, backup: r.backup, reason: r.reason }
    summary.entries.push(entry)
    switch (r.status) {
      case 'ok':
        summary.ok++
        break
      case 'repaired':
        summary.repaired++
        log(`🔧 已修：${entry.id}（补 ${r.broken} 个 step · 捞回 ${r.usersRecovered} 条用户消息）→ 备份 ${r.backup}`)
        break
      case 'would-repair':
        summary.wouldRepair++
        log(`🔎 需要修（未动盘）：${entry.id}（补 ${r.broken} 个 step · 捞回 ${r.usersRecovered} 条用户消息${r.reason === null || r.reason === undefined ? '' : ` · ${r.reason}`}）`)
        break
      case 'needs-repair':
        summary.wouldRepair++
        log(`❗ 需要修：${entry.id}（坏记录 ${r.broken} 条${r.reason === null || r.reason === undefined ? '' : ` · ${r.reason}`}）`)
        break
      case 'too-young':
        summary.tooYoung++
        break
      case 'unsafe':
        summary.unsafe++
        log(`❗ 拒绝写盘：${entry.id} —— ${r.reason}`)
        break
      default:
        summary.unreadable++
        log(`❗ 读不开：${entry.id} —— ${r.reason}`)
        break
    }
  }
  return summary
}

const isMain = process.argv[1] !== undefined && import.meta.url === new URL(`file:///${process.argv[1].replace(/\\/gu, '/')}`).href
if (isMain) {
  const argv = process.argv.slice(2)
  const flagValue = (name, fallback) => {
    const index = argv.indexOf(name)
    return index >= 0 && argv[index + 1] !== undefined ? argv[index + 1] : fallback
  }
  const root = flagValue('--root', dshHome())
  const dry = argv.includes('--dry')
  const check = argv.includes('--check')
  const watch = argv.includes('--watch')
  const intervalSeconds = Number.parseFloat(flagValue('--interval', '30'))
  const minAgeSeconds = Number.parseFloat(flagValue('--min-age', '30'))

  const pass = () => {
    const summary = repairAllSessions({ root, dry, check, minAgeSeconds, log: (line) => console.log(line) })
    const changed = summary.repaired + summary.wouldRepair + summary.unsafe + summary.unreadable
    const head = `扫 ${summary.scanned} 个会话（${root}）· 好 ${summary.ok} · 修 ${summary.repaired} · 待修 ${summary.wouldRepair} · 太新跳过 ${summary.tooYoung} · 读不开 ${summary.unreadable}`
    if (changed > 0 || !watch) console.log(`${new Date().toLocaleTimeString('zh-CN')} ${head}`)
    return summary
  }

  if (!watch) {
    const summary = pass()
    if (summary.wouldRepair > 0 && check) process.exit(2)
    if (summary.unreadable > 0 || summary.unsafe > 0) process.exit(3)
    process.exit(0)
  }

  console.log(`看门狗已挂：每 ${intervalSeconds}s 扫一次 ${root}（只碰 mtime 早于 ${minAgeSeconds}s 的文件；Ctrl+C 退出）`)
  pass()
  setInterval(pass, Math.max(5, intervalSeconds) * 1000)
}
