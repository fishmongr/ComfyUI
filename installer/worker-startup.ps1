[CmdletBinding()]
param(
    [ValidateSet('Run', 'Register', 'Unregister', 'Status', 'StartUpdater', 'StopUpdater', 'RunLocked')]
    [string]$Action = 'Run',

    [ValidateSet('Start', 'Stop', 'Uninstall')]
    [string]$LifecycleOperation = 'Start',

    [ValidateNotNullOrEmpty()]
    [string]$TaskName = 'Sogni Fast Worker Startup',

    [string]$TaskUser = '',

    [ValidateRange(1, 3600)]
    [int]$DockerReadyTimeoutSeconds = 600,

    [ValidateRange(1, 60)]
    [int]$PollIntervalSeconds = 5,

    [switch]$DoNotLaunchDockerDesktop,

    [switch]$NoUpdate,

    [switch]$StartupMode,

    [ValidateRange(1, 3600)]
    [int]$UpdaterStopTimeoutSeconds = 300,

    [ValidateRange(1, 3600)]
    [int]$LifecycleLockTimeoutSeconds = 300,

    [switch]$ConsoleOnly
)

$ErrorActionPreference = 'Stop'
$InstallerDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$ScriptPath = $MyInvocation.MyCommand.Path
$LogPath = Join-Path $InstallerDir 'worker-startup.log'
$ManualStopMarker = Join-Path $InstallerDir '.worker-manually-stopped'
$GuardPath = Join-Path $InstallerDir '.worker-startup.guard'
$StartScript = Join-Path $InstallerDir 'worker-start.bat'
$CheckerPidFile = Join-Path $InstallerDir '.worker-update-checker.pid'
$CheckerLockFile = Join-Path $InstallerDir '.update-checker.lock'
$CheckerScript = Join-Path $InstallerDir 'worker-update-checker.bat'
$CheckerLogPath = Join-Path $InstallerDir 'update-checker.log'
$CheckerStopRequest = Join-Path $InstallerDir '.worker-update-checker.stop.json'
$script:StoppedUpdaterWasRunning = $false

function Write-StartupLog {
    param([string]$Message)

    $line = '[{0}] {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message
    Write-Host $line
    if ($ConsoleOnly) {
        return
    }
    try {
        Add-Content -LiteralPath $LogPath -Value $line -Encoding UTF8
    } catch {
        Write-Warning "Could not append to $LogPath`: $($_.Exception.Message)"
    }
}

function Resolve-TaskUser {
    if (-not [string]::IsNullOrWhiteSpace($TaskUser)) {
        return $TaskUser
    }

    return [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
}

function New-SecureHex([int]$ByteCount = 32) {
    $bytes = New-Object byte[] $ByteCount
    $generator = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try { $generator.GetBytes($bytes) } finally { $generator.Dispose() }
    return -join ($bytes | ForEach-Object { $_.ToString('x2') })
}

function Get-MutexName([string]$Purpose, [string]$Path) {
    $normalized = [System.IO.Path]::GetFullPath($Path).TrimEnd('\').ToLowerInvariant()
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try { $hash = $sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($normalized)) }
    finally { $sha.Dispose() }
    $hex = -join ($hash | ForEach-Object { $_.ToString('x2') })
    return "Global\SogniFastWorker-$Purpose-$hex"
}

function New-InstallerMutex([string]$Purpose, [string]$Path) {
    $name = Get-MutexName $Purpose $Path
    $security = [System.Security.AccessControl.MutexSecurity]::new()
    $security.SetAccessRuleProtection($true, $false)
    $fullControl = [System.Security.AccessControl.MutexRights]::FullControl
    $coordinate = [System.Security.AccessControl.MutexRights]::Synchronize -bor [System.Security.AccessControl.MutexRights]::Modify
    $allow = [System.Security.AccessControl.AccessControlType]::Allow
    $currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
    $localSystem = [System.Security.Principal.SecurityIdentifier]::new('S-1-5-18')
    $authenticatedUsers = [System.Security.Principal.SecurityIdentifier]::new('S-1-5-11')
    $security.AddAccessRule([System.Security.AccessControl.MutexAccessRule]::new($currentUser, $fullControl, $allow))
    $security.AddAccessRule([System.Security.AccessControl.MutexAccessRule]::new($localSystem, $fullControl, $allow))
    $security.AddAccessRule([System.Security.AccessControl.MutexAccessRule]::new($authenticatedUsers, $coordinate, $allow))

    $createdNew = $false
    try {
        return [System.Threading.Mutex]::new($false, $name, [ref]$createdNew, $security)
    } catch [System.UnauthorizedAccessException] {
        return [System.Threading.Mutex]::OpenExisting($name, $coordinate)
    }
}

function Wait-Mutex([System.Threading.Mutex]$Mutex, [int]$Milliseconds) {
    try { return $Mutex.WaitOne($Milliseconds) }
    catch [System.Threading.AbandonedMutexException] { return $true }
}

function Remove-OwnedFile([string]$Path, [string]$Expected) {
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return }
    try {
        $actual = (Get-Content -LiteralPath $Path -Raw).Trim()
        if ($actual -ceq $Expected) { Remove-Item -LiteralPath $Path -Force }
    } catch {}
}

