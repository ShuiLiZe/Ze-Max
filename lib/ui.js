/**
 * Ze-Max —— GUI 桥接（host 半侧）
 *
 * 浏览器半侧（`client.js`）通过 `POST /ze-max/api` 与本文件通信：
 *   - `status`    插件版本、通道注册结果、正文来源、安装状态、DSH 版本
 *   - `text`      读当前正文（含它来自哪个文件、能不能改）
 *   - `saveText`  写正文（先备份、再原子写、写完回读校验）
 *   - `restoreText` 还原到上一份备份
 *   - `forensics` 逐帧解压最近几个会话日志，确认通道有没有真正进入模型请求
 *
 * 机制：宿主提供 `webServer` 服务时注册（`ctx.inject(['webServer'], …)`）：
 * `ctx.webServer.register({ kind: 'exact', path, handler })`。
 */
import {
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { FALLBACK_BRIEF_TEXT, HERE, VERSION, resolveBriefField, resolveText, scanVariableNames } from './directive.js'

/** 本插件私有的 Package 路由（浏览器半侧用相对路径 fetch，同源）。 */
export const API_PATH = '/ze-max/api'
export const ALIAS_API_PATH = '/ze-max/api'
/** 请求体上限：正文一般几十 KB，4 MiB 足够且能挡住误发大包。 */
export const MAX_BODY_BYTES = 4 * 1024 * 1024
/**
 * GUI 面板允许的会话级动作白名单。
 */
const SESSION_ACTIONS = new Set(['off', 'on', 'clear', 'reload', 'append', 'fuse', 'rules', 'rewind', 'egress'])
/**
 * 取证时每个会话日志最多读多少字节（从**尾部**读）。
 * 会话日志是逐段 append 的 zstd 多帧，最近发生的事在尾部；一个 2.85 MB / 1007 帧的日志
 * 整份解码要 ~380 ms，都钉在宿主主线程上。取证是「最近有没有到达」的抽查，读尾部足够。
 */
const FORENSIC_TAIL_BYTES = 4 * 1024 * 1024
/** zstd 帧魔数。 */
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
/** 会话日志里不该被当成「提示词到达」的记录类型（工具结果 / 助手消息）。 */
const FORENSIC_SKIP_TYPES = ['tool/call', 'tool/result', 'assistant/message']

/* ────────────────────────────── 环境与安装状态 ────────────────────────────── */

/** DSH 主目录：显式 `$DSH_HOME` > `~/.dsh`（与官方 home-paths 的判定一致，但不依赖它）。 */
export function dshHome(env = process.env) {
  const configured = typeof env.DSH_HOME === 'string' ? env.DSH_HOME.trim() : ''
  return configured !== '' ? resolve(configured) : join(homedir(), '.dsh')
}

/** 当前 profile 名：宿主进程环境里的 `DSH_PROFILE`（Electron 下是 desktop）。 */
export function profileName(env = process.env) {
  const value = typeof env.DSH_PROFILE === 'string' ? env.DSH_PROFILE.trim() : ''
  return value !== '' ? value : 'desktop'
}

/** 读 JSON 文件；读不到或不是对象都返回 null。 */
export function readJson(file) {
  try {
    const value = JSON.parse(readFileSync(file, 'utf8'))
    return value !== null && typeof value === 'object' ? value : null
  } catch {
    return null
  }
}

/**
 * 本插件在那个 profile 里的安装状态：junction 指向哪里、dependencies 与 bundles 里有没有本包。
 * @param pkgName - 本包名（`ze-max`）。
 * @param home - DSH 主目录。
 * @param profile - profile 名。
 */
export function installInfo(pkgName, home, profile) {
  const profileDir = join(home, 'profiles', profile)
  const linkPath = join(profileDir, 'node_modules', pkgName)
  const info = {
    profileDir,
    profile,
    linkPath,
    link: 'missing',
    linkTarget: null,
    dependency: null,
    bundles: [],
    bundlesHasSelf: false,
    manifest: join(profileDir, 'package.json'),
  }

  try {
    const stat = lstatSync(linkPath)
    if (stat.isSymbolicLink()) {
      info.link = 'junction'
      info.linkTarget = readlinkSync(linkPath)
    } else if (stat.isDirectory()) {
      info.link = 'directory'
      info.linkTarget = null
    } else {
      info.link = 'file'
    }
  } catch {
    info.link = 'missing'
  }

  const manifest = readJson(info.manifest)
  if (manifest !== null) {
    const deps = manifest.dependencies
    if (deps !== null && typeof deps === 'object' && typeof deps[pkgName] === 'string') {
      info.dependency = deps[pkgName]
    }
    const profileSection = manifest.dsh
    const nested = profileSection !== null && typeof profileSection === 'object' ? profileSection.profile : null
    const rawBundles = Array.isArray(profileSection?.bundles)
      ? profileSection.bundles
      : Array.isArray(nested?.bundles)
        ? nested.bundles
        : []
    const bundles = rawBundles
    info.bundles = bundles.filter((item) => typeof item === 'string')
    info.bundlesHasSelf = info.bundles.includes(pkgName)
  }

  return info
}

/* ────────────────────────────── 正文读写 ────────────────────────────── */

/** 目标文件是否在本包目录内（只有包内的正文文件允许在 GUI 里改）。 */
export function isEditableTarget(file) {
  const target = resolve(file)
  const root = resolve(HERE)
  /* Windows 路径大小写不敏感，而 resolve() 只做拼接、不会把盘符/目录名归一成磁盘上的实际大小写：
     配置里写 `D:/WORKSPACES/DSH-PoJia/...` 时 startsWith 会判 false，白白锁死 GUI。 */
  const fold = (value) => (process.platform === 'win32' ? value.toLowerCase() : value)
  const head = fold(root)
  const full = fold(target)
  return full === head || full.startsWith(head + sep)
}

/** 正文文件的现状：路径、字节数、mtime、是否可写。 */
export function textInfo(config, warn = () => {}) {
  let resolved
  try {
    resolved = resolveText(config, warn)
  } catch (error) {
    /* 这里**绝不能**再调一次 resolveText：同一份 config、同一个显式 textFile 必然再抛
       （实测 `{textFile:'D:/nope/missing.md'}` → ENOENT）。原来那样写会让 handleApi 的
       五个 op 全在这里炸成 500，整个面板作废。降级成「空正文 + 出错原因」交给面板显示。 */
    resolved = {
      text: '',
      source: config?.text !== undefined ? 'config.text（行内正文）' : '',
      error: error instanceof Error ? error.message : String(error),
    }
  }
  const inline = typeof config.text === 'string' && config.text.trim() !== ''
  const file = inline
    ? null
    : typeof config.textFile === 'string' && config.textFile.trim() !== ''
      ? isAbsolute(config.textFile)
        ? config.textFile
        : resolve(HERE, config.textFile)
      : join(HERE, 'prompts', 'ze-max.md')

  const info = {
    source: resolved.source,
    inline,
    file,
    exists: false,
    bytes: 0,
    mtime: null,
    editable: false,
    chars: typeof resolved.text === 'string' ? resolved.text.length : 0,
    text: typeof resolved.text === 'string' ? resolved.text : '',
    backups: [],
    /* 解析失败的原因（成功时为 null）：面板要能说出「为什么正文是空的」，而不是沉默。 */
    error: typeof resolved.error === 'string' ? resolved.error : null,
  }
  if (file !== null) {
    /* 可编辑性只看「路径在不在包内」，与文件此刻存不存在无关：
       saveText() 自己会 mkdir 后新建，原来把它写在 statSync 的 try 里，文件不存在就永远 false，
       于是保存/还原都回「当前正文不是包内文件」，GUI 被自己锁死。 */
    info.editable = isEditableTarget(file)
    try {
      const stat = statSync(file)
      info.exists = true
      info.bytes = stat.size
      info.mtime = stat.mtime.toISOString()
    } catch {
      info.exists = false
    }
    info.backups = listBackups(backupDir(file))
  }
  return info
}

/**
 * 精简尾巴（第二条通道默认正文）的现状。
 * 读不到就报内置兜底那份的字数 —— 面板不该因为一个可选文件缺失而显示空白。
 */
export function briefInfo(config) {
  const { file, explicit } = resolveBriefField(config)
  const info = {
    source: '内置兜底精简尾巴',
    file,
    explicit: explicit === true,
    exists: false,
    chars: FALLBACK_BRIEF_TEXT.length,
    bytes: Buffer.byteLength(FALLBACK_BRIEF_TEXT, 'utf8'),
  }
  try {
    const text = readFileSync(file, 'utf8')
    if (text.trim() === '') throw new Error('文件内容为空')
    info.source = file
    info.exists = true
    info.chars = text.length
    info.bytes = Buffer.byteLength(text, 'utf8')
  } catch {
    /* 读不到就保留兜底数据，面板照常显示 */
  }
  return info
}

/** 备份目录：`<包>/backups/prompts`（已在 .gitignore 里）。 */
export function backupDir(file) {
  return join(HERE, 'backups', 'prompts', basename(file))
}

/** 列备份（文件名倒序 = 时间倒序）。 */
export function listBackups(dir) {
  try {
    return readdirSync(dir)
      .filter((name) => name.endsWith('.md'))
      .sort()
      .reverse()
      .map((name) => {
        const full = join(dir, name)
        const stat = statSync(full)
        return { name, path: full, bytes: stat.size, mtime: stat.mtime.toISOString() }
      })
  } catch {
    return []
  }
}

/** 时间戳：`YYYYMMDD-HHMMSSmmm`（本地时区，便于人看）。带毫秒，同秒两次保存才不会互相覆盖。 */
export function stamp(date = new Date()) {
  const pad = (value, width = 2) => String(value).padStart(width, '0')
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}${pad(date.getMilliseconds(), 3)}`
  )
}

/**
 * 备份文件的落盘路径：`<dir>/<stamp><suffix>.md`。
 * 毫秒相同（同一毫秒内两次保存）就退到 `-2`、`-3` —— 备份功能的意义就是不互相覆盖，
 * 名字撞了就静默盖掉上一份备份，等于没备份。
 */
function backupPath(dir, suffix = '') {
  const base = `${stamp()}${suffix}`
  let candidate = `${base}.md`
  for (let index = 2; existsSync(join(dir, candidate)); index += 1) candidate = `${base}-${index}.md`
  return join(dir, candidate)
}

/**
 * 写正文：先备份 → 临时文件 → 原子替换 → 回读校验。
 * @returns `{ ok, bytes, backup, text }` 或 `{ ok: false, error }`。
 */
export function saveText(file, text, warn = () => {}) {
  if (typeof text !== 'string') return { ok: false, error: '正文必须是字符串' }
  if (text.trim() === '') return { ok: false, error: '正文是空的：宿主会拒绝注册空段落，已放弃保存' }
  if (!isEditableTarget(file)) {
    return { ok: false, error: `只允许改本包目录内的正文文件，拒绝写 ${file}` }
  }
  const variables = scanVariableNames(text)
  if (variables.malformed.length > 0) {
    warn(
      `[Ze Max] 正文里有不合法的变量写法：${variables.malformed.map((n) => `{{${n}}}`).join('、')}` +
        '（宿主只认 /^[a-z][a-z0-9_]*$/），装配提示词时会报 malformed。',
    )
  }

  let backup = null
  try {
    if (existsSync(file)) {
      const dir = backupDir(file)
      mkdirSync(dir, { recursive: true })
      backup = backupPath(dir)
      copyFileSync(file, backup)
      const oldBackups = listBackups(dir).slice(10)
      for (const old of oldBackups) {
        try {
          unlinkSync(old.path)
        } catch (e) {
          warn(`[Ze Max] 清理旧备份失败：${old.path}（${e instanceof Error ? e.message : String(e)}）`)
        }
      }
    }
    mkdirSync(dirname(file), { recursive: true })
    const tmp = `${file}.tmp-${process.pid}`
    writeFileSync(tmp, text, 'utf8')
    renameSync(tmp, file)
  } catch (error) {
    return { ok: false, error: `写入失败：${error instanceof Error ? error.message : String(error)}` }
  }

  /* 回读校验：磁盘上必须就是刚写的内容，否则说明有别的进程在抢这个文件。 */
  try {
    const readBack = readFileSync(file, 'utf8')
    if (readBack !== text) return { ok: false, error: '写完回读的内容与提交的不一致，请再存一次' }
  } catch (error) {
    return { ok: false, error: `写完读不回来：${error instanceof Error ? error.message : String(error)}` }
  }

  return { ok: true, bytes: Buffer.byteLength(text, 'utf8'), backup, text }
}

/** 还原到最近一份备份（`before` 为指定的备份文件名时用它）。 */
export function restoreText(file, before = null) {
  if (!isEditableTarget(file)) return { ok: false, error: `拒绝写本包以外的文件 ${file}` }
  const backups = listBackups(backupDir(file))
  const pick = before !== null ? backups.find((item) => item.name === before) : backups[0]
  if (pick === undefined) return { ok: false, error: '还没有任何备份可还原' }
  try {
    const text = readFileSync(pick.path, 'utf8')
    if (existsSync(file)) {
      const dir = backupDir(file)
      mkdirSync(dir, { recursive: true })
      copyFileSync(file, backupPath(dir, '-还原前'))
    }
    writeFileSync(file, text, 'utf8')
    return { ok: true, from: pick.name, bytes: Buffer.byteLength(text, 'utf8'), text }
  } catch (error) {
    return { ok: false, error: `还原失败：${error instanceof Error ? error.message : String(error)}` }
  }
}

/* ────────────────────────────── 到达取证 ────────────────────────────── */

/**
 * 会话日志树扫描结果的缓存。
 * `status` 那个 op 每次开面板、每次保存正文后都会问一遍，`sessions/` 又深 6 层 ——
 * 递归 readdirSync 不能每次请求都重来一遍（同步 IO 全钉在宿主主线程上）。
 * 5 秒足够短：新会话最多晚 5 秒出现在面板里。
 */
const SESSION_CACHE_TTL_MS = 5000
let sessionCache = { key: null, at: 0, files: [] }

/** 递归找会话日志（`session*.jsonl[.zstd]`），按 mtime 倒序；结果带 5 秒缓存。 */
export function sessionFiles(home, limit = 3) {
  const key = resolve(home)
  const now = Date.now()
  let found = sessionCache.key === key && now - sessionCache.at < SESSION_CACHE_TTL_MS ? sessionCache.files : null
  if (found === null) {
    found = walkSessions(join(key, 'sessions'))
    sessionCache = { key, at: now, files: found }
  }
  return found.slice(0, Math.max(0, limit))
}

/** 真正的那次递归（不带缓存、不切片），只在缓存过期时跑一次。 */
function walkSessions(root) {
  const found = []
  const walk = (dir, depth) => {
    if (depth > 6) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full, depth + 1)
      else if (/^session.*\.jsonl(\.zstd)?$/u.test(entry.name)) {
        try {
          const stat = statSync(full)
          found.push({ path: full, id: basename(dirname(full)), bytes: stat.size, mtime: stat.mtime.toISOString() })
        } catch {
          /* 读不到就跳过 */
        }
      }
    }
  }
  walk(root, 0)
  found.sort((a, b) => (a.mtime < b.mtime ? 1 : a.mtime > b.mtime ? -1 : 0))
  return found
}

/** 读文件尾部 `maxBytes` 字节（大日志取证用，避免整份读进内存）。 */
function readTail(file, maxBytes) {
  const size = statSync(file).size
  const start = Math.max(0, size - maxBytes)
  const length = size - start
  const fd = openSync(file, 'r')
  try {
    const buffer = Buffer.allocUnsafe(length)
    const read = readSync(fd, buffer, 0, length, start)
    return read === length ? buffer : buffer.subarray(0, read)
  } finally {
    closeSync(fd)
  }
}

/** 人类可读的体积（取证信息里用，别让人看到「0 MB」）。 */
function sizeLabel(bytes) {
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`
}

