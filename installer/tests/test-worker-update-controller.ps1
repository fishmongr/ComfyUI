$ErrorActionPreference = 'Stop'

$InstallerDir = Split-Path -Parent $PSScriptRoot
$Controller = Join-Path $InstallerDir 'worker-update-controller.ps1'
$TestRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("sogni-worker-update-controller-" + [guid]::NewGuid().ToString('N'))
$CaseDir = Join-Path $TestRoot 'installer'
$BinDir = Join-Path $TestRoot 'bin'
$ControlDir = Join-Path $TestRoot 'control'
$DockerLog = Join-Path $TestRoot 'docker.log'
$container0 = 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc'
$container1 = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'
$StateFile = Join-Path $TestRoot 'docker.state'
$HeartbeatLog = Join-Path $TestRoot 'heartbeat.log'
$AckCounter = Join-Path $TestRoot 'ack.count'

function Assert-Contains([string]$Path, [string]$Expected) {
    if (-not (Select-String -LiteralPath $Path -SimpleMatch $Expected -Quiet)) {
        throw "$Path does not contain: $Expected"
    }
}

function Assert-NotContains([string]$Path, [string]$Unexpected) {
    if (Test-Path -LiteralPath $Path -PathType Leaf) {
        if (Select-String -LiteralPath $Path -SimpleMatch $Unexpected -Quiet) {
            throw "$Path unexpectedly contains: $Unexpected"
        }
    }
}

