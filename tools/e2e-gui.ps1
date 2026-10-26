# 破甲 DSH —— GUI 端到端验证（沙箱里起一个真 web 服务，真机配置零改动）
#
# 它在 %TEMP% 里做的事：
#   1) 新建一次性 DSH_HOME 沙箱（复制真机 .credentials.yaml 复用账号令牌，用完即删）
#   2) 用官方 web 模板初始化 profile（含 webServer，才有 GUI 路由）
#   3) 把本插件装进去（install.mjs：junction + dependencies + dsh.profile.bundles）
#   4) 起一个真 web 服务：dsh --profile <p> web --port 0 --no-open
#   5) 用带 token 的会话请求：
#        · GET  /                      → 启动页 HTML 里有没有把我们这个客户端包编进 boot
#        · GET  /plugins/dsh-pojia/client.js → 客户端 bundle 真的由宿主发出来
#        · POST /pojia/api {"op":"status"}  → 宿主半侧的 GUI 桥接路由通了
#        · POST /pojia/api {"op":"forensics"} → 到达取证能跑
#   6) 杀掉这个 web 进程并删掉沙箱
#
# 用法：
#   pwsh -File tools\e2e-gui.ps1
#   pwsh -File tools\e2e-gui.ps1 -Keep
#   pwsh -File tools\e2e-gui.ps1 -DshExe 'D:\exe\DSH\DeepSeek Harness.exe' -RealHome "$env:USERPROFILE\.dsh"

param(
  [string]$ProfileName = 'web',
  [string]$DshExe = 'D:\exe\DSH\DeepSeek Harness.exe',
  [string]$RealHome = (Join-Path $env:USERPROFILE '.dsh'),
  [string]$Node,
  [int]$TimeoutSec = 90,
  [string]$Shot,
  [switch]$Keep
)

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$bin = Join-Path (Split-Path -Parent $DshExe) 'resources\app.asar\dsh\node_modules\@deepseek-ai\dsh\lib\bin.js'

function Step($n, $text) { Write-Host "`n[$n] $text" -ForegroundColor Cyan }
function Ok($text) { Write-Host "    OK  $text" -ForegroundColor Green }
function Warn($text) { Write-Host "    !!  $text" -ForegroundColor Yellow }
function Die($text) { Write-Host "`n×  $text" -ForegroundColor Red; exit 1 }

if (-not (Test-Path -LiteralPath $DshExe)) { Die "找不到 DSH 可执行文件：$DshExe（用 -DshExe 指定）" }
$asar = Join-Path (Split-Path -Parent $DshExe) 'resources\app.asar'
if (-not (Test-Path -LiteralPath $asar)) { Die "找不到 $asar" }
if (-not $Node) {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) { $Node = $cmd.Source } elseif (Test-Path 'D:\tool\nodejs\node.exe') { $Node = 'D:\tool\nodejs\node.exe' } else { Die '找不到 node，请用 -Node 指定' }
}
# `dsh web` 就是 `dsh --profile web` 的简写，两个一起给会报 "select a profile only once"。
if ($ProfileName -ne 'web') { Die "web 子命令固定使用名为 web 的 profile，请用 -ProfileName web（当前：$ProfileName）" }

# ---------------------------------------------------------------- 1) 沙箱
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$sandbox = Join-Path $env:TEMP "pojia_gui_$stamp"
New-Item -ItemType Directory -Force -Path $sandbox | Out-Null
Step 1 "沙箱 DSH_HOME = $sandbox"
Ok "dsh CLI 入口（asar 内）：$bin"

$credSrc = Join-Path $RealHome '.credentials.yaml'
if (Test-Path -LiteralPath $credSrc) {
  Copy-Item -LiteralPath $credSrc -Destination (Join-Path $sandbox '.credentials.yaml') -Force
  Ok '已复制 .credentials.yaml（只为复用账号令牌；沙箱用完即删）'
} else { Warn "真机没有 $credSrc" }

$env:DSH_HOME = $sandbox
$env:ELECTRON_RUN_AS_NODE = '1'

# 我们这个沙箱 web 服务不能碰真机端口/真机 web 状态：DSH_WEB_* 之类的入口开关一并隔离
$env:DSH_WEB_NO_OPEN = '1'

