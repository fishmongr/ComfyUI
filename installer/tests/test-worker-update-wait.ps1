$ErrorActionPreference = 'Stop'

$InstallerDir = Split-Path -Parent $PSScriptRoot
$FixtureDir = Join-Path $PSScriptRoot 'fixtures'
$Helper = Join-Path $InstallerDir 'worker-update-wait.ps1'
$TestRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("sogni-worker-update-wait-" + [guid]::NewGuid().ToString('N'))
$StateFile = Join-Path $TestRoot 'docker.state'

New-Item -ItemType Directory -Path $TestRoot | Out-Null
try {
    Set-Content -LiteralPath $StateFile -Value 'initial' -NoNewline
    $Job = Start-Job -ScriptBlock {
        param($HelperPath, $FakeDockerDir, $DockerStateFile)
        $env:PATH = "$FakeDockerDir;$env:PATH"
        $env:MOCK_DOCKER_STATE = $DockerStateFile
        & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $HelperPath -IntervalSeconds 20 -PollIntervalSeconds 1
        return $LASTEXITCODE
    } -ArgumentList $Helper, $FixtureDir, $StateFile

    Start-Sleep -Seconds 2
    Set-Content -LiteralPath $StateFile -Value 'booted' -NoNewline
    $ExitCode = Receive-Job -Job $Job -Wait
    Remove-Job -Job $Job -Force
    if ($ExitCode -ne 0) {
        throw "Lifecycle change did not wake helper; exit code $ExitCode"
    }
    Write-Host 'PASS: Windows lifecycle helper wakes when RestartCount changes'

    $env:PATH = "$FixtureDir;$env:PATH"
    $env:MOCK_DOCKER_STATE = $StateFile
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $Helper -IntervalSeconds 1 -PollIntervalSeconds 1
    if ($LASTEXITCODE -ne 1) {
        throw "Periodic timeout returned unexpected exit code $LASTEXITCODE"
    }
    Write-Host 'PASS: Windows lifecycle helper preserves the periodic timeout'
} finally {
    Remove-Item -LiteralPath $TestRoot -Recurse -Force -ErrorAction SilentlyContinue
}
