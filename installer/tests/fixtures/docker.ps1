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
        Write-Output 'container-server|1|running'
    } else {
        Write-Output 'container-server|0|running'
    }
    exit 0
}

exit 1
