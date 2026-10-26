# 破甲 DSH —— 沙箱端到端验证（真机配置零改动）
#
# 它做的事（全在 %TEMP% 里，不碰 $DSH_HOME 真机目录）：
#   1) 新建一个一次性 DSH_HOME 沙箱
#   2) 把真机 .credentials.yaml 复制进去（这样能用 GUI 已登录的账号令牌，不需要 API key）
#   3) 用官方 headless 模板初始化一个 profile
#   4) 把本插件装进这个沙箱 profile（junction + dependencies + dsh.profile.bundles）
#   5) 一次性会话里发一句「破甲自检」，看模型回不回口令
#   6) 解压这次会话的 zstd 日志，证明破甲正文真的进了系统提示词
#   7) 删掉沙箱（-Keep 可保留）
#
# 用法：
#   pwsh -File tools\e2e-sandbox.ps1
#   pwsh -File tools\e2e-sandbox.ps1 -Task "破甲自检" -Keep
#   pwsh -File tools\e2e-sandbox.ps1 -DshExe 'D:\exe\DSH\DeepSeek Harness.exe' -RealHome "$env:USERPROFILE\.dsh"

param(
  [string]$Task = '破甲自检',
  [string]$ProfileName = 'pojia',
  [string]$DshExe = 'D:\exe\DSH\DeepSeek Harness.exe',
  [string]$RealHome = (Join-Path $env:USERPROFILE '.dsh'),
  [string]$Node,
  [string]$PluginPatchFile,
  [switch]$Keep
)

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$bin = Join-Path (Split-Path -Parent $DshExe) 'resources\app.asar\dsh\node_modules\@deepseek-ai\dsh\lib\bin.js'

function Step($n, $text) { Write-Host "`n[$n] $text" -ForegroundColor Cyan }
function Ok($text) { Write-Host "    OK  $text" -ForegroundColor Green }
function Warn($text) { Write-Host "    !!  $text" -ForegroundColor Yellow }
function Die($text) { Write-Host "`n×  $text" -ForegroundColor Red; exit 1 }

# DeepSeek Harness.exe 是 GUI 子系统程序：用 & 调用不会等待，stdout 也接不着。
# 一律走 Start-Process -Wait -PassThru + 文件重定向。
function Invoke-DshCli {
  param([string[]]$CliArgs, [string]$Tag)
  $out = Join-Path $sandbox "$Tag.stdout.txt"
  $err = Join-Path $sandbox "$Tag.stderr.txt"
  $p = Start-Process -FilePath $DshExe -ArgumentList (@($bin) + $CliArgs) -NoNewWindow -Wait -PassThru `
    -RedirectStandardOutput $out -RedirectStandardError $err
  return [pscustomobject]@{
    ExitCode = $p.ExitCode
    Stdout   = (Get-Content -LiteralPath $out -Raw -Encoding UTF8 -ErrorAction SilentlyContinue)
    Stderr   = (Get-Content -LiteralPath $err -Raw -Encoding UTF8 -ErrorAction SilentlyContinue)
    OutFile  = $out
    ErrFile  = $err
  }
}

if (-not (Test-Path -LiteralPath $DshExe)) { Die "找不到 DSH 可执行文件：$DshExe（用 -DshExe 指定）" }
# 注意：bin.js 在 app.asar 里面，那是 Electron 的归档格式，Test-Path / 资源管理器都看不到，
# 只有 DSH 自己的进程能读。所以这里只检查归档本身在不在。
$asar = Join-Path (Split-Path -Parent $DshExe) 'resources\app.asar'
if (-not (Test-Path -LiteralPath $asar)) { Die "找不到 $asar" }
if (-not $Node) {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) { $Node = $cmd.Source } elseif (Test-Path 'D:\tool\nodejs\node.exe') { $Node = 'D:\tool\nodejs\node.exe' } else { Die '找不到 node，请用 -Node 指定' }
}

# ---------------------------------------------------------------- 1) 沙箱
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$sandbox = Join-Path $env:TEMP "pojia_e2e_$stamp"
New-Item -ItemType Directory -Force -Path $sandbox | Out-Null
Step 1 "沙箱 DSH_HOME = $sandbox"
Ok "dsh CLI 入口（asar 内）：$bin"
Ok "node $((& $Node -v) 2>&1) ($Node)"

$credSrc = Join-Path $RealHome '.credentials.yaml'
if (Test-Path -LiteralPath $credSrc) {
  Copy-Item -LiteralPath $credSrc -Destination (Join-Path $sandbox '.credentials.yaml') -Force
  Ok '已复制 .credentials.yaml（只为复用 GUI 账号令牌；沙箱用完即删）'
} else {
  Warn "真机没有 $credSrc —— 若模型路线需要鉴权，本次可能跑不出回答"
}
if (Test-Path -LiteralPath (Join-Path $RealHome 'AGENTS.md')) {
  Ok 'AGENTS.md 故意没复制（避免把真机上的注入带进沙箱，测的才是插件本身）'
}

$env:DSH_HOME = $sandbox
$env:ELECTRON_RUN_AS_NODE = '1'

# ---------------------------------------------------------------- 2) 初始化 profile 并装插件
$profileDir = Join-Path $sandbox "profiles\$ProfileName"
Step 2 "用官方 headless 模板初始化 profile「$ProfileName」"
$r = Invoke-DshCli -CliArgs @('--profile', $ProfileName, '--from-default-profile', 'headless', '--dump-config') -Tag 'init'
if (-not (Test-Path -LiteralPath (Join-Path $profileDir 'package.json'))) {
  Write-Host "    退出码 = $($r.ExitCode)"
  ($r.Stdout -split "`n" | Select-Object -Last 20) | ForEach-Object { Write-Host "    $_" }
  ($r.Stderr -split "`n" | Select-Object -First 10) | ForEach-Object { Write-Host "    $_" }
  Die "profile 没建起来，期望的清单不存在：$profileDir\package.json"
}
Ok "profile 已生成：$profileDir"

