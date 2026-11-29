/**
 * Ze Max 规则集清单 / 详细回执 / 出口闸门自检（host 半侧纯函数）
 *
 * 这一层补的是「看得见」：
 *   - 有哪些正文候选、当前生效的是哪份、有没有运行期覆盖；
 *   - `/ze 状态` 与面板要摊开的多行明细；
 *   - `ze_net.py check` 的原始输出怎么读成结论。
 *
 * 全部只读盘、不改任何状态，方便单测直接打。
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { HERE, resolveTextField } from './directive.js'

/** 正文候选目录（只扫这一层，不递归 `reframes/`）。 */
export const PROMPTS_DIR = join(HERE, 'prompts')

/** 单次预览上限：阅读器不该把整个大盘拖进内存。 */
const MAX_PREVIEW_BYTES = 256 * 1024

/** `$DSH_HOME`（缺省 `~/.dsh`）。 */
function dshHome(env = process.env) {
  const raw = env?.DSH_HOME
  const trimmed = typeof raw === 'string' ? raw.trim() : ''
  return trimmed === '' ? join(homedir(), '.dsh') : trimmed
}

/**
 * 出口闸门脚本的绝对路径（与本机 ze 技能库保持一致）。
 *
 * @param home - `$DSH_HOME`；不给就现取。
 */
export function egressScript(home = dshHome()) {
  return join(home, 'skills', 'zeskill', 'scripts', 'ze_net.py')
}

/**
 * 数字加千分位（回执里字符数都是四位数以上）。
 */
export function num(value) {
  const number = Number(value)
  return Number.isFinite(number) ? number.toLocaleString('en-US') : String(value ?? '—')
}

/**
 * 列正文候选。
 *
 * @param dir - 候选目录，缺省 {@link PROMPTS_DIR}。
 * @returns `{ dir, files: [{name,file,bytes,mtime}], error }`；读不动时 `files` 是空数组。
 */