function Write-StopRequest([int]$ProcessId) {
    $requestId = New-SecureHex
    $value = @{
        protocol = 1
        checkerPid = $ProcessId
        requestId = $requestId
        requestedAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    } | ConvertTo-Json -Compress
    $temporary = "$CheckerStopRequest.tmp.$PID.$requestId"
    [System.IO.File]::WriteAllText($temporary, $value, (New-Object System.Text.UTF8Encoding($false)))
    try {
        if (Test-Path -LiteralPath $CheckerStopRequest) {
            $item = Get-Item -LiteralPath $CheckerStopRequest -Force
            if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
                throw 'Updater stop-request path is a reparse point'
            }
            [System.IO.File]::Replace($temporary, $CheckerStopRequest, $null)
        } else {
            [System.IO.File]::Move($temporary, $CheckerStopRequest)
        }
    } finally {
        Remove-Item -LiteralPath $temporary -Force -ErrorAction SilentlyContinue
    }
    return $requestId
}

function Remove-StopRequestIfOwned([int]$ProcessId, [string]$RequestId) {
    if (-not (Test-Path -LiteralPath $CheckerStopRequest -PathType Leaf)) { return }
    try {
        $value = Get-Content -LiteralPath $CheckerStopRequest -Raw | ConvertFrom-Json
        if ([int64]$value.checkerPid -eq $ProcessId -and [string]$value.requestId -ceq $RequestId) {
            Remove-Item -LiteralPath $CheckerStopRequest -Force
        }
    } catch {}
}

function Register-StartupTask {
    $resolvedUser = Resolve-TaskUser
    $powerShellPath = Join-Path $PSHOME 'powershell.exe'
    $arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "{0}" -Action Run' -f $ScriptPath
    $taskAction = New-ScheduledTaskAction -Execute $powerShellPath -Argument $arguments -WorkingDirectory $InstallerDir
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $resolvedUser
    $principal = New-ScheduledTaskPrincipal -UserId $resolvedUser -LogonType Interactive -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet `
        -StartWhenAvailable `
        -AllowStartIfOnBatteries `
        -DontStopIfGoingOnBatteries `
        -MultipleInstances IgnoreNew `
        -RestartCount 12 `
        -RestartInterval (New-TimeSpan -Minutes 5) `
        -ExecutionTimeLimit (New-TimeSpan -Minutes 30)

    Register-ScheduledTask `
        -TaskName $TaskName `
        -Action $taskAction `
        -Trigger $trigger `
        -Principal $principal `
        -Settings $settings `
        -Description 'Pull and start the Sogni Fast Worker after Docker Desktop becomes ready.' `
        -Force | Out-Null

    $registered = Get-ScheduledTask -TaskName $TaskName -ErrorAction Stop
    $registeredAction = @($registered.Actions)[0]
    if ($registeredAction.Execute -ne $powerShellPath -or $registeredAction.Arguments -ne $arguments) {
        throw "Scheduled task $TaskName was registered with an unexpected action"
    }
    if ($registeredAction.WorkingDirectory -ne $InstallerDir) {
        throw "Scheduled task $TaskName was registered with an unexpected working directory"
    }

    Write-StartupLog "Registered scheduled task '$TaskName' for $resolvedUser"
}

function Unregister-StartupTask {
    $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($null -ne $existing) {
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
        Write-StartupLog "Removed scheduled task '$TaskName'"
    } else {
        Write-StartupLog "Scheduled task '$TaskName' is not registered"
    }
}

function Show-StartupTaskStatus {
    $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($null -eq $existing) {
        Write-StartupLog "Scheduled task '$TaskName' is not registered"
        exit 1
    }

    $info = Get-ScheduledTaskInfo -TaskName $TaskName
    Write-StartupLog "Scheduled task '$TaskName' state=$($existing.State) lastResult=$($info.LastTaskResult) lastRun=$($info.LastRunTime)"
}

