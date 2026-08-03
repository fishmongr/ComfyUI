param(
    [ValidateRange(0, 86400)]
    [int]$IntervalSeconds = 900,
    [ValidateRange(1, 60)]
    [int]$PollIntervalSeconds = 2,
    [ValidateRange(0, [int]::MaxValue)]
    [int]$CheckerPid = 0,
    [string]$CheckerPath = ''
)

$ErrorActionPreference = 'Stop'

if ($CheckerPid -gt 0 -or -not [string]::IsNullOrWhiteSpace($CheckerPath)) {
    if ($CheckerPid -le 0 -or [string]::IsNullOrWhiteSpace($CheckerPath)) {
        exit 1
    }
    $process = Get-CimInstance Win32_Process -Filter "ProcessId = $CheckerPid" -ErrorAction SilentlyContinue
    if ($null -eq $process -or $process.Name -ine 'cmd.exe' -or [string]::IsNullOrWhiteSpace($process.CommandLine)) {
        exit 1
    }
    $expectedPath = [Regex]::Escape([System.IO.Path]::GetFullPath($CheckerPath))
    $cmdExecutable = '(?:"[^"]*\\cmd\.exe"|[^\s"]*\\cmd\.exe)'
    $pattern = '^\s*' + $cmdExecutable + '\s+/d\s+/c\s+""' + $expectedPath + '"\s+--skip-update-check(?:\s|$)'
    if ([Regex]::IsMatch($process.CommandLine, $pattern, [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)) {
        exit 0
    }
    exit 1
}

function Get-WorkerStateFingerprint {
    $containerIds = @(& docker compose ps --all -q 2>$null)
    if ($LASTEXITCODE -ne 0) {
        return 'compose-unavailable'
    }
    if ($containerIds.Count -eq 0) {
        return 'workers-missing'
    }

    $states = foreach ($containerId in $containerIds) {
        # StartedAt persists across polls after an explicit Docker restart;
        # RestartCount does not change for that operator-initiated action.
        $state = & docker inspect -f '{{.Id}}|{{.RestartCount}}|{{.State.Status}}|{{.State.StartedAt}}' $containerId 2>$null
        if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($state)) {
            "$containerId|unavailable"
        } else {
            $state.Trim()
        }
    }
    return ($states | Sort-Object) -join "`n"
}

if ($IntervalSeconds -eq 0) {
    exit 1
}

$baseline = Get-WorkerStateFingerprint
$timer = [System.Diagnostics.Stopwatch]::StartNew()
while ($timer.Elapsed.TotalSeconds -lt $IntervalSeconds) {
    $remaining = $IntervalSeconds - $timer.Elapsed.TotalSeconds
    $sleepSeconds = [Math]::Min($PollIntervalSeconds, $remaining)
    if ($sleepSeconds -gt 0) {
        Start-Sleep -Milliseconds ([Math]::Max(1, [int]($sleepSeconds * 1000)))
    }

    $current = Get-WorkerStateFingerprint
    if ($current -ne $baseline) {
        exit 0
    }
}

exit 1
