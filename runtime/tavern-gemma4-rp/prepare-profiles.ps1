#Requires -Version 7.0
[CmdletBinding()]
param([switch]$Preview)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\gpu-runtime.ps1"

function Resolve-ProfilePath([string]$Value) {
    if ($Value -cnotmatch '^<([A-Z][A-Z0-9_]*)>(?:\\(.*))?$') { return $Value }
    $name = $Matches[1]
    $tail = $Matches[2]
    $base = if ($name -eq 'ST_RUNTIME_DIR') { $StateDir } else { Get-LocalSetting $name }
    if ($tail) { return Join-Path $base $tail }
    return $base
}

function New-ProfilePlan([string]$Mode) {
    $src = Join-Path $PSScriptRoot "gemma4-rp-$Mode.example.json"
    $config = Get-Content -LiteralPath $src -Raw -Encoding UTF8 | ConvertFrom-Json
    foreach ($field in 'exe','cwd','log','tokenizer') { $config.$field = Resolve-ProfilePath $config.$field }
    $config.args = @($config.args | ForEach-Object { Resolve-ProfilePath $_ })
    $config.lib_dirs = @($config.lib_dirs | ForEach-Object { Resolve-ProfilePath $_ })
    return [pscustomobject]@{
        Mode = $Mode
        Config = $config
        Target = Join-Path $StateDir "gemma4-rp-$Mode.json"
    }
}

$plans = @('fast','long' | ForEach-Object { New-ProfilePlan $_ })
if ($Preview) { return $plans }
$lock = Enter-GpuLauncher
try {
    if (8097 -in (Get-ListeningPorts)) { throw 'Stop the managed model before preparing its profiles.' }
    foreach ($plan in $plans) {
        if (Test-Path -LiteralPath $plan.Target) { throw "Move the existing profile aside first. $($plan.Target)" }
    }
    foreach ($plan in $plans) {
        Write-TaskText $plan.Target ($plan.Config | ConvertTo-Json -Depth 6)
        Write-Host "Prepared rp-$($plan.Mode)"
    }
} finally { Exit-GpuLauncher $lock }
