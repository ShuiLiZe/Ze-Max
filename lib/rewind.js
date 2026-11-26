/**
 * Ze Max —— 撤销（`/rewind` 等价物）
 *
 * dsh-purge 的 `/rewind` 走的是宿主官方 `session.fork({atSeq})`：把某个已完成回合的
 * 事件前缀 fork 成一个新会话。这里照同一语义做，只是入口换了：
 *   `/ze 撤销`            → 退回上一个已完成回合
 *   `/ze 撤销 3`          → 退回三个已完成回合
 *   `/ze 撤销 列表`       → 只列边界，不动会话
 *
 * 刻意**不做**「就地删事件」：宿主的事件流是 append-only，删了会让投影与
 * token 统计对不上；fork 出一个新会话是它唯一承认的穿越动作。
 *
 * 全程不 inject —— `sessionController` 是 host 平面服务，`ctx.get()` 拿不到就如实说没挂。
 */
import { existsSync } from 'node:fs'
import { decodeSession, dshHome, sessionFiles } from './ui.js'

/** 单个会话最多回看的字节数（撤销只需要尾部最近的回合边界）。 */
const TAIL_BYTES = 8 * 1024 * 1024

/** 边界列表最多给几条。 */
const MAX_BOUNDARIES = 40

/**
 * 从会话日志里读「已完成回合」的边界（`turn/end` 的 seq）。
 *
 * 只在**尾部**解：撤销永远是往回退最近的几个回合，不需要全历史。
 * 同一 `data.turn` 只保留最后一条（一个回合理论上只有一个 turn/end，
 * 但异常中断后可能重写，取最后一条最稳）。
 *
 * @returns `{boundaries:[{turn,seq,time}], path, error, partial}`
 */
export function turnBoundaries(sessionId, home) {
  const out = { boundaries: [], path: null, error: null, partial: false }
  if (typeof sessionId !== 'string' || sessionId === '') {
    out.error = '没有会话 id'
    return out
  }
  let found = null
  try {
    const all = sessionFiles(typeof home === 'string' && home !== '' ? home : dshHome(), 400)
    found = all.find((item) => item.id === sessionId) ?? null
  } catch (error) {
    out.error = error instanceof Error ? error.message : String(error)
    return out
  }
  if (found === null) {
    out.error = `没在磁盘上找到会话 ${sessionId} 的日志`
    return out
  }
  out.path = found.path
  const decoded = decodeSession(found.path, { maxBytes: TAIL_BYTES })
  out.partial = decoded.partial === true
  if (decoded.error !== null) {
    out.error = decoded.error
    return out
  }
  const byTurn = new Map()
  for (const line of decoded.text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '' || !trimmed.includes('"turn/end"')) continue
    let record
    try {
      record = JSON.parse(trimmed)
    } catch {
      continue
    }
    if (record?.type !== 'turn/end') continue
    const seq = typeof record.seq === 'number' ? record.seq : null
    if (seq === null) continue
    const turn = record?.data?.turn
    byTurn.set(typeof turn === 'number' ? turn : byTurn.size, { turn: typeof turn === 'number' ? turn : null, seq, time: record.time ?? null })
  }
  out.boundaries = [...byTurn.values()].sort((a, b) => a.seq - b.seq).slice(-MAX_BOUNDARIES)
  return out
}

/** 把边界列表说成一段人话。 */
export function formatBoundaries(info) {
  if (info.error !== null) return `读不到回合边界：${info.error}`
  if (info.boundaries.length === 0) return '这个会话里还没有已完成回合（一条 `turn/end` 都没有），没得撤。'
  const tail = info.boundaries.slice(-6).reverse()
  return (
    `已完成回合 ${info.boundaries.length} 个${info.partial ? '（只看了日志尾部）' : ''}：` +
    tail.map((item, index) => `#${item.turn ?? '?'}(seq ${item.seq})`).join(' · ') +
    (info.boundaries.length > tail.length ? ' …（只列最近 6 个）' : '')
  )
}

/**
 * 挂上撤销能力。
 *
 * @param ctx - 插件 ctx（只需 `get()`）。
 * @param options.log - 日志出口（`log.info` 形态）。
 * @param options.getSessionController - 可选：取 sessionController 的函数（默认 `ctx.get('sessionController')`）。
 * @returns 句柄 `{ available, fork, boundaries, options, stats }`（永远返回，拿不到服务也不抛）。
 */
export function attachRewind(ctx, options = {}) {
  const log = typeof options.log === 'function' ? options.log : () => {}
  const home = typeof options.home === 'string' ? options.home : undefined
  const getController =
    typeof options.getSessionController === 'function'
      ? options.getSessionController
      : () => {
          try {
            return typeof ctx?.get === 'function' ? ctx.get('sessionController') : undefined
          } catch {
            return undefined
          }
        }

  const stats = {
    attachedAt: new Date().toISOString(),
    forks: 0,
    errors: 0,
    lastAt: null,
    lastTarget: null,
    lastChild: null,
    lastError: null,
  }

  const handle = {
    stats,
    options: { home: home ?? null },
    /** 宿主给不给这个服务。每次现取 —— 服务可能在插件装配之后才可用。 */
    available() {
      const controller = getController()
      return typeof controller?.fork === 'function'
    },
    /** 列边界（同步，只读盘）。 */
    boundaries(sessionId) {
      return turnBoundaries(sessionId, home)
    },
    /**
     * fork 出一个回退到指定边界的新会话。
     *
     * @param sessionId - 源会话 id。
     * @param atSeq - 目标 `turn/end` 的 seq；null 表示「最近一个已完成回合」。
     */
    async fork(sessionId, atSeq = null) {
      const controller = getController()
      if (typeof controller?.fork !== 'function') {
        return { ok: false, error: '宿主没有 sessionController.fork（这个版本的 DSH 不支持撤销）' }
      }
      const request = { sessionId }
      if (typeof atSeq === 'number' && Number.isSafeInteger(atSeq)) request.atSeq = atSeq
      try {
        const value = await controller.fork(request)
        const childId = typeof value?.sessionId === 'string' ? value.sessionId : null
        stats.forks += 1
        stats.lastAt = new Date().toISOString()
        stats.lastTarget = atSeq
        stats.lastChild = childId
        log(`[Ze Max] 撤销：${sessionId}${request.atSeq === undefined ? '' : `（atSeq ${request.atSeq}）`} → 新会话 ${childId ?? '未知 id'}`)
        return { ok: true, sessionId: childId, atSeq: request.atSeq ?? null }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        stats.errors += 1
        stats.lastError = message
        log(`[Ze Max] 撤销失败：${message}`)
        return { ok: false, error: message }
      }
    },
    /** 一行状态（给 `/ze 状态` 用）。 */
    status() {
      if (!handle.available()) return '宿主没有 sessionController（撤销不可用）'
      return `可用（已撤销 ${stats.forks} 次 · 失败 ${stats.errors} 次${stats.lastChild ? ` · 最近新会话 ${stats.lastChild}` : ''}）`
    },
  }

  if (!handle.available()) {
    log('[Ze Max] 撤销通道没挂上：宿主没有 sessionController.fork。')
  }
  return handle
}

/** 供自测：判断某个路径是不是会话日志（避免误传任意文件）。 */
export function isSessionLog(file) {
  return typeof file === 'string' && existsSync(file) && /session.*\.jsonl(\.zstd)?$/u.test(file)
}