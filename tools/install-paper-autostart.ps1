# Current-user logon startup; no elevation, credentials, or power setting changes.
[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
$projectDir = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$runtimeDir = Join-Path $projectDir '.paper-runtime'
New-Item -ItemType Directory -Path $runtimeDir -Force | Out-Null
$scriptPath = Join-Path $PSScriptRoot 'start-paper-supervisor.ps1'
$shellPath = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$arguments = '-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $scriptPath + '"'
$userName = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$mechanism = $null
$detail = $null
try {
  $action = New-ScheduledTaskAction -Execute $shellPath -Argument $arguments -WorkingDirectory $projectDir
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $userName
  $principal = New-ScheduledTaskPrincipal -UserId $userName -LogonType Interactive -RunLevel Limited
  $settings = New-ScheduledTaskSettingsSet -Hidden -StartWhenAvailable -MultipleInstances IgnoreNew -RestartCount 10 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
  Register-ScheduledTask -TaskName 'QingheLocalPaperSimulator' -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Description 'Local paper simulation only. No broker connection or real orders.' -Force | Out-Null
  $mechanism = 'current-user-scheduled-task'
  $detail = 'QingheLocalPaperSimulator'
} catch {
  $startupDir = [Environment]::GetFolderPath('Startup')
  $shortcutPath = Join-Path $startupDir 'Qinghe Local Paper Simulator.lnk'
  $shellObject = New-Object -ComObject WScript.Shell
  $shortcut = $shellObject.CreateShortcut($shortcutPath)
  $shortcut.TargetPath = $shellPath
  $shortcut.Arguments = $arguments
  $shortcut.WorkingDirectory = $projectDir
  $shortcut.WindowStyle = 7
  $shortcut.Description = 'Local paper simulation only. No real trading.'
  $shortcut.Save()
  $mechanism = 'current-user-startup-shortcut'
  $detail = $shortcutPath
}
@{ mechanism = $mechanism; target = $detail; installedAt = [DateTimeOffset]::UtcNow.ToString('o'); requiresLogin = $true; requiresAwakeComputer = $true } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $runtimeDir 'autostart.json') -Encoding UTF8
Write-Output ('Autostart installed: ' + $mechanism)
