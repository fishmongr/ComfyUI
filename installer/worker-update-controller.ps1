param(
    [ValidateRange(0, 86400)]
    [int]$IntervalSeconds = 900,
    [ValidateRange(1, 60)]
    [int]$PollIntervalSeconds = 2,
    [ValidateRange(0, 20)]
    [int]$PullRetries = 2,
    [ValidateRange(0, 3600)]
    [int]$PullRetrySleepSeconds = 10,
    [ValidateRange(0, [int]::MaxValue)]
    [int]$MaxChecks = 0,
    [ValidateRange(1, 60)]
    [int]$HostTtlSeconds = 15,
    [ValidateRange(1, 3600)]
    [int]$MessageTtlSeconds = 3600,
    [ValidateRange(1, 3600)]
    [int]$DrainTimeoutSeconds = 3540,
    [ValidateRange(1, 60)]
    [int]$DrainPollSeconds = 2,
    [ValidateRange(0, [int]::MaxValue)]
    [int]$CheckerPid = 0,
    [ValidateRange(1, 3600)]
    [int]$LifecycleLockTimeoutSeconds = 300,
    [string]$InstallerDir = $PSScriptRoot
)

$ErrorActionPreference = 'Stop'
$ProtocolVersion = 2
$ControlDir = '/run/sogni-managed-upgrade'
$HostFile = "$ControlDir/host.json"
$RequestFile = "$ControlDir/request.json"
$CommandFile = "$ControlDir/command.json"
$AckFile = "$ControlDir/ack.json"
$ClockSkewMarginSeconds = 5
$V2MinimumVersion = [version]'1.0.162'
# The LLM worker is built from its own repository and carries its own version
# line, so one shared floor cannot gate both products: sogni-llm-worker 1.0.13
# is the first release that implements the v2 drain protocol, and comparing it
# against the Comfy floor would leave every LLM worker permanently untouched.
$LlmV2MinimumVersion = [version]'1.0.13'
$LegacyMigrationVersion = '1.0.161'
$LegacyMigrationImageId = 'sha256:57ae4ab96b1d941f787e3a63a6d6adbf6d8ca08cc829621ee4406b5b77b0e607'
$LegacyMigrationRepoDigest = 'sha256:1575fd19b412a6ebdb6899aa295705e77cb51dd489949199fd8d72d16b74ef1f'
$script:WorkerServices = @()
$script:CheckerId = ''
$script:ComposePrefix = @()
$script:TerminalRequests = New-Object 'System.Collections.Generic.HashSet[string]'
$script:CheckerPid = if ($CheckerPid -gt 0) { $CheckerPid } else { $PID }
$script:StopRequestPath = ''
$script:ObservedStopRequestId = ''
$script:UpdaterMutex = $null
$script:UpdaterMutexHeld = $false
$script:LifecycleMutex = $null
$script:LifecycleMutexHeld = $false

function Write-UpdaterLog([string]$Message) {
    Write-Host "[$([DateTime]::Now.ToString('yyyy-MM-dd HH:mm:ss'))] $Message"
}

function New-SecureHex([int]$ByteCount = 32) {
    $bytes = New-Object byte[] $ByteCount
    $generator = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try {
        $generator.GetBytes($bytes)
    } finally {
        $generator.Dispose()
    }
    return -join ($bytes | ForEach-Object { $_.ToString('x2') })
}

function Get-NowMilliseconds {
    return [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
}

function Get-MutexName([string]$Purpose, [string]$Path) {
    $normalized = [System.IO.Path]::GetFullPath($Path).TrimEnd('\').ToLowerInvariant()
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try { $hash = $sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($normalized)) }
    finally { $sha.Dispose() }
    $hex = -join ($hash | ForEach-Object { $_.ToString('x2') })
    return "Global\SogniFastWorker-$Purpose-$hex"
}

function New-InstallerMutex([string]$Purpose, [string]$Path) {
    $name = Get-MutexName $Purpose $Path
    $security = [System.Security.AccessControl.MutexSecurity]::new()
    $security.SetAccessRuleProtection($true, $false)
    $fullControl = [System.Security.AccessControl.MutexRights]::FullControl
    $coordinate = [System.Security.AccessControl.MutexRights]::Synchronize -bor [System.Security.AccessControl.MutexRights]::Modify
    $allow = [System.Security.AccessControl.AccessControlType]::Allow
    $currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
    $localSystem = [System.Security.Principal.SecurityIdentifier]::new('S-1-5-18')
    $authenticatedUsers = [System.Security.Principal.SecurityIdentifier]::new('S-1-5-11')
    $security.AddAccessRule([System.Security.AccessControl.MutexAccessRule]::new($currentUser, $fullControl, $allow))
    $security.AddAccessRule([System.Security.AccessControl.MutexAccessRule]::new($localSystem, $fullControl, $allow))
    $security.AddAccessRule([System.Security.AccessControl.MutexAccessRule]::new($authenticatedUsers, $coordinate, $allow))

    $createdNew = $false
    try {
        return [System.Threading.Mutex]::new($false, $name, [ref]$createdNew, $security)
    } catch [System.UnauthorizedAccessException] {
        return [System.Threading.Mutex]::OpenExisting($name, $coordinate)
    }
}

function Wait-Mutex([System.Threading.Mutex]$Mutex, [int]$Milliseconds) {
    try { return $Mutex.WaitOne($Milliseconds) }
    catch [System.Threading.AbandonedMutexException] { return $true }
}

function Read-StopRequest {
    if ([string]::IsNullOrWhiteSpace($script:StopRequestPath) -or
        -not (Test-Path -LiteralPath $script:StopRequestPath -PathType Leaf)) { return $null }
    try {
        $item = Get-Item -LiteralPath $script:StopRequestPath -Force
        if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0 -or $item.Length -gt 4096) { return $null }
        $value = Get-Content -LiteralPath $script:StopRequestPath -Raw | ConvertFrom-Json
        $now = Get-NowMilliseconds
        if ($value.protocol -ne 1 -or [int64]$value.checkerPid -ne $script:CheckerPid -or
            [string]$value.requestId -notmatch '^[a-f0-9]{64}$' -or
            [int64]$value.requestedAt -gt ($now + 5000) -or
            [int64]$value.requestedAt -lt ($now - 3600000)) { return $null }
        return $value
    } catch { return $null }
}

