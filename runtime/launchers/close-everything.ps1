#Requires -Version 7.0
[CmdletBinding()]
param([switch]$DryRun)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\..\tavern-gemma4-rp\gpu-runtime.ps1"
$StateDir = Get-LocalSetting 'ST_RUNTIME_DIR'
$pwsh = (Get-Process -Id $PID).Path
$ports = @(Get-ListeningPorts)
$steps = [ordered]@{}
function Add-Step($File, $Arguments) {
    $steps[(Join-Path $PSScriptRoot $File)] = $Arguments
}
# Deliberately skip unrelated launchers, including independent Codex workers.
if (Test-Path -LiteralPath "$StateDir\local-service.json") {
    Add-Step 'local-service.ps1' @('-Mode','stop')
} elseif (8000 -in $ports) {
    Write-Host 'Preserving external Tavern and MVU.'
} elseif (18120 -in $ports -and $env:ST_ROOT) {
    Add-Step 'local-service.ps1' @('-Mode','stop')
}
if ((Test-Path -LiteralPath "$StateDir\strata\loading.json") -or (Test-Path -LiteralPath "$StateDir\strata\current.json")) {
    $managed = & "$PSScriptRoot\..\strata\manage.ps1" stop -DryRun
    if ($managed -isnot [string] -or $managed -cnotmatch '^[a-f0-9]{32}$') { throw 'Invalid Strata plan.' }
    Add-Step '..\strata\manage.ps1' @('-Action','stop','-ExpectedRun',$managed)
} elseif ($ports | Where-Object { $_ -in 8095,8098 }) {
    Write-Host 'Preserving external Strata or Codex worker.'
}
if (Test-Path -LiteralPath "$StateDir\active-state.json") {
    Add-Step '..\tavern-gemma4-rp\tavern-gemma4.ps1' @('-Action','stop')
} elseif (8097 -in $ports) { Write-Host 'Preserving external Gemma.' }
if (8189 -in $ports -and $MossPython -and $MossEntry) {
    Add-Step 'stop-comfyui.ps1' @()
} elseif (8189 -in $ports) { Write-Host 'Preserving unconfigured ComfyUI.' }

# All checks precede the first stop. Each existing controller verifies ownership again.
foreach ($preview in @($true, $false)) {
    foreach ($file in $steps.Keys) {
        $params = @($steps[$file])
        if ($preview) { $params += '-DryRun' }
        & $pwsh -NoProfile -NonInteractive -File $file @params
        if ($LASTEXITCODE) { throw "Could not safely complete $(Split-Path $file -Leaf). Remaining services preserved." }
    }
    if ($DryRun) { break }
}
if (!$steps.Count) { Write-Host 'No managed services selected.' }
