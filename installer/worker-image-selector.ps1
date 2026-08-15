param(
    [ValidateSet('Recommend', 'Reconcile')]
    [string]$Action = 'Reconcile',
    [string]$ComposeFile = '',
    [string]$InstallerDir = $PSScriptRoot
)

$ErrorActionPreference = 'Stop'
$StandardImage = 'sogni/comfy-worker:latest'
$Cuda13Image = 'sogni/comfy-worker-cu13:latest'
$Cuda13MinimumDriverMajor = 580

function Write-SelectorInfo([string]$Message) {
    [Console]::Error.WriteLine("[INFO] $Message")
}

function Write-SelectorWarning([string]$Message) {
    [Console]::Error.WriteLine("[WARN] $Message")
}

function Get-HostArchitecture {
    if (-not [string]::IsNullOrWhiteSpace($env:PROCESSOR_ARCHITEW6432)) {
        return $env:PROCESSOR_ARCHITEW6432
    }
    if (-not [string]::IsNullOrWhiteSpace($env:PROCESSOR_ARCHITECTURE)) {
        return $env:PROCESSOR_ARCHITECTURE
    }
    return [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString()
}

function Test-Cuda13WorkerHost {
    return (Get-HostArchitecture) -match '(?i)^(AMD64|X86_64|X64)$'
}

function Test-Cuda13WorkerGpu([string]$GpuName) {
    # GB-prefixed products pair Blackwell GPUs with Grace ARM CPUs. They require
    # the separate ARM64 Spark/Grace image even when the name says Blackwell.
    if ($GpuName -match '(?i)(?:^|\s)GB\d+(?:\s|$)|Grace\s+Blackwell|DGX\s+Spark') {
        return $false
    }
    return $GpuName -match '(?i)(RTX\s+4090(?:\s|$)|GeForce\s+RTX\s+50\d{2}(?:\s|$)|Blackwell|(?:^|\s)B(?:100|200|300)(?:\s|$))'
}

function Get-Recommendation {
    try {
        if (-not (Test-Cuda13WorkerHost)) {
            Write-SelectorWarning "Host architecture '$(Get-HostArchitecture)' cannot run the x86-64 CUDA 13 image. Keeping the standard image."
            return $StandardImage
        }
        $inventory = @(& nvidia-smi '--query-gpu=name,driver_version' '--format=csv,noheader' 2>$null)
        if ($LASTEXITCODE -ne 0 -or $inventory.Count -eq 0) {
            Write-SelectorWarning 'Could not read the NVIDIA GPU/driver inventory; keeping the standard Comfy worker image.'
            return $StandardImage
        }

        $gpuCount = 0
        foreach ($rawLine in $inventory) {
            $line = ([string]$rawLine).Trim()
            if ([string]::IsNullOrWhiteSpace($line)) { continue }
            $separator = $line.LastIndexOf(',')
            if ($separator -lt 1) {
                Write-SelectorWarning 'The NVIDIA GPU/driver inventory was malformed; keeping the standard Comfy worker image.'
                return $StandardImage
            }
            $gpuName = $line.Substring(0, $separator).Trim()
            $driverVersion = $line.Substring($separator + 1).Trim()
            $majorText = $driverVersion.Split('.')[0]
            $driverMajor = 0
            $gpuCount++
            if (-not [int]::TryParse($majorText, [ref]$driverMajor) -or $driverMajor -lt $Cuda13MinimumDriverMajor) {
                Write-SelectorWarning "GPU '$gpuName' uses driver $driverVersion; R580 or newer is required for the CUDA 13 image. Keeping the standard image."
                return $StandardImage
            }
            if (-not (Test-Cuda13WorkerGpu $gpuName)) {
                Write-SelectorWarning "GPU '$gpuName' is not in the CUDA 13 optimized Comfy worker hardware set. Keeping the standard image."
                return $StandardImage
            }
        }
        if ($gpuCount -eq 0) {
            Write-SelectorWarning 'No NVIDIA GPUs were reported; keeping the standard Comfy worker image.'
            return $StandardImage
        }
        Write-SelectorInfo 'Detected R580+ on compatible x86 Ada/Blackwell GPU hardware; selecting the CUDA 13 Comfy worker image.'
        return $Cuda13Image
    } catch {
        Write-SelectorWarning "GPU detection failed; keeping the standard Comfy worker image. $($_.Exception.Message)"
        return $StandardImage
    }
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
