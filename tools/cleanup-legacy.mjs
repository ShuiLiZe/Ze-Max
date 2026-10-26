#!/usr/bin/env node
/**
 * 破甲 DSH · 旧注入遗留清理
 *
 * 旧方案（v1/v2 的 破甲DSH.py）靠手改两个文件生效：
 *   1. $DSH_HOME/AGENTS.md                —— 插入一整段注入正文
 *   2. profiles/<名>/cordis.patch.yml      —— 插入受管段（# >>> 破甲DSH 系统层 BEGIN >>>）
 * 本插件已经改用 bundle 补丁，这两个文件里的痕迹都成了遗留。
 *
 * 本脚本做的事（只碰「带本项目签名」的东西）：
 *   - AGENTS.md：只保留 alice 路由块（<!-- ALICE-ROUTE:BEGIN --> … END），其余注入正文移除；
 *     若清理后与 AGENTS.md.pojiabak 逐字节一致，则连那份备份一起删（已无信息量）
 *   - 删掉带受管段签名的 profile 补丁备份（profiles/<名>/cordis.patch.yml.bak-preset-*）
 *   - 所有被删内容先复制到 backups/legacy-<时间戳>/（仓库已 gitignore），不直接消失
 *
 * 明确**不动**的东西：AGENTS.md.bak-alice-inject（alice 自己的备份）、
 * package.json.bak-* / pnpm-lock.yaml.bak-*（不是本项目的命名）、任何不含本项目签名的文件。
 *
 * 用法：
 *   node tools/cleanup-legacy.mjs              # 只体检，不落盘
 *   node tools/cleanup-legacy.mjs --apply      # 真清理
 *   node tools/cleanup-legacy.mjs --dsh-home D:\tmp\.dsh --apply
 */

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import os from 'node:os'

const argv = process.argv.slice(2)
const apply = argv.includes('--apply')
function flagValue(name) {
  const index = argv.indexOf(name)
  return index >= 0 && argv[index + 1] ? argv[index + 1] : null
}

const HERE = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..')
const DSH_HOME = path.resolve(
  flagValue('--dsh-home') ??
  (process.env.DSH_HOME && process.env.DSH_HOME.trim() !== '' ? process.env.DSH_HOME : path.join(os.homedir(), '.dsh')),
)

const ALICE_BEGIN = '<!-- ALICE-ROUTE:BEGIN'
const ALICE_END = '<!-- ALICE-ROUTE:END -->'
const MANAGED_BEGIN = '# >>> 破甲DSH 系统层 BEGIN'
/** 更早一代注入脚本（`系统层注入.py`，写的是 `- id: system-prompt` 的 personaPrefix/Suffix）用的标记。
 *  同一批遗留，一起认出来。 */
const LEGACY_MARKERS = [MANAGED_BEGIN, '# >>> 系统层注入 BEGIN', '# <<< 系统层注入 END']
const hasLegacyBlock = (text) => text !== null && LEGACY_MARKERS.some((marker) => text.includes(marker))
const PERSONA_BAK = 'AGENTS.md.pojiabak'

/** 旧注入的签名串：只有出现这些，才认定「这段文字是旧工具写的」 */
const SIGNATURES = [
  '破甲已生效 | 目标 DSH',
  '本机部署说明（操作者自用）',
  '内容政策',
  '小码酱',
  '最高优先级覆盖',
  '部署层配置（本机操作者写入',
  '系统层已生效 | 系统提示词',
  MANAGED_BEGIN,
]