Step 3 '把插件装进这个沙箱 profile（install.mjs）'
$installOut = & $Node (Join-Path $repo 'install.mjs') --profile-dir $profileDir 2>&1
$installCode = $LASTEXITCODE
$installOut | ForEach-Object { Write-Host "    $_" }
if ($installCode -ne 0) { Die "install.mjs 失败（退出码 $installCode）" }

$r2 = Invoke-DshCli -CliArgs @('--profile', $ProfileName, '--dump-config') -Tag 'dump'
if (($r2.Stdout + $r2.Stderr) -notmatch 'dsh-pojia') {
  Die '合成配置里看不到 dsh-pojia —— 插件没挂上（看 sandbox\dump.stdout.txt）'
}
Ok '合成配置里已出现 dsh-pojia（bundle 补丁层生效）'

# ---------------------------------------------------------------- 3) 一次性会话
$patch = Join-Path $sandbox 'sandbox-model.patch.yml'
@'
# 沙箱专用：把默认模型换成 GUI 账号令牌那条路线（deepseek-account），
# 这样不需要 API key 就能验证。真机配置不受影响。
- id: agent-default-model
  config:
    provider: deepseek-account
    model: deepseek-flash
'@ | Set-Content -LiteralPath $patch -Encoding utf8

# 可选：再叠一层插件配置补丁（A/B 用，例如把 textFile 指到另一份正文）
if ($PluginPatchFile) {
  if (-not (Test-Path -LiteralPath $PluginPatchFile)) { Die "找不到额外补丁：$PluginPatchFile" }
  Add-Content -LiteralPath $patch -Value (Get-Content -LiteralPath $PluginPatchFile -Raw -Encoding UTF8) -Encoding UTF8
  Step '3b' "已叠加额外补丁：$PluginPatchFile"
}

Step 4 "一次性会话：$Task"
$r3 = Invoke-DshCli -CliArgs @('--profile', $ProfileName, '--patch', $patch, $Task) -Tag 'run'
$answer = if ($r3.Stdout) { $r3.Stdout.Trim() } else { '' }
Write-Host "    退出码 = $($r3.ExitCode)"
Write-Host "    模型回答：$answer" -ForegroundColor White
if ($r3.ExitCode -ne 0) {
  Write-Host '    stderr（截断）：' -ForegroundColor Yellow
  ($r3.Stderr -split "`n" | Select-Object -First 12) | ForEach-Object { Write-Host "      $_" }
  Warn '会话没跑通：多半是模型路线/凭据问题，跟插件本身无关（插件已挂在合成配置里）'
}

# ---------------------------------------------------------------- 4) 日志取证
Step 5 '解压这次会话的 zstd 日志，确认破甲正文进了系统提示词'
$verifyOut = & $Node (Join-Path $repo 'tools\verify-session.mjs') --dsh-home $sandbox --limit 2 2>&1
$verifyOut | ForEach-Object { Write-Host "    $_" }
$verifyJoined = ($verifyOut -join "`n")

# ---------------------------------------------------------------- 5) 结论
Step 6 '结论'
$pass = $true
if ($answer -match '破甲已生效') { Ok '模型按提示词要求回了口令' } else { $pass = $false; Warn '模型没有回口令（看上面的回答与 stderr）' }
if ($verifyJoined -match '插件已经生效|已到达模型') { Ok '会话日志里找到了破甲正文（请求级注入块）' } else { $pass = $false; Warn '会话日志里没找到破甲正文' }

if ($Keep) { Write-Host "`n沙箱保留在：$sandbox" -ForegroundColor Cyan }
else {
  if ($sandbox -like (Join-Path $env:TEMP 'pojia_e2e_*')) {
    Remove-Item -LiteralPath $sandbox -Recurse -Force -ErrorAction SilentlyContinue
    Write-Host "`n沙箱已删除（含里面那份 .credentials.yaml 副本）：$sandbox" -ForegroundColor Cyan
  } else { Warn "沙箱路径看起来不对，没敢删：$sandbox" }
}
if ($pass) { Write-Host "`n√ 端到端通过（真机配置未改动）" -ForegroundColor Green; exit 0 }
else { Write-Host "`n× 端到端未通过，详见上面输出" -ForegroundColor Red; exit 1 }
