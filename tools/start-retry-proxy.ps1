# 幂等启动「拒绝重试代理」（可被计划任务反复调用）
#
# 为什么需要它：提示词能压话术，压不住模型临场判断（v1.0.7 实测：同一条请求
# glm / kimi / gemini 全线拒答）。代理夹在 DSH 与中继之间，判定为拒答就换采样重发，
# 单次通过率 p 重试 k 次后 = 1-(1-p)^k；最后一次还能换路线（--fallback-model）。
#
# 用法：
#   powershell -NoProfile -ExecutionPolicy Bypass -File D:\workspaces\DSH-PoJia\tools\start-retry-proxy.ps1
#   参数：-Port 7864 -Attempts 4 -BudgetMs 60000 -FallbackModel cn:deepseek-v4-pro -Upstream http://127.0.0.1:7863/v1
#   -BudgetMs：单个请求的重试总时间上限，超了就用已有回答交差，绝不把 DSH 会话拖死。
#   -FallbackModel：前几次都被判定拒答时，最后一次换这条路线再试（空串 = 不换）。
#
# 已在监听就直接退出（exit 0），所以计划任务每分钟跑一次也不会起出第二个进程。
# 注意：本文件必须存成 UTF-8 with BOM，否则 Windows PowerShell 5.1 会按 ANSI 读中文注释而解析失败。
param(
  [int]$Port = 7864,
  [int]$Attempts = 4,
  [int]$BudgetMs = 60000,
  [string]$FallbackModel = 'cn:deepseek-v4-pro',
  [string]$Upstream = 'http://127.0.0.1:7863/v1',
  [int]$UpstreamPort = 7863,
  [string]$Root = 'D:\workspaces\DSH-PoJia'
)

$ErrorActionPreference = 'Stop'

# 纯 TCP 探测：不依赖 HTTP 状态码（中继没带 key 时回 401，也算活着）
function Test-Port {
  param([int]$P)
  try {
    $client = New-Object System.Net.Sockets.TcpClient
    $client.Connect('127.0.0.1', $P)
    $ok = $client.Connected
    $client.Close()
    return $ok
  } catch { return $false }
}

# 1) 端口已在监听 -> 什么都不做
if (Test-Port -P $Port) {
  Write-Output "拒绝重试代理已在 127.0.0.1:$Port 监听，跳过启动。统计：http://127.0.0.1:$Port/__stats"
  exit 0
}

# 2) 上游（中继）必须活着，否则起了代理也是全挂
#    失败分支一律 Write-Output + exit N：$ErrorActionPreference='Stop' 下 Write-Error 是终止错误，
#    紧随的 exit N 不可达，脚本会以「退出码 1 + 堆栈」结束。
if (-not (Test-Port -P $UpstreamPort)) {
  Write-Output "上游 127.0.0.1:$UpstreamPort 不可用：拒绝重试代理没起来。若 DSH 的 baseURL 已指向 $Port，先把它改回 http://127.0.0.1:$UpstreamPort/v1。"
  exit 2
}

# 3) 起一个「脱离父进程」的 node：用 WMI Win32_Process::Create。
#    坑：Start-Process 起的子进程会随父 shell / job 一起被杀（实测：脚本一退出 7864 就拒绝连接），
#    计划任务每分钟拉起一次就会每分钟被回收一次。
$logDir = Join-Path $Root 'scratch'
if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
$outLog = Join-Path $logDir "retry-proxy-$Port.out.log"
$errLog = Join-Path $logDir "retry-proxy-$Port.err.log"
$script = Join-Path $Root 'tools\refusal-retry-proxy.mjs'
$node = (Get-Command node).Source

$argLine = '--port {0} --attempts {1} --budget-ms {2} --fallback-model "{3}" --upstream "{4}" --root "{5}"' -f $Port, $Attempts, $BudgetMs, $FallbackModel, $Upstream, $Root
$cmdLine = 'cmd.exe /c """{0}"" ""{1}"" {2} > ""{3}"" 2> ""{4}"""' -f $node, $script, $argLine, $outLog, $errLog
$created = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmdLine }
if ($created.ReturnValue -ne 0) {
  Write-Output "WMI 创建进程失败 ReturnValue=$($created.ReturnValue)：$cmdLine"
  exit 4
}

Start-Sleep -Seconds 3
if (-not (Test-Port -P $Port)) {
  Write-Output "启动后探测失败，看日志：$errLog"
  exit 3
}
$stats = (Invoke-WebRequest -Uri "http://127.0.0.1:$Port/__stats" -TimeoutSec 5 -UseBasicParsing).Content
Write-Output "拒绝重试代理已启动：http://127.0.0.1:$Port/v1 -> $Upstream（最多 $Attempts 次，预算 ${BudgetMs}ms，末次换 $FallbackModel）"
Write-Output $stats
