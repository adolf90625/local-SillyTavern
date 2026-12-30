#Requires -Version 7.0
# A literal KEY=value file. Do not evaluate PowerShell, expand variables or override the shell.
$EnvFile = if ($env:LOCAL_ST_ENV) { $env:LOCAL_ST_ENV } else { Join-Path $PSScriptRoot 'config.local.env' }
if ($env:LOCAL_ST_ENV -or (Test-Path -LiteralPath $EnvFile -PathType Leaf)) {
    foreach ($line in [IO.File]::ReadAllLines($EnvFile)) {
        if ($line -match '^\s*(#|$)') { continue }
        if ($line -cnotmatch '^([A-Z][A-Z0-9_]*)=(.*)$') { throw 'Expected KEY=value in local configuration.' }
        $key = $Matches[1]
        $value = $Matches[2].Trim()
        if ($value -and $value -notmatch '[<>]' -and $null -eq [Environment]::GetEnvironmentVariable($key)) {
            [Environment]::SetEnvironmentVariable($key, $value, 'Process')
        }
    }
}
$StateDir = if ($env:ST_RUNTIME_DIR) { $env:ST_RUNTIME_DIR } else { Join-Path $PSScriptRoot '.state' }
if (![IO.Path]::IsPathFullyQualified($StateDir)) { throw 'ST_RUNTIME_DIR needs an absolute path.' }

function Get-LocalSetting([string]$Name) {
    $value = [Environment]::GetEnvironmentVariable($Name)
    if (!$value -or $value -match '[<>"\r\n]' -or ![IO.Path]::IsPathFullyQualified($value)) {
        throw "Set $Name to an absolute local path in the environment file."
    }
    return [IO.Path]::GetFullPath($value)
}
function Get-LocalNode {
    if ($env:NODE_BIN) { return Get-LocalSetting 'NODE_BIN' }
    return (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
}
function Write-TaskText([string]$Path,[string]$Text) {
  [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($Path))
  $tmp="$Path.$([guid]::NewGuid()).tmp"
  try {
    [IO.File]::WriteAllText($tmp,$Text)
    [IO.File]::Move($tmp,$Path,$true)
  } finally { [IO.File]::Delete($tmp) }
}
function Assert-TaskProcess($Observed,[string]$Executable,[string[]]$Required) {
  if (!$Observed.ProcessId -or !$Observed.CreationDate -or !$Observed.CommandLine -or
      !$Executable -or $Observed.ExecutablePath -ine $Executable){ throw 'Process identity mismatch' }
  foreach($pattern in $Required){
    if($Observed.CommandLine -notmatch $pattern){ throw 'Unexpected process arguments' }
  }
}
function Stop-VerifiedProcess($Observed,[string]$Executable,[string[]]$Required) {
  Assert-TaskProcess $Observed $Executable $Required
  $p=Get-Process -Id $Observed.ProcessId -ErrorAction Stop
  try {
    # 持有此进程句柄，防止 PID 被复用后误杀。
    [void]$p.Handle
    $current=Get-CimInstance Win32_Process -Filter "ProcessId=$($p.Id)" -ErrorAction Stop
    Assert-TaskProcess $current $Executable $Required
    if ($current.ProcessId -ne $Observed.ProcessId -or $current.CreationDate -ne $Observed.CreationDate -or
        $current.CommandLine -cne $Observed.CommandLine -or $p.Path -ine $Executable -or $p.WaitForExit(0) -or
        [Math]::Abs(($p.StartTime - [datetime]$current.CreationDate).TotalMilliseconds) -gt 1){
      throw 'Process changed during verification'
    }
    $p.Kill()
    if (!$p.WaitForExit(5000)){ throw 'Process did not stop' }
  } finally { $p.Dispose() }
}
