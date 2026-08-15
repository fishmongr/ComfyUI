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
    [System.IO.File]::WriteAllLines((Join-Path $BinDir 'docker.cmd'), @('@echo off', 'if "%MOCK_DOCKER_CONFIG_FAIL%"=="1" exit /b 1', 'exit /b 0'), [System.Text.Encoding]::ASCII)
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

    [System.IO.File]::WriteAllText($compose, "services:`r`n  server:`r`n    image: sogni/comfy-worker:1.0.166`r`n    environment:`r`n      - NVIDIA_DRIVER_CAPABILITIES=compute,utility,ngx`r`n")
    $before = [System.IO.File]::ReadAllText($compose)
    $result = Invoke-Selector @('-Action', 'Reconcile', '-ComposeFile', $compose, '-InstallerDir', $TestRoot)
    if ($result.exitCode -ne 0) { throw 'Pinned-image reconciliation command failed' }
    Assert-Equal $before ([System.IO.File]::ReadAllText($compose)) 'Version-pinned Compose image changed'

    # --- Managed NGX capability migration ---
    # A standard single-GPU file without an environment block gains the managed
    # capability while installation-specific settings survive; repeat runs are
    # byte-identical.
    [System.IO.File]::WriteAllText($compose, "services:`r`n  server:`r`n    image: sogni/comfy-worker-cu13:latest`r`n    restart: `"no`"`r`n    volumes:`r`n      - ./custom-data:/data`r`n")
    $result = Invoke-Selector @('-Action', 'Reconcile', '-ComposeFile', $compose, '-InstallerDir', $TestRoot)
    if ($result.exitCode -ne 0) { throw 'NGX migration reconciliation command failed' }
    $migrated = [System.IO.File]::ReadAllText($compose)
    if ($migrated -notmatch '- NVIDIA_DRIVER_CAPABILITIES=compute,utility,ngx') { throw 'Standard Compose file did not gain the NGX capability' }
    if ($migrated -notmatch 'restart: "no"') { throw 'NGX migration dropped installation-specific restart policy' }
    if ($migrated -notmatch '- \./custom-data:/data') { throw 'NGX migration dropped installation-specific volumes' }
    $result = Invoke-Selector @('-Action', 'Reconcile', '-ComposeFile', $compose, '-InstallerDir', $TestRoot)
    if ($result.exitCode -ne 0) { throw 'Repeated NGX reconciliation command failed' }
    Assert-Equal $migrated ([System.IO.File]::ReadAllText($compose)) 'Repeated reconcile changed an already-migrated Compose file'

    # A generated multi-GPU file: list-style entries are appended in place,
    # mapping-style services get a mapping-style entry, custom environment
    # values survive, and non-worker services are untouched.
    $generated = Join-Path $TestRoot 'docker-compose-generated.yml'
    $generatedBody = "x-worker-base: &worker-base`r`n  image: sogni/comfy-worker-cu13:latest`r`nservices:`r`n  worker0:`r`n    <<: *worker-base`r`n    environment:`r`n      - CUDA_VISIBLE_DEVICES=0`r`n      - NVIDIA_DRIVER_CAPABILITIES=compute,utility`r`n  worker1:`r`n    <<: *worker-base`r`n    environment:`r`n      CUDA_VISIBLE_DEVICES: `"1`"`r`n      CUSTOM_ENV: keep-me`r`n  update_checker:`r`n    image: alpine:latest`r`n"
    [System.IO.File]::WriteAllText($generated, $generatedBody)
    $result = Invoke-Selector @('-Action', 'Reconcile', '-InstallerDir', $TestRoot)
    if ($result.exitCode -ne 0) { throw 'Generated-file NGX reconciliation command failed' }
    $generatedText = [System.IO.File]::ReadAllText($generated)
    if (([regex]::Matches($generatedText, 'NVIDIA_DRIVER_CAPABILITIES(=|: )compute,utility,ngx')).Count -ne 2) { throw 'Generated Compose file did not grant ngx to exactly both GPU workers' }
    if ($generatedText -notmatch '- NVIDIA_DRIVER_CAPABILITIES=compute,utility,ngx') { throw 'List-style capability entry was not appended in place' }
    if ($generatedText -notmatch 'NVIDIA_DRIVER_CAPABILITIES: compute,utility,ngx') { throw 'Mapping-style capability entry was not inserted' }
    if ($generatedText -notmatch 'CUSTOM_ENV: keep-me') { throw 'Custom environment value was dropped' }
    if ($generatedText.Substring($generatedText.IndexOf('update_checker')) -match 'NVIDIA') { throw 'Non-worker service was granted the capability' }
    $result = Invoke-Selector @('-Action', 'Reconcile', '-InstallerDir', $TestRoot)
    if ($result.exitCode -ne 0) { throw 'Repeated generated-file reconciliation command failed' }
    Assert-Equal $generatedText ([System.IO.File]::ReadAllText($generated)) 'Repeated reconcile changed an already-migrated generated file'

    # Variable interpolation cannot be migrated safely: the file is preserved
    # byte-for-byte and reconciliation still succeeds (never blocks a start).
    $interpolated = "services:`r`n  worker0:`r`n    image: sogni/comfy-worker:1.0.166`r`n    environment:`r`n      - NVIDIA_DRIVER_CAPABILITIES=`${SOGNI_CAPS}`r`n"
    [System.IO.File]::WriteAllText($generated, $interpolated)
    $result = Invoke-Selector @('-Action', 'Reconcile', '-InstallerDir', $TestRoot)
    if ($result.exitCode -ne 0) { throw 'Reconciliation failed outright on an unsupported Compose file' }
    Assert-Equal $interpolated ([System.IO.File]::ReadAllText($generated)) 'Interpolated capability value was rewritten'
    Remove-Item -LiteralPath $generated -Force

    # A non-managed image is never migrated.
    $foreign = "services:`r`n  server:`r`n    image: other/image:latest`r`n"
    [System.IO.File]::WriteAllText($compose, $foreign)
    $result = Invoke-Selector @('-Action', 'Reconcile', '-ComposeFile', $compose, '-InstallerDir', $TestRoot)
    if ($result.exitCode -ne 0) { throw 'Reconciliation command failed on a non-managed Compose file' }
    Assert-Equal $foreign ([System.IO.File]::ReadAllText($compose)) 'Non-managed Compose file was modified'

    # The migration must be purely ADDITIVE at the byte level: on a file with
    # mixed CRLF/LF endings, untouched lines keep their original terminator
    # rather than being normalized. Regression from the 1.0.165 validation
    # against a real production Compose file that had one stray bare-LF line.
    $mixed = "services:`r`n  server:`r`n    image: sogni/comfy-worker-cu13:latest`n    restart: unless-stopped`r`n    volumes:`r`n      - ./data:/data`r`n"
    [System.IO.File]::WriteAllText($compose, $mixed)
    $result = Invoke-Selector @('-Action', 'Reconcile', '-ComposeFile', $compose, '-InstallerDir', $TestRoot)
    if ($result.exitCode -ne 0) { throw 'Mixed-line-ending reconciliation command failed' }
    $mixedAfter = [System.IO.File]::ReadAllText($compose)
    $expected = $mixed + "    environment:`r`n      - NVIDIA_DRIVER_CAPABILITIES=compute,utility,ngx`r`n"
    Assert-Equal $expected $mixedAfter 'Migration was not byte-exact additive on a mixed-line-ending file'

    # A file with no trailing newline must not gain or lose one beyond the
    # separator the appended lines require.
    $noTrailing = "services:`n  server:`n    image: sogni/comfy-worker-cu13:latest"
    [System.IO.File]::WriteAllText($compose, $noTrailing)
    $result = Invoke-Selector @('-Action', 'Reconcile', '-ComposeFile', $compose, '-InstallerDir', $TestRoot)
    if ($result.exitCode -ne 0) { throw 'No-trailing-newline reconciliation command failed' }
    $expectedNoTrailing = $noTrailing + "`n    environment:`n      - NVIDIA_DRIVER_CAPABILITIES=compute,utility,ngx"
    Assert-Equal $expectedNoTrailing ([System.IO.File]::ReadAllText($compose)) 'Migration mishandled a file without a trailing newline'

    # A staged migration rejected by docker compose config is rolled back,
    # leaves no staging files behind, and does not fail the reconcile.
    $rollbackBody = "services:`r`n  server:`r`n    image: sogni/comfy-worker:1.0.166`r`n"
    [System.IO.File]::WriteAllText($compose, $rollbackBody)
    $env:MOCK_DOCKER_CONFIG_FAIL = '1'
    try {
        $result = Invoke-Selector @('-Action', 'Reconcile', '-ComposeFile', $compose, '-InstallerDir', $TestRoot)
    } finally {
        $env:MOCK_DOCKER_CONFIG_FAIL = $null
    }
    if ($result.exitCode -ne 0) { throw 'Reconciliation failed outright when staged validation was rejected' }
    Assert-Equal $rollbackBody ([System.IO.File]::ReadAllText($compose)) 'Rejected staged migration modified the Compose file'
    $leftovers = @(Get-ChildItem -Path $TestRoot -Filter '.sogni-compose-*' -Force -ErrorAction SilentlyContinue)
    if ($leftovers.Count -ne 0) { throw 'Staged Compose files were left behind after rejection' }

    Write-Host 'PASS: Windows CUDA 13 worker image selection and Compose reconciliation'
} finally {
    if ($null -ne $oldPath) { $env:PATH = $oldPath }
    $env:PROCESSOR_ARCHITECTURE = $oldProcessorArchitecture
    $env:PROCESSOR_ARCHITEW6432 = $oldProcessorArchitecture6432
    Remove-Item -LiteralPath $TestRoot -Recurse -Force -ErrorAction SilentlyContinue
}
