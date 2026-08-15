$ErrorActionPreference = 'Stop'
$InstallerDir = Split-Path -Parent $PSScriptRoot
$Selector = Join-Path $InstallerDir 'worker-image-selector.ps1'
$TestRoot = Join-Path ([System.IO.Path]::GetTempPath()) ('sogni-image-selector-' + [Guid]::NewGuid().ToString('N'))
$BinDir = Join-Path $TestRoot 'bin'

function Assert-Equal([string]$Expected, [string]$Actual, [string]$Message) {
    if ($Actual -cne $Expected) { throw "$Message (expected '$Expected', got '$Actual')" }
}

function Set-NvidiaInventory([string[]]$Lines) {
    $commands = @('@echo off') + @($Lines | ForEach-Object { 'echo ' + $_ }) + @('exit /b 0')
    [System.IO.File]::WriteAllLines((Join-Path $BinDir 'nvidia-smi.cmd'), $commands, [System.Text.Encoding]::ASCII)
}

function Invoke-Selector([string[]]$Arguments) {
    $savedPreference = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $output = @(& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $Selector @Arguments 2>$null)
        $exitCode = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $savedPreference
    }
    return @{ output = $output; exitCode = $exitCode }
}

function Get-RecommendedImage([string[]]$Inventory) {
    Set-NvidiaInventory $Inventory
    $result = Invoke-Selector @('-Action', 'Recommend', '-InstallerDir', $TestRoot)
    if ($result.exitCode -ne 0 -or $result.output.Count -ne 1) { throw 'Selector recommendation command failed' }
    return ([string]$result.output[0]).Trim()
}

