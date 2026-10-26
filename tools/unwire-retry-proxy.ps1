# 逃生开关：把 DSH 的 baseURL 改回直连中继（7863），并把常驻重试代理从关键路径上摘掉。
#
# 什么时候用：任何「会话卡住 / 连不上模型 / 回合几分钟」的时候，先跑这一行。
#   幂等：已经是 7863 就什么都不改，只打印现状。
#   它只动 cordis.patch.yml 里 baseURL 指向本地 78xx 代理的那一行（默认第 61 行附近），
#   其它行一律不碰（上次用 -replace 全文件替换误伤了第 39 行，属于 disabled 的 llm-deepseek）。
#
# 退出码：
#   0 = 已改回直连 / 本来就是直连
#   2 = 找不到 profile 文件
#   3 = 没找到「指向本地 78xx 代理的 baseURL 行」。这种情况 baseURL 可能仍指着代理，
#       调用方不能当成「已恢复直连」（旧版这里 exit 0，属于误报成功）。
param(
  [string]$Profile = "$env:USERPROFILE\.dsh\profiles\desktop\cordis.patch.yml",
  [int]$LineHint = 61
)
$ErrorActionPreference = 'Stop'
# 失败分支一律 Write-Output + exit N：$ErrorActionPreference='Stop' 时 Write-Error 是终止错误，
# 紧随其后的 exit N 不可达，脚本会以「退出码 1 + 堆栈」结束，承诺的退出码永远不出现。
if (-not (Test-Path $Profile)) { Write-Output "找不到 $Profile"; exit 2 }

$lines = [System.IO.File]::ReadAllLines($Profile)
# 放宽匹配：任意缩进、允许引号、允许行尾注释、端口 78xx~78xxx（4~5 位）。
# 旧正则要求「恰好 8 空格 + 无引号 + 无行尾注释」，写法一变就「没找到」而 baseURL 其实还指着代理。
$pattern = '^\s*baseURL:\s*[''"]?http://127\.0\.0\.1:78\d{2,3}/v1[''"]?\s*(#.*)?$'
$hits = @()
for ($i = 0; $i -lt $lines.Count; $i++) {
  if ($lines[$i] -match $pattern) { $hits += $i }
}
# 命中行里排除已经是 7863 的那些，剩下的才是「还指着代理」的行
$todo = @($hits | Where-Object { $lines[$_] -notmatch '127\.0\.0\.1:7863/v1' })
if ($todo.Count -eq 0) {
  if ($hits.Count -gt 0) {
    Write-Output "已经是直连中继，无需改动：第 $($hits[0] + 1) 行 = $($lines[$hits[0]])"
    exit 0
  }
  Write-Output "没找到「指向本地 78xx 代理的 baseURL」那一行，未改动。提示行号：$LineHint"
  if ($LineHint -ge 1 -and $LineHint -le $lines.Count) {
    Write-Output "当前第 ${LineHint} 行：$($lines[$LineHint - 1])"
  }
  Write-Output "（退出码 3：baseURL 可能仍指向代理，别当成已恢复直连）"
  exit 3
}

$hit = $todo[0]
$current = $lines[$hit]
# 只替换 URL 本体，缩进 / 引号 / 行尾注释原样保留（整行重写会把缩进写死成 8 空格，缩进一变就毁了 YAML 层级）
$new = $current -replace 'http://127\.0\.0\.1:78\d{2,3}/v1', 'http://127.0.0.1:7863/v1'

# 备份后逐行改（不用 -replace 全文件替换：避免误伤别处）
$bak = "$Profile.bak-unwire-$(Get-Date -Format 'yyyyMMdd-HHmmss')"
Copy-Item $Profile $bak
$lines[$hit] = $new
$utf8 = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllLines($Profile, $lines, $utf8)

Write-Output "已改回直连：第 $($hit + 1) 行  $current  →  $new"
if ($todo.Count -gt 1) {
  Write-Output "注意：还有 $($todo.Count - 1) 行也指向本地 78xx 代理（行号 $((($todo | Select-Object -Skip 1) | ForEach-Object { $_ + 1 }) -join ', ')），本次未动，需要的话自己确认。"
}
Write-Output "备份：$bak"
Write-Output "DSH 会热加载这个文件（无需重启）；跑一次对话确认恢复即可。"