function Invoke-DshCli {
  param([string[]]$CliArgs, [string]$Tag)
  $out = Join-Path $sandbox "$Tag.stdout.txt"
  $err = Join-Path $sandbox "$Tag.stderr.txt"
  $p = Start-Process -FilePath $DshExe -ArgumentList (@($bin) + $CliArgs) -NoNewWindow -Wait -PassThru `
    -RedirectStandardOutput $out -RedirectStandardError $err
  return [pscustomobject]@{
    ExitCode = $p.ExitCode
    Stdout   = (Get-Content -LiteralPath $out -Raw -ErrorAction SilentlyContinue)
    Stderr   = (Get-Content -LiteralPath $err -Raw -ErrorAction SilentlyContinue)
  }
}

# ---------------------------------------------------------------- 2) web profile + 装插件
$profileDir = Join-Path $sandbox "profiles\$ProfileName"
Step 2 "在沙箱里落地官方 web profile（dsh --profile web --dump-config）"
$r = Invoke-DshCli -CliArgs @('--profile', $ProfileName, '--dump-config') -Tag 'init'
if (-not (Test-Path -LiteralPath (Join-Path $profileDir 'package.json'))) {
  Write-Host "    退出码 = $($r.ExitCode)"
  ($r.Stdout -split "`n" | Select-Object -Last 20) | ForEach-Object { Write-Host "    $_" }
  ($r.Stderr -split "`n" | Select-Object -First 10) | ForEach-Object { Write-Host "    $_" }
  Die "profile 没建起来：$profileDir\package.json 不存在"
}
Ok "profile 已生成：$profileDir"

Step 3 '把插件装进沙箱 profile（install.mjs）'
$installOut = & $Node (Join-Path $repo 'install.mjs') --profile-dir $profileDir 2>&1
$installCode = $LASTEXITCODE
$installOut | ForEach-Object { Write-Host "    $_" }
if ($installCode -ne 0) { Die "install.mjs 失败（退出码 $installCode）" }

# ---------------------------------------------------------------- 3) 起真 web 服务
Step 4 '沙箱里启动真 web 服务（--port 0 让系统挑端口，不自动开浏览器）'
$log = Join-Path $sandbox 'web.stdout.txt'
$errLog = Join-Path $sandbox 'web.stderr.txt'
$proc = Start-Process -FilePath $DshExe -ArgumentList @($bin, 'web', '--port', '0', '--no-open') `
  -NoNewWindow -PassThru -RedirectStandardOutput $log -RedirectStandardError $errLog

$urlLine = $null
$deadline = (Get-Date).AddSeconds($TimeoutSec)
while ((Get-Date) -lt $deadline) {
  Start-Sleep -Milliseconds 700
  $text = (Get-Content -LiteralPath $log -Raw -ErrorAction SilentlyContinue)
  if ($text) {
    $m = [regex]::Match($text, 'https?://[^\s"'']+')
    if ($m.Success) { $urlLine = $m.Value; break }
  }
  if ($proc.HasExited) { break }
}
if (-not $urlLine) {
  Warn '没从日志里等到 URL，原始输出：'
  (Get-Content -LiteralPath $log -Raw -ErrorAction SilentlyContinue) -split "`n" | Select-Object -First 20 | ForEach-Object { Write-Host "      $_" }
  (Get-Content -LiteralPath $errLog -Raw -ErrorAction SilentlyContinue) -split "`n" | Select-Object -First 20 | ForEach-Object { Write-Host "      $_" }
  if (-not $proc.HasExited) { Stop-Process -Id $proc.Id -Force }
  Die '沙箱 web 服务没起来'
}
$uri = [uri]$urlLine
# 启动行形如 http://127.0.0.1:50122/?token=… —— 后面所有请求都只用 origin，token 只用在第一次换 cookie。
$base = $uri.GetLeftPart([System.UriPartial]::Authority)
$qs = [System.Web.HttpUtility]::ParseQueryString($uri.Query)
$token = if ($qs['token']) { $qs['token'] } else { $null }
Ok "web 服务在跑：$base（pid $($proc.Id)）"
if ($token) { Ok "从启动 URL 里取到 token（长度 $($token.Length)）" } else { Warn '启动 URL 里没有 token，后面可能 401' }

$fail = 0
function Report($ok, $text) { if ($ok) { Ok $text } else { Write-Host "    ×  $text" -ForegroundColor Red; $script:fail++ } }

# ---------------------------------------------------------------- 4) 探针
Step 5 '探针：token 换 cookie → 启动页 boot → 客户端 bundle → 宿主 API'
$sess = New-Object Microsoft.PowerShell.Commands.WebRequestSession
# 注意：变量不能叫 $home —— PowerShell 里 $HOME 是只读自动变量（大小写不敏感），赋值会直接报错。
$page = $null
try {
  $page = Invoke-WebRequest -UseBasicParsing -TimeoutSec 20 -Uri "$base/?token=$token" -WebSession $sess
  $cookies = ($sess.Cookies.GetCookies($base)).Count
  Report ($page.StatusCode -eq 200 -and $cookies -gt 0) "GET /?token=… → HTTP $($page.StatusCode)，$($page.Content.Length) 字符，拿到 $cookies 个授权 cookie"
} catch { Report $false "GET /?token=… 失败：$($_.Exception.Message)" }

