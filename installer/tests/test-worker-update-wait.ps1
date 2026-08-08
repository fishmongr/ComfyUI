$ErrorActionPreference = 'Stop'

$InstallerDir = Split-Path -Parent $PSScriptRoot
$FixtureDir = Join-Path $PSScriptRoot 'fixtures'
$Helper = Join-Path $InstallerDir 'worker-update-wait.ps1'
$TestRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("sogni-worker-update-wait-" + [guid]::NewGuid().ToString('N'))
$StateFile = Join-Path $TestRoot 'docker.state'
$FixtureBin = Join-Path $TestRoot 'bin'

New-Item -ItemType Directory -Path $TestRoot, $FixtureBin | Out-Null
try {
    Copy-Item -LiteralPath (Join-Path $FixtureDir 'docker.ps1') -Destination $FixtureBin
    Set-Content -LiteralPath (Join-Path $FixtureBin 'docker.cmd') -Encoding ASCII -Value '@powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0docker.ps1" %*'
    Set-Content -LiteralPath $StateFile -Value 'initial' -NoNewline
    $Job = Start-Job -ScriptBlock {
        param($HelperPath, $FakeDockerDir, $DockerStateFile)
        $env:PATH = "$FakeDockerDir;$env:PATH"
        $env:MOCK_DOCKER_STATE = $DockerStateFile
        & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $HelperPath -IntervalSeconds 20 -PollIntervalSeconds 1
        return $LASTEXITCODE
    } -ArgumentList $Helper, $FixtureBin, $StateFile

    Start-Sleep -Seconds 2
    Set-Content -LiteralPath $StateFile -Value 'booted' -NoNewline
    $ExitCode = Receive-Job -Job $Job -Wait
    Remove-Job -Job $Job -Force
    if ($ExitCode -ne 0) {
        throw "Lifecycle change did not wake helper; exit code $ExitCode"
    }
    Write-Host 'PASS: Windows lifecycle helper wakes when StartedAt changes'
    $env:PATH = "$FixtureBin;$env:PATH"
    $env:MOCK_DOCKER_STATE = $StateFile
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $Helper -IntervalSeconds 1 -PollIntervalSeconds 1
    if ($LASTEXITCODE -ne 1) {
        throw "Periodic timeout returned unexpected exit code $LASTEXITCODE"
    }
    Write-Host 'PASS: Windows lifecycle helper preserves the periodic timeout'

    $CheckerPath = Join-Path $TestRoot 'worker-update-checker.bat'
    Set-Content -LiteralPath $CheckerPath -Encoding ASCII -Value @"
@echo off
timeout /t 120 /nobreak >nul
"@
    $CheckerLog = Join-Path $TestRoot 'checker.log'
    $CheckerInfo = New-Object System.Diagnostics.ProcessStartInfo
    $CheckerInfo.FileName = $env:ComSpec
    $CheckerInfo.Arguments = '/d /c ""{0}" --skip-update-check >> "{1}" 2>&1"' -f $CheckerPath, $CheckerLog
    $CheckerInfo.WorkingDirectory = $TestRoot
    $CheckerInfo.UseShellExecute = $true
    $CheckerInfo.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Hidden
    $CheckerProcess = [System.Diagnostics.Process]::Start($CheckerInfo)
    try {
        Start-Sleep -Milliseconds 500
        & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $Helper -CheckerPid $CheckerProcess.Id -CheckerPath $CheckerPath
        if ($LASTEXITCODE -ne 0) {
            throw "Exact checker identity returned unexpected exit code $LASTEXITCODE"
        }
        & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $Helper -CheckerPid $PID -CheckerPath $CheckerPath
        if ($LASTEXITCODE -ne 1) {
            throw "Unrelated checker PID returned unexpected exit code $LASTEXITCODE"
        }
        Write-Host 'PASS: Windows lifecycle helper validates exact checker process identity'
    } finally {
        Stop-Process -Id $CheckerProcess.Id -Force -ErrorAction SilentlyContinue
    }
} finally {
    Remove-Item -LiteralPath $TestRoot -Recurse -Force -ErrorAction SilentlyContinue
}
