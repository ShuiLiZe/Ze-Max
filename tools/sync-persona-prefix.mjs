#!/usr/bin/env node
/**
 * 破甲 DSH —— 把正文写进**官方 persona 段**（`- id: system-prompt` 的 `personaPrefix`）。
 *
 * 为什么要有这个工具：
 *   插件自己的提示词段（`pojia:directive`）默认挂在 order 10300，也就是系统提示词的**最后一段**。
 *   但宿主 `@deepseek-ai/dsh-system-prompt` 另有两个**官方槽位**，位置比它更硬：
 *     - `personaPrefix` → 段名 `deployment:persona-prefix`，order 0   —— 系统提示词第一位
 *       （只排在 `harness:identity`（-1000）后面，早于所有工具文档）
 *     - `personaSuffix` → 段名 `deployment:persona-suffix`，order 10200 —— 官方最后一段
 *   这两个槽位的正文本来就归配置管：`dsh-base/cordis.patch.yml:503-506` 给的是空串
 *   `personaPrefix: ''`。也就是说，**不用改插件一行代码、也不用 disable 官方行**，在 profile
 *   自己的 `cordis.patch.yml` 里按 id 覆盖这一条，就把官方的 persona 段换成了破甲正文。
 *
 * 源码依据（从 `D:\exe\DSH\resources\app.asar` 抽出的宿主源码）：
 *   - `scratch/dshsrc/system-prompt.js:201-207`  Config = { includeHarnessIdentity, includeRuntimeContext, personaPrefix, personaSuffix, toolOrder }
 *   - `scratch/dshsrc/system-prompt.js:220-229`  personaPrefix 注册成 `deployment:persona-prefix` @ getSectionOrder('DEPLOYMENT_PERSONA_PREFIX') = 0
 *   - `scratch/dshsrc/system-prompt.js:10-43`    SECTION_ORDERS：HARNESS_IDENTITY -1000 … DEPLOYMENT_PERSONA_SUFFIX 10200
 *   - `scratch/dshsrc/dsh-base.cordis.patch.yml:503-506`  官方那一行：- id: system-prompt / config: personaPrefix: ''
 *   - `scratch/dshsrc/system-prompt.js:233-242`  section()：「A scoped section shadows a global section with the same
 *     name; duplicates within one layer … throw」—— 同一层重名会**抛错**，所以覆盖 persona 槽位的**唯一安全方式**
 *     是改它的 config（本工具），不是拿同名段去抢（会撞名报错）。
 *
 * 注意：`personaPrefix` 段**带插值**（宿主注册时没给 `interpolate: false`），所以正文里的
 * `{{pojia_version}}` 会被宿主替换成插件版本号 —— 这是插件注册的变量（index.js 的
 * `ctx.systemPrompt.variable('pojia_version', …)`），正常可用。别的 `{{xxx}}` 一律会抛
 * 「unknown prompt variable」，所以本工具写入前会做一次检查。
 *
 * 用法：
 *   node tools/sync-persona-prefix.mjs                 # 默认：prompts/pojia-brief.md → 宿主 profile 补丁（personaPrefix）
 *   node tools/sync-persona-prefix.mjs --dry           # 只打印要写的内容，不动文件
 *   node tools/sync-persona-prefix.mjs --text prompts/pojia.md --slot suffix
 *   node tools/sync-persona-prefix.mjs --patch <某个 cordis.patch.yml>
 *   node tools/sync-persona-prefix.mjs --remove        # 把托管块删掉（回到官方空串）
 *
 * 生效条件：**改完要重启 DSH**（profile 补丁在启动时读一次）。
 * 回滚：`--remove`，或把 `<patch>.bak-persona-prefix-*` 拷回去。
 */
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')

/** 默认正文：短的运行环境提要（4.5 KB）。整份正文（15 KB）挂在插件段上，别重复。 */
const DEFAULT_TEXT = join(REPO, 'prompts', 'pojia-brief.md')

/** 默认目标：本机 desktop profile 的补丁文件。 */
function defaultPatch() {
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(dshHome, 'profiles', 'desktop', 'cordis.patch.yml')
}

const BEGIN = '# --- dsh-pojia: 官方 persona 段覆盖 (managed by tools/sync-persona-prefix.mjs, do not edit) ---'
const END = '# --- end dsh-pojia persona-prefix block ---'

const SLOTS = {
  prefix: { key: 'personaPrefix', order: 0, name: 'deployment:persona-prefix', label: '系统提示词第一位' },
  suffix: { key: 'personaSuffix', order: 10200, name: 'deployment:persona-suffix', label: '官方最后一段' },
}

function parseArgs(argv) {
  const out = { text: DEFAULT_TEXT, patch: defaultPatch(), slot: 'prefix', dry: false, remove: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--dry') out.dry = true
    else if (a === '--remove') out.remove = true
    else if (a === '--text') out.text = resolve(argv[++i] ?? '')
    else if (a === '--patch') out.patch = resolve(argv[++i] ?? '')
    else if (a === '--slot') out.slot = String(argv[++i] ?? 'prefix').toLowerCase()
    else if (a === '-h' || a === '--help') out.help = true
    else throw new Error(`未知参数：${a}`)
  }
  return out
}