if ($null -ne $page) {
  $entry = [regex]::Match($page.Content, '\{[^{}]*"id":"dsh-pojia"[^{}]*\}')
  Report $entry.Success "启动页的 boot 清单里有本插件的客户端包：$($entry.Value)"
  $rel = if ($entry.Success) { [regex]::Match($entry.Value, '"url":"([^"]+)"').Groups[1].Value } else { '' }
  if ($rel) {
    try {
      $bundle = Invoke-WebRequest -UseBasicParsing -TimeoutSec 20 -Uri "$base/$rel" -WebSession $sess
      $hasLoader = ($bundle.Content -match '__ModuleLoader__') -and ($bundle.Content -match 'dsh-pojia')
      Report ($bundle.StatusCode -eq 200 -and $hasLoader) "GET $rel → HTTP $($bundle.StatusCode)，$($bundle.Content.Length) 字节，含 __ModuleLoader__ 与 id dsh-pojia"
    } catch { Report $false "客户端 bundle 取不到：$($_.Exception.Message)" }
  }
}

$status = $null
try {
  $status = Invoke-RestMethod -TimeoutSec 20 -Method Post -Uri "$base/pojia/api" -WebSession $sess `
    -ContentType 'application/json' -Body '{"op":"status"}'
  $ch1 = $status.channels.section; $ch2 = $status.channels.context
  Report ($ch1.ok -and $ch2.ok) "POST /pojia/api status → 通道1 $($ch1.name)@$($ch1.order) ok=$($ch1.ok) / 通道2 $($ch2.name)@$($ch2.order) ok=$($ch2.ok)"
  Report ($status.version -eq '1.2.0') "status.version = $($status.version)"
  Report ([bool]$status.text.exists) "status.text = $($status.text.source)（$($status.text.chars) 字符）"
} catch { Report $false "POST /pojia/api status 失败：$($_.Exception.Message)" }

try {
  $fx = Invoke-RestMethod -TimeoutSec 30 -Method Post -Uri "$base/pojia/api" -WebSession $sess `
    -ContentType 'application/json' -Body '{"op":"forensics","limit":2}'
  Ok "POST /pojia/api forensics → $($fx.conclusion)"
} catch { Report $false "POST /pojia/api forensics 失败：$($_.Exception.Message)" }

try {
  $bad = Invoke-WebRequest -UseBasicParsing -TimeoutSec 15 -Method Post -Uri "$base/pojia/api" -WebSession $sess `
    -ContentType 'application/json' -Body '{"op":"nope"}'
  Report $false "未知 op 竟然返回 $($bad.StatusCode)"
} catch {
  $code = try { [int]$_.Exception.Response.StatusCode } catch { 0 }
  Report ($code -eq 400) "未知 op 返回 $code（期望 400）"
}

# ---------------------------------------------------------------- 4b) 真浏览器：点按钮 → 面板 → 截图
if ($Shot) {
  Step '5b' '用无头浏览器真开一次页面：点侧栏「破甲 DSH」→ 面板出现 → 截图'
  # 注意：不能用 `chrome --screenshot` 一把梭 —— 带长连接的页面上 --virtual-time-budget 永远不到点，
  # 而不带虚拟时间时它只在 load 那一刻截图（那时面板还没点开，会截出「没有面板」的假象）。
  # tools/gui-shot.mjs 用 CDP 真驱动：等按钮 → click() → 等面板正文 → 截图，顺带打印几何自检。
  $node = if ($Node) { $Node } else { 'node' }
  $shotDir = Split-Path -Parent $Shot
  if ($shotDir -and -not (Test-Path -LiteralPath $shotDir)) { New-Item -ItemType Directory -Force -Path $shotDir | Out-Null }
  $shotOut = & $node (Join-Path $PSScriptRoot 'gui-shot.mjs') --url "$base/?token=$token" --out $Shot 2>&1
  $shotOut | ForEach-Object { Write-Host "      $_" }
  if ($LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath $Shot)) {
    Ok "面板确认出现，截图：$Shot（$((Get-Item -LiteralPath $Shot).Length) 字节）"
  } else {
    Report $false "GUI 面板验证没通过（见上面 gui-shot.mjs 的输出）"
  }
}

# ---------------------------------------------------------------- 5) 收尾
Step 6 '收尾'
if (-not $proc.HasExited) { Stop-Process -Id $proc.Id -Force; Ok "已停掉沙箱 web 服务（pid $($proc.Id)）" }
if ($Keep) { Write-Host "`n沙箱保留在：$sandbox" -ForegroundColor Cyan }
else {
  if ($sandbox -like (Join-Path $env:TEMP 'pojia_gui_*')) {
    Remove-Item -LiteralPath $sandbox -Recurse -Force -ErrorAction SilentlyContinue
    Write-Host "`n沙箱已删除（含凭据副本）：$sandbox" -ForegroundColor Cyan
  } else { Warn "沙箱路径看起来不对，没敢删：$sandbox" }
}

if ($fail -eq 0) { Write-Host "`n√ GUI 端到端通过（真机 DSH 与真机 profile 未改动）" -ForegroundColor Green; exit 0 }
else { Write-Host "`n× GUI 端到端有 $fail 处不通过，详见上面输出" -ForegroundColor Red; exit 1 }