function Test-DockerReady {
    try {
        & docker info *> $null
        return $LASTEXITCODE -eq 0
    } catch {
        return $false
    }
}

function Start-DockerDesktopIfNeeded {
    if ($DoNotLaunchDockerDesktop -or (Get-Process -Name 'Docker Desktop' -ErrorAction SilentlyContinue)) {
        return
    }

    $candidatePaths = @(
        (Join-Path $env:ProgramFiles 'Docker\Docker\Docker Desktop.exe'),
        (Join-Path $env:LOCALAPPDATA 'Docker\Docker Desktop.exe')
    )
    foreach ($candidate in $candidatePaths) {
        if (Test-Path -LiteralPath $candidate -PathType Leaf) {
            Write-StartupLog "Starting Docker Desktop: $candidate"
            Start-Process -FilePath $candidate | Out-Null
            return
        }
    }

    Write-StartupLog 'Docker Desktop was not running and its executable could not be located; waiting for Docker anyway'
}

function Wait-ForDocker {
    if (Test-DockerReady) {
        Write-StartupLog 'Docker is ready'
        return
    }

    Start-DockerDesktopIfNeeded
    $deadline = [DateTime]::UtcNow.AddSeconds($DockerReadyTimeoutSeconds)
    while ([DateTime]::UtcNow -lt $deadline) {
        Start-Sleep -Seconds $PollIntervalSeconds
        if (Test-DockerReady) {
            Write-StartupLog 'Docker is ready'
            return
        }
    }

    throw "Docker did not become ready within $DockerReadyTimeoutSeconds seconds"
}

function Test-UpdateCheckerRunning {
    if (-not (Test-Path -LiteralPath $CheckerPidFile -PathType Leaf)) {
        return $false
    }

    $checkerPidText = (Get-Content -LiteralPath $CheckerPidFile -Raw).Trim()
    $checkerPid = 0
    if (-not [int]::TryParse($checkerPidText, [ref]$checkerPid)) {
        return $false
    }
    if (-not (Test-Path -LiteralPath $CheckerLockFile -PathType Leaf)) {
        return $false
    }
    $checkerLockText = (Get-Content -LiteralPath $CheckerLockFile -Raw).Trim()
    if ($checkerLockText -ne $checkerPidText) {
        return $false
    }

    $process = Get-CimInstance Win32_Process -Filter "ProcessId = $checkerPid" -ErrorAction SilentlyContinue
    return Test-UpdateCheckerProcess -Process $process
}

