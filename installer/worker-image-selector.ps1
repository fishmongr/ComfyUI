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

function Install-ValidatedComposeText([string]$Path, [string]$Content, [string]$StagePrefix, [string]$RejectionMessage) {
    $directory = Split-Path -Parent $Path
    $temporary = Join-Path $directory ($StagePrefix + '.' + [Guid]::NewGuid().ToString('N') + '.yaml')
    $backup = Join-Path $directory ($StagePrefix + '-backup.' + [Guid]::NewGuid().ToString('N') + '.yaml')
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    try {
        [System.IO.File]::WriteAllText($temporary, $Content, $utf8NoBom)
        & docker compose --project-directory $directory -f $temporary config *> $null
        if ($LASTEXITCODE -ne 0) { throw $RejectionMessage }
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
}

function Update-ManagedComposeImage([string]$Path, [string]$TargetImage) {
    $original = [System.IO.File]::ReadAllText($Path)
    $pattern = '(?m)^(?<prefix>\s*image:\s*)(?<quote>["'']?)(?:sogni/comfy-worker:latest|sogni/comfy-worker-cu13:latest)\k<quote>(?<suffix>\s*(?:#.*)?)$'
    $updated = [regex]::Replace($original, $pattern, {
        param($match)
        return $match.Groups['prefix'].Value + $match.Groups['quote'].Value + $TargetImage + $match.Groups['quote'].Value + $match.Groups['suffix'].Value
    })
    if ($updated -ceq $original) { return $false }

    Install-ValidatedComposeText $Path $updated '.sogni-compose-image' 'Docker Compose rejected the staged image update'
    Write-SelectorInfo "Updated $([System.IO.Path]::GetFileName($Path)) to $TargetImage."
    return $true
}

# ------------------------------------------------------------------------------
# Managed NGX capability migration. RTX VSR needs NVIDIA_DRIVER_CAPABILITIES to
# include `ngx` before libnvidia-container mounts libnvidia-ngx.so.1 into the
# container; compose files written before the capability was added would keep
# compute,utility forever because updates preserve them. Mirrors the Linux
# migration in check-installer-update.sh.
# ------------------------------------------------------------------------------
function New-ComposeLine([string]$Text, [string]$Eol) {
    return [pscustomobject]@{ Text = $Text; Eol = $Eol }
}

# Splits into lines that each retain their own terminator, so rewriting a file
# with mixed CRLF/LF endings stays purely additive instead of normalizing every
# untouched line.
function Split-ComposeLines([string]$Content) {
    $entries = New-Object 'System.Collections.Generic.List[object]'
    $parts = [regex]::Split($Content, '(\r\n|\r|\n)')
    for ($i = 0; $i -lt $parts.Count; $i += 2) {
        $eol = ''
        if (($i + 1) -lt $parts.Count) { $eol = $parts[$i + 1] }
        # A trailing terminator produces a final empty remainder that is not a line.
        if ($i -eq ($parts.Count - 1) -and $parts[$i] -ceq '' -and $entries.Count -gt 0) { break }
        $entries.Add((New-ComposeLine $parts[$i] $eol))
    }
    return $entries
}

function Join-ComposeLines([object[]]$Entries) {
    $builder = New-Object System.Text.StringBuilder
    foreach ($entry in $Entries) {
        $null = $builder.Append($entry.Text)
        $null = $builder.Append($entry.Eol)
    }
    return $builder.ToString()
}

function Test-CapabilityListHasNgx([string]$Value) {
    $normalized = $Value.ToLowerInvariant() -creplace '[ \t]+#.*$', ''
    $normalized = $normalized -creplace "[ \t`"']", ''
    foreach ($item in $normalized.Split(',')) {
        if ($item -ceq 'ngx' -or $item -ceq 'all') { return $true }
    }
    return $false
}

function Get-CapabilityValuePart([string]$Raw) {
    $value = $Raw
    $comment = [regex]::Match($value, '[ \t]+#')
    if ($comment.Success) { $value = $value.Substring(0, $comment.Index) }
    return $value.Trim(' ', "`t", '"', "'")
}

function Get-CapabilityCommentPart([string]$Raw) {
    $comment = [regex]::Match($Raw, '[ \t]+#')
    if ($comment.Success) { return $Raw.Substring($comment.Index) }
    return ''
}

function Test-ManagedComposeImageLines([string[]]$Lines) {
    foreach ($line in $Lines) {
        if ($line -cmatch '^[ \t]*image[ \t]*:[ \t]*(.+)$') {
            $value = $Matches[1] -creplace '[ \t]+#.*$', ''
            $value = $value.Trim(' ', "`t", '"', "'")
            if ($value -cmatch '^sogni/comfy-worker(-cu13)?:[^ \t]+$') { return $true }
        }
    }
    return $false
}

function Convert-ComposeLinesToNgxCapability([object[]]$Entries, [string]$ComposeKind, [string]$DefaultEol) {
    $output = New-Object 'System.Collections.Generic.List[object]'
    $inServices = $false
    $targetService = $false
    $serviceIndent = 0
    $environmentSeen = $false
    $environmentStyle = ''
    $environmentIndent = 0
    $inEnvironment = $false
    $capabilitySeen = $false
    $changed = $false
    $unsupported = $false

    # Dot-sourced so assignments mutate this function's state, matching the
    # awk implementation's helper functions.
    $emitMissingCapability = {
        if ($targetService -and -not $capabilitySeen) {
            # Appending past a final line that carries no terminator: that line
            # needs one before anything can follow it, and the new last line
            # inherits the file's original lack of a trailing newline.
            if ($output.Count -gt 0 -and $output[$output.Count - 1].Eol -ceq '') {
                $output[$output.Count - 1].Eol = $DefaultEol
                $insertedEol = ''
            } else {
                $insertedEol = $DefaultEol
            }
            if ($environmentStyle -ceq 'mapping') {
                $output.Add((New-ComposeLine ((' ' * ($environmentIndent + 2)) + 'NVIDIA_DRIVER_CAPABILITIES: compute,utility,ngx') $insertedEol))
            } else {
                $output.Add((New-ComposeLine ((' ' * ($environmentIndent + 2)) + '- NVIDIA_DRIVER_CAPABILITIES=compute,utility,ngx') $insertedEol))
            }
            $capabilitySeen = $true
            $changed = $true
        }
    }
    $finishEnvironment = {
        if ($inEnvironment) {
            . $emitMissingCapability
            $inEnvironment = $false
        }
    }
    $finishService = {
        if ($targetService) {
            . $finishEnvironment
            if (-not $environmentSeen) {
                # Appending past the end of a file whose last line has no
                # terminator: that line needs one before anything follows it.
                if ($output.Count -gt 0 -and $output[$output.Count - 1].Eol -ceq '') {
                    $output[$output.Count - 1].Eol = $DefaultEol
                    $trailingEol = ''
                } else {
                    $trailingEol = $DefaultEol
                }
                $output.Add((New-ComposeLine ((' ' * ($serviceIndent + 2)) + 'environment:') $DefaultEol))
                $output.Add((New-ComposeLine ((' ' * ($serviceIndent + 4)) + '- NVIDIA_DRIVER_CAPABILITIES=compute,utility,ngx') $trailingEol))
                $changed = $true
            }
            $targetService = $false
        }
    }

    foreach ($entry in $Entries) {
        $current = $entry.Text
        $currentEol = $entry.Eol
        $trimmed = $current.TrimStart(' ', "`t")
        $indent = 0
        while ($indent -lt $current.Length -and $current[$indent] -eq ' ') { $indent++ }
        $significant = ($trimmed -cne '' -and -not $trimmed.StartsWith('#'))
        $serviceHeader = ($inServices -and $indent -eq 2 -and $trimmed -cmatch '^[A-Za-z0-9_.-]+:[ \t]*([^#].*)?$')
        $leavingServices = ($inServices -and $significant -and $indent -eq 0 -and $trimmed -cnotmatch '^services:[ \t]*(#.*)?$')

        if ($targetService -and $inEnvironment -and $significant -and $indent -le $environmentIndent) {
            . $finishEnvironment
        }
        if ($targetService -and ($serviceHeader -or $leavingServices)) {
            . $finishService
        }

        if ($indent -eq 0 -and $trimmed -cmatch '^services:[ \t]*(#.*)?$') {
            $inServices = $true
        } elseif ($leavingServices) {
            $inServices = $false
        }

        if ($serviceHeader) {
            $serviceName = $trimmed -creplace ':.*$', ''
            if ($ComposeKind -ceq 'standard') {
                $targetService = ($serviceName -ceq 'server')
            } else {
                $targetService = ($serviceName -cmatch '^worker[0-9]+$')
            }
            $serviceIndent = $indent
            $environmentSeen = $false
            $environmentStyle = ''
            $capabilitySeen = $false
        }

        if ($targetService -and $indent -eq ($serviceIndent + 2) -and $trimmed -cmatch '^environment[ \t]*:') {
            $environmentSeen = $true
            $environmentIndent = $indent
            $environmentValue = $trimmed -creplace '^environment[ \t]*:[ \t]*', ''
            $environmentValue = $environmentValue -creplace '[ \t]+#.*$', ''
            if ($environmentValue -ceq '[]' -or $environmentValue -ceq '{}') {
                $output.Add((New-ComposeLine ((' ' * $environmentIndent) + 'environment:') $currentEol))
                $environmentStyle = 'list'
                . $emitMissingCapability
                continue
            }
            if ($environmentValue -cne '') {
                $unsupported = $true
                $output.Add((New-ComposeLine $current $currentEol))
                continue
            }
            $inEnvironment = $true
            $output.Add((New-ComposeLine $current $currentEol))
            continue
        }

        if ($targetService -and $inEnvironment -and $significant -and $indent -gt $environmentIndent) {
            if ($environmentStyle -ceq '') {
                if ($trimmed.StartsWith('-')) { $environmentStyle = 'list' } else { $environmentStyle = 'mapping' }
            }

            if ($trimmed -cmatch '^-[ \t]*["'']?NVIDIA_DRIVER_CAPABILITIES=') {
                $raw = $trimmed -creplace '^-[ \t]*["'']?NVIDIA_DRIVER_CAPABILITIES=', ''
                if (-not (Test-CapabilityListHasNgx $raw)) {
                    $value = Get-CapabilityValuePart $raw
                    if ($value.Contains('$')) {
                        $unsupported = $true
                    } else {
                        if ($value -ceq '') { $value = 'compute,utility' }
                        $current = (' ' * $indent) + '- NVIDIA_DRIVER_CAPABILITIES=' + $value + ',ngx' + (Get-CapabilityCommentPart $raw)
                        $changed = $true
                    }
                }
                $capabilitySeen = $true
            } elseif ($trimmed -cmatch '^NVIDIA_DRIVER_CAPABILITIES[ \t]*:') {
                $raw = $trimmed -creplace '^NVIDIA_DRIVER_CAPABILITIES[ \t]*:[ \t]*', ''
                if (-not (Test-CapabilityListHasNgx $raw)) {
                    $value = Get-CapabilityValuePart $raw
                    if ($value.Contains('$')) {
                        $unsupported = $true
                    } else {
                        if ($value -ceq '') { $value = 'compute,utility' }
                        $current = (' ' * $indent) + 'NVIDIA_DRIVER_CAPABILITIES: ' + $value + ',ngx' + (Get-CapabilityCommentPart $raw)
                        $changed = $true
                    }
                }
                $capabilitySeen = $true
            }
        }

        $output.Add((New-ComposeLine $current $currentEol))
    }
    . $finishService

    return @{ Lines = $output; Changed = $changed; Unsupported = $unsupported }
}

function Update-ManagedComposeNgxCapability([string]$Path, [string]$ComposeKind) {
    $item = Get-Item -LiteralPath $Path -Force
    if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
        throw "Refusing to migrate non-regular Compose target: $Path"
    }
    $original = [System.IO.File]::ReadAllText($Path)
    $defaultEol = "`n"
    if ($original.Contains("`r`n")) { $defaultEol = "`r`n" }
    $entries = Split-ComposeLines $original

    if (-not (Test-ManagedComposeImageLines @($entries | ForEach-Object { $_.Text }))) { return $false }
    $result = Convert-ComposeLinesToNgxCapability $entries $ComposeKind $defaultEol
    if ($result.Unsupported) {
        throw "Could not safely migrate NVIDIA_DRIVER_CAPABILITIES in $([System.IO.Path]::GetFileName($Path))"
    }
    if (-not $result.Changed) { return $false }

    $updated = Join-ComposeLines $result.Lines
    if ($updated -ceq $original) { return $false }

    Install-ValidatedComposeText $Path $updated '.sogni-compose-ngx' 'Docker Compose rejected the staged NGX capability migration'
    Write-SelectorInfo "Added the NGX driver capability to $([System.IO.Path]::GetFileName($Path))."
    return $true
}