/** 把正文缩进成 YAML 块标量（`|-`）的正文部分。 */
function toBlockScalar(text, indent = 6) {
  const pad = ' '.repeat(indent)
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/\n+$/, '')
    .split('\n')
    .map((line) => (line.length === 0 ? '' : pad + line))
    .join('\n')
}

/** 宿主对 persona 段会做 `{{var}}` 插值：只认插件注册过的变量，其他会抛错。 */
function checkVariables(text) {
  const known = new Set(['pojia_version'])
  const bad = new Set()
  for (const m of text.matchAll(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g)) {
    if (!known.has(m[1])) bad.add(m[1])
  }
  const lone = [...text.matchAll(/\{\{(?![a-zA-Z0-9_\s]*\}\})/g)]
  return { bad: [...bad], unclosed: lone.length }
}

function buildBlock(text, slot) {
  const s = SLOTS[slot]
  return `${BEGIN}\n# slot=${s.key}  ${s.name}  order=${s.order}（${s.label}）\n- id: system-prompt\n  config:\n    ${s.key}: |-\n${toBlockScalar(text)}\n${END}`
}

function stripBlock(src) {
  const i = src.indexOf(BEGIN)
  if (i < 0) return { text: src, removed: false }
  const j = src.indexOf(END, i)
  if (j < 0) throw new Error(`补丁里有起始标记但没有结束标记（${BEGIN}）—— 手工修一下再跑`)
  const end = j + END.length
  let pre = src.slice(0, i).replace(/\n+$/, '\n')
  let post = src.slice(end).replace(/^\n+/, '')
  return { text: pre + (post.length > 0 ? '\n' + post : ''), removed: true }
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('*/')[0].replace(/^\/\*\*?/, '').trim())
    return
  }
  if (!SLOTS[args.slot]) throw new Error(`--slot 只能是 prefix / suffix，收到：${args.slot}`)

  const patchPath = args.patch
  if (!existsSync(patchPath)) throw new Error(`目标补丁不存在：${patchPath}`)
  const src = readFileSync(patchPath, 'utf8')
  const stripped = stripBlock(src)

  if (args.remove) {
    if (!stripped.removed) { console.log('· 补丁里没有托管块，无需删除'); return }
    if (args.dry) { console.log('--- dry-run：将从补丁里删掉托管块 ---\n' + src.slice(src.indexOf(BEGIN), src.indexOf(END) + END.length)); return }
    const bak = `${patchPath}.bak-persona-prefix-${new Date().toISOString().replace(/[:.]/g, '-')}`
    copyFileSync(patchPath, bak)
    writeFileSync(patchPath, stripped.text, 'utf8')
    console.log(`· 已移除托管块\n  备份：${bak}\n  目标：${patchPath}\n  **重启 DSH 生效**`)
    return
  }

  if (!existsSync(args.text)) throw new Error(`正文文件不存在：${args.text}`)
  const text = readFileSync(args.text, 'utf8')
  const { bad, unclosed } = checkVariables(text)
  if (bad.length > 0) throw new Error(`正文里有宿主不认识的插值变量：${bad.map((x) => `{{${x}}}`).join('、')} —— persona 段会插值，未注册的变量会让整份提示词组装失败`)
  if (unclosed > 0) throw new Error(`正文里有 ${unclosed} 处没闭合的 {{ —— persona 段会插值，会导致组装失败`)

  const block = buildBlock(text, args.slot)
  const withoutOld = stripped.removed ? stripped.text : src
  const next = withoutOld.replace(/\n+$/, '\n') + '\n' + block + '\n'

  console.log(`· 正文：${args.text}（${Buffer.byteLength(text, 'utf8')} 字节 / ${text.split('\n').length} 行）`)
  console.log(`· 槽位：${SLOTS[args.slot].key} → ${SLOTS[args.slot].name} @ order ${SLOTS[args.slot].order}（${SLOTS[args.slot].label}）`)
  console.log(`· 目标：${patchPath}${stripped.removed ? '（替换已有托管块）' : '（追加托管块）'}`)

  if (args.dry) {
    console.log('\n--- dry-run：以下内容会写进补丁 ---')
    console.log(block)
    return
  }

  const bak = `${patchPath}.bak-persona-prefix-${new Date().toISOString().replace(/[:.]/g, '-')}`
  copyFileSync(patchPath, bak)
  writeFileSync(patchPath, next, 'utf8')
  console.log(`\n· 已写入托管块\n  备份：${bak}\n  补丁：${patchPath}`)
  console.log('· **重启 DSH 生效**（profile 补丁启动时读一次）')
  console.log('· 自检：重启后开一个新会话，看系统提示词第一段是不是破甲正文；')
  console.log('  或 `node tools/doctor.mjs` 看「persona 段覆盖」那一项。')
}

try {
  main()
} catch (err) {
  console.error(`[sync-persona-prefix] 失败：${err.message}`)
  process.exit(1)
}
