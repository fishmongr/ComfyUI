param(
    [ValidateSet('Recommend', 'Reconcile')]
    [string]$Action = 'Reconcile',
    [string]$ComposeFile = '',
    [string]$InstallerDir = $PSScriptRoot
)

$ErrorActionPreference = 'Stop'
$StandardImage = 'sogni/comfy-worker:latest'

function Write-SelectorInfo([string]$Message) {
    [Console]::Error.WriteLine("[INFO] $Message")
}

function Write-SelectorWarning([string]$Message) {
    [Console]::Error.WriteLine("[WARN] $Message")
}

function Get-Recommendation {
    # The CUDA 12.8 image is the single x86 release across Ampere, Ada, Hopper,
    # and Blackwell. Update-ManagedComposeImage still recognizes the historical
    # CUDA 13 latest reference so managed installations migrate safely.
    return $StandardImage
}

function Resolve-ComposeFile([string]$Requested, [string]$Root) {
    $resolvedRoot = [System.IO.Path]::GetFullPath($Root)
    if (-not [string]::IsNullOrWhiteSpace($Requested)) {
        if (-not [System.IO.Path]::IsPathRooted($Requested)) { $Requested = Join-Path $resolvedRoot $Requested }
        $resolved = [System.IO.Path]::GetFullPath($Requested)
        if (-not (Test-Path -LiteralPath $resolved -PathType Leaf)) { throw "Compose file not found: $resolved" }
        return $resolved
    }
    if (-not [string]::IsNullOrWhiteSpace($env:SOGNI_WORKER_COMPOSE_FILE)) {
        return Resolve-ComposeFile $env:SOGNI_WORKER_COMPOSE_FILE $resolvedRoot
    }
    if (-not [string]::IsNullOrWhiteSpace($env:COMPOSE_FILE)) {
        Write-SelectorWarning 'COMPOSE_FILE is set; automatic image rewriting is disabled for multi-file/custom Compose configuration.'
        return $null
    }

    $generated = @(@('docker-compose-generated.yml', 'docker-compose-generated.yaml') | ForEach-Object {
        Join-Path $resolvedRoot $_
    } | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf })
    if ($generated.Count -gt 1) { throw 'Both docker-compose-generated.yml and docker-compose-generated.yaml exist' }
    if ($generated.Count -eq 1) { return $generated[0] }

    $standard = @(@('docker-compose.yaml', 'docker-compose.yml') | ForEach-Object {
        Join-Path $resolvedRoot $_
    } | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf })
    if ($standard.Count -gt 1) { throw 'Both docker-compose.yaml and docker-compose.yml exist' }
    if ($standard.Count -eq 0) { throw "No worker Compose file found in $resolvedRoot" }
    return $standard[0]
}

function Update-ManagedComposeImage([string]$Path, [string]$TargetImage) {
    $original = [System.IO.File]::ReadAllText($Path)
    $pattern = '(?m)^(?<prefix>\s*image:\s*)(?<quote>["'']?)(?:sogni/comfy-worker:latest|sogni/comfy-worker-cu13:latest)\k<quote>(?<suffix>\s*(?:#.*)?)$'
    $updated = [regex]::Replace($original, $pattern, {
        param($match)
        return $match.Groups['prefix'].Value + $match.Groups['quote'].Value + $TargetImage + $match.Groups['quote'].Value + $match.Groups['suffix'].Value
    })
    if ($updated -ceq $original) { return $false }

    $directory = Split-Path -Parent $Path
    $temporary = Join-Path $directory ('.sogni-compose-image.' + [Guid]::NewGuid().ToString('N') + '.yaml')
    $backup = Join-Path $directory ('.sogni-compose-image-backup.' + [Guid]::NewGuid().ToString('N') + '.yaml')
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    try {
        [System.IO.File]::WriteAllText($temporary, $updated, $utf8NoBom)
        & docker compose --project-directory $directory -f $temporary config *> $null
        if ($LASTEXITCODE -ne 0) { throw 'Docker Compose rejected the staged image update' }
        try {
            [System.IO.File]::Replace($temporary, $Path, $backup, $true)
        } catch {
            if (Test-Path -LiteralPath $backup -PathType Leaf) {
                [System.IO.File]::Copy($backup, $Path, $true)
            }
            throw
        }
    } finally {
        Remove-Item -LiteralPath $temporary -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $backup -Force -ErrorAction SilentlyContinue
    }
    Write-SelectorInfo "Updated $([System.IO.Path]::GetFileName($Path)) to $TargetImage."
    return $true
}

try {
    $recommendation = Get-Recommendation
    if ($Action -eq 'Recommend') {
        Write-Output $recommendation
        exit 0
    }
    $resolvedCompose = Resolve-ComposeFile $ComposeFile $InstallerDir
    if ($null -ne $resolvedCompose) {
        $null = Update-ManagedComposeImage $resolvedCompose $recommendation
    }
    exit 0
} catch {
    Write-SelectorWarning "Worker image selection failed; the existing Compose configuration was preserved. $($_.Exception.Message)"
    exit 1
}