function Invoke-ManagedComposeNgxMigration([string]$Root) {
    $candidates = @(
        @{ Name = 'docker-compose.yaml'; Kind = 'standard' },
        @{ Name = 'docker-compose.yml'; Kind = 'standard' },
        @{ Name = 'docker-compose-generated.yml'; Kind = 'generated' },
        @{ Name = 'docker-compose-generated.yaml'; Kind = 'generated' }
    )
    foreach ($candidate in $candidates) {
        $path = Join-Path $Root $candidate.Name
        if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { continue }
        try {
            $null = Update-ManagedComposeNgxCapability $path $candidate.Kind
        } catch {
            # Never block worker start over the capability migration; without it
            # the worker only stops advertising RTX VSR.
            Write-SelectorWarning "NGX capability migration skipped for $($candidate.Name); the existing file was preserved. $($_.Exception.Message)"
        }
    }
}

try {
    $recommendation = Get-Recommendation
    if ($Action -eq 'Recommend') {
        Write-Output $recommendation
        exit 0
    }
    Invoke-ManagedComposeNgxMigration ([System.IO.Path]::GetFullPath($InstallerDir))
    $resolvedCompose = Resolve-ComposeFile $ComposeFile $InstallerDir
    if ($null -ne $resolvedCompose) {
        $null = Update-ManagedComposeImage $resolvedCompose $recommendation
    }
    exit 0
} catch {
    Write-SelectorWarning "Worker image selection failed; the existing Compose configuration was preserved. $($_.Exception.Message)"
    exit 1
}
