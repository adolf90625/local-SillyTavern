# Pure checks shared by start, stop and the release fixtures.
function Assert-StrataIdentity($Stamp, $Route, $Ready, $Config, $Listener, $Process, $Status, $Python, $Worker, $Run) {
    $address = 'http://127.0.0.1:' + $Route.port
    $contextFlag = if ($Route.port -eq 8095) { '--max-context' } else { '--ctx' }
    $pos = [array]::IndexOf($Config.args, $contextFlag)
    if ($Stamp.id -cnotmatch '^[a-f0-9]{32}$' -or $Stamp.engine -cnotmatch '^\d+\.\d+\.\d+$' -or
        $Stamp.route -cnotmatch '^[a-z]+$' -or !$Stamp.pid -or !$Stamp.ticks -or
        $Stamp.pid -ne $Process.ProcessId -or $Process.ExecutablePath -ine $Python -or
        $Stamp.ticks -cne $Process.CreationDate.ToUniversalTime().Ticks.ToString() -or
        $Listener.OwningProcess -ne $Stamp.pid -or $Listener.LocalAddress -cne '127.0.0.1' -or
        $Listener.LocalPort -ne $Route.port) { throw 'Unverified Strata process or listener.' }
    $tokens = @($Python,'-I','-B','-X','utf8','-u',$Worker,'serve',$Stamp.route,$Stamp.engine,$Run)
    $pattern = '^' + (($tokens | ForEach-Object { '"?' + [regex]::Escape($_) + '"?' }) -join '\s+') + '$'
    if (!$Process.CommandLine -or $Process.CommandLine -notmatch $pattern) { throw 'Foreign worker.' }
    $began = ([DateTimeOffset]$Process.CreationDate).ToUnixTimeSeconds()
    if ($Ready.pid -ne $Stamp.pid -or $Ready.bound_port -ne $Route.port -or $Ready.bound_host -cne '127.0.0.1' -or
        $Ready.api_url -cne $address -or $Ready.api_state -cne 'ready' -or $Ready.model_id -cne $Route.model -or
        $Ready.instance_id -cnotmatch '^[a-f0-9-]{32,36}$' -or $Ready.created_at -lt $began -or
        ($Stamp.instance -and $Stamp.instance -cne $Ready.instance_id) -or
        $pos -lt 0 -or [int]$Config.args[$pos + 1] -ne $Route.context -or $Config.port -ne $Route.port -or
        $Config.host -cne '127.0.0.1' -or $Config.model_name -cne $Route.model -or $Config.offline -isnot [bool] -or
        !$Config.offline) { throw 'Wrong ready file, configuration or instance.' }
    if ($Status.service -cne 'strata' -or $Status.model -cne $Route.model -or $Status.loaded -isnot [bool] -or
        !$Status.loaded -or $Status.started -lt ($began - 2) -or $Status.started -gt ($Ready.created_at + 2) -or
        $Status.context.max_positions -ne $Route.context -or ($Status.activity.in_flight -isnot [long] -and
        $Status.activity.in_flight -isnot [int]) -or $Status.activity.in_flight -ne 0) {
        throw 'Busy or inconsistent Strata service.'
    }
}

function Assert-FreeGpuSlots($Listeners) {
    $blocked = @($GpuModelPorts + @(8189,8080) | Where-Object { $_ -in $Listeners })
    if ($blocked.Count) { throw "Occupied GPU slots ($blocked). No takeover." }
}
