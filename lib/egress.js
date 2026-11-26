/**
 * Ze Max —— 出口闸门自检（对齐本机 `zeskill/scripts/ze_net.py check`）
 *
 * 只做**观测**，不做出站代理：真正的出口拦截在 `ze_net.py gate` 那侧。这里给的是
 * 「现在这台机器的出口到底干不干净」的一次性按钮 —— 因为 `check` 要联网探针，
 * 实测 7.3 秒（python 3.13.15），绝不能每轮调。
 *
 * 三道防线（缺一不可，任何一条拿不到就如实说「查不了」，不伪造 PASS）：
 *   1. 宿主 `subprocess` 服务：拿不到 → 不可用（不退回 child_process 直跑，那会绕过沙箱）。
 *   2. 脚本存在性：`<$DSH_HOME>/skills/zeskill/scripts/ze_net.py`。
 *   3. 有 python：`subprocess.resolveExecutable('python')`。
 *
 * 结果缓存在内存里（TTL 60 秒），面板连点不会把宿主钉住。
 */
import { existsSync } from 'node:fs'
import { dirname } from 'node:path'
import { egressScript, parseEgress } from './report.js'
import { dshHome } from './ui.js'

/** 一次 check 的最长等待（脚本实测 7.3 秒，留 3 倍余量）。 */
const TIMEOUT_MS = 24000
/** 结果缓存时长。 */
const CACHE_TTL_MS = 60_000
/** stdout/stderr 各留多少字节。 */
const MAX_OUTPUT = 1 << 20

/**
 * 探测一次出口。
 *
 * @param ctx - 插件 ctx（只需 `get()`）。
 * @param options.home - `$DSH_HOME`；缺省走 {@link dshHome}。
 * @param options.force - 忽略缓存强制重跑。
 * @param options.log - `log.info` 形态的日志出口。
 * @returns `{ok, available, reason, script, exitCode, verdict, lines, at, cached}`
 */
export async function probeEgress(ctx, options = {}) {
  const home = typeof options.home === 'string' && options.home !== '' ? options.home : dshHome()
  const script = egressScript(home)
  const now = Date.now()

  const base = { available: false, script, exitCode: null, verdict: '', lines: [], at: new Date(now).toISOString(), cached: false }

  if (options.force !== true && cache.value !== null && now - cache.at < CACHE_TTL_MS) {
    return { ...cache.value, cached: true }
  }

  if (!existsSync(script)) {
    const result = { ...base, ok: false, reason: `找不到出口闸门脚本：${script}` }
    cache.value = result
    cache.at = now
    return result
  }

  let subprocess = null
  try {
    subprocess = typeof ctx?.get === 'function' ? ctx.get('subprocess') : undefined
  } catch {
    subprocess = undefined
  }
  if (subprocess === null || subprocess === undefined || typeof subprocess.spawn !== 'function') {
    return { ...base, ok: false, reason: '宿主没有 subprocess 服务，查不了出口（不回退到直接 spawn）' }
  }

  let python = null
  try {
    python = await subprocess.resolveExecutable('python')
  } catch (error) {
    return { ...base, ok: false, reason: `找不到 python：${error instanceof Error ? error.message : String(error)}` }
  }
  if (typeof python !== 'string' || python === '') {
    return { ...base, ok: false, reason: '找不到 python（resolveExecutable 返回空）' }
  }

  let handle = null
  try {
    handle = subprocess.spawn({
      argv: [python, script, 'check'],
      cwd: dirname(script),
      stdio: {
        stdin: 'ignore',
        stdout: { maxBytes: MAX_OUTPUT },
        stderr: { maxBytes: MAX_OUTPUT },
      },
      graceMs: TIMEOUT_MS,
    })
  } catch (error) {
    return { ...base, ok: false, reason: `起不了子进程：${error instanceof Error ? error.message : String(error)}` }
  }

  let exitCode = null
  try {
    const done = await withTimeout(handle.done, TIMEOUT_MS)
    exitCode = typeof done?.exitCode === 'number' ? done.exitCode : null
  } catch (error) {
    try {
      handle.terminate()
    } catch {
      /* 停不掉也不阻塞：下面照常读已有输出 */
    }
    const result = { ...base, ok: false, reason: `出口校验超时（${TIMEOUT_MS} ms）：${error instanceof Error ? error.message : String(error)}` }
    cache.value = result
    cache.at = now
    return result
  }

  const stdout = readCollected(handle, 'stdout')
  const stderr = readCollected(handle, 'stderr')
  const parsed = parseEgress(stdout, stderr, exitCode)
  const result = {
    ...base,
    available: true,
    ok: parsed.ok,
    exitCode: parsed.exitCode,
    verdict: parsed.verdict,
    lines: parsed.lines,
    pass: parsed.pass,
    fail: parsed.fail,
    blocked: parsed.blocked,
    reason: parsed.ok ? null : parsed.verdict,
  }
  cache.value = result
  cache.at = now
  if (typeof options.log === 'function') {
    options.log(`[Ze Max] 出口校验：${parsed.ok ? 'PASS' : 'FAIL'}（exit ${exitCode ?? '未知'}）`)
  }
  return result
}

const cache = { value: null, at: 0 }

/** 清掉缓存（面板上「重新检测」用）。 */
export function clearEgressCache() {
  cache.value = null
  cache.at = 0
}

/** 从 `SubprocessHandle.collected` 里读一次全部输出；读不动返回空串。 */
function readCollected(handle, name) {
  try {
    const collector = handle?.collected?.[name]
    if (collector === null || collector === undefined || typeof collector.readFrom !== 'function') return ''
    const read = collector.readFrom(0)
    return typeof read?.text === 'string' ? read.text : ''
  } catch {
    return ''
  }
}

/** Promise 超时包装（不依赖宿主 timer 服务，子进程句柄本身也能 terminate）。 */
function withTimeout(promise, ms) {
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => reject(new Error(`超过 ${ms} ms`)), ms)
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer)
        resolvePromise(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

/** 一行状态（给 `/ze 状态` 与面板用）：只报缓存结果，不触发探测。 */
export function egressStatus() {
  if (cache.value === null) return '未检测（面板点「出口校验」或 `/ze 出口` 才跑，单次约 7 秒）'
  const age = Math.round((Date.now() - cache.at) / 1000)
  if (cache.value.ok === true) return `PASS · ${cache.value.verdict}（${age} 秒前检测）`
  return `FAIL · ${cache.value.reason ?? cache.value.verdict ?? '未知原因'}（${age} 秒前检测）`
}