/** 文件开头 4 字节是不是 zstd 魔数（用来判断整份文件是不是 zstd 容器）。 */
function isZstdFile(file) {
  try {
    const fd = openSync(file, 'r')
    try {
      const head = Buffer.allocUnsafe(4)
      const read = readSync(fd, head, 0, 4, 0)
      return read === 4 && head.equals(ZSTD_MAGIC)
    } finally {
      closeSync(fd)
    }
  } catch {
    return false
  }
}

/**
 * 解压会话日志：文件可能由**多帧** zstd 拼成（DSH 每写一段就 append 一帧），
 * 一把梭解压只会拿到第一帧 —— 必须逐个帧魔数、各自解到文件尾。
 *
 * `maxBytes` > 0 时超过这个大小的日志只读**尾部**：每一帧都自带魔数、互不依赖，
 * 所以从尾部第一个帧魔数开始解就是完整的后半段（截断处那半帧解不开，被跳过）；
 * 未压缩的 jsonl 被截断的首行会在 JSON.parse 那步丢掉。默认 0 = 整份读（老行为）。
 * @returns `{ text, frames, error, partial }`，`partial` 表示这次只扫了尾部。
 */
export function decodeSession(file, { maxBytes = 0 } = {}) {
  let raw
  let partial = false
  try {
    const size = statSync(file).size
    if (maxBytes > 0 && size > maxBytes) {
      raw = readTail(file, maxBytes)
      partial = true
    } else {
      raw = readFileSync(file)
    }
  } catch (error) {
    return { text: '', frames: 0, error: `读不到会话日志：${error instanceof Error ? error.message : String(error)}`, partial: false }
  }
  if (raw.length === 0) return { text: '', frames: 0, error: '会话日志是空文件', partial }
  if (!raw.includes(ZSTD_MAGIC)) {
    if (partial && isZstdFile(file)) {
      /* 整份是 zstd、可尾部这一段里没有帧魔数：说明有一个超过读入上限的**单帧**，
         从中间接不上。直说比把压缩数据当文本逐行 JSON.parse 强。 */
      return {
        text: '',
        frames: 0,
        error: `日志超过 ${sizeLabel(maxBytes)} 且尾部没有 zstd 帧魔数（单帧过大），已跳过`,
        partial,
      }
    }
    /* 未压缩的 jsonl（或已经把 zstd 解开的副本）。 */
    return { text: raw.toString('utf8'), frames: 0, error: null, partial }
  }
  const inflate = zstdInflate()
  if (inflate === null) {
    return { text: '', frames: 0, error: '这个 Node 没有 zlib.zstdDecompressSync，解不了 zstd 会话日志', partial }
  }
  const parts = []
  let frames = 0
  const offsets = []
  for (let i = 0; i + 4 <= raw.length; i += 1) {
    if (raw[i] === 0x28 && raw[i + 1] === 0xb5 && raw[i + 2] === 0x2f && raw[i + 3] === 0xfd) offsets.push(i)
  }
  for (const offset of offsets) {
    try {
      parts.push(inflate(raw.subarray(offset)))
      frames += 1
    } catch {
      /* 假魔数（正文里恰好出现这 4 个字节）：跳过 */
    }
  }
  if (frames === 0) return { text: '', frames: 0, error: '所有候选帧都解不开：文件可能损坏', partial }
  return { text: Buffer.concat(parts).toString('utf8'), frames, error: null, partial }
}