try {
    New-Item -ItemType Directory -Path $BinDir -Force | Out-Null
    [System.IO.File]::WriteAllLines((Join-Path $BinDir 'docker.cmd'), @('@echo off', 'exit /b 0'), [System.Text.Encoding]::ASCII)
    $oldPath = $env:PATH
    $oldProcessorArchitecture = $env:PROCESSOR_ARCHITECTURE
    $oldProcessorArchitecture6432 = $env:PROCESSOR_ARCHITEW6432
    $env:PATH = "$BinDir;$oldPath"
    $env:PROCESSOR_ARCHITECTURE = 'AMD64'
    $env:PROCESSOR_ARCHITEW6432 = $null

    Assert-Equal 'sogni/comfy-worker-cu13:latest' (Get-RecommendedImage @('NVIDIA GeForce RTX 4090, 580.95')) 'R580 RTX 4090 did not select the CUDA 13 image'
    Assert-Equal 'sogni/comfy-worker-cu13:latest' (Get-RecommendedImage @('NVIDIA GeForce RTX 5090, 580.95')) 'R580 RTX 5090 did not select the CUDA 13 image'
    Assert-Equal 'sogni/comfy-worker-cu13:latest' (Get-RecommendedImage @('NVIDIA RTX PRO 6000 Blackwell Server Edition, 580.95')) 'R580 RTX PRO Blackwell did not select the CUDA 13 image'
    Assert-Equal 'sogni/comfy-worker:latest' (Get-RecommendedImage @('NVIDIA GB10, 580.95')) 'ARM64 GB10 selected the x86 CUDA 13 image'
    Assert-Equal 'sogni/comfy-worker:latest' (Get-RecommendedImage @('NVIDIA GB10 Blackwell, 580.95')) 'GB10 bypassed the ARM64 exclusion through the generic Blackwell match'
    Assert-Equal 'sogni/comfy-worker:latest' (Get-RecommendedImage @('NVIDIA GB200 NVL72, 580.95')) 'ARM64 GB200 selected the x86 CUDA 13 image'
    Assert-Equal 'sogni/comfy-worker:latest' (Get-RecommendedImage @('NVIDIA Grace Blackwell Superchip, 580.95')) 'Grace Blackwell selected the x86 CUDA 13 image'
    Assert-Equal 'sogni/comfy-worker:latest' (Get-RecommendedImage @('NVIDIA DGX Spark, 580.95')) 'DGX Spark selected the x86 CUDA 13 image'
    $env:PROCESSOR_ARCHITECTURE = 'ARM64'
    Assert-Equal 'sogni/comfy-worker:latest' (Get-RecommendedImage @('NVIDIA B200, 580.95')) 'ARM64 host reporting B200 selected the x86 CUDA 13 image'
    $env:PROCESSOR_ARCHITECTURE = 'AMD64'
    Assert-Equal 'sogni/comfy-worker:latest' (Get-RecommendedImage @('NVIDIA GeForce RTX 4090, 570.169')) 'pre-R580 RTX 4090 selected CUDA 13'
    Assert-Equal 'sogni/comfy-worker:latest' (Get-RecommendedImage @('NVIDIA RTX 5000 Ada Generation, 580.95')) 'unqualified Ada professional GPU selected CUDA 13'
    Assert-Equal 'sogni/comfy-worker:latest' (Get-RecommendedImage @('NVIDIA GeForce RTX 4090, 580.95', 'NVIDIA A100-SXM4-80GB, 580.95')) 'mixed incompatible GPU host selected CUDA 13'

    $compose = Join-Path $TestRoot 'docker-compose.yaml'
    [System.IO.File]::WriteAllText($compose, "services:`r`n  server:`r`n    image: sogni/comfy-worker:latest`r`n")
    Set-NvidiaInventory @('NVIDIA GeForce RTX 5090, 580.95')
    $result = Invoke-Selector @('-Action', 'Reconcile', '-ComposeFile', $compose, '-InstallerDir', $TestRoot)
    if ($result.exitCode -ne 0) { throw 'Selector reconciliation command failed' }
    if ([System.IO.File]::ReadAllText($compose) -notmatch 'sogni/comfy-worker-cu13:latest') {
        throw 'Eligible managed Compose image was not upgraded to the CUDA 13 repository'
    }

    # Reconciliation is bidirectional: once a host stops qualifying, an existing
    # CUDA 13 reference must migrate back to the universal image.
    [System.IO.File]::WriteAllText($compose, "services:`r`n  server:`r`n    image: sogni/comfy-worker-cu13:latest`r`n")
    Set-NvidiaInventory @('NVIDIA GeForce RTX 5090, 570.95')
    $result = Invoke-Selector @('-Action', 'Reconcile', '-ComposeFile', $compose, '-InstallerDir', $TestRoot)
    if ($result.exitCode -ne 0) { throw 'Historical CUDA 13 reconciliation command failed' }
    if ([System.IO.File]::ReadAllText($compose) -notmatch 'sogni/comfy-worker:latest') {
        throw 'CUDA 13 reference was not migrated back after the host stopped qualifying'
    }
    Set-NvidiaInventory @('NVIDIA GeForce RTX 5090, 580.95')

    [System.IO.File]::WriteAllText($compose, "services:`r`n  server:`r`n    image: sogni/comfy-worker:1.0.166`r`n")
    $before = [System.IO.File]::ReadAllText($compose)
    $result = Invoke-Selector @('-Action', 'Reconcile', '-ComposeFile', $compose, '-InstallerDir', $TestRoot)
    if ($result.exitCode -ne 0) { throw 'Pinned-image reconciliation command failed' }
    Assert-Equal $before ([System.IO.File]::ReadAllText($compose)) 'Version-pinned Compose image changed'

    Write-Host 'PASS: Windows CUDA 13 worker image selection and Compose reconciliation'
} finally {
    if ($null -ne $oldPath) { $env:PATH = $oldPath }
    $env:PROCESSOR_ARCHITECTURE = $oldProcessorArchitecture
    $env:PROCESSOR_ARCHITEW6432 = $oldProcessorArchitecture6432
    Remove-Item -LiteralPath $TestRoot -Recurse -Force -ErrorAction SilentlyContinue
}