function Test-StopRequested {
    $request = Read-StopRequest
    if ($null -eq $request) { return $false }
    $script:ObservedStopRequestId = [string]$request.requestId
    return $true
}

function Remove-ObservedStopRequest {
    if ([string]::IsNullOrWhiteSpace($script:ObservedStopRequestId)) { return }
    $request = Read-StopRequest
    if ($null -ne $request -and [string]$request.requestId -ceq $script:ObservedStopRequestId) {
        Remove-Item -LiteralPath $script:StopRequestPath -Force -ErrorAction SilentlyContinue
    }
}

function Enter-ControllerLocks([string]$ResolvedInstaller) {
    $script:StopRequestPath = Join-Path $ResolvedInstaller '.worker-update-checker.stop.json'
    $script:UpdaterMutex = New-InstallerMutex 'Updater' $ResolvedInstaller
    if (-not (Wait-Mutex $script:UpdaterMutex 0)) {
        Write-UpdaterLog 'Another update controller owns this installer; exiting'
        return $false
    }
    $script:UpdaterMutexHeld = $true
    foreach ($name in @('.update-checker.lock', '.worker-update-checker.pid')) {
        $destination = Join-Path $ResolvedInstaller $name
        $temporary = "$destination.tmp.$PID.$($script:CheckerPid)"
        [System.IO.File]::WriteAllText($temporary, [string]$script:CheckerPid, (New-Object System.Text.UTF8Encoding($false)))
        try { Move-Item -LiteralPath $temporary -Destination $destination -Force }
        finally { Remove-Item -LiteralPath $temporary -Force -ErrorAction SilentlyContinue }
    }
    $script:LifecycleMutex = New-InstallerMutex 'Lifecycle' $ResolvedInstaller
    $deadline = [DateTime]::UtcNow.AddSeconds($LifecycleLockTimeoutSeconds)
    while (-not (Wait-Mutex $script:LifecycleMutex 250)) {
        if (Test-StopRequested) {
            Write-UpdaterLog 'Cooperative lifecycle stop requested before Docker work; exiting'
            return $false
        }
        if ([DateTime]::UtcNow -ge $deadline) {
            throw "Could not acquire lifecycle ownership within $LifecycleLockTimeoutSeconds seconds"
        }
    }
    $script:LifecycleMutexHeld = $true
    return $true
}

function Exit-ControllerLocks {
    Remove-ObservedStopRequest
    if ($script:LifecycleMutexHeld) {
        try { $script:LifecycleMutex.ReleaseMutex() } catch {}
        $script:LifecycleMutexHeld = $false
    }
    if ($null -ne $script:LifecycleMutex) { $script:LifecycleMutex.Dispose(); $script:LifecycleMutex = $null }
    if ($script:UpdaterMutexHeld) {
        try { $script:UpdaterMutex.ReleaseMutex() } catch {}
        $script:UpdaterMutexHeld = $false
    }
    if ($null -ne $script:UpdaterMutex) { $script:UpdaterMutex.Dispose(); $script:UpdaterMutex = $null }
}

function Resolve-ComposeContext {
    $resolvedInstaller = [System.IO.Path]::GetFullPath($InstallerDir)
    if (-not (Test-Path -LiteralPath $resolvedInstaller -PathType Container)) {
        throw "Installer directory does not exist: $resolvedInstaller"
    }
    Set-Location -LiteralPath $resolvedInstaller

    $requested = $env:SOGNI_WORKER_COMPOSE_FILE
    if (-not [string]::IsNullOrWhiteSpace($requested)) {
        if (-not [System.IO.Path]::IsPathRooted($requested)) {
            $requested = Join-Path $resolvedInstaller $requested
        }
        $requested = [System.IO.Path]::GetFullPath($requested)
        if (-not (Test-Path -LiteralPath $requested -PathType Leaf)) {
            throw "Compose file not found: $requested"
        }
        $script:ComposePrefix = @('compose', '--project-directory', $resolvedInstaller, '-f', $requested)
        return
    }

    if (-not [string]::IsNullOrWhiteSpace($env:COMPOSE_FILE)) {
        # Docker Compose owns parsing of its platform-specific multi-file value.
        $script:ComposePrefix = @('compose', '--project-directory', $resolvedInstaller)
        return
    }

    $generated = @(@('docker-compose-generated.yml', 'docker-compose-generated.yaml') |
        ForEach-Object { Join-Path $resolvedInstaller $_ } |
        Where-Object { Test-Path -LiteralPath $_ -PathType Leaf })
    if ($generated.Count -gt 1) {
        throw 'Both docker-compose-generated.yml and docker-compose-generated.yaml exist'
    }
    if ($generated.Count -eq 1) {
        $script:ComposePrefix = @('compose', '--project-directory', $resolvedInstaller, '-f', $generated[0])
        return
    }

    $standard = @(@('docker-compose.yaml', 'docker-compose.yml') |
        ForEach-Object { Join-Path $resolvedInstaller $_ } |
        Where-Object { Test-Path -LiteralPath $_ -PathType Leaf })
    if ($standard.Count -gt 1) {
        throw 'Both docker-compose.yaml and docker-compose.yml exist'
    }
    if ($standard.Count -eq 0) {
        throw "No worker Compose file found in $resolvedInstaller"
    }
    $script:ComposePrefix = @('compose', '--project-directory', $resolvedInstaller, '-f', $standard[0])
}