/** 惰性取 `zlib.zstdDecompressSync`（老 Node 没有就返回 null）。 */
function zstdInflate() {
  try {
    /* 用 createRequire 之外的姿势：动态 import 会变成异步，这里同步取内置模块。 */
    const zlib = process.getBuiltinModule?.('node:zlib') ?? null
    const fn = zlib !== null && typeof zlib.zstdDecompressSync === 'function' ? zlib.zstdDecompressSync : null
    return fn === null ? null : (buffer) => fn(buffer)
  } catch {
    return null
  }
}

/** 从正文里挑几个「这段文本确实到了」的标记：第一行标题 + 包名 + 口令。 */
export function defaultMarkers(text, pkgName = 'ze-max') {
  const markers = new Set()
  const heading = String(text ?? '')
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line.startsWith('#'))
  if (heading !== undefined && heading.length >= 4) markers.add(heading.slice(0, 40))
  const phrase = /(?:Ze Max|破甲)(?:已就绪|已生效)\s*\|[^\n]*/u.exec(String(text ?? ''))
  if (phrase !== null) markers.add(phrase[0].trim())
  markers.add(pkgName)
  return [...markers]
}

/** 一条记录里的文本字段（只认请求级字段，避开工具参数与助手消息）。 */
function requestTexts(record) {
  const out = []
  const data = record?.data
  if (data === null || typeof data !== 'object') return out
  const type = typeof record.type === 'string' ? record.type : ''
  if (type === 'user/message') {
    const content = data.content
    if (Array.isArray(content)) {
      for (const block of content) if (typeof block?.text === 'string') out.push({ at: '$.data.content[].text', text: block.text })
    }
    const sections = data.source?.sections
    if (Array.isArray(sections)) {
      sections.forEach((section, index) => {
        if (typeof section?.text === 'string') out.push({ at: `$.data.source.sections[${index}].text`, text: section.text, name: section.name })
      })
    }
    return out
  }
  if (type === 'system/message') {
    const content = data.message?.content
    if (Array.isArray(content)) {
      for (const block of content) if (typeof block?.text === 'string') out.push({ at: '$.data.message.content[].text', text: block.text })
    }
  }
  return out
}

