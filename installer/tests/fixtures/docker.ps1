param(
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$DockerArguments
)

if (($DockerArguments -join ' ') -eq 'compose ps --all -q') {
    Write-Output 'container-server'
    exit 0
}

if ($DockerArguments.Count -gt 0 -and $DockerArguments[0] -eq 'inspect') {
    $mockState = 'initial'
    if (Test-Path -LiteralPath $env:MOCK_DOCKER_STATE) {
        $mockState = (Get-Content -LiteralPath $env:MOCK_DOCKER_STATE -Raw).Trim()
    }
    if ($mockState -eq 'booted') {
        Write-Output 'container-server|0|running|2026-08-03T10:57:39Z'
    } else {
        Write-Output 'container-server|0|running|2026-08-03T10:51:57Z'
    }
    exit 0
}

exit 1