function Invoke-DockerLines([string[]]$Arguments, [switch]$AllowFailure) {
    $output = @(& docker @Arguments 2>$null)
    $exitCode = $LASTEXITCODE
    if ($exitCode -ne 0 -and -not $AllowFailure) {
        throw "Docker command failed with exit code $exitCode"
    }
    return @($output | ForEach-Object { ([string]$_).Trim() } | Where-Object { $_ -ne '' })
}

function Invoke-ComposeLines([string[]]$Arguments, [switch]$AllowFailure) {
    return Invoke-DockerLines -Arguments @($script:ComposePrefix + $Arguments) -AllowFailure:$AllowFailure
}

function Get-ComposeServiceImage([string]$Service) {
    $jsonLines = @(Invoke-ComposeLines -Arguments @('config', '--format', 'json') -AllowFailure)
    if ($jsonLines.Count -eq 0) { return $null }
    try {
        $configuration = ($jsonLines -join "`n") | ConvertFrom-Json
        $serviceProperty = @($configuration.services.PSObject.Properties | Where-Object { $_.Name -ceq $Service })
        if ($serviceProperty.Count -ne 1) { return $null }
        $image = [string]$serviceProperty[0].Value.image
        if ([string]::IsNullOrWhiteSpace($image)) { return $null }
        return $image.Trim()
    } catch {
        return $null
    }
}

function Get-ContainerForService([string]$Service) {
    $ids = @(Invoke-ComposeLines -Arguments @('ps', '--status', 'running', '-q', $Service) -AllowFailure)
    if ($ids.Count -ne 1) {
        return $null
    }
    $fullId = @(Invoke-DockerLines -Arguments @('inspect', '-f', '{{.Id}}', $ids[0]) -AllowFailure)
    $labelsJson = @(Invoke-DockerLines -Arguments @('inspect', '-f', '{{json .Config.Labels}}', $ids[0]) -AllowFailure)
    if ($fullId.Count -ne 1 -or $fullId[0] -notmatch '^[a-f0-9]{64}$' -or $labelsJson.Count -ne 1) {
        return $null
    }
    try {
        $labels = $labelsJson[0] | ConvertFrom-Json
    } catch {
        return $null
    }
    $composeService = $labels.PSObject.Properties['com.docker.compose.service']
    if ($null -eq $composeService -or [string]$composeService.Value -cne $Service) {
        return $null
    }
    return $fullId[0]
}