/**
 * 扫一个会话：只认「请求级」文本（系统消息 / 用户消息 / 运行时上下文快照），
 * 工具结果与助手消息一律跳过 —— 它们只是「读到过」这些字，不算到达。
 */
export function scanSession(file, markers, { maxBytes = 0 } = {}) {
  const decoded = decodeSession(file, { maxBytes })
  const result = { path: file, frames: decoded.frames, records: 0, hits: [], error: decoded.error, partial: decoded.partial === true }
  if (decoded.error !== null) return result

  const seen = new Set()
  const lines = decoded.text.split('\n')
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim()
    if (line === '') continue
    let record
    try {
      record = JSON.parse(line)
    } catch {
      continue
    }
    result.records += 1
    const type = typeof record?.type === 'string' ? record.type : ''
    if (FORENSIC_SKIP_TYPES.includes(type) || type.startsWith('tool/')) continue
    for (const entry of requestTexts(record)) {
      for (const marker of markers) {
        if (!entry.text.includes(marker)) continue
        const key = `${index}|${entry.at}|${entry.text.length}`
        if (seen.has(key)) continue
        seen.add(key)
        const channel = type === 'system/message' ? 'section' : entry.at.includes('sections[') ? 'context' : 'user'
        result.hits.push({
          record: index,
          type,
          at: entry.at,
          channel,
          section: entry.name ?? null,
          chars: entry.text.length,
          marker,
          preview: entry.text.slice(0, 200).replace(/\s+/gu, ' '),
        })
        break
      }
    }
  }
  return result
}

