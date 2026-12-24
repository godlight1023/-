# Current-user supervisor for local paper-only helpers.
[CmdletBinding()]
param([switch]$Once)
$ErrorActionPreference = 'Stop'
$projectDir = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$runtimeDir = Join-Path $projectDir '.paper-runtime'
New-Item -ItemType Directory -Path $runtimeDir -Force | Out-Null
$nodePath = (Get-Command node.exe -ErrorAction Stop).Source
$pythonPath = (Get-Command python.exe -ErrorAction Stop).Source
$servicePath = Join-Path $PSScriptRoot 'paper_service.mjs'
$adapterPath = Join-Path $PSScriptRoot 'quote_adapter.py'
$hasher = [Security.Cryptography.SHA256]::Create()
$pathDigest = [BitConverter]::ToString($hasher.ComputeHash([Text.Encoding]::UTF8.GetBytes($projectDir))).Replace('-','').Substring(0,20)
$guard = New-Object Threading.Mutex($false, ('Local\QinghePaperSupervisor_' + $pathDigest))
$ownsGuard = $false
try { $ownsGuard = $guard.WaitOne(0) } catch [Threading.AbandonedMutexException] { $ownsGuard = $true }
if (-not $ownsGuard) { $guard.Dispose(); exit 0 }
function Test-HelperHealth([string]$Uri, [string]$Expected) {
  try {
    $health = Invoke-RestMethod -Uri $Uri -TimeoutSec 2
    return ($health.ok -eq $true -and $health.service -eq $Expected)
  } catch { return $false }
}
function Start-ProjectHelper([string]$Executable, [string[]]$Arguments, [string]$LogPrefix) {
  foreach ($suffix in @('out','err')) {
    $logPath = Join-Path $runtimeDir ($LogPrefix + '.' + $suffix + '.log')
    if ((Test-Path -LiteralPath $logPath) -and (Get-Item -LiteralPath $logPath).Length -gt 5MB) {
      Move-Item -LiteralPath $logPath -Destination ($logPath + '.previous') -Force
    }
  }
  return Start-Process -FilePath $Executable -ArgumentList $Arguments -WorkingDirectory $projectDir -WindowStyle Hidden -RedirectStandardOutput (Join-Path $runtimeDir ($LogPrefix + '.out.log')) -RedirectStandardError (Join-Path $runtimeDir ($LogPrefix + '.err.log')) -PassThru
}
try {
  do {
    $issues = @()
    $quoteOk = Test-HelperHealth 'http://127.0.0.1:8765/health' 'local-read-only-quote-adapter'
    if (-not $quoteOk) {
      try { $quoteChild = Start-ProjectHelper $pythonPath @('-u', ('"' + $adapterPath + '"')) 'quotes' } catch { $issues += 'Quote helper launch failed' }
    }
    $paperOk = Test-HelperHealth 'http://127.0.0.1:8766/health' 'local-paper-runner'
    if (-not $paperOk) {
      try { $paperChild = Start-ProjectHelper $nodePath @(('"' + $servicePath + '"')) 'paper' } catch { $issues += 'Paper helper launch failed' }
    }
    @{
      supervisorPid = $PID
      updatedAt = [DateTimeOffset]::UtcNow.ToString('o')
      quoteHealthyAtLastCheck = $quoteOk
      paperHealthyAtLastCheck = $paperOk
      issues = $issues
      mode = 'local-paper-only'
      limitation = 'Computer must be on, awake, connected, and user logged in. No backfilled trades.'
    } | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $runtimeDir 'supervisor.json') -Encoding UTF8
    if (-not $Once) { Start-Sleep -Seconds 15 }
  } while (-not $Once)
} finally {
  if ($ownsGuard) { $guard.ReleaseMutex() }
  $guard.Dispose()
}