$AtomicWriteScript = @'
const fs = require("fs");
const path = require("path");
const operation = process.argv[1];
const destination = process.argv[2];
if (operation !== "managed-write" || !destination.startsWith("/run/sogni-managed-upgrade/")) process.exit(64);
const directory = path.dirname(destination);
fs.mkdirSync(directory, {recursive: true, mode: 0o700});
const directoryStat = fs.lstatSync(directory);
if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) process.exit(65);
fs.chmodSync(directory, 0o700);
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => { input += chunk; if (input.length > 8192) process.exit(66); });
process.stdin.on("end", () => {
  JSON.parse(input);
  const temporary = `${destination}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(temporary, input, {encoding: "utf8", mode: 0o600, flag: "wx"});
  try { fs.renameSync(temporary, destination); fs.chmodSync(destination, 0o600); }
  finally { try { fs.unlinkSync(temporary); } catch {} }
});
'@

function Write-ContainerJson([string]$ContainerId, [string]$Destination, [hashtable]$Value) {
    $payload = $Value | ConvertTo-Json -Compress -Depth 4
    $payload | & docker exec -i $ContainerId node -e $AtomicWriteScript managed-write $Destination *> $null
    if ($LASTEXITCODE -ne 0) {
        throw "Could not atomically write managed-upgrade control to container $ContainerId"
    }
}

function Publish-Host([string]$Service, [string]$ContainerId) {
    $now = Get-NowMilliseconds
    Write-ContainerJson -ContainerId $ContainerId -Destination $HostFile -Value @{
        protocol = $ProtocolVersion
        containerId = $ContainerId
        service = $Service
        checkerId = $script:CheckerId
        publishedAt = $now
        expiresAt = $now + ($HostTtlSeconds * 1000)
    }
}

function Publish-AllHosts {
    $success = $true
    foreach ($service in $script:WorkerServices) {
        $containerId = Get-ContainerForService $service
        if ($null -eq $containerId) { continue }
        try { Publish-Host $service $containerId }
        catch {
            $success = $false
            Write-UpdaterLog "Could not publish managed-upgrade liveness to $service"
        }
    }
    return $success
}

$ReadRequestScript = @'
const fs = require("fs");
const [operation, file, expectedContainer, expectedService, expectedChecker] = process.argv.slice(1);
if (operation !== "managed-read-request") process.exit(64);
let value;
try { value = JSON.parse(fs.readFileSync(file, "utf8")); } catch { process.exit(1); }
const now = Date.now();
if (value.protocol !== 2 || value.containerId !== expectedContainer || value.service !== expectedService || value.checkerId !== expectedChecker) process.exit(2);
if (!/^[a-f0-9]{64}$/.test(value.nonce) || !/^[0-9A-Za-z._+-]{1,64}$/.test(value.targetVersion) || !/^sha256:[a-f0-9]{64}$/.test(value.targetDigest)) process.exit(3);
if (!Number.isSafeInteger(value.requestedAt) || !Number.isSafeInteger(value.expiresAt) || value.requestedAt > now + 5000 || value.expiresAt < now || value.expiresAt - value.requestedAt > 3600000) process.exit(4);
process.stdout.write(`${value.nonce}\t${value.targetVersion}\t${value.targetDigest}`);
'@

function Read-Request([string]$Service, [string]$ContainerId) {
    $output = @(& docker exec $ContainerId node -e $ReadRequestScript managed-read-request $RequestFile $ContainerId $Service $script:CheckerId 2>$null)
    if ($LASTEXITCODE -ne 0 -or $output.Count -ne 1) { return $null }
    $fields = ([string]$output[0]).Trim().Split("`t")
    if ($fields.Count -ne 3 -or $fields[0] -notmatch '^[a-f0-9]{64}$' -or
        $fields[1] -notmatch '^[0-9A-Za-z._+-]{1,64}$' -or
        $fields[2] -notmatch '^sha256:[a-f0-9]{64}$') { return $null }
    return @{ nonce = $fields[0]; targetVersion = $fields[1]; targetDigest = $fields[2] }
}

function Write-Command(
    [string]$Service,
    [string]$ContainerId,
    [hashtable]$Target,
    [ValidateSet('drain', 'cancel')][string]$Action,
    [ValidateSet('image-changed', 'updater-stopping', 'pull-failed', 'target-unavailable', 'digest-mismatch', 'no-change', 'container-changed', 'drain-timeout', 'recreate-failed')][string]$Reason,
    [string]$DesiredImageId = ''
) {
    $now = Get-NowMilliseconds
    $value = @{
        protocol = $ProtocolVersion
        containerId = $ContainerId
        service = $Service
        checkerId = $script:CheckerId
        nonce = $Target.nonce
        targetVersion = $Target.targetVersion
        targetDigest = $Target.targetDigest
        action = $Action
        reason = $Reason
        issuedAt = $now
        expiresAt = $now + ($MessageTtlSeconds * 1000)
    }
    if (-not [string]::IsNullOrWhiteSpace($DesiredImageId)) {
        if ($DesiredImageId -notmatch '^sha256:[a-f0-9]{64}$') { throw 'Invalid desired image ID' }
        $value.desiredImageId = $DesiredImageId
    }
    Write-ContainerJson -ContainerId $ContainerId -Destination $CommandFile -Value $value
    if ($Action -eq 'cancel') {
        $null = $script:TerminalRequests.Add("${ContainerId}:$($Target.nonce)")
    }
}

$ReadAckScript = @'
const fs = require("fs");
const [operation, file, expectedContainer, expectedService, expectedChecker, expectedNonce, expectedVersion, expectedDigest] = process.argv.slice(1);
if (operation !== "managed-read-ack") process.exit(64);
let value;
try { value = JSON.parse(fs.readFileSync(file, "utf8")); } catch { process.exit(1); }
const now = Date.now();
if (value.protocol !== 2 || value.containerId !== expectedContainer || value.service !== expectedService || value.checkerId !== expectedChecker || value.nonce !== expectedNonce || value.targetVersion !== expectedVersion || value.targetDigest !== expectedDigest) process.exit(2);
if (!new Set(["drained", "cancelled"]).has(value.state)) process.exit(3);
if (!Number.isSafeInteger(value.acknowledgedAt) || !Number.isSafeInteger(value.expiresAt) || value.acknowledgedAt > now + 5000 || value.expiresAt < now || value.expiresAt - value.acknowledgedAt > 3600000) process.exit(4);
process.stdout.write(value.state);
'@

function Read-Ack([string]$Service, [string]$ContainerId, [hashtable]$Target) {
    $output = @(& docker exec $ContainerId node -e $ReadAckScript managed-read-ack $AckFile $ContainerId $Service $script:CheckerId $Target.nonce $Target.targetVersion $Target.targetDigest 2>$null)
    if ($LASTEXITCODE -ne 0 -or $output.Count -ne 1) { return $null }
    $state = ([string]$output[0]).Trim()
    if ($state -notin @('drained', 'cancelled')) { return $null }
    return $state
}

function Cancel-Request([string]$Service, [string]$ContainerId, [string]$Reason) {
    $request = Read-Request $Service $ContainerId
    if ($null -ne $request -and -not $script:TerminalRequests.Contains("${ContainerId}:$($request.nonce)")) {
        Write-Command $Service $ContainerId $request cancel $Reason
    }
}

function Cancel-AllRequests([string]$Reason) {
    if ([string]::IsNullOrWhiteSpace($script:CheckerId)) { return }
    foreach ($service in $script:WorkerServices) {
        $containerId = Get-ContainerForService $service
        if ($null -eq $containerId) { continue }
        try { Cancel-Request $service $containerId $Reason } catch {}
    }
}

function Get-UniqueRepoDigest([string]$ImageReference) {
    $repoDigests = @(Invoke-DockerLines -Arguments @('image', 'inspect', $ImageReference, '-f', '{{range .RepoDigests}}{{println .}}{{end}}') -AllowFailure)
    $digests = @($repoDigests | ForEach-Object {
        if ($_ -match '@(sha256:[a-f0-9]{64})$') { $Matches[1] }
    } | Sort-Object -Unique)
    if ($digests.Count -ne 1) { return $null }
    return $digests[0]
}

# The package name is reported separately from the version, and a manifest that
# omits it still yields a usable version. Tying the two together would make the
# 1.0.161 legacy allowlist -- which matches on version, image id and digest --
# depend on a field that image was never verified to carry.
# Worker images install to different roots -- the Comfy worker to /opt/comfy and
# the LLM worker to /opt/llm -- so the manifest is resolved by probing both
# rather than by assuming one. The package name comes back with the version
# because the two products version independently and cannot share a floor.
function ConvertTo-WorkerIdentity([string]$Text) {
    if ([string]::IsNullOrEmpty($Text)) { return $null }
    if ($Text -notmatch "^([A-Za-z0-9._-]{0,64})`t(\d+\.\d+\.\d+)\s*$") { return $null }
    return @{ Product = $Matches[1]; Version = $Matches[2] }
}

# An unknown package name has no known drain floor, so it is refused rather than
# guessed at: recreating a worker that cannot drain aborts its in-flight jobs.
function Get-WorkerMinimumVersion($Identity) {
    if ($null -eq $Identity) { return $null }
    switch ($Identity.Product) {
        'comfy-worker' { return $V2MinimumVersion }
        'sogni-llm-worker' { return $LlmV2MinimumVersion }
        default { return $null }
    }
}

function Get-WorkerIdentity([string]$ContainerId) {
    $scriptText = @'
const operation = process.argv[1];
if (operation !== "managed-worker-version") process.exit(64);
const manifests = ["/opt/comfy/worker/package.json", "/opt/llm/worker/package.json"];
for (const manifest of manifests) {
  let loaded;
  try { loaded = require(manifest); } catch (error) { continue; }
  if (typeof loaded.version !== "string") continue;
  process.stdout.write((typeof loaded.name === "string" ? loaded.name : "") + "\t" + loaded.version);
  process.exit(0);
}
process.exit(1);
'@
    $output = @(& docker exec $ContainerId node -e $scriptText managed-worker-version 2>$null)
    if ($LASTEXITCODE -ne 0 -or $output.Count -ne 1) { return $null }
    return ConvertTo-WorkerIdentity ([string]$output[0])
}

function Get-WorkerVersion([string]$ContainerId) {
    $identity = Get-WorkerIdentity $ContainerId
    if ($null -eq $identity) { return $null }
    return $identity.Version
}

function Get-ImageWorkerIdentity([string]$ImageId) {
    if ($ImageId -notmatch '^sha256:[a-f0-9]{64}$') { return $null }
    $scriptText = @'
const operation = process.argv[1];
if (operation !== "managed-target-version") process.exit(64);
const manifests = ["/opt/comfy/worker/package.json", "/opt/llm/worker/package.json"];
for (const manifest of manifests) {
  let loaded;
  try { loaded = require(manifest); } catch (error) { continue; }
  if (typeof loaded.version !== "string") continue;
  process.stdout.write((typeof loaded.name === "string" ? loaded.name : "") + "\t" + loaded.version);
  process.exit(0);
}
process.exit(1);
'@
    $output = @(& docker run --rm --entrypoint node $ImageId -e $scriptText managed-target-version 2>$null)
    if ($LASTEXITCODE -ne 0 -or $output.Count -ne 1) { return $null }
    return ConvertTo-WorkerIdentity ([string]$output[0])
}

function Invoke-AllowlistedLegacyRecreate(
    [string]$Service,
    [string]$ContainerId,
    [string]$DesiredImageId,
    [string]$TargetDigest
) {
    $imageRef = @(Get-ComposeServiceImage $Service)
    $liveImageId = @(Invoke-DockerLines -Arguments @('inspect', '-f', '{{.Image}}', $ContainerId) -AllowFailure)
    $liveVersion = Get-WorkerVersion $ContainerId
    $liveDigest = if ($liveImageId.Count -eq 1) { Get-UniqueRepoDigest $liveImageId[0] } else { $null }
    $targetIdentity = Get-ImageWorkerIdentity $DesiredImageId
    $targetVersion = if ($null -ne $targetIdentity) { $targetIdentity.Version } else { $null }
    $targetMinimum = Get-WorkerMinimumVersion $targetIdentity
    [version]$parsedTargetVersion = $null
    $currentDesiredImage = @()
    if ($imageRef.Count -eq 1) {
        $currentDesiredImage = @(Invoke-DockerLines -Arguments @('image', 'inspect', $imageRef[0], '-f', '{{.Id}}') -AllowFailure)
    }
    $currentDesiredDigest = if ($imageRef.Count -eq 1) { Get-UniqueRepoDigest $imageRef[0] } else { $null }
    $resolvedContainerId = Get-ContainerForService $Service
    if ($resolvedContainerId -cne $ContainerId -or $liveVersion -cne $LegacyMigrationVersion -or
        $liveImageId.Count -ne 1 -or $liveImageId[0] -cne $LegacyMigrationImageId -or
        $liveDigest -cne $LegacyMigrationRepoDigest -or $currentDesiredImage.Count -ne 1 -or
        $currentDesiredImage[0] -cne $DesiredImageId -or $currentDesiredDigest -cne $TargetDigest -or
        $null -eq $targetVersion -or $null -eq $targetMinimum -or
        -not [version]::TryParse($targetVersion, [ref]$parsedTargetVersion) -or
        $parsedTargetVersion -lt $targetMinimum) {
        Write-UpdaterLog "Legacy migration identity changed for $Service; leaving it untouched (container=$resolvedContainerId expectedContainer=$ContainerId version=$liveVersion liveDigest=$liveDigest targetVersion=$targetVersion desiredImage=$($currentDesiredImage -join ',') targetImage=$DesiredImageId desiredDigest=$currentDesiredDigest targetDigest=$TargetDigest)"
        return $false
    }

    Write-UpdaterLog "Worker service $Service is verified published $LegacyMigrationVersion; performing its one-time migration to the v2 upgrade protocol"
    try {
        Invoke-ComposeLines -Arguments @('up', '-d', '--pull', 'never', '--force-recreate', '--no-deps', $Service) | Out-Null
        $recreatedId = Get-ContainerForService $Service
        $recreatedImage = @()
        if ($null -ne $recreatedId) {
            $recreatedImage = @(Invoke-DockerLines -Arguments @('inspect', '-f', '{{.Image}}', $recreatedId) -AllowFailure)
        }
        $recreatedDigest = if ($imageRef.Count -eq 1) { Get-UniqueRepoDigest $imageRef[0] } else { $null }
        if ($null -eq $recreatedId -or $recreatedId -ceq $ContainerId -or $recreatedImage.Count -ne 1 -or
            $recreatedImage[0] -cne $DesiredImageId -or $recreatedDigest -cne $TargetDigest) {
            throw 'Compose returned success, but the migrated container did not use the verified image'
        }
        Write-UpdaterLog "Worker service $Service migrated from $LegacyMigrationVersion to the verified target image"
        return $true
    } catch {
        Write-UpdaterLog "Failed to migrate legacy worker service ${Service}: $($_.Exception.Message)"
        return $false
    }
}

function Wait-ForDrain([string]$Service, [string]$ContainerId, [hashtable]$Target) {
    $timer = [System.Diagnostics.Stopwatch]::StartNew()
    do {
        $currentId = Get-ContainerForService $Service
        if ($currentId -cne $ContainerId) {
            try { Write-Command $Service $ContainerId $Target cancel container-changed } catch {}
            return $false
        }
        if (Test-StopRequested) {
            try { Write-Command $Service $ContainerId $Target cancel updater-stopping } catch {}
            return $false
        }
        try {
            if (-not (Publish-AllHosts)) { throw 'Could not refresh every worker liveness descriptor' }
        }
        catch {
            try { Write-Command $Service $ContainerId $Target cancel updater-stopping } catch {}
            return $false
        }
        $state = Read-Ack $Service $ContainerId $Target
        if ($state -eq 'drained') { return $true }
        if ($state -eq 'cancelled') { return $false }
        if ($timer.Elapsed.TotalSeconds -ge $DrainTimeoutSeconds) { break }
        Start-Sleep -Seconds $DrainPollSeconds
    } while ($true)
    try { Write-Command $Service $ContainerId $Target cancel drain-timeout } catch {}
    return $false
}

function Process-Service([string]$Service) {
    if (Test-StopRequested) { return }
    $allIds = @(Invoke-ComposeLines -Arguments @('ps', '--all', '-q', $Service) -AllowFailure)
    $containerId = Get-ContainerForService $Service
    if ($null -eq $containerId) {
        if ($allIds.Count -gt 1) {
            Write-UpdaterLog "Worker service $Service does not resolve to exactly one container; refusing automatic mutation"
            return
        }
        Write-UpdaterLog "Worker service $Service is missing or stopped; starting only that service"
        Invoke-ComposeLines -Arguments @('up', '-d', '--pull', 'never', '--force-recreate', '--no-deps', $Service) | Out-Null
        return
    }

    try { Publish-Host $Service $containerId }
    catch { Write-UpdaterLog "Managed upgrade liveness failed for $Service; leaving it unchanged"; return }
    $request = Read-Request $Service $containerId
    $imageRef = @(Get-ComposeServiceImage $Service)
    $containerImage = @(Invoke-DockerLines -Arguments @('inspect', '-f', '{{.Image}}', $containerId) -AllowFailure)
    if ($imageRef.Count -ne 1 -or $containerImage.Count -ne 1) {
        if ($null -ne $request) { try { Write-Command $Service $containerId $request cancel target-unavailable } catch {} }
        return
    }
    $desiredImage = @(Invoke-DockerLines -Arguments @('image', 'inspect', $imageRef[0], '-f', '{{.Id}}') -AllowFailure)
    $desiredDigest = Get-UniqueRepoDigest $imageRef[0]
    if ($containerImage[0] -notmatch '^sha256:[a-f0-9]{64}$' -or $desiredImage.Count -ne 1 -or
        $desiredImage[0] -notmatch '^sha256:[a-f0-9]{64}$' -or $null -eq $desiredDigest) {
        Write-UpdaterLog "Could not resolve a unique trusted target image for $Service; leaving it unchanged"
        if ($null -ne $request) { try { Write-Command $Service $containerId $request cancel target-unavailable } catch {} }
        return
    }

    if ($null -ne $request) {
        $target = $request
        if ($target.targetDigest -cne $desiredDigest) {
            Write-UpdaterLog "Requested digest for $Service is not the digest pulled for its Compose image"
            Write-Command $Service $containerId $target cancel digest-mismatch $desiredImage[0]
            return
        }
    } else {
        $target = @{ nonce = New-SecureHex; targetVersion = 'managed'; targetDigest = $desiredDigest }
    }

    if ($containerImage[0] -ceq $desiredImage[0]) {
        if ($null -ne $request) { Write-Command $Service $containerId $target cancel no-change $desiredImage[0] }
        Write-UpdaterLog "Worker service $Service already uses the desired image"
        return
    }

    $workerIdentity = Get-WorkerIdentity $containerId
    $workerVersion = if ($null -ne $workerIdentity) { $workerIdentity.Version } else { $null }
    $workerMinimum = Get-WorkerMinimumVersion $workerIdentity
    $liveDigest = Get-UniqueRepoDigest $containerImage[0]
    if ($workerVersion -ceq $LegacyMigrationVersion -and $containerImage[0] -ceq $LegacyMigrationImageId -and
        $liveDigest -ceq $LegacyMigrationRepoDigest) {
        $null = Invoke-AllowlistedLegacyRecreate $Service $containerId $desiredImage[0] $desiredDigest
        return
    }
    [version]$parsedVersion = $null
    if ($null -eq $workerVersion -or $null -eq $workerMinimum -or
        -not [version]::TryParse($workerVersion, [ref]$parsedVersion) -or $parsedVersion -lt $workerMinimum) {
        Write-UpdaterLog "Worker service $Service does not have the v2 drain protocol and is not the exact allowlisted $LegacyMigrationVersion image; leaving it untouched"
        return
    }

    Write-UpdaterLog "Worker service $Service has a verified image update; requesting a safe drain"
    Write-Command $Service $containerId $target drain image-changed $desiredImage[0]
    if (-not (Wait-ForDrain $Service $containerId $target)) {
        Write-UpdaterLog "Worker service $Service did not acknowledge a safe drain; leaving it unchanged"
        return
    }

    if ((Get-ContainerForService $Service) -cne $containerId) {
        try { Write-Command $Service $containerId $target cancel container-changed } catch {}
        return
    }
    $currentDesiredImage = @(Invoke-DockerLines -Arguments @('image', 'inspect', $imageRef[0], '-f', '{{.Id}}') -AllowFailure)
    $currentDesiredDigest = Get-UniqueRepoDigest $imageRef[0]
    if ($currentDesiredImage.Count -ne 1 -or $currentDesiredImage[0] -cne $desiredImage[0] -or $currentDesiredDigest -cne $target.targetDigest) {
        Write-Command $Service $containerId $target cancel digest-mismatch $desiredImage[0]
        Write-UpdaterLog "Verified target image changed while $Service was draining; leaving it unchanged"
        return
    }
    try {
        Invoke-ComposeLines -Arguments @('up', '-d', '--pull', 'never', '--force-recreate', '--no-deps', $Service) | Out-Null
        $recreatedId = Get-ContainerForService $Service
        $recreatedImage = @()
        if ($null -ne $recreatedId) {
            $recreatedImage = @(Invoke-DockerLines -Arguments @('inspect', '-f', '{{.Image}}', $recreatedId) -AllowFailure)
        }
        $recreatedDigest = Get-UniqueRepoDigest $imageRef[0]
        if ($null -eq $recreatedId -or $recreatedId -ceq $containerId -or $recreatedImage.Count -ne 1 -or $recreatedImage[0] -cne $desiredImage[0] -or $recreatedDigest -cne $target.targetDigest) {
            throw 'Compose returned success, but the recreated container did not use the verified image'
        }
        Write-UpdaterLog "Worker service $Service recreated with the verified target image"
    } catch {
        Write-UpdaterLog "Failed to recreate worker service ${Service}: $($_.Exception.Message)"
        if ((Get-ContainerForService $Service) -ceq $containerId) {
            try { Write-Command $Service $containerId $target cancel recreate-failed $desiredImage[0] } catch {}
        }
    }
}

function Pull-WithRetries {
    for ($attempt = 0; $attempt -le $PullRetries; $attempt++) {
        $dockerArguments = @($script:ComposePrefix + @('pull') + $script:WorkerServices)
        $pullJob = Start-Job -ArgumentList (, $dockerArguments) -ScriptBlock {
            param([object[]]$Arguments)
            & docker @Arguments *> $null
            return $LASTEXITCODE
        }
        try {
            while (-not (Wait-Job -Job $pullJob -Timeout $DrainPollSeconds)) {
                $null = Publish-AllHosts
                if (Test-StopRequested) {
                    Write-UpdaterLog 'Cooperative lifecycle stop requested; waiting for the active image pull to finish'
                }
            }
            $pullExitCode = Receive-Job -Job $pullJob
        } finally {
            if ($pullJob.State -eq 'Running') {
                # Do not interrupt an image-store mutation during controller
                # cleanup. Stop advertising liveness and let the exact pull
                # finish before the outer finally cancels pending requests.
                Wait-Job -Job $pullJob | Out-Null
            }
            Remove-Job -Job $pullJob -Force -ErrorAction SilentlyContinue
        }
        if ([int]$pullExitCode -eq 0) { return $true }
        if (Test-StopRequested) { return $false }
        if ($attempt -lt $PullRetries) {
            Write-UpdaterLog "Pull failed; retrying in $PullRetrySleepSeconds seconds"
            $retryTimer = [System.Diagnostics.Stopwatch]::StartNew()
            while ($retryTimer.Elapsed.TotalSeconds -lt $PullRetrySleepSeconds) {
                if (Test-StopRequested) { return $false }
                $remaining = $PullRetrySleepSeconds - $retryTimer.Elapsed.TotalSeconds
                Start-Sleep -Milliseconds ([Math]::Max(1, [int]([Math]::Min($DrainPollSeconds, $remaining) * 1000)))
                $null = Publish-AllHosts
            }
        }
    }
    return $false
}

function Get-WorkerStateFingerprint {
    $ids = @($script:WorkerServices | ForEach-Object {
        Invoke-ComposeLines -Arguments @('ps', '--all', '-q', $_) -AllowFailure
    } | Sort-Object)
    if ($ids.Count -eq 0) { return 'workers-missing' }
    $states = foreach ($id in $ids) {
        $state = @(Invoke-DockerLines -Arguments @('inspect', '-f', '{{.Id}}|{{.RestartCount}}|{{.State.Status}}|{{.State.StartedAt}}', $id) -AllowFailure)
        if ($state.Count -eq 1) { $state[0] } else { "$id|unavailable" }
    }
    return ($states | Sort-Object) -join "`n"
}

function Test-AnyRequest {
    foreach ($service in $script:WorkerServices) {
        $containerId = Get-ContainerForService $service
        if ($null -ne $containerId -and $null -ne (Read-Request $service $containerId)) { return $true }
    }
    return $false
}

function Wait-ForTrigger {
    if ($IntervalSeconds -eq 0) { return }
    $baseline = Get-WorkerStateFingerprint
    $timer = [System.Diagnostics.Stopwatch]::StartNew()
    while ($timer.Elapsed.TotalSeconds -lt $IntervalSeconds) {
        Start-Sleep -Seconds ([Math]::Min($PollIntervalSeconds, [Math]::Max(1, $IntervalSeconds - [int]$timer.Elapsed.TotalSeconds)))
        $null = Publish-AllHosts
        if (Test-StopRequested) { return }
        if (Test-AnyRequest) {
            Write-UpdaterLog 'Managed upgrade request received; checking the requested image immediately'
            return
        }
        if ((Get-WorkerStateFingerprint) -cne $baseline) {
            Write-UpdaterLog 'Worker container lifecycle changed; checking for updates immediately'
            return
        }
    }
}

try {
    $resolvedInstaller = [System.IO.Path]::GetFullPath($InstallerDir)
    if ($PollIntervalSeconds -ge $HostTtlSeconds -or $DrainPollSeconds -ge $HostTtlSeconds) {
        throw 'Every managed-upgrade poll cadence must be strictly below HostTtlSeconds'
    }
    if (($DrainTimeoutSeconds + $DrainPollSeconds + $ClockSkewMarginSeconds) -ge $MessageTtlSeconds) {
        throw 'DrainTimeoutSeconds must leave poll and clock-skew margin below MessageTtlSeconds'
    }
    if (-not (Enter-ControllerLocks $resolvedInstaller)) { return }
    $selector = Join-Path $resolvedInstaller 'worker-image-selector.ps1'
    if (-not (Test-Path -LiteralPath $selector -PathType Leaf)) {
        throw "Worker image selector is missing: $selector"
    }
    & $selector -Action Reconcile -InstallerDir $resolvedInstaller
    if ($LASTEXITCODE -ne 0) {
        throw 'Automatic Comfy worker image selection failed; existing containers were left unchanged'
    }
    Resolve-ComposeContext
    $null = Invoke-ComposeLines -Arguments @('config')
    $script:WorkerServices = @(Invoke-ComposeLines -Arguments @('config', '--services') |
        Where-Object { $_ -cne 'update_checker' })
    if ($script:WorkerServices.Count -eq 0) { throw 'No worker services found' }
    foreach ($service in $script:WorkerServices) {
        if ($service -notmatch '^[0-9A-Za-z._-]{1,128}$') { throw 'Unsafe Compose service name' }
    }
    $script:CheckerId = New-SecureHex
    $null = Publish-AllHosts
    Write-UpdaterLog "Managing $($script:WorkerServices.Count) worker service(s) with per-container upgrade control"

    $checkCount = 0
    while ($true) {
        if (Test-StopRequested) {
            Write-UpdaterLog 'Cooperative lifecycle stop requested; exiting before Docker work'
            break
        }
        Write-UpdaterLog 'Checking for image updates'
        if (-not (Pull-WithRetries)) {
            if (Test-StopRequested) {
                Write-UpdaterLog 'Active Docker work finished; honoring cooperative lifecycle stop'
                break
            } else {
                Write-UpdaterLog 'Pull failed after retries; leaving workers unchanged'
                Cancel-AllRequests pull-failed
            }
        } else {
            foreach ($service in $script:WorkerServices) {
                if (Test-StopRequested) { break }
                $null = Publish-AllHosts
                Process-Service $service
            }
        }
        if (Test-StopRequested) { break }
        $checkCount++
        if ($MaxChecks -gt 0 -and $checkCount -ge $MaxChecks) { break }
        Wait-ForTrigger
    }
} finally {
    Cancel-AllRequests updater-stopping
    Exit-ControllerLocks
}