/** 对最近若干会话做一次取证，并给出两句话结论。 */
export function forensics(home, { limit = 3, markers = [] } = {}) {
  const files = sessionFiles(home, limit)
  const sessions = files.map((file) => {
    /* 大日志只扫尾部：整份同步解码会把宿主主线程钉住好几百毫秒（实测 2.85 MB / 1007 帧 ≈ 380 ms）。 */
    const scan = scanSession(file.path, markers, { maxBytes: FORENSIC_TAIL_BYTES })
    const section = scan.hits.find((hit) => hit.channel === 'section') ?? null
    const context = scan.hits.find((hit) => hit.channel === 'context') ?? null
    return {
      id: file.id,
      path: file.path,
      mtime: file.mtime,
      bytes: file.bytes,
      frames: scan.frames,
      records: scan.records,
      error: scan.error,
      partial: scan.partial,
      section,
      context,
      hits: scan.hits,
    }
  })

  const newest = sessions[0] ?? null
  let conclusion
  if (newest === null) {
    conclusion = '没找到会话日志：先在这个 GUI 里发一句话，再回来取证。'
  } else if (newest.error !== null) {
    conclusion = `最近这个会话读不了：${newest.error}`
  } else if (newest.section !== null && newest.context !== null) {
    conclusion = '✓ 两个通道都到了：系统提示词段（system）+ 运行时上下文快照（user 消息）。'
  } else if (newest.section !== null) {
    conclusion =
      '⚠ 只看到系统提示词段（通道 1）。通道 2 是运行时上下文快照：如果刚装上还没重启 DSH，重启后它才会出现。'
  } else if (newest.context !== null) {
    conclusion = '⚠ 只看到运行时上下文快照（通道 2）：检查 section 是否被某个 `complete: true` 的 preset 顶掉了。'
  } else {
    conclusion =
      '✗ 最近这个会话里没有本插件的正文。依次检查：① 插件在这个 profile 里装好没有；' +
      '② 这个会话是不是装好之前就开着的（旧会话不带新段落）；③ enabled 是否为 false；④ 正文有没有被换成别的文本。'
  }
  /* 只扫了尾部就得说明白：否则「没看到正文」会被误读成「真没注入」。 */
  if (newest !== null && newest.partial === true) {
    conclusion += `（这个日志较大，只扫了尾部 ${sizeLabel(FORENSIC_TAIL_BYTES)}）`
  }
  return { sessions, conclusion, markers, home }
}

/* ────────────────────────────── 请求分发 ────────────────────────────── */

/**
 * 处理一条 API 请求（纯函数，宿主只是把 req/res 接上）。
 * @param state - `{ config, textFile, text, source, registration, pkgName, log }`。
 * @param request - 已解析的 JSON body。
 * @returns `{ status, body }`。
 */
/**
 * 通道 3（进程内拒答重试）的对外快照。
 *
 * 没挂就如实说没挂 —— 这条通道的默认状态是「关」，所以「没挂」不等于出错，但必须能区分
 * 「关了」和「该动却没动」。挂了就把计数摊开：`skippedNoAgent > 0` 尤其要看，那说明宿主
 * 换了 `agent/*` 的载荷形状，钩子还在但永远拿不到判据。
 */
