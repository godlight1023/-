[CmdletBinding()]
param([switch]$Test)
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path -LiteralPath $compiler)) { $compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe' }
if (-not (Test-Path -LiteralPath $compiler)) { throw 'The Windows .NET Framework C# compiler was not found.' }
$out = Join-Path $root 'dist'
New-Item -ItemType Directory -Path $out -Force | Out-Null
$app = Join-Path $out 'QuickSnip.exe'
$common = @('/nologo', '/optimize+', '/codepage:65001', '/r:System.Drawing.dll', '/r:System.Windows.Forms.dll', '/r:Microsoft.VisualBasic.dll')
$source = Join-Path $root 'src\Program.cs'
& $compiler @common '/target:winexe' "/out:$app" "/win32manifest:$root\src\app.manifest" "/win32icon:$root\src\QuickSnip.ico" "/resource:$root\src\QuickSnip.ico,QuickSnip.ico" $source
if ($LASTEXITCODE) { throw 'QuickSnip build failed. If it is running, exit from the tray first.' }
Write-Host "Built: $app"
if ($Test) {
    $testExe = Join-Path $root 'tests\QuickSnip.Tests.exe'
    & $compiler @common '/target:exe' "/out:$testExe" "$root\tests\Tests.cs"
    if ($LASTEXITCODE) { throw 'Test build failed.' }
    try { & $testExe; if ($LASTEXITCODE) { throw 'Tests failed.' } }
    finally { Remove-Item -LiteralPath $testExe -ErrorAction SilentlyContinue }
}