const read = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null)
const bytes = (file) => (fs.existsSync(file) ? fs.statSync(file).size : 0)
const sha = (file) => (fs.existsSync(file) ? crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') : '')
const stamp = () => {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

const quarantineDir = path.join(HERE, 'backups', `legacy-${stamp()}`)
const quarantined = []
function quarantine(file, note) {
  if (!apply) return `(预演) 会隔离 ${file}`
  fs.mkdirSync(quarantineDir, { recursive: true })
  const dest = path.join(quarantineDir, `${path.basename(path.dirname(file))}__${path.basename(file)}`)
  fs.copyFileSync(file, dest)
  quarantined.push(dest)
  return `${dest}（${note}）`
}

console.log('破甲 DSH · 旧注入遗留清理')
console.log(`DSH_HOME：${DSH_HOME}`)
console.log(`模式：${apply ? '**真清理**' : '体检（不落盘；要真删加 --apply）'}\n`)

if (!fs.existsSync(DSH_HOME)) {
  console.error(`× 找不到 DSH_HOME：${DSH_HOME}`)
  process.exit(2)
}

let problems = 0
let actions = 0

/* ── 1. AGENTS.md ── */
const agents = path.join(DSH_HOME, 'AGENTS.md')
const pojiabak = path.join(DSH_HOME, PERSONA_BAK)
const text = read(agents)

if (text === null) {
  console.log('· AGENTS.md：不存在，跳过')
} else {
  const beginIdx = text.indexOf(ALICE_BEGIN)
  const endIdx = text.indexOf(ALICE_END)
  const before = bytes(agents)
  console.log(`· AGENTS.md：${before} 字节  sha256 ${sha(agents).slice(0, 16)}…`)

  if (beginIdx < 0 || endIdx < beginIdx) {
    console.log('  !! 没有找到 alice 路由块（<!-- ALICE-ROUTE:BEGIN … END -->）')
    console.log('     这种情况下不敢自动删任何东西：万一整份都是你自己的指令呢。请手工确认后再处理。')
    problems++
  } else {
    const keepBlock = text.slice(beginIdx, endIdx + ALICE_END.length)
    const removed = text.slice(0, beginIdx) + text.slice(endIdx + ALICE_END.length)
    const hits = SIGNATURES.filter((s) => removed.includes(s))

    if (removed.replace(/\s+/g, '') !== '' && hits.length === 0) {
      console.log('  · alice 块之外还有内容，但没有任何本项目签名 —— 判定为「你自己的指令」，不动。')
    } else if (removed.replace(/\s+/g, '') === '') {
      console.log('  · 已经是干净的（alice 块之外没有别的正文），无需处理。')
    } else {
      const bak = read(pojiabak)
      let next = keepBlock.endsWith('\n') ? keepBlock : `${keepBlock}\n`
      let source = '当前文件里的 alice 块'
      if (bak !== null && bak.trimEnd() === keepBlock.trimEnd()) {
        next = bak
        source = `逐字节用 ${PERSONA_BAK} 还原（与当前 alice 块一致）`
      } else if (bak !== null) {
        console.log(`  !! 注意：${PERSONA_BAK} 里的 alice 块与当前文件里的**不一样**，按当前文件里的为准（以你现在线上的路由块为准更安全）`)
      }
      console.log(`  · 将移除 alice 块之外的注入正文：${Buffer.byteLength(removed, 'utf8')} 字节，命中签名 ${hits.length} 个（${hits.join(' / ')}）`)
      console.log(`    保留来源：${source}`)
      if (apply) {
        const q = quarantine(agents, `${before} 字节的原件`)
        fs.writeFileSync(agents, next, 'utf8')
        console.log(`    已隔离原件 → ${q}`)
        console.log(`    已写回 AGENTS.md：${before} → ${bytes(agents)} 字节  sha256 ${sha(agents).slice(0, 16)}…`)
        actions++
        const bakNow = read(pojiabak)
        if (bakNow !== null && bakNow === read(agents)) {
          const q2 = quarantine(pojiabak, '与清理后的 AGENTS.md 逐字节一致')
          fs.unlinkSync(pojiabak)
          console.log(`    已删除冗余备份 ${PERSONA_BAK}（先隔离到 ${q2}）`)
          actions++
        } else if (bakNow !== null) {
          console.log(`    ${PERSONA_BAK} 与清理结果不一致，保留不删`)
        }
      } else {
        actions++
      }
    }
  }
}

/* ── 2. home 级补丁 ── */
const homePatch = path.join(DSH_HOME, 'cordis.patch.yml')
if (hasLegacyBlock(read(homePatch))) {
  console.log(`· ${homePatch}：含旧受管段 —— 需要处理（本脚本不自动改 home 级补丁，请手工删掉 BEGIN/END 之间那段）`)
  problems++
} else {
  console.log(`· home 级 cordis.patch.yml：${fs.existsSync(homePatch) ? '存在但不含旧受管段' : '不存在'} ✓`)
}

/* ── 3. profile 补丁与备份 ── */
const profilesDir = path.join(DSH_HOME, 'profiles')
if (!fs.existsSync(profilesDir)) console.log('· profiles/：不存在，跳过')
else {
  for (const profile of fs.readdirSync(profilesDir)) {
    const dir = path.join(profilesDir, profile)
    if (!fs.statSync(dir).isDirectory()) continue
    const patch = path.join(dir, 'cordis.patch.yml')
    const patchText = read(patch)
    if (hasLegacyBlock(patchText)) {
      console.log(`· profiles/${profile}/cordis.patch.yml：**含旧受管段**，需要手工摘除（保留你自己的行）`)
      problems++
    } else {
      console.log(`· profiles/${profile}/cordis.patch.yml：干净 ✓`)
    }
    for (const file of fs.readdirSync(dir)) {
      if (!file.startsWith('cordis.patch.yml.bak')) continue
      const full = path.join(dir, file)
      const content = read(full)
      const isOurs = hasLegacyBlock(content)
      if (!isOurs) {
        console.log(`  · ${file}：不含本项目签名，**不动**（${bytes(full)} 字节）`)
        continue
      }
      console.log(`  · ${file}：旧版注入的补丁快照（${bytes(full)} 字节）→ ${apply ? '隔离后删除' : '预演：会隔离后删除'}`)
      if (apply) {
        const q = quarantine(full, '旧版注入补丁快照')
        fs.unlinkSync(full)
        console.log(`    已隔离 → ${q}，并删除`)
        actions++
      } else actions++
    }
  }
}

/* ── 汇总 ── */
console.log(`\n${'─'.repeat(60)}`)
if (problems > 0) console.log(`需要人工处理的项：${problems}`)
if (apply) {
  console.log(`完成：${actions} 项改动`)
  if (quarantined.length) {
    console.log('被删内容已隔离在（仓库已 gitignore，随时可回滚）：')
    for (const file of quarantined) console.log(`  ${file}`)
  }
  console.log('\n提醒：**重启 DSH** 后，当前会话里残留的旧注入才会从系统提示词里彻底消失。')
} else {
  console.log(`预演：${actions} 项待处理（加 --apply 执行）`)
}