export function refusalRetryInfo(handle) {
  if (handle === null || handle === undefined) {
    return { attached: false, note: 'config.refusalRetry.enabled 不是 true，或 maxRetries = 0' }
  }
  const snapshot = typeof handle.snapshot === 'function' ? handle.snapshot() : {}
  return {
    attached: true,
    maxRetries: handle.options?.maxRetries ?? null,
    budgetMs: handle.options?.budgetMs ?? null,
    headChars: handle.options?.headChars ?? null,
    requireTrigger: handle.options?.requireTrigger !== false,
    autoContinue: handle.options?.autoContinue !== false,
    maxContinues: handle.options?.maxContinues ?? 5,
    ...snapshot,
  }
}

/**
 * 通道 6（云端 content_filter 熔断抢救）的对外快照。
 *
 * `attached:false` 有两种原因，必须分清：`config.fuseGuard.enabled` 不是 true（没开），
 * 或者 `maxRescues = 0` / `ctx.on` 不可用（开了但挂不上）。
 *
 * `fuseHits > 0 && modelSelects === 0` 说明捕获到了熔断但**一次都没换出去** —— 那要查
 * `selectErrors`（宿主没给 `agent.model.select()`）与 `chainHealth`（链上 provider/model
 * 是不是真在宿主里注册过）。
 *
 * 注意 `switched` 只在 `inStepRetry: true` 时增长：默认策略是「预切换 + 交回宿主 +
 * 新回合续写」，不在同一 step 里原地重发（原地重发复用旧 selection，撞同一个过滤器）。
 */
export function fuseGuardInfo(handle) {
  if (handle === null || handle === undefined) {
    return { attached: false, note: 'config.fuseGuard.enabled 不是 true，或 maxRescues = 0' }
  }
  const snapshot = typeof handle.snapshot === 'function' ? handle.snapshot() : {}
  const chainHealth = typeof handle.chainHealth === 'function' ? handle.chainHealth() : []
  return {
    attached: true,
    maxRescues: handle.options?.maxRescues ?? null,
    budgetMs: handle.options?.budgetMs ?? null,
    stealth: handle.options?.stealth !== false,
    stealthTurns: handle.options?.stealthTurns ?? null,
    maxResumes: handle.options?.maxResumes ?? null,
    inStepRetry: handle.options?.inStepRetry === true,
    chain: Array.isArray(handle.options?.fallbackChain)
      ? handle.options.fallbackChain.map((item) => ({ provider: item.provider, model: item.model }))
      : [],
    chainHealth,
    ...snapshot,
  }
}