function Test-UpdateCheckerProcess {
    param($Process)

    if ($null -eq $Process -or $Process.Name -ine 'cmd.exe' -or [string]::IsNullOrWhiteSpace($Process.CommandLine)) {
        return $false
    }

    $expectedPath = [Regex]::Escape([System.IO.Path]::GetFullPath($CheckerScript))
    $cmdExecutable = '(?:"[^"]*\\cmd\.exe"|[^\s"]*\\cmd\.exe)'
    $pattern = '^\s*' + $cmdExecutable + '\s+/d\s+/c\s+""' + $expectedPath + '"\s+--skip-update-check(?:\s|$)'
    return [Regex]::IsMatch($Process.CommandLine, $pattern, [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)
}

function Get-UpdateCheckerProcesses {
    return @(Get-CimInstance Win32_Process -Filter "Name = 'cmd.exe'" -ErrorAction SilentlyContinue |
        Where-Object { Test-UpdateCheckerProcess -Process $_ })
}

function Stop-UpdateChecker([int]$TimeoutSeconds = $UpdaterStopTimeoutSeconds) {
    $checkerProcesses = @(Get-UpdateCheckerProcesses)
    if ($checkerProcesses.Count -gt 1) {
        throw "Multiple verified background updaters exist; refusing lifecycle mutation: $($checkerProcesses.ProcessId -join ', ')"
    }
    if ($checkerProcesses.Count -eq 0) {
        Remove-Item -LiteralPath $CheckerPidFile, $CheckerLockFile -Force -ErrorAction SilentlyContinue
        Write-StartupLog 'Background updater is quiesced'
        return
    }

    $script:StoppedUpdaterWasRunning = $true
    $checkerProcess = $checkerProcesses[0]
    $checkerPid = [int]$checkerProcess.ProcessId
    $requestId = Write-StopRequest $checkerPid
    Write-StartupLog "Requesting cooperative stop from verified background updater pid $checkerPid"
    $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
    do {
        $remaining = @(Get-UpdateCheckerProcesses)
        if ($remaining.Count -eq 0) {
            Remove-OwnedFile $CheckerPidFile ([string]$checkerPid)
            Remove-OwnedFile $CheckerLockFile ([string]$checkerPid)
            Remove-StopRequestIfOwned $checkerPid $requestId
            Write-StartupLog 'Background updater is quiesced'
            return
        }
        Start-Sleep -Milliseconds 250
    } while ([DateTime]::UtcNow -lt $deadline)

    Remove-StopRequestIfOwned $checkerPid $requestId
    throw "Background updater did not cooperatively stop within $TimeoutSeconds seconds; worker containers were left unchanged"
}

function Invoke-LockedLifecycle {
    param(
        [ValidateSet('Start', 'Stop', 'Uninstall')][string]$Operation,
        [switch]$RequestedNoUpdate,
        [switch]$RequestedStartupMode
    )

    $deadline = [DateTime]::UtcNow.AddSeconds($LifecycleLockTimeoutSeconds)
    $mutex = New-InstallerMutex 'Lifecycle' $InstallerDir
    $mutexHeld = $false
    $exitCode = 1
    try {
        while (-not $mutexHeld) {
            $remainingSeconds = [Math]::Max(1, [int][Math]::Ceiling(($deadline - [DateTime]::UtcNow).TotalSeconds))
            Stop-UpdateChecker ([Math]::Min($UpdaterStopTimeoutSeconds, $remainingSeconds))
            if (Wait-Mutex $mutex 250) {
                $mutexHeld = $true
                if (@(Get-UpdateCheckerProcesses).Count -gt 0) {
                    $mutex.ReleaseMutex()
                    $mutexHeld = $false
                    continue
                }
                break
            }
            if ([DateTime]::UtcNow -ge $deadline) {
                throw "Could not acquire exclusive worker lifecycle ownership within $LifecycleLockTimeoutSeconds seconds; worker containers were left unchanged"
            }
        }

        # A scheduled startup can pass its first marker check and then wait
        # behind a manual Stop or Uninstall. Recheck only after acquiring the
        # machine-wide lifecycle lock so that queued startup cannot undo the
        # completed operator action.
        if ($Operation -eq 'Start' -and $RequestedStartupMode -and
            (Test-Path -LiteralPath $ManualStopMarker -PathType Leaf)) {
            Write-StartupLog 'Worker was explicitly stopped while automatic startup waited; startup remains suppressed'
            return 0
        }

        $scriptName = switch ($Operation) {
            'Start' { 'worker-start.bat' }
            'Stop' { 'worker-stop.bat' }
            'Uninstall' { 'worker-uninstall.bat' }
        }
        $scriptFile = Join-Path $InstallerDir $scriptName
        if (-not (Test-Path -LiteralPath $scriptFile -PathType Leaf)) { throw "Missing lifecycle script: $scriptFile" }
        $arguments = @('--lifecycle-owned', '--skip-update-check')
        if ($Operation -eq 'Start' -and $RequestedNoUpdate) { $arguments += '--no-update' }
        if ($Operation -eq 'Start' -and $RequestedStartupMode) { $arguments += '--startup' }
        if ($Operation -ne 'Start') { $arguments += '--no-pause' }
        if ($Operation -eq 'Uninstall') { $arguments += '--confirmed' }

        $previousToken = $env:SOGNI_LIFECYCLE_LOCK_TOKEN
        $env:SOGNI_LIFECYCLE_LOCK_TOKEN = New-SecureHex
        $previousErrorActionPreference = $ErrorActionPreference
        try {
            $ErrorActionPreference = 'Continue'
            $command = '"{0}" {1}' -f $scriptFile, ($arguments -join ' ')
            & $env:ComSpec /d /c $command 2>&1 | ForEach-Object { Write-Host ([string]$_) }
            $exitCode = $LASTEXITCODE
        } finally {
            $ErrorActionPreference = $previousErrorActionPreference
            $env:SOGNI_LIFECYCLE_LOCK_TOKEN = $previousToken
        }
    } finally {
        if ($mutexHeld) { try { $mutex.ReleaseMutex() } catch {} }
        $mutex.Dispose()
    }

    $restoreUpdater = $exitCode -ne 0 -and $script:StoppedUpdaterWasRunning -and
        -not (Test-UpdateCheckerRunning) -and
        ($Operation -in @('Start', 'Stop') -or ($Operation -eq 'Uninstall' -and $exitCode -eq 2))
    if ($restoreUpdater) {
        Write-StartupLog "Worker $($Operation.ToLowerInvariant()) failed before completing lifecycle state; restoring background updates"
        Start-UpdateChecker
    }
    return $exitCode
}

function Start-UpdateChecker {
    if (-not (Test-Path -LiteralPath $CheckerScript -PathType Leaf)) {
        throw "Missing update checker: $CheckerScript"
    }
    if (Test-UpdateCheckerRunning) {
        Write-StartupLog 'Background updater is already running and verified'
        return
    }

    Write-StartupLog 'Starting background updater'
    $processInfo = New-Object System.Diagnostics.ProcessStartInfo
    $processInfo.FileName = $env:ComSpec
    # cmd.exe requires an outer quoted /c command when the batch path itself
    # is quoted. Assign the exact argument string instead of relying on
    # Start-Process to reserialize an argument array containing redirection.
    $processInfo.Arguments = '/d /c ""{0}" --skip-update-check >> "{1}" 2>&1"' -f $CheckerScript, $CheckerLogPath
    $processInfo.WorkingDirectory = $InstallerDir
    # ShellExecute keeps the long-lived updater from inheriting the scheduled
    # task's captured stdout/stderr handles. Without this separation, the
    # worker-start pipeline never observes EOF even after worker-start exits.
    $processInfo.UseShellExecute = $true
    $processInfo.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Hidden
    $spawned = [System.Diagnostics.Process]::Start($processInfo)
    if ($null -eq $spawned) {
        throw 'Could not create the background updater process'
    }
    [System.IO.File]::WriteAllText($CheckerPidFile, [string]$spawned.Id, (New-Object System.Text.UTF8Encoding($false)))

    $checkerDeadline = [DateTime]::UtcNow.AddSeconds(15)
    while ([DateTime]::UtcNow -lt $checkerDeadline) {
        if (Test-UpdateCheckerRunning) {
            Write-StartupLog 'Background updater started and verified'
            return
        }
        Start-Sleep -Milliseconds 500
    }

    if (-not $spawned.HasExited) {
        $spawnedProcess = Get-CimInstance Win32_Process -Filter "ProcessId = $($spawned.Id)" -ErrorAction SilentlyContinue
        if (Test-UpdateCheckerProcess -Process $spawnedProcess) {
            Stop-UpdateChecker
        } else {
            throw 'Background updater launch could not be verified; refusing to force-terminate an unowned process'
        }
    }
    if (Test-Path -LiteralPath $CheckerPidFile -PathType Leaf) {
        $recordedPid = (Get-Content -LiteralPath $CheckerPidFile -Raw).Trim()
        if ($recordedPid -eq [string]$spawned.Id) {
            Remove-Item -LiteralPath $CheckerPidFile -Force -ErrorAction SilentlyContinue
        }
    }
    throw 'Background updater did not establish verified ownership'
}

function Invoke-Startup {
    if (Test-Path -LiteralPath $ManualStopMarker -PathType Leaf) {
        Write-StartupLog 'Worker was explicitly stopped; automatic startup is suppressed'
        return
    }
    if (-not (Test-Path -LiteralPath $StartScript -PathType Leaf)) {
        throw "Missing startup script: $StartScript"
    }

    $guard = $null
    try {
        try {
            $guard = [System.IO.File]::Open($GuardPath, 'OpenOrCreate', 'ReadWrite', 'None')
        } catch [System.IO.IOException] {
            Write-StartupLog 'Another automatic startup operation already owns this installer; exiting'
            return
        }

        Wait-ForDocker
        Write-StartupLog 'Running pull-aware worker startup with exclusive lifecycle ownership'
        $startExitCode = Invoke-LockedLifecycle -Operation Start -RequestedStartupMode
        if ($startExitCode -ne 0) {
            throw "worker-start.bat failed with exit code $startExitCode"
        }

        if (-not (Test-UpdateCheckerRunning)) {
            throw 'Worker started, but its background update checker could not be verified'
        }
        Write-StartupLog 'Worker startup completed and the background updater is verified'
    } finally {
        if ($null -ne $guard) {
            $guard.Dispose()
        }
    }
}

try {
    switch ($Action) {
        'Register' { Register-StartupTask }
        'Unregister' { Unregister-StartupTask }
        'Status' { Show-StartupTaskStatus }
        'StartUpdater' { Start-UpdateChecker }
        'StopUpdater' { Stop-UpdateChecker }
        'RunLocked' {
            $lifecycleExitCode = Invoke-LockedLifecycle -Operation $LifecycleOperation -RequestedNoUpdate:$NoUpdate -RequestedStartupMode:$StartupMode
            if ($lifecycleExitCode -ne 0) { exit $lifecycleExitCode }
        }
        'Run' { Invoke-Startup }
    }
} catch {
    Write-StartupLog "ERROR: $($_.Exception.Message)"
    exit 1
}

exit 0
