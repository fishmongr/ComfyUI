[CmdletBinding()]
param(
    [ValidateSet('Run', 'Register', 'Unregister', 'Status', 'StartUpdater', 'StopUpdater')]
    [string]$Action = 'Run',

    [ValidateNotNullOrEmpty()]
    [string]$TaskName = 'Sogni Fast Worker Startup',

    [string]$TaskUser = '',

    [ValidateRange(1, 3600)]
    [int]$DockerReadyTimeoutSeconds = 600,

    [ValidateRange(1, 60)]
    [int]$PollIntervalSeconds = 5,

    [switch]$DoNotLaunchDockerDesktop,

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

function Write-StartupLog {
    param([string]$Message)

    $line = '[{0}] {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message
    Write-Output $line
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

function Stop-UpdateChecker {
    $checkerProcesses = @(Get-UpdateCheckerProcesses)
    foreach ($checkerProcess in $checkerProcesses) {
        Write-StartupLog "Stopping verified background updater pid $($checkerProcess.ProcessId)"
        & taskkill.exe /PID $checkerProcess.ProcessId /T /F *> $null
    }

    $deadline = [DateTime]::UtcNow.AddSeconds(10)
    do {
        $remaining = @(Get-UpdateCheckerProcesses)
        if ($remaining.Count -eq 0) {
            Remove-Item -LiteralPath $CheckerPidFile, $CheckerLockFile -Force -ErrorAction SilentlyContinue
            Write-StartupLog 'Background updater is quiesced'
            return
        }
        Start-Sleep -Milliseconds 250
    } while ([DateTime]::UtcNow -lt $deadline)

    throw "Could not stop verified background updater process(es): $($remaining.ProcessId -join ', ')"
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
        & taskkill.exe /PID $spawned.Id /T /F *> $null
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
        Write-StartupLog 'Running pull-aware worker startup'
        $startExitCode = 1
        $previousErrorActionPreference = $ErrorActionPreference
        try {
            # Docker Compose emits ordinary pull progress on stderr. Windows
            # PowerShell wraps native stderr as ErrorRecord objects; strict
            # error mode must not convert those progress records into a failed
            # scheduled task. The native process exit code remains authoritative.
            $ErrorActionPreference = 'Continue'
            & $env:ComSpec /d /c "`"$StartScript`" --startup --skip-update-check" 2>&1 |
                ForEach-Object { Write-StartupLog ([string]$_) }
            $startExitCode = $LASTEXITCODE
        } finally {
            $ErrorActionPreference = $previousErrorActionPreference
        }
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
        'Run' { Invoke-Startup }
    }
} catch {
    Write-StartupLog "ERROR: $($_.Exception.Message)"
    exit 1
}

exit 0