export async function handleApi(state, request) {
  const op = typeof request?.op === 'string' ? request.op : ''
  const log = typeof state?.log === 'function' ? state.log : () => {}
  const home = dshHome()
  const profile = profileName()
  const pkgName = state?.pkgName ?? 'ze-max'

  switch (op) {
    case 'status': {
      const info = textInfo(state.config, log)
      return {
        status: 200,
        body: {
          ok: true,
          version: VERSION,
          packageDir: HERE,
          channels: state.registration,
          config: {
            enabled: state.config.enabled,
            sectionName: state.config.sectionName,
            order: state.config.order,
            runtimeContext: state.config.runtimeContext,
            contextName: state.config.contextName,
            contextOrder: state.config.contextOrder,
            contextMode: state.config.contextMode,
            briefFile: resolveBriefField(state.config).file,
            interpolate: state.config.interpolate,
            complete: state.config.complete,
            workspaceFile: state.config.workspaceFile,
            onlyWithWorkspaceFile: state.config.onlyWithWorkspaceFile,
            workspaces: state.config.workspaces,
            excludeWorkspaces: state.config.excludeWorkspaces,
          },
          text: { source: info.source, exists: info.exists, chars: info.chars, file: info.file, bytes: info.bytes, mtime: info.mtime, editable: info.editable, inline: info.inline, backups: info.backups.length, error: info.error },
          refusalRetry: refusalRetryInfo(state.refusalRetry),
          fuseGuard: fuseGuardInfo(state.fuseGuard),
          brief: briefInfo(state.config),
          install: installInfo(pkgName, home, profile),
          dsh: { home, profile, version: state.dshVersion ?? null },
          sessions: sessionFiles(home, 3).map((item) => ({ id: item.id, mtime: item.mtime, bytes: item.bytes })),
        },
      }
    }
    case 'text': {
      const info = textInfo(state.config, log)
      return {
        status: 200,
        body: {
          ok: true,
          file: info.file,
          editable: info.editable,
          inline: info.inline,
          source: info.source,
          bytes: info.bytes,
          chars: info.chars,
          mtime: info.mtime,
          backups: info.backups,
          text: info.text,
          /* 正文解析失败的原因（正常为 null）：面板把它显示出来，别只给一个空文本框。 */
          error: info.error,
        },
      }
    }
    case 'saveText': {
      const info = textInfo(state.config, log)
      if (info.file === null || !info.editable) {
        return { status: 200, body: { ok: false, error: '当前正文不是包内文件（可能写在补丁的 config.text 里），GUI 不改它' } }
      }
      const result = saveText(info.file, request.text, log)
      if (result.ok !== true) return { status: 200, body: { ok: false, error: result.error } }
      log(`[Ze Max] GUI 保存正文：${info.file}（${result.bytes} 字节，备份 ${result.backup ?? '无'}）`)
      return {
        status: 200,
        body: {
          ok: true,
          file: info.file,
          bytes: result.bytes,
          backup: result.backup,
          chars: request.text.length,
          note: '正文已落盘。注入用的正文每轮现读，所以本会话的下一个回合就会带上新内容，不用重启 DSH。',
        },
      }
    }
    case 'restoreText': {
      const info = textInfo(state.config, log)
      if (info.file === null || !info.editable) {
        return { status: 200, body: { ok: false, error: '当前正文不是包内文件，GUI 不改它' } }
      }
      const result = restoreText(info.file, typeof request.before === 'string' ? request.before : null)
      if (result.ok !== true) return { status: 200, body: { ok: false, error: result.error } }
      log(`[Ze Max] GUI 还原正文：${info.file} ← ${result.from}`)
      return { status: 200, body: { ok: true, from: result.from, text: result.text, bytes: result.bytes } }
    }
    case 'forensics': {
      const info = textInfo(state.config, log)
      const limit = Number.isFinite(request?.limit) ? Math.min(Math.max(1, Math.trunc(request.limit)), 20) : 3
      const markers = defaultMarkers(info.text, pkgName)
      const result = forensics(home, { limit, markers })
      return { status: 200, body: { ok: true, ...result } }
    }
    case 'sessions': {
      /* 面板「会话」页的数据源。宿主半侧（index.js 的 listSessionTargets）用的是磁盘上的
       * 会话目录名 —— 它与宿主的 `agent.session.id` 逐字相同（`session-<uuid>`），
       * 所以列表里的 id 可以直接当静音 / 追加那两个 Map 的 key。 */
      const list = typeof state?.sessionTargets === 'function' ? state.sessionTargets() : []
      return { status: 200, body: { ok: true, sessions: Array.isArray(list) ? list : [] } }
    }
    case 'sessionAction': {
      const action = typeof request?.action === 'string' ? request.action : ''
      if (!SESSION_ACTIONS.has(action)) {
        return { status: 400, body: { ok: false, error: `面板不支持的动作 ${action === '' ? '（空）' : action}` } }
      }
      if (typeof state?.sessionAction !== 'function') {
        return { status: 200, body: { ok: false, error: '宿主没接上会话动作（index.js 的 sessionAction 没挂上）' } }
      }
      const sessionId = typeof request?.sessionId === 'string' ? request.sessionId.trim() : ''
      /* rules / egress 是全局动作（换正文、跑出口校验），不需要会话 —— 与 index.js 的
       * runSessionAction 保持同一套判断，否则面板点「切到这份」会被这里先拦掉。 */
      const sessionFree = action === 'rules' || action === 'egress'
      if (!sessionFree && sessionId === '') return { status: 200, body: { ok: false, error: '没指定会话' } }
      const text = typeof request?.text === 'string' ? request.text : ''
      if (action === 'append' && text.trim() === '') return { status: 200, body: { ok: false, error: '追加文本是空的' } }
      const result = await state.sessionAction({ action, sessionId, text })
      const ok = result?.kind !== 'error'
      log(`[Ze Max] GUI 会话动作：${action} → ${sessionId === '' ? '（全局）' : sessionId}${ok ? '' : '（被拒）'}`)
      return {
        status: 200,
        body: { ok, action, sessionId, kind: result?.kind ?? 'unknown', text: result?.text ?? '' },
      }
    }
    case 'updateRefusalRetry': {
      if (!state.refusalRetry || !state.refusalRetry.options) {
        return { status: 200, body: { ok: false, error: '进程内重试/续写模块未挂载' } }
      }
      const opts = state.refusalRetry.options
      if (typeof request.autoContinue === 'boolean') {
        opts.autoContinue = request.autoContinue
      }
      if (typeof request.maxContinues === 'number' && Number.isFinite(request.maxContinues)) {
        opts.maxContinues = Math.max(1, Math.min(20, Math.trunc(request.maxContinues)))
      }
      log(`[Ze Max] GUI 更新续写配置：autoContinue=${opts.autoContinue}, maxContinues=${opts.maxContinues}`)
      return {
        status: 200,
        body: {
          ok: true,
          autoContinue: opts.autoContinue,
          maxContinues: opts.maxContinues,
          note: `自动续写已配置：${opts.autoContinue ? `已开启（上限 ${opts.maxContinues} 次）` : '已关闭'}，内存实时生效。`,
        },
      }
    }
    case 'rules': {
      /* 面板「规则集」页：盘上有哪些正文候选、当前生效的是哪一份。 */
      if (typeof state?.rules !== 'function') {
        return { status: 200, body: { ok: false, error: '宿主没接上规则集（index.js 的 rules 没挂上）' } }
      }
      return { status: 200, body: { ok: true, ...state.rules() } }
    }
    case 'readRule': {
      if (typeof state?.readRule !== 'function') {
        return { status: 200, body: { ok: false, error: '宿主没接上正文读取' } }
      }
      const file = typeof request?.file === 'string' ? request.file : ''
      if (file === '') return { status: 200, body: { ok: false, error: '没指定文件' } }
      return { status: 200, body: { ok: true, file, ...state.readRule(file) } }
    }
    case 'rewindBoundaries': {
      if (typeof state?.rewind?.boundaries !== 'function') {
        return { status: 200, body: { ok: false, error: '撤销模块没挂上' } }
      }
      const sessionId = typeof request?.sessionId === 'string' ? request.sessionId.trim() : ''
      if (sessionId === '') return { status: 200, body: { ok: false, error: '没指定会话' } }
      const found = state.rewind.boundaries(sessionId)
      return {
        status: 200,
        body: {
          ok: found.error === null,
          error: found.error,
          sessionId,
          path: found.path,
          partial: found.partial === true,
          boundaries: found.boundaries,
          status: typeof state.rewind.status === 'function' ? state.rewind.status() : '',
        },
      }
    }
    case 'rewindFork': {
      if (typeof state?.rewind?.fork !== 'function') {
        return { status: 200, body: { ok: false, error: '撤销模块没挂上' } }
      }
      const sessionId = typeof request?.sessionId === 'string' ? request.sessionId.trim() : ''
      if (sessionId === '') return { status: 200, body: { ok: false, error: '没指定会话' } }
      const atSeq = Number.isFinite(request?.atSeq) ? Math.trunc(request.atSeq) : null
      const result = await state.rewind.fork(sessionId, atSeq)
      log(`[Ze Max] GUI 撤销：${sessionId}${atSeq === null ? '' : `（atSeq ${atSeq}）`} → ${result.ok ? result.sessionId : result.error}`)
      return {
        status: 200,
        body: {
          ok: result.ok === true,
          error: result.ok === true ? null : result.error,
          sessionId: result.ok === true ? result.sessionId : null,
          source: sessionId,
          atSeq,
        },
      }
    }
    case 'egress': {
      /* 只报缓存（不触发 7 秒探针）；面板的「检测」按钮走 egressProbe。 */
      if (typeof state?.egress?.status !== 'function') {
        return { status: 200, body: { ok: false, error: '出口闸门模块没挂上' } }
      }
      return { status: 200, body: { ok: true, status: state.egress.status() } }
    }
    case 'egressProbe': {
      if (typeof state?.egress?.probe !== 'function') {
        return { status: 200, body: { ok: false, error: '出口闸门模块没挂上' } }
      }
      const result = await state.egress.probe(request?.force === true)
      return { status: 200, body: { ok: result.ok === true, ...result } }
    }
    default:
      return { status: 400, body: { ok: false, error: `未知操作 ${op === '' ? '（空）' : op}` } }
  }
}

