param(
    [string]$TaskUser = ''
)

$ErrorActionPreference = 'Stop'

$InstallerDir = Split-Path -Parent $PSScriptRoot
$StartupScript = Join-Path $InstallerDir 'worker-startup.ps1'
$TestRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("sogni-worker-startup-" + [guid]::NewGuid().ToString('N'))
$TestInstaller = Join-Path $TestRoot 'installer with spaces'
$BinDir = Join-Path $TestRoot 'bin'
$InvocationFile = Join-Path $TestRoot 'worker-start.invocation'
$DockerCallsFile = Join-Path $TestRoot 'docker.calls'
$DockerReadyFile = Join-Path $TestRoot 'docker.ready'
$TaskName = 'Sogni Fast Worker Startup Test ' + [guid]::NewGuid().ToString('N')

New-Item -ItemType Directory -Path $TestInstaller, $BinDir | Out-Null
try {
    if (-not [string]::IsNullOrWhiteSpace($TaskUser)) {
        & icacls.exe $TestRoot /grant "${TaskUser}:(OI)(CI)F" /T /C | Out-Null
        if ($LASTEXITCODE -ne 0) {
            throw "Could not grant the scheduled-task user access to $TestRoot"
        }
    }
    Copy-Item -LiteralPath $StartupScript -Destination $TestInstaller
    Set-Content -LiteralPath (Join-Path $TestInstaller 'worker-update-checker.bat') -Encoding ASCII -Value @"
@echo off
:WAIT_FOR_PID
if not exist "$TestInstaller\.worker-update-checker.pid" (
  timeout /t 1 /nobreak >nul
  goto :WAIT_FOR_PID
)
copy /y "$TestInstaller\.worker-update-checker.pid" "$TestInstaller\.update-checker.lock" >nul
timeout /t 120 /nobreak >nul
"@
    Set-Content -LiteralPath (Join-Path $TestInstaller 'worker-start.bat') -Encoding ASCII -Value @"
@echo off
echo simulated Docker pull progress 1>&2
echo %* > "$InvocationFile"
powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$TestInstaller\worker-startup.ps1" -Action StartUpdater -ConsoleOnly
exit /b %ERRORLEVEL%
"@
    Set-Content -LiteralPath (Join-Path $BinDir 'docker.cmd') -Encoding ASCII -Value @"
@echo off
echo %* >> "$DockerCallsFile"
if /i "%1"=="info" (
  if exist "$DockerReadyFile" exit /b 0
  exit /b 1
)
exit /b 0
"@

    $originalPath = $env:PATH
    $env:PATH = "$BinDir;$env:PATH"
    $stagedScript = Join-Path $TestInstaller 'worker-startup.ps1'

    Set-Content -LiteralPath (Join-Path $TestInstaller '.worker-manually-stopped') -Value 'manual' -NoNewline
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $stagedScript -Action Run -DoNotLaunchDockerDesktop
    if ($LASTEXITCODE -ne 0) {
        throw "Manual-stop startup test failed with exit code $LASTEXITCODE"
    }
    if (Test-Path -LiteralPath $InvocationFile) {
        throw 'Manual stop marker did not suppress automatic startup'
    }
    Write-Host 'PASS: Windows automatic startup respects explicit worker-stop intent'

    Remove-Item -LiteralPath (Join-Path $TestInstaller '.worker-manually-stopped') -Force
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $stagedScript -Action Run -DockerReadyTimeoutSeconds 1 -PollIntervalSeconds 1 -DoNotLaunchDockerDesktop
    if ($LASTEXITCODE -ne 1) {
        throw "Docker timeout returned unexpected exit code $LASTEXITCODE"
    }
    if (Test-Path -LiteralPath $InvocationFile) {
        throw 'Automatic startup invoked worker-start before Docker was ready'
    }
    Write-Host 'PASS: Windows automatic startup fails for Task Scheduler retry when Docker remains unavailable'

    Set-Content -LiteralPath $DockerReadyFile -Value 'ready' -NoNewline
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $stagedScript -Action Run -DoNotLaunchDockerDesktop
    if ($LASTEXITCODE -ne 0) {
        $checkerLog = if (Test-Path -LiteralPath (Join-Path $TestInstaller 'update-checker.log')) {
            Get-Content -LiteralPath (Join-Path $TestInstaller 'update-checker.log') -Raw
        } else {
            '(missing)'
        }
        throw "Pull-aware startup test failed with exit code $LASTEXITCODE. Checker log: $checkerLog"
    }
    $invocation = (Get-Content -LiteralPath $InvocationFile -Raw).Trim()
    if ($invocation -ne '--startup --skip-update-check') {
        throw "Unexpected worker-start invocation: $invocation"
    }
    if (-not (Select-String -LiteralPath $DockerCallsFile -SimpleMatch 'info' -Quiet)) {
        throw 'Automatic startup did not wait for Docker readiness'
    }
    Write-Host 'PASS: Windows automatic startup waits for Docker and invokes the noninteractive pull path'

    $identityHelper = Join-Path $InstallerDir 'worker-update-wait.ps1'
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $identityHelper -CheckerPid $PID -CheckerPath (Join-Path $TestInstaller 'worker-update-checker.bat')
    if ($LASTEXITCODE -ne 1) {
        throw "Unrelated PID identity returned unexpected exit code $LASTEXITCODE"
    }
    Write-Host 'PASS: Windows updater rejects a stale reboot PID owned by an unrelated process'

    $realCheckerCase = Join-Path $TestRoot 'real checker'
    New-Item -ItemType Directory -Path $realCheckerCase | Out-Null
    foreach ($file in @('worker-startup.ps1', 'worker-update-checker.bat', 'worker-update-wait.ps1')) {
        Copy-Item -LiteralPath (Join-Path $InstallerDir $file) -Destination $realCheckerCase
    }
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $realCheckerCase 'worker-startup.ps1') -Action StartUpdater
    if ($LASTEXITCODE -ne 0) {
        $realCheckerLog = Get-Content -LiteralPath (Join-Path $realCheckerCase 'update-checker.log') -Raw -ErrorAction SilentlyContinue
        throw "Real checker launch failed with exit code $LASTEXITCODE. Log: $realCheckerLog"
    }
    $realPid = (Get-Content -LiteralPath (Join-Path $realCheckerCase '.worker-update-checker.pid') -Raw).Trim()
    $realLock = (Get-Content -LiteralPath (Join-Path $realCheckerCase '.update-checker.lock') -Raw).Trim()
    if ($realPid -notmatch '^\d+$' -or $realLock -ne $realPid) {
        throw "Real checker ownership records are invalid: pid=$realPid lock=$realLock"
    }
    Write-Host 'PASS: Windows updater establishes numeric PID ownership when detached from Task Scheduler'

    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $realCheckerCase 'worker-startup.ps1') -Action StopUpdater
    if ($LASTEXITCODE -ne 0) {
        throw "Verified checker stop failed with exit code $LASTEXITCODE"
    }
    Start-Sleep -Milliseconds 250
    if ($null -ne (Get-Process -Id ([int]$realPid) -ErrorAction SilentlyContinue)) {
        throw 'Verified checker process survived StopUpdater'
    }
    if (Test-Path -LiteralPath (Join-Path $realCheckerCase '.worker-update-checker.pid')) {
        throw 'Verified checker stop left stale ownership files'
    }
    Write-Host 'PASS: Windows lifecycle commands quiesce the exact updater before Compose work'

    Set-Content -LiteralPath (Join-Path $realCheckerCase '.worker-update-checker.pid') -Value ([string]$PID) -NoNewline
    Set-Content -LiteralPath (Join-Path $realCheckerCase '.update-checker.lock') -Value ([string]$PID) -NoNewline
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $realCheckerCase 'worker-startup.ps1') -Action StopUpdater
    if ($LASTEXITCODE -ne 0 -or $null -eq (Get-Process -Id $PID -ErrorAction SilentlyContinue)) {
        throw 'Stale updater PID handling signaled an unrelated process'
    }
    Write-Host 'PASS: Windows lifecycle commands never kill a process that merely reused a stale PID'

    $startSource = Get-Content -LiteralPath (Join-Path $InstallerDir 'worker-start.bat') -Raw
    $stopCallIndex = $startSource.IndexOf('call :stop_update_checker', [System.StringComparison]::OrdinalIgnoreCase)
    $composeCallIndex = $startSource.IndexOf('call :start_worker %*', [System.StringComparison]::OrdinalIgnoreCase)
    if ($stopCallIndex -lt 0 -or $composeCallIndex -lt 0 -or $stopCallIndex -gt $composeCallIndex) {
        throw 'Manual worker start does not quiesce the updater before Compose work'
    }
    Write-Host 'PASS: Windows manual start orders updater quiescence before Compose mutation'

    $checkerSource = Get-Content -LiteralPath (Join-Path $InstallerDir 'worker-update-checker.bat') -Raw
    if ($checkerSource -notlike '*Start-Sleep -Seconds %PULL_RETRY_SLEEP%*') {
        throw 'Updater retry path does not use the detached-safe timer'
    }
    $retryInfo = New-Object System.Diagnostics.ProcessStartInfo
    $retryInfo.FileName = Join-Path $PSHOME 'powershell.exe'
    $retryInfo.Arguments = '-NoProfile -NonInteractive -Command "Start-Sleep -Seconds 2"'
    $retryInfo.UseShellExecute = $false
    $retryInfo.RedirectStandardInput = $true
    $retryInfo.CreateNoWindow = $true
    $retryStopwatch = [System.Diagnostics.Stopwatch]::StartNew()
    $retryProcess = [System.Diagnostics.Process]::Start($retryInfo)
    $retryProcess.StandardInput.Close()
    if (-not $retryProcess.WaitForExit(10000)) {
        & taskkill.exe /PID $retryProcess.Id /T /F *> $null
        throw 'Detached retry-delay timer did not finish'
    }
    $retryStopwatch.Stop()
    if ($retryProcess.ExitCode -ne 0 -or $retryStopwatch.Elapsed.TotalSeconds -lt 1.8) {
        throw "Detached retry delay was not honored: exit=$($retryProcess.ExitCode) elapsed=$($retryStopwatch.Elapsed.TotalSeconds)s"
    }
    Write-Host 'PASS: Windows updater preserves pull retry delay without interactive stdin'

    $setupCase = Join-Path $TestRoot 'setup gate'
    New-Item -ItemType Directory -Path $setupCase | Out-Null
    foreach ($file in @('VERSION', 'worker-setup.bat', 'worker-startup.ps1')) {
        Copy-Item -LiteralPath (Join-Path $InstallerDir $file) -Destination $setupCase
    }
    $setupTaskName = 'Sogni Fast Worker Setup Gate Test ' + [guid]::NewGuid().ToString('N')
    $previousSetupTaskName = $env:SOGNI_STARTUP_TASK_NAME
    try {
        $env:SOGNI_STARTUP_TASK_NAME = $setupTaskName
        & $env:ComSpec /d /c "`"$(Join-Path $setupCase 'worker-setup.bat')`""
        if ($LASTEXITCODE -ne 0) {
            throw "Installer setup gate failed with exit code $LASTEXITCODE"
        }
        $setupVersion = (Get-Content -LiteralPath (Join-Path $setupCase '.installer-setup-version') -Raw).Trim()
        $expectedSetupVersion = (Get-Content -LiteralPath (Join-Path $setupCase 'VERSION') -Raw).Trim()
        if ($setupVersion -ne $expectedSetupVersion -or $null -eq (Get-ScheduledTask -TaskName $setupTaskName -ErrorAction SilentlyContinue)) {
            throw 'Installer setup gate did not record completion and register required startup'
        }
        Write-Host 'PASS: Windows installer setup gate applies required upgrade setup without rerunning worker-install'
    } finally {
        $env:SOGNI_STARTUP_TASK_NAME = $previousSetupTaskName
        Unregister-ScheduledTask -TaskName $setupTaskName -Confirm:$false -ErrorAction SilentlyContinue
    }

    if ([string]::IsNullOrWhiteSpace($TaskUser)) {
        & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $stagedScript -Action Register -TaskName $TaskName
    } else {
        & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $stagedScript -Action Register -TaskName $TaskName -TaskUser $TaskUser
    }
    if ($LASTEXITCODE -ne 0) {
        throw "Task registration failed with exit code $LASTEXITCODE"
    }
    $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction Stop
    if (@($task.Triggers).Count -ne 1 -or @($task.Actions).Count -ne 1) {
        throw 'Registered task has unexpected trigger or action count'
    }
    if (-not $task.Settings.StartWhenAvailable -or $task.Settings.RestartCount -ne 12) {
        throw 'Registered task does not retry startup failures as configured'
    }
    if (@($task.Actions)[0].Arguments -notlike "*`"$stagedScript`"*") {
        throw 'Registered task does not use the staged startup script path'
    }
    Write-Host 'PASS: Windows installer registers the pull-aware startup task with an absolute path'

    $existingCheckerPid = [int](Get-Content -LiteralPath (Join-Path $TestInstaller '.worker-update-checker.pid') -Raw).Trim()
    & taskkill.exe /PID $existingCheckerPid /T /F *> $null
    Remove-Item -LiteralPath (Join-Path $TestInstaller '.worker-update-checker.pid'), (Join-Path $TestInstaller '.update-checker.lock') -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $InvocationFile -Force -ErrorAction SilentlyContinue
    Start-ScheduledTask -TaskName $TaskName
    $taskDeadline = [DateTime]::UtcNow.AddSeconds(30)
    while ([DateTime]::UtcNow -lt $taskDeadline -and -not (Test-Path -LiteralPath $InvocationFile)) {
        Start-Sleep -Milliseconds 500
    }
    if (-not (Test-Path -LiteralPath $InvocationFile)) {
        throw 'The registered task did not execute its pull-aware startup action'
    }
    while ([DateTime]::UtcNow -lt $taskDeadline) {
        $task = Get-ScheduledTask -TaskName $TaskName
        if ($task.State -ne 'Running') {
            break
        }
        Start-Sleep -Milliseconds 500
    }
    $taskInfo = Get-ScheduledTaskInfo -TaskName $TaskName
    if ($taskInfo.LastTaskResult -ne 0) {
        throw "The registered startup task returned $($taskInfo.LastTaskResult)"
    }
    Write-Host 'PASS: Task Scheduler executes the pull-aware startup action successfully'

    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $stagedScript -Action Unregister -TaskName $TaskName
    if ($LASTEXITCODE -ne 0 -or $null -ne (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue)) {
        throw 'Task unregistration failed'
    }
    Write-Host 'PASS: Windows uninstaller removes the startup task'
} finally {
    $env:PATH = $originalPath
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
    Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -like "*$TestRoot*" } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    Remove-Item -LiteralPath $TestRoot -Recurse -Force -ErrorAction SilentlyContinue
}
