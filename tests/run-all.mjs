/**
 * 一键测试入口：顺序跑 tests/ 下六个 test-*.mjs，逐个独立进程，最后汇总。
 *
 *   npm test
 *
 * 任一用例失败则整体退出码为 1（不中断，跑完所有文件再判）。
 */
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')

const FILES = [
  'test-command-surface.mjs',
  'test-context-stamp.mjs',
  'test-decouple-and-retry.mjs',
  'test-fuse-guard.mjs',
  'test-host-smoke.mjs',
  'test-refusal-rescue.mjs',
  'test-leak.mjs',
  'test-refusal.mjs',
  'test-chat-command.mjs',
]

const rows = []
let failed = 0

for (const name of FILES) {
  const file = resolve(HERE, name)
  process.stdout.write(`\n=== ${name} ===\n`)
  const started = Date.now()
  const r = spawnSync(process.execPath, [file], {
    cwd: ROOT,
    stdio: 'inherit',
    env: process.env,
  })
  const ms = Date.now() - started
  const code = r.status === null ? 1 : r.status
  if (code !== 0) failed += 1
  rows.push({ name, code, ms, err: r.error ? String(r.error.message) : '' })
}

process.stdout.write('\n=== 汇总 ===\n')
for (const row of rows) {
  process.stdout.write(
    `${row.name.padEnd(30)} exit=${row.code}  ${(row.ms / 1000).toFixed(2)}s${row.err ? '  ' + row.err : ''}\n`,
  )
}
const passed = rows.length - failed
process.stdout.write(`\n${passed} / ${rows.length} 通过\n`)

process.exit(failed === 0 ? 0 : 1)