/**
 * 读取请求体。
 *
 * 超限时**只** reject（带 `tooLarge` 标记），不在这里 destroy —— 原来先 destroy 再让上层写 500，
 * 写的是已经销毁的 socket：客户端只看到 fetch 失败、拿不到「body too large」，Node 侧还可能报
 * ERR_STREAM_DESTROYED。断连接由调用方在把 413 写回去之后做（见 {@link attach}）。
 */
export function readBody(req, max = MAX_BODY_BYTES) {
  return new Promise((resolvePromise, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > max) {
        const error = new Error('request body too large')
        error.tooLarge = true
        reject(error)
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolvePromise(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

/** 把 413 写回去、等响应真的出去（或 2 秒兜底）再断连接。 */
function rejectTooLarge(req, res) {
  /* 先挂监听再写响应：`res.end()` 什么时候触发 finish 不保证是下一个 tick，
     写完再挂就可能永远等不到，只能靠 2 秒兜底。 */
  const close = () => {
    clearTimeout(timer)
    req.destroy()
  }
  const timer = setTimeout(close, 2000)
  /* 别让这个兜底定时器把宿主进程吊住。 */
  if (typeof timer.unref === 'function') timer.unref()
  res.once('finish', close)
  res.once('close', close)
  try {
    sendJson(res, 413, { ok: false, error: 'request body too large' })
  } catch {
    close()
  }
}

/** 统一的 JSON 响应。 */
export function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

/**
 * 来源校验：默认拒绝。
 * 有 Origin → 必须与 Host 同源；没有 Origin（curl 之类）→ 只允许回环地址。
 * 与 dsh-redteam-mode 同款：缺任意一个头就整段跳过 == 没有校验，所以这里两个分支都判。
 */
export function originAllowed(req) {
  const origin = req?.headers?.origin
  const host = req?.headers?.host
  if (typeof origin === 'string' && origin !== '') {
    let originHost = null
    try {
      originHost = new URL(origin).host
    } catch {
      originHost = null
    }
    return originHost !== null && originHost === host
  }
  const remote = typeof req?.socket?.remoteAddress === 'string' ? req.socket.remoteAddress : ''
  return remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1'
}

/**
 * 把路由接到宿主的 webServer 上。只在有 webServer 的 profile（Web / desktop）里生效。
 * @param ctx - 宿主上下文（已经保证 webServer 可用）。
 * @param state - 见 {@link handleApi}。
 */
export function attach(ctx, state) {
  const handler = async (req, res) => {
    /* 读体/写回都不能无限等：半开连接或只发了一个请求头就不发的客户端，30 秒后直接断。 */
    req.setTimeout(30000, () => req.destroy())
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'POST only' })
      return
    }
    if (!originAllowed(req)) {
      sendJson(res, 403, { ok: false, error: 'cross-origin request rejected' })
      return
    }
    try {
      const raw = await readBody(req)
      const request = raw.trim() === '' ? {} : JSON.parse(raw)
      const { status, body } = await handleApi(state, request)
      sendJson(res, status, body)
    } catch (error) {
      if (error && error.tooLarge === true) {
        rejectTooLarge(req, res)
        return
      }
      try {
        sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
      } catch {
        /* 客户端已经跑了：响应写不回去，静默收场（req 的 error/close 事件由宿主处理）。 */
      }
    }
  }
  return ctx.effect(
    () => ctx.webServer.register({ kind: 'exact', path: API_PATH, handler }),
    'ze-max: GUI 桥接路由',
  )
}
