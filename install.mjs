#!/usr/bin/env node
/**
 * Ze Max 一键安装 / 卸载脚本
 *
 * 用法：
 *   node install.mjs            # 安装 / 链接 Ze Max 到当前 DSH profile (desktop)
 *   node install.mjs --remove   # 卸载
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const isRemove = process.argv.includes('--remove') || process.argv.includes('--uninstall')

const dshHome = process.env.DSH_HOME ? resolve(process.env.DSH_HOME) : join(homedir(), '.dsh')
const profile = process.env.DSH_PROFILE || 'desktop'
const profileDir = join(dshHome, 'profiles', profile)
const pkgPath = join(profileDir, 'package.json')
const here = dirname(fileURLToPath(import.meta.url))

console.log(`[Ze Max] 目标 Profile: ${profileDir}`)
if (!existsSync(pkgPath)) {
  console.error(`[Ze Max] 错误：未找到 ${pkgPath}`)
  process.exit(1)
}

const raw = readFileSync(pkgPath, 'utf8')
const pkg = JSON.parse(raw)

pkg.dependencies = pkg.dependencies || {}
pkg.dsh = pkg.dsh || {}
pkg.dsh.bundles = pkg.dsh.bundles || []

// 1. 清理旧插件 (@local/ze 与 dsh-pojia)
const oldPlugins = ['@local/ze', 'dsh-pojia']
for (const old of oldPlugins) {
  if (pkg.dependencies[old]) {
    delete pkg.dependencies[old]
    console.log(`[Ze Max] 移除旧依赖: ${old}`)
  }
  const idx = pkg.dsh.bundles.indexOf(old)
  if (idx !== -1) {
    pkg.dsh.bundles.splice(idx, 1)
    console.log(`[Ze Max] 从 bundles 移除: ${old}`)
  }
}

if (isRemove) {
  delete pkg.dependencies['ze-max']
  const idx = pkg.dsh.bundles.indexOf('ze-max')
  if (idx !== -1) pkg.dsh.bundles.splice(idx, 1)
  console.log('[Ze Max] 已卸载 ze-max。')
} else {
  // 2. 安装 / 链接 ze-max
  const linkTarget = `link:${here.replace(/\\/g, '/')}`
  pkg.dependencies['ze-max'] = linkTarget
  if (!pkg.dsh.bundles.includes('ze-max')) {
    pkg.dsh.bundles.push('ze-max')
  }
  console.log(`[Ze Max] 已安装依赖: ze-max -> ${linkTarget}`)
  console.log(`[Ze Max] 已添加到 bundles: ze-max`)
}

writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8')
console.log(`[Ze Max] 写入完成: ${pkgPath}`)