New-Item -ItemType Directory -Path $CaseDir -Force | Out-Null
New-Item -ItemType Directory -Path $BinDir -Force | Out-Null
Copy-Item -LiteralPath (Join-Path $InstallerDir 'worker-image-selector.ps1') -Destination $CaseDir -Force
try {
    $fakeDockerSource = @'
using System;
using System.IO;
using System.Linq;

public static class FakeDocker {
    const string Container0 = "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";
    const string Container1 = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
    const string Recreated = "abababababababababababababababababababababababababababababababab";
    const string ImageBefore = "sha256:57ae4ab96b1d941f787e3a63a6d6adbf6d8ca08cc829621ee4406b5b77b0e607";
    const string ImageAfter = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const string RepoDigest = "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd";

    static bool Has(string[] args, string value) { return args.Contains(value); }
    // "-" stands for a manifest with no name field; Windows cannot hold an
    // environment variable set to the empty string.
    static string Product(string variable) {
        string value = Environment.GetEnvironmentVariable(variable) ?? "comfy-worker";
        return value == "-" ? "" : value;
    }
    static string Last(string[] args) { return args[args.Length - 1]; }
    static void Log(string joined) {
        var path = Environment.GetEnvironmentVariable("MOCK_DOCKER_LOG");
        if (!String.IsNullOrEmpty(path)) File.AppendAllText(path, joined + Environment.NewLine);
    }
    static bool IsRecreated() {
        var path = Environment.GetEnvironmentVariable("MOCK_DOCKER_STATE");
        return !String.IsNullOrEmpty(path) && File.Exists(path) && File.ReadAllText(path).Trim() == "recreated";
    }

    public static int Main(string[] args) {
        string joined = String.Join(" ", args);
        Log(joined);
        if (args.Length == 0) return 1;
        if (args[0] == "run" && Has(args, "managed-target-version")) {
            Console.Write(Product("MOCK_TARGET_WORKER_PRODUCT") + "\t" + (Environment.GetEnvironmentVariable("MOCK_TARGET_WORKER_VERSION") ?? "1.0.162")); return 0;
        }
        if (args[0] == "compose") {
            if (joined.EndsWith("config --services")) { Console.WriteLine("worker0"); Console.WriteLine("worker1"); return 0; }
            if (joined.EndsWith("config --format json")) {
                string image = Environment.GetEnvironmentVariable("MOCK_CONFIG_IMAGE") ?? "sogni/comfy-worker:latest";
                Console.WriteLine("{\"services\":{\"worker0\":{\"image\":\"" + image + "\"},\"worker1\":{\"image\":\"" + image + "\"}}}");
                return 0;
            }
            if (joined.EndsWith("config")) return 0;
            if (joined.Contains(" ps ") && Last(args) == "worker0") { Console.WriteLine(IsRecreated() ? Recreated : Container0); return 0; }
            if (joined.Contains(" ps ") && Last(args) == "worker1") { Console.WriteLine(Container1); return 0; }
            if (joined.Contains(" ps ") && Last(args) == "-q") { Console.WriteLine(Container0); Console.WriteLine(Container1); return 0; }
            if (joined.Contains(" pull")) {
                int delay;
                if (Int32.TryParse(Environment.GetEnvironmentVariable("MOCK_PULL_DELAY_MS"), out delay) && delay > 0) System.Threading.Thread.Sleep(delay);
                return Environment.GetEnvironmentVariable("MOCK_PULL_FAIL") == "1" ? 1 : 0;
            }
            if (joined.Contains(" down")) {
                return Environment.GetEnvironmentVariable("MOCK_COMPOSE_DOWN_FAIL") == "1" ? 1 : 0;
            }
            if (joined.Contains(" up ")) {
                var path = Environment.GetEnvironmentVariable("MOCK_DOCKER_STATE");
                if (!String.IsNullOrEmpty(path)) File.WriteAllText(path, "recreated");
                return 0;
            }
            return 1;
        }
        if (args[0] == "images") {
            Console.WriteLine("sogni/comfy-worker latest aaaaaaaaaaaa 1-day 1GB");
            return 0;
        }
        if (args[0] == "rmi") {
            return Environment.GetEnvironmentVariable("MOCK_IMAGE_REMOVE_FAIL") == "1" ? 1 : 0;
        }
        if (args[0] == "inspect") {
            string id = Last(args);
            if (joined.Contains("{{.Id}}|")) { Console.WriteLine(id + "|0|running|2026-08-03T10:51:57Z"); return 0; }
            if (joined.Contains("{{.Id}}")) { Console.WriteLine(id); return 0; }
            if (joined.Contains("{{json .Config.Labels}}")) {
                string service = id == Container1 ? "worker1" : "worker0";
                Console.WriteLine("{\"com.docker.compose.service\":\"" + service + "\"}"); return 0;
            }
            if (joined.Contains("com.docker.compose.service")) {
                Console.Error.WriteLine("template parsing error: template: :1: function \"com\" not defined"); return 64;
            }
            if (joined.Contains("{{.Config.Image}}")) { Console.WriteLine("sogni/comfy-worker:latest"); return 0; }
            if (joined.Contains("{{.Image}}")) { Console.WriteLine(id == Container1 || id == Recreated ? ImageAfter : ImageBefore); return 0; }
            return 1;
        }
        if (args[0] == "image" && args.Length > 1 && args[1] == "inspect") {
            if (joined.Contains("RepoDigests")) {
                string liveDigest = Environment.GetEnvironmentVariable("MOCK_LIVE_REPO_DIGEST");
                Console.WriteLine("sogni/comfy-worker@" + (args[2] == ImageBefore && !String.IsNullOrEmpty(liveDigest) ? liveDigest : RepoDigest));
            } else Console.WriteLine(ImageAfter);
            return 0;
        }
        if (args[0] == "exec") {
            string id = args[1] == "-i" ? args[2] : args[1];
            if (Has(args, "managed-worker-version")) {
                Console.Write(Product("MOCK_WORKER_PRODUCT") + "\t" + (Environment.GetEnvironmentVariable("MOCK_WORKER_VERSION") ?? "1.0.162")); return 0;
            }
            if (Has(args, "managed-write")) {
                string payload = Console.In.ReadToEnd();
                string directory = Environment.GetEnvironmentVariable("MOCK_CONTROL_DIR");
                if (!String.IsNullOrEmpty(directory)) {
                    Directory.CreateDirectory(directory);
                    string name = Last(args).EndsWith("command.json") ? "command" : "host";
                    File.WriteAllText(Path.Combine(directory, name + "-" + id + ".json"), payload);
                    if (name == "host") {
                        string heartbeat = Environment.GetEnvironmentVariable("MOCK_HEARTBEAT_LOG");
                        if (!String.IsNullOrEmpty(heartbeat)) File.AppendAllText(heartbeat, id + Environment.NewLine);
                    }
                }
                return 0;
            }
            if (Has(args, "managed-read-request")) {
                string request = Environment.GetEnvironmentVariable("MOCK_REMOTE_REQUEST");
                if (String.IsNullOrEmpty(request)) return 1;
                Console.Write(request); return 0;
            }
            if (Has(args, "managed-read-ack") && Environment.GetEnvironmentVariable("MOCK_REMOTE_UPGRADE_ACK") == "1") {
                string counter = Environment.GetEnvironmentVariable("MOCK_ACK_COUNTER_FILE");
                if (!String.IsNullOrEmpty(counter)) {
                    int count = File.Exists(counter) ? Int32.Parse(File.ReadAllText(counter).Trim()) : 0;
                    count++; File.WriteAllText(counter, count.ToString());
                    int after; if (Int32.TryParse(Environment.GetEnvironmentVariable("MOCK_ACK_AFTER"), out after) && count < after) return 1;
                }
                Console.Write("drained"); return 0;
            }
            return 1;
        }
        return 1;
    }
}
'@
    Add-Type -TypeDefinition $fakeDockerSource -Language CSharp -OutputAssembly (Join-Path $BinDir 'docker.exe') -OutputType ConsoleApplication
    Set-Content -LiteralPath (Join-Path $CaseDir 'docker-compose-generated.yml') -Value 'services: {}' -Encoding ASCII
    $env:PATH = "$BinDir;$env:PATH"
    $env:MOCK_DOCKER_LOG = $DockerLog
    $env:MOCK_CONTROL_DIR = $ControlDir
    $env:MOCK_DOCKER_STATE = $StateFile
    $env:MOCK_REMOTE_UPGRADE_ACK = '1'
    $env:MOCK_HEARTBEAT_LOG = $HeartbeatLog
    $env:MOCK_ACK_COUNTER_FILE = $AckCounter
    $env:MOCK_ACK_AFTER = '3'
    Remove-Item Env:COMPOSE_FILE -ErrorAction SilentlyContinue
    Remove-Item Env:SOGNI_WORKER_COMPOSE_FILE -ErrorAction SilentlyContinue
    $env:MOCK_CONFIG_IMAGE = 'sogni/comfy-worker-cu13:latest'

    $controllerOutput = @(& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $Controller -InstallerDir $CaseDir -IntervalSeconds 0 -MaxChecks 1 -PullRetries 0 -DrainTimeoutSeconds 2 -DrainPollSeconds 1)
    $controllerOutput | ForEach-Object { Write-Host $_ }
    if ($LASTEXITCODE -ne 0) { throw "Controller returned $LASTEXITCODE" }
    if (-not ($controllerOutput -match 'Worker service worker0 recreated with the verified target image')) {
        throw 'Controller did not verify the targeted worker recreation'
    }

    Assert-Contains (Join-Path $ControlDir "host-$container0.json") '"service":"worker0"'
    Assert-Contains (Join-Path $ControlDir "host-$container1.json") '"service":"worker1"'
    Assert-Contains $DockerLog "-f $CaseDir\docker-compose-generated.yml config"
    Assert-Contains $DockerLog 'inspect -f {{json .Config.Labels}}'
    Assert-NotContains $DockerLog '{{index .Config.Labels'
    Assert-Contains $DockerLog 'image inspect sogni/comfy-worker-cu13:latest'
    Assert-NotContains $DockerLog '{{.Config.Image}}'
    Assert-Contains $DockerLog 'up -d --pull never --force-recreate --no-deps worker0'
    Assert-NotContains $DockerLog 'up -d --pull never --force-recreate --no-deps worker1'
    $worker1Heartbeats = @((Get-Content -LiteralPath $HeartbeatLog) | Where-Object { $_ -ceq $container1 }).Count
    if ($worker1Heartbeats -lt 3) { throw 'Windows updater did not refresh non-draining service liveness during every drain poll' }
    Write-Host 'PASS: Windows updater refreshes all service liveness and recreates only the acknowledged service'
    Remove-Item Env:MOCK_CONFIG_IMAGE -ErrorAction SilentlyContinue

    Remove-Item -LiteralPath $DockerLog -Force
    Remove-Item -LiteralPath $ControlDir -Recurse -Force
    Remove-Item -LiteralPath $StateFile -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $HeartbeatLog, $AckCounter -Force -ErrorAction SilentlyContinue
    Remove-Item Env:MOCK_ACK_COUNTER_FILE -ErrorAction SilentlyContinue
    Remove-Item Env:MOCK_ACK_AFTER -ErrorAction SilentlyContinue
    $env:COMPOSE_FILE = 'custom-base.yml;custom-worker.yml'
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $Controller -InstallerDir $CaseDir -IntervalSeconds 0 -MaxChecks 1 -PullRetries 0 -DrainTimeoutSeconds 2 -DrainPollSeconds 1
    if ($LASTEXITCODE -ne 0) { throw "Custom COMPOSE_FILE controller returned $LASTEXITCODE" }
    Assert-Contains $DockerLog "compose --project-directory $CaseDir config"
    Assert-NotContains $DockerLog 'docker-compose-generated.yml'
    Write-Host 'PASS: Windows updater preserves custom COMPOSE_FILE with an explicit project directory'

    Remove-Item -LiteralPath $DockerLog -Force
    Remove-Item -LiteralPath $ControlDir -Recurse -Force
    Remove-Item -LiteralPath $StateFile -Force -ErrorAction SilentlyContinue
    Remove-Item Env:COMPOSE_FILE -ErrorAction SilentlyContinue
    $env:MOCK_REMOTE_REQUEST = ('f' * 64) + "`t1.0.163`tsha256:" + ('9' * 64)
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $Controller -InstallerDir $CaseDir -IntervalSeconds 0 -MaxChecks 1 -PullRetries 0 -DrainTimeoutSeconds 2 -DrainPollSeconds 1
    if ($LASTEXITCODE -ne 0) { throw "Digest-mismatch controller returned $LASTEXITCODE" }
    $command = Join-Path $ControlDir "command-$container0.json"
    Assert-Contains $command '"action":"cancel"'
    Assert-NotContains $DockerLog 'up -d --pull never --force-recreate --no-deps worker0'
    Write-Host 'PASS: Windows updater rejects a requested digest that does not match the pulled image'

    Remove-Item -LiteralPath $DockerLog, $StateFile -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $ControlDir -Recurse -Force -ErrorAction SilentlyContinue
    Remove-Item Env:MOCK_REMOTE_REQUEST -ErrorAction SilentlyContinue
    $env:MOCK_WORKER_VERSION = '1.0.161'
    $env:MOCK_LIVE_REPO_DIGEST = 'sha256:1575fd19b412a6ebdb6899aa295705e77cb51dd489949199fd8d72d16b74ef1f'
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $Controller -InstallerDir $CaseDir -IntervalSeconds 0 -MaxChecks 1 -PullRetries 0 -DrainTimeoutSeconds 2 -DrainPollSeconds 1
    if ($LASTEXITCODE -ne 0) { throw "Legacy migration controller returned $LASTEXITCODE" }
    Assert-Contains $DockerLog 'up -d --pull never --force-recreate --no-deps worker0'
    Assert-NotContains $DockerLog 'managed-read-ack'
    Write-Host 'PASS: Windows updater migrates only the exact published 1.0.161 image to v2'

    Remove-Item -LiteralPath $DockerLog, $StateFile -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $ControlDir -Recurse -Force -ErrorAction SilentlyContinue
    $env:MOCK_LIVE_REPO_DIGEST = 'sha256:9999999999999999999999999999999999999999999999999999999999999999'
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $Controller -InstallerDir $CaseDir -IntervalSeconds 0 -MaxChecks 1 -PullRetries 0 -DrainTimeoutSeconds 2 -DrainPollSeconds 1
    if ($LASTEXITCODE -ne 0) { throw "Unknown legacy controller returned $LASTEXITCODE" }
    Assert-NotContains $DockerLog 'up -d --pull never --force-recreate --no-deps worker0'
    Write-Host 'PASS: Windows updater refuses an unallowlisted legacy image digest'

    Remove-Item -LiteralPath $DockerLog, $StateFile -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $ControlDir -Recurse -Force -ErrorAction SilentlyContinue
    $env:MOCK_LIVE_REPO_DIGEST = 'sha256:1575fd19b412a6ebdb6899aa295705e77cb51dd489949199fd8d72d16b74ef1f'
    $env:MOCK_TARGET_WORKER_VERSION = '1.0.161'
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $Controller -InstallerDir $CaseDir -IntervalSeconds 0 -MaxChecks 1 -PullRetries 0 -DrainTimeoutSeconds 2 -DrainPollSeconds 1
    if ($LASTEXITCODE -ne 0) { throw "Non-v2 target controller returned $LASTEXITCODE" }
    Assert-NotContains $DockerLog 'up -d --pull never --force-recreate --no-deps worker0'
    Write-Host 'PASS: Windows updater refuses a legacy replacement that does not advertise v2 support'
    Remove-Item Env:MOCK_TARGET_WORKER_VERSION -ErrorAction SilentlyContinue

    # The LLM worker installs to /opt/llm rather than /opt/comfy and versions on
    # its own line, so both the manifest probe and the drain floor are resolved
    # per product. Reading only /opt/comfy returns nothing, and a single shared
    # floor rejects every LLM release -- either one strands these workers.
    Remove-Item -LiteralPath $DockerLog, $StateFile -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $ControlDir -Recurse -Force -ErrorAction SilentlyContinue
    Remove-Item Env:MOCK_LIVE_REPO_DIGEST -ErrorAction SilentlyContinue
    $env:MOCK_WORKER_PRODUCT = 'sogni-llm-worker'
    $env:MOCK_WORKER_VERSION = '1.0.15'
    $env:MOCK_TARGET_WORKER_PRODUCT = 'sogni-llm-worker'
    $env:MOCK_TARGET_WORKER_VERSION = '1.0.15'
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $Controller -InstallerDir $CaseDir -IntervalSeconds 0 -MaxChecks 1 -PullRetries 0 -DrainTimeoutSeconds 2 -DrainPollSeconds 1
    if ($LASTEXITCODE -ne 0) { throw "LLM worker controller returned $LASTEXITCODE" }
    Assert-Contains (Join-Path $ControlDir "command-$container0.json") '"action":"drain"'
    Assert-Contains $DockerLog 'up -d --pull never --force-recreate --no-deps worker0'
    Write-Host 'PASS: Windows updater drains and recreates an LLM worker on its own product floor'

    # sogni-llm-worker 1.0.13 is the first release with the drain protocol.
    Remove-Item -LiteralPath $DockerLog, $StateFile -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $ControlDir -Recurse -Force -ErrorAction SilentlyContinue
    $env:MOCK_WORKER_VERSION = '1.0.12'
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $Controller -InstallerDir $CaseDir -IntervalSeconds 0 -MaxChecks 1 -PullRetries 0 -DrainTimeoutSeconds 2 -DrainPollSeconds 1
    if ($LASTEXITCODE -ne 0) { throw "Pre-protocol LLM worker controller returned $LASTEXITCODE" }
    Assert-NotContains $DockerLog 'up -d --pull never --force-recreate --no-deps worker0'
    Write-Host 'PASS: Windows updater leaves an LLM worker below its own drain floor untouched'

    # An unrecognised package name has no known floor, so it is refused rather
    # than guessed at: recreating it would abort whatever it was running.
    Remove-Item -LiteralPath $DockerLog, $StateFile -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $ControlDir -Recurse -Force -ErrorAction SilentlyContinue
    $env:MOCK_WORKER_PRODUCT = 'some-other-worker'
    $env:MOCK_WORKER_VERSION = '9.9.9'
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $Controller -InstallerDir $CaseDir -IntervalSeconds 0 -MaxChecks 1 -PullRetries 0 -DrainTimeoutSeconds 2 -DrainPollSeconds 1
    if ($LASTEXITCODE -ne 0) { throw "Unknown-product controller returned $LASTEXITCODE" }
    Assert-NotContains $DockerLog 'up -d --pull never --force-recreate --no-deps worker0'
    Write-Host 'PASS: Windows updater leaves a worker with no known drain floor untouched'
    Remove-Item Env:MOCK_TARGET_WORKER_PRODUCT, Env:MOCK_TARGET_WORKER_VERSION -ErrorAction SilentlyContinue

    # The published 1.0.161 image is matched by version, image id and digest.
    # Its package name was never part of that identity, so a manifest without
    # one still has to yield a readable version.
    Remove-Item -LiteralPath $DockerLog, $StateFile -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $ControlDir -Recurse -Force -ErrorAction SilentlyContinue
    $env:MOCK_WORKER_PRODUCT = '-'
    $env:MOCK_WORKER_VERSION = '1.0.161'
    $env:MOCK_LIVE_REPO_DIGEST = 'sha256:1575fd19b412a6ebdb6899aa295705e77cb51dd489949199fd8d72d16b74ef1f'
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $Controller -InstallerDir $CaseDir -IntervalSeconds 0 -MaxChecks 1 -PullRetries 0 -DrainTimeoutSeconds 2 -DrainPollSeconds 1
    if ($LASTEXITCODE -ne 0) { throw "Nameless-manifest controller returned $LASTEXITCODE" }
    Assert-Contains $DockerLog 'up -d --pull never --force-recreate --no-deps worker0'
    Write-Host 'PASS: Windows legacy migration reads a version from a manifest with no name field'
    Remove-Item Env:MOCK_WORKER_PRODUCT, Env:MOCK_LIVE_REPO_DIGEST -ErrorAction SilentlyContinue
    # The mock's container state persists between cases; clear it so the next
    # one starts from the same slate the original ordering provided.
    Remove-Item -LiteralPath $StateFile -Force -ErrorAction SilentlyContinue

    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $Controller -InstallerDir $CaseDir -IntervalSeconds 0 -MaxChecks 1 -HostTtlSeconds 2 -DrainPollSeconds 2
    if ($LASTEXITCODE -eq 0) { throw 'Controller accepted a drain poll equal to its host TTL' }
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $Controller -InstallerDir $CaseDir -IntervalSeconds 0 -MaxChecks 1 -MessageTtlSeconds 10 -DrainTimeoutSeconds 4 -DrainPollSeconds 1
    if ($LASTEXITCODE -eq 0) { throw 'Controller accepted a drain deadline without poll and clock-skew margin' }
    Write-Host 'PASS: Windows managed-upgrade timing bounds preserve descriptor validity'

    foreach ($file in @('worker-update-checker.bat', 'worker-update-controller.ps1', 'worker-image-selector.ps1', 'worker-update-wait.ps1', 'worker-startup.ps1', 'worker-stop.bat', 'worker-uninstall.bat')) {
        Copy-Item -LiteralPath (Join-Path $InstallerDir $file) -Destination $CaseDir -Force
    }
    $stagedStartup = Join-Path $CaseDir 'worker-startup.ps1'
    Remove-Item -LiteralPath $DockerLog, $StateFile, $HeartbeatLog -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $ControlDir -Recurse -Force -ErrorAction SilentlyContinue
    Remove-Item Env:MOCK_WORKER_VERSION, Env:MOCK_LIVE_REPO_DIGEST, Env:MOCK_REMOTE_REQUEST -ErrorAction SilentlyContinue
    $env:MOCK_PULL_DELAY_MS = '4000'
    $env:MAX_CHECKS = '1'
    $env:INTERVAL = '0'
    $env:PULL_RETRIES = '0'
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $stagedStartup -Action StartUpdater -ConsoleOnly
    if ($LASTEXITCODE -ne 0) { throw 'Could not start the real batch/controller pair for slow-pull timeout testing' }
    $slowPullDeadline = [DateTime]::UtcNow.AddSeconds(5)
    while ([DateTime]::UtcNow -lt $slowPullDeadline -and
        (-not (Test-Path -LiteralPath $DockerLog) -or -not (Select-String -LiteralPath $DockerLog -SimpleMatch 'pull' -Quiet))) {
        Start-Sleep -Milliseconds 100
    }
    if (-not (Test-Path -LiteralPath $DockerLog) -or -not (Select-String -LiteralPath $DockerLog -SimpleMatch 'pull' -Quiet)) {
        throw 'Slow-pull updater never entered Docker pull'
    }
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $stagedStartup -Action RunLocked -LifecycleOperation Uninstall -UpdaterStopTimeoutSeconds 1 -LifecycleLockTimeoutSeconds 2 -ConsoleOnly
    if ($LASTEXITCODE -eq 0) { throw 'Uninstall lifecycle mutation did not fail on bounded cooperative-stop timeout' }
    if (Select-String -LiteralPath $DockerLog -SimpleMatch ' down' -Quiet) { throw 'Uninstall mutated Compose after updater stop timeout' }
    $slowCheckerPid = [int](Get-Content -LiteralPath (Join-Path $CaseDir '.worker-update-checker.pid') -Raw).Trim()
    if ($null -eq (Get-Process -Id $slowCheckerPid -ErrorAction SilentlyContinue)) { throw 'Slow-pull updater was force-terminated on timeout' }
    $slowExitDeadline = [DateTime]::UtcNow.AddSeconds(15)
    while ([DateTime]::UtcNow -lt $slowExitDeadline -and $null -ne (Get-Process -Id $slowCheckerPid -ErrorAction SilentlyContinue)) {
        Start-Sleep -Milliseconds 100
    }
    if ($null -ne (Get-Process -Id $slowCheckerPid -ErrorAction SilentlyContinue)) { throw 'Timed-out test updater did not finish its configured cycle' }
    Write-Host 'PASS: slow-pull uninstall timeout refuses mutation and never force-kills the updater'

    Remove-Item -LiteralPath $DockerLog, $StateFile, $HeartbeatLog -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $ControlDir -Recurse -Force -ErrorAction SilentlyContinue
    $env:MOCK_PULL_DELAY_MS = '2500'
    $env:MAX_CHECKS = '0'
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $stagedStartup -Action StartUpdater -ConsoleOnly
    if ($LASTEXITCODE -ne 0) { throw 'Could not start the real batch/controller pair for cooperative-stop testing' }
    $slowPullDeadline = [DateTime]::UtcNow.AddSeconds(5)
    while ([DateTime]::UtcNow -lt $slowPullDeadline -and
        (-not (Test-Path -LiteralPath $DockerLog) -or -not (Select-String -LiteralPath $DockerLog -SimpleMatch 'pull' -Quiet))) {
        Start-Sleep -Milliseconds 100
    }
    if (-not (Test-Path -LiteralPath $DockerLog) -or -not (Select-String -LiteralPath $DockerLog -SimpleMatch 'pull' -Quiet)) {
        throw 'Cooperative-stop updater never entered Docker pull'
    }
    $stopwatch = [System.Diagnostics.Stopwatch]::StartNew()
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $stagedStartup -Action StopUpdater -UpdaterStopTimeoutSeconds 10 -ConsoleOnly
    $stopwatch.Stop()
    if ($LASTEXITCODE -ne 0) { throw 'Cooperative updater stop failed after a slow pull' }
    if ($stopwatch.Elapsed.TotalSeconds -lt 1.5) { throw 'Updater stop returned before the in-flight pull completed' }
    Assert-NotContains $DockerLog 'up -d --pull never --force-recreate --no-deps'
    $worker1PullHeartbeats = if (Test-Path -LiteralPath $HeartbeatLog) {
        @((Get-Content -LiteralPath $HeartbeatLog) | Where-Object { $_ -ceq $container1 }).Count
    } else { 0 }
    if ($worker1PullHeartbeats -lt 2) { throw 'Slow pull did not refresh every service heartbeat' }
    Write-Host 'PASS: cooperative stop waits for slow pull while refreshing all service liveness'

    Remove-Item -LiteralPath $DockerLog, $StateFile, $HeartbeatLog -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $ControlDir -Recurse -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath (Join-Path $CaseDir '.worker-manually-stopped') -Force -ErrorAction SilentlyContinue
    $env:MOCK_PULL_DELAY_MS = '0'
    $env:MOCK_COMPOSE_DOWN_FAIL = '1'
    $env:MAX_CHECKS = '0'
    $env:INTERVAL = '900'
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $stagedStartup -Action StartUpdater -ConsoleOnly
    if ($LASTEXITCODE -ne 0) { throw 'Could not start updater for worker-stop failure rollback testing' }
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $stagedStartup -Action RunLocked -LifecycleOperation Stop -UpdaterStopTimeoutSeconds 10 -LifecycleLockTimeoutSeconds 15 -ConsoleOnly
    if ($LASTEXITCODE -eq 0) { throw 'worker-stop lifecycle reported success after Compose down failed' }
    if (Test-Path -LiteralPath (Join-Path $CaseDir '.worker-manually-stopped')) {
        throw 'Failed worker-stop recorded a manual stop marker'
    }
    $restoredStopPid = [int](Get-Content -LiteralPath (Join-Path $CaseDir '.worker-update-checker.pid') -Raw).Trim()
    if ($null -eq (Get-Process -Id $restoredStopPid -ErrorAction SilentlyContinue)) {
        throw 'Failed worker-stop did not restore the previously running updater'
    }
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $stagedStartup -Action StopUpdater -UpdaterStopTimeoutSeconds 10 -ConsoleOnly
    if ($LASTEXITCODE -ne 0) { throw 'Could not clean up updater after worker-stop failure rollback test' }
    Write-Host 'PASS: worker-stop propagates Compose failure, preserves marker state, and restores updater ownership'

    Remove-Item -LiteralPath $DockerLog -Force -ErrorAction SilentlyContinue
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $stagedStartup -Action StartUpdater -ConsoleOnly
    if ($LASTEXITCODE -ne 0) { throw 'Could not start updater for uninstall down-failure rollback testing' }
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $stagedStartup -Action RunLocked -LifecycleOperation Uninstall -UpdaterStopTimeoutSeconds 10 -LifecycleLockTimeoutSeconds 15 -ConsoleOnly
    if ($LASTEXITCODE -eq 0) { throw 'worker-uninstall lifecycle reported success after Compose down failed' }
    if (Test-Path -LiteralPath (Join-Path $CaseDir '.worker-manually-stopped')) {
        throw 'Failed pre-mutation uninstall recorded a manual stop marker'
    }
    $restoredUninstallPid = [int](Get-Content -LiteralPath (Join-Path $CaseDir '.worker-update-checker.pid') -Raw).Trim()
    if ($null -eq (Get-Process -Id $restoredUninstallPid -ErrorAction SilentlyContinue)) {
        throw 'Pre-mutation uninstall failure did not restore the previously running updater'
    }
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $stagedStartup -Action StopUpdater -UpdaterStopTimeoutSeconds 10 -ConsoleOnly
    if ($LASTEXITCODE -ne 0) { throw 'Could not clean up updater after uninstall rollback test' }
    Write-Host 'PASS: uninstall down failure propagates before marker/task mutation and restores updater ownership'

    $uninstallInner = Join-Path $TestRoot 'uninstall image failure'
    New-Item -ItemType Directory -Path $uninstallInner | Out-Null
    Copy-Item -LiteralPath (Join-Path $InstallerDir 'worker-uninstall.bat') -Destination $uninstallInner
    Set-Content -LiteralPath (Join-Path $uninstallInner 'docker-compose.yaml') -Value 'services: {}' -Encoding ASCII
    $env:MOCK_COMPOSE_DOWN_FAIL = '0'
    $env:MOCK_IMAGE_REMOVE_FAIL = '1'
    $previousLifecycleToken = $env:SOGNI_LIFECYCLE_LOCK_TOKEN
    try {
        $env:SOGNI_LIFECYCLE_LOCK_TOKEN = 'test-owned'
        & $env:ComSpec /d /c "`"$(Join-Path $uninstallInner 'worker-uninstall.bat')`" --lifecycle-owned --skip-update-check --confirmed --no-pause"
        if ($LASTEXITCODE -eq 0) { throw 'worker-uninstall reported success after Docker image removal failed' }
    } finally {
        $env:SOGNI_LIFECYCLE_LOCK_TOKEN = $previousLifecycleToken
    }
    if (-not (Test-Path -LiteralPath (Join-Path $uninstallInner '.worker-manually-stopped'))) {
        throw 'Partial uninstall did not preserve its explicit stopped marker'
    }
    Write-Host 'PASS: uninstall propagates image-removal failure and preserves completed stop state'
} finally {
    Remove-Item Env:MOCK_DOCKER_LOG -ErrorAction SilentlyContinue
    Remove-Item Env:MOCK_CONTROL_DIR -ErrorAction SilentlyContinue
    Remove-Item Env:MOCK_DOCKER_STATE -ErrorAction SilentlyContinue
    Remove-Item Env:MOCK_REMOTE_UPGRADE_ACK -ErrorAction SilentlyContinue
    Remove-Item Env:MOCK_REMOTE_REQUEST -ErrorAction SilentlyContinue
    Remove-Item Env:MOCK_WORKER_VERSION -ErrorAction SilentlyContinue
    Remove-Item Env:MOCK_LIVE_REPO_DIGEST -ErrorAction SilentlyContinue
    Remove-Item Env:MOCK_HEARTBEAT_LOG -ErrorAction SilentlyContinue
    Remove-Item Env:MOCK_ACK_COUNTER_FILE -ErrorAction SilentlyContinue
    Remove-Item Env:MOCK_ACK_AFTER -ErrorAction SilentlyContinue
    Remove-Item Env:MOCK_PULL_DELAY_MS -ErrorAction SilentlyContinue
    Remove-Item Env:MOCK_TARGET_WORKER_VERSION -ErrorAction SilentlyContinue
    Remove-Item Env:MOCK_COMPOSE_DOWN_FAIL -ErrorAction SilentlyContinue
    Remove-Item Env:MOCK_IMAGE_REMOVE_FAIL -ErrorAction SilentlyContinue
    Remove-Item Env:MAX_CHECKS -ErrorAction SilentlyContinue
    Remove-Item Env:INTERVAL -ErrorAction SilentlyContinue
    Remove-Item Env:PULL_RETRIES -ErrorAction SilentlyContinue
    Remove-Item Env:COMPOSE_FILE -ErrorAction SilentlyContinue
    if ($env:KEEP_TEST_ROOT -eq '1') {
        Write-Host "Preserved test root: $TestRoot"
    } else {
        Remove-Item -LiteralPath $TestRoot -Recurse -Force -ErrorAction SilentlyContinue
    }
}
