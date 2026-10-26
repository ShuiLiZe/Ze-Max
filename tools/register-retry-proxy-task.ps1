# 把「拒绝重试代理」注册成开机/登录常驻：登录时拉起 + 每 5 分钟自愈一次（幂等，已在监听就退出）
#
# 用法：
#   powershell -NoProfile -ExecutionPolicy Bypass -File D:\workspaces\DSH-PoJia\tools\register-retry-proxy-task.ps1
# 卸载：
#   Unregister-ScheduledTask -TaskName 'pojia-retry-proxy' -Confirm:$false
#
# 注册不了计划任务（权限/策略）时自动退回「启动文件夹放快捷方式」。
# 注意：本文件必须存成 UTF-8 with BOM + CRLF。少了 BOM，Windows PowerShell 5.1 会按 ANSI(936)
# 读这些中文注释，解析出「意外的标记 )」「字符串缺少终止符」之类，整脚本一行都执行不了。
param(
  [string]$TaskName = 'pojia-retry-proxy',
  [string]$Root = 'D:\workspaces\DSH-PoJia'
)

$ErrorActionPreference = 'Continue'
$script = Join-Path $Root 'tools\start-retry-proxy.ps1'
# 失败分支一律 Write-Output + exit N：$ErrorActionPreference='Stop' 时 Write-Error 是终止错误，
# 紧随其后的 exit N 永远执行不到，调用方只会看到「退出码 1 + 堆栈」。
if (-not (Test-Path $script)) { Write-Output "找不到 $script"; exit 1 }

$done = $false
try {
  $action = New-ScheduledTaskAction -Execute 'powershell.exe' `
    -Argument ('-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}"' -f $script)
  $trigger = New-ScheduledTaskTrigger -AtLogOn
  # 每 5 分钟重复一次：进程被杀了也能在下个周期自动回来（脚本幂等，不会起第二个实例）
  try {
    $rep = (New-ScheduledTaskTrigger -Once -At (Get-Date) `
      -RepetitionInterval (New-TimeSpan -Minutes 5) `
      -RepetitionDuration (New-TimeSpan -Days 3650)).Repetition
    $trigger.Repetition = $rep
  } catch { Write-Output "（重复触发器设置失败，退回仅登录启动：$($_.Exception.Message)）" }

  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -StartWhenAvailable -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew

  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings `
    -Description '破甲 DSH：拒绝重试代理常驻（127.0.0.1:7864 -> 7863），拒答自动换采样重发' -Force | Out-Null
  Write-Output "已注册计划任务：$TaskName"
  $done = $true
} catch {
  Write-Output "计划任务注册失败（$($_.Exception.Message)），改用启动文件夹快捷方式。"
}

if (-not $done) {
  try {
    $startup = [Environment]::GetFolderPath('Startup')
    $lnkPath = Join-Path $startup "$TaskName.lnk"
    $ws = New-Object -ComObject WScript.Shell
    $lnk = $ws.CreateShortcut($lnkPath)
    $lnk.TargetPath = 'powershell.exe'
    $lnk.Arguments = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}"' -f $script
    $lnk.WorkingDirectory = $Root
    $lnk.Save()
    Write-Output "已放入启动文件夹：$lnkPath"
  } catch {
    Write-Output "启动文件夹也失败：$($_.Exception.Message)"
    exit 2
  }
}

# 不管走哪条路，先当场拉起来一次
& powershell -NoProfile -ExecutionPolicy Bypass -File $script
Write-Output "当前状态："
try { (Invoke-WebRequest 'http://127.0.0.1:7864/__stats' -TimeoutSec 5 -UseBasicParsing).Content } catch { "（代理还没起来：$($_.Exception.Message)）" }