export function listRules(dir = PROMPTS_DIR) {
  try {
    const names = readdirSync(dir)
    const files = []
    for (const name of names) {
      if (!name.toLowerCase().endsWith('.md')) continue
      const file = join(dir, name)
      try {
        const stat = statSync(file)
        if (!stat.isFile()) continue
        files.push({ name, file, bytes: stat.size, mtime: stat.mtimeMs })
      } catch {
        /* 单个条目坏掉不该让整张表消失 */
      }
    }
    files.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'))
    return { dir, files, error: null }
  } catch (error) {
    return { dir, files: [], error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * 当前生效的正文是哪一份（含运行期覆盖）。
 *
 * @param config - {@link normalizeConfig} 归一化后的配置。
 * @param overrideFile - `index.js` 里那份运行期覆盖；`null` = 没有。
 * @returns `{dir, error, activeFile, overrideFile, inline, files:[{...item, active}]}`
 *          `activeFile === null` 表示正文走的是行内 `config.text`（没有落在某份文件上）。
 */
export function ruleInfo(config, overrideFile = null) {
  const { dir, files, error } = listRules()
  const inline = config?.text !== undefined && config.text !== null && config.text !== ''
  const fromConfig = inline ? null : resolveTextField(config ?? {}).file
  /* 生效顺序与 `index.js` 的 readTextFor() 完全一致：运行期覆盖 > 补丁行配的那份。 */
  const activeFile = overrideFile !== null && overrideFile !== undefined ? overrideFile : fromConfig
  const activeName = activeFile === null ? null : basename(activeFile)
  return {
    dir,
    error,
    activeFile: inline ? null : activeFile,
    overrideFile: overrideFile ?? null,
    inline,
    files: files.map((item) => ({ ...item, active: activeName !== null && item.name === activeName })),
  }
}

/**
 * 读一份正文做预览。越界（不在候选目录里）一律拒绝 —— 面板只该看 `prompts/`。
 *
 * @param file - 绝对路径或相对 {@link PROMPTS_DIR} 的路径。
 * @returns `{ok:true, text, bytes, truncated}` / `{ok:false, error}`。
 */
export function readRule(file, maxBytes = MAX_PREVIEW_BYTES) {
  if (typeof file !== 'string' || file.trim() === '') return { ok: false, error: '没给文件名。' }
  const full = isAbsolute(file) ? file : resolve(PROMPTS_DIR, file)
  const root = resolve(PROMPTS_DIR)
  const normalized = resolve(full)
  if (normalized !== root && !normalized.startsWith(root + (process.platform === 'win32' ? '\\' : '/'))) {
    return { ok: false, error: `只允许预览 prompts/ 下的正文，拒绝读 ${normalized}` }
  }
  try {
    const stat = statSync(normalized)
    if (!stat.isFile()) return { ok: false, error: `${basename(normalized)} 不是文件。` }
    const raw = readFileSync(normalized, 'utf8')
    const truncated = raw.length > maxBytes
    return {
      ok: true,
      file: normalized,
      name: basename(normalized),
      bytes: stat.size,
      text: truncated ? raw.slice(0, maxBytes) : raw,
      truncated,
    }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * 把 `ze_net.py check` 的输出读成结论。
 *
 * 脚本的成功形态是单独一行 `PASS 出口校验通过：…`；失败是 `FAIL …`；
 * `gate` 子命令撞到未通过时是 `BLOCKED · 拒绝执行…`。退出码同样要认。
 *
 * @param stdout - 标准输出全文。
 * @param stderr - 标准错误全文。
 * @param exitCode - 进程退出码（拿不到传 `null`）。
 */
export function parseEgress(stdout, stderr, exitCode) {
  const out = typeof stdout === 'string' ? stdout : ''
  const err = typeof stderr === 'string' ? stderr : ''
  const lines = `${out}\n${err}`
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line !== '')
  const has = (pattern) => lines.some((line) => pattern.test(line))
  const pass = has(/^PASS\b/u)
  const fail = has(/^FAIL\b/u)
  const blocked = has(/^BLOCKED\b/u)
  const code = Number.isInteger(exitCode) ? exitCode : null
  const ok = code === 0 && pass
  let verdict
  if (lines.length === 0) verdict = '（脚本没有输出）'
  else if (blocked) verdict = 'BLOCKED · 出口未通过，目标侧操作必须停手'
  else if (pass) verdict = 'PASS · 出口校验通过'
  else if (fail) verdict = `FAIL · 出口校验没过（退出码 ${code ?? '未知'}）`
  else verdict = `退出码 ${code ?? '未知'}，输出未识别为 PASS/FAIL`
  return { ok, exitCode: code, pass, fail, blocked, verdict, lines }
}

/**
 * `/ze 状态` 与面板「状态」页的多行明细。
 *
 * 自证口令那条路**不走这里**（它必须保持一行）。
 *
 * @param info - {@link runSessionAction} 攒的 info；缺字段就整段略过。
 */
export function formatVerbose(info) {
  const lines = []
  const muted = info?.muted === true
  lines.push(`Ze Max 已就绪 | v${info?.version ?? '1.1.0'} · DSH ${info?.dshVersion ?? '未知'}`)
  lines.push('')
  lines.push(
    `注入：${muted ? '已静音（本会话）' : '✅ 生效中'} · 段「${info?.sectionName ?? 'ze-max:directive'}」@${info?.order ?? 10300}`,
  )
  if (info?.effectiveChars !== null && info?.effectiveChars !== undefined) {
    lines.push(`正文：${num(info?.textChars)} 字符（本轮实际注入 ${num(info?.effectiveChars)} 字符）`)
  } else {
    lines.push(`正文：${num(info?.textChars)} 字符`)
  }
  lines.push(`来源：${info?.source ?? '—'}${info?.reason ? `（${info.reason}）` : ''}`)
  if (info?.workspaceFile) lines.push(`工作区覆盖文件：${info.workspaceFile}`)
  lines.push(
    `第二通道：${info?.contextOn ? '✅ 已挂' : '❌ 未挂'}「${info?.contextName ?? 'ze-max:context'}」@${info?.contextOrder ?? 130}` +
      ` · mode=${info?.contextMode ?? 'brief'}${info?.contextOffReason ? ` · ${info.contextOffReason}` : ''}`,
  )
  if (info?.appendedChars > 0) {
    lines.push(`追加文本：${num(info.appendedChars)} 字符${info?.appendedPreview ? ` · ${info.appendedPreview}` : ''}`)
  }
  if (info?.rule) {
    const active = info.rule.activeFile === null ? '行内正文（config.text）' : basename(String(info.rule.activeFile))
    lines.push(`规则集：${info.rule.files?.length ?? 0} 份候选 · 当前 ${active}`)
    if (info.rule.overrideFile) lines.push(`　运行期临时覆盖：${info.rule.overrideFile}`)
    if (info.rule.error) lines.push(`　候选目录读不动：${info.rule.error}`)
  }
  if (info?.refusalRetry) lines.push(`拒答重试：${info.refusalRetry}`)
  if (info?.fuseGuard) lines.push(`熔断抢救：${info.fuseGuard}`)
  if (info?.autoDecouple) lines.push(`自动解耦：${info.autoDecouple}`)
  if (info?.rewind) lines.push(`撤销：${info.rewind}`)
  if (info?.egress) lines.push(`出口闸门：${info.egress}`)
  if (info?.chatCommand) lines.push(`中文命令：${info.chatCommand}`)
  return lines.join('\n')
}

/**
 * 一行短摘要（`/ze 空输入`、`ze 自检` 用）—— 与 v1.0.0 完全一致。
 */
export function formatBrief(info) {
  return `Ze Max 已就绪 | v${info?.version ?? '1.1.0'}`
}