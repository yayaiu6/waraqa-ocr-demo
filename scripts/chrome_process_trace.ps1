param(
  [Parameter(Mandatory = $true)][string]$Executable,
  [string]$ArgumentsJson = "",
  [Parameter(Mandatory = $true)][string]$OutputDirectory,
  [int]$RootPid = 0,
  [string]$CdpEndpoint,
  [string]$CdpTransport = "pipe",
  [int]$RemoteDebuggingPort = 9222,
  [string]$ReadyFile,
  [string]$ReadyProfile,
  [string]$ProfileToken = "",
  [string]$CdpPortFile,
  [int]$LaunchDelayMilliseconds = 1500,
  [int]$GraceAfterRootExitSeconds = 3,
  [int]$TimeoutSeconds = 600,
  [int]$SampleMilliseconds = 250,
  [string]$TraceRunId,
  [switch]$MonitorOnly
)

$ErrorActionPreference = "Stop"
$resultPath = Join-Path $OutputDirectory "process-result.json"
$traceErrorPath = Join-Path $OutputDirectory "tracer-error.txt"
$script:traceErrorPath = $traceErrorPath
try { New-Item -ItemType Directory -Force -Path $OutputDirectory | Out-Null } catch {
  Write-Error "Could not create trace output directory '$OutputDirectory': $($_.Exception.Message)"
  exit 2
}
$startTime = Get-Date
$process = $null
$trackedRootId = if ($RootPid) { $RootPid } else { 0 }
$launcherRootId = $trackedRootId
$profileToken = $ProfileToken
$known = @{}
$samples = [System.Collections.Generic.List[object]]::new()
$timedOut = $false
$cdpAttached = $false
$cdpError = $null
$exitCode = $null
$events = @()
$windowsEvents = @()
$crashDumps = @()
$browserExitCode = $null
$browserExitTime = $null
$browserExitSource = $null
$rendererExits = [System.Collections.Generic.List[object]]::new()
$launchArguments = @()
$argumentList = ""
$stdoutPath = Join-Path $OutputDirectory "chrome.stdout.txt"
$stderrPath = Join-Path $OutputDirectory "chrome.stderr.txt"
$timelinePath = Join-Path $OutputDirectory "process-memory.jsonl"
$eventPath = Join-Path $OutputDirectory "application-events.json"
$monitorFailed = $null
$initializationComplete = $false
$lastKnownRootAlive = $false
$lastSampleTime = $null
$rootExitObservedAt = $null
try {
$processResult = $null
$monitorPidPath = Join-Path $OutputDirectory "monitor-pid.txt"
$monitorPid = $PID
$monitorProcessId = $PID
$monitorWatcherPid = 0
$monitorSelfJob = $null
try {
  $monitorSelfJob = [System.Diagnostics.Process]::GetCurrentProcess().JobObjectName
  [pscustomobject]@{ pid = $monitorPid; jobObject = $monitorSelfJob } |
    ConvertTo-Json -Compress | Set-Content -Path (Join-Path $OutputDirectory "monitor-process.json") -Encoding utf8
} catch {}
$watcherPath = Join-Path $OutputDirectory "monitor-watch.ps1"
@'
param([int]$MonitoredPid, [string]$ResultPath)
try {
  $watchStarted = Get-Date
  $resultWasWritten = $false
  while ((Get-Date) -lt $watchStarted.AddMinutes(25)) {
    if (Test-Path $ResultPath) {
      Start-Sleep -Milliseconds 500
      try {
        $existingResult = Get-Content $ResultPath -Raw | ConvertFrom-Json
        if (-not $existingResult.monitorExitedBeforeSummary) { $resultWasWritten = $true; break }
      } catch {}
    }
    $monitor = Get-CimInstance Win32_Process -Filter "ProcessId=$MonitoredPid" -ErrorAction SilentlyContinue
    if (-not $monitor) { break }
    Start-Sleep -Milliseconds 200
  }
  if (-not $resultWasWritten -and (Get-Date) -ge $watchStarted.AddMinutes(25)) {
    throw "Trace watcher expired before monitor completion."
  }
    if (-not $resultWasWritten -and -not (Test-Path $ResultPath)) {
    $now = Get-Date
    $trace = @(Get-Content (Join-Path (Split-Path $ResultPath) "process-memory.jsonl") -ErrorAction SilentlyContinue |
      ForEach-Object { try { $_ | ConvertFrom-Json } catch {} }
    )
    $rootPath = Join-Path (Split-Path $ResultPath) "tracked-root-pid.txt"
    $rootPid = if (Test-Path $rootPath) { [int](Get-Content $rootPath -Raw) } else { $null }
    $profileFile = Join-Path (Split-Path $ResultPath) "..\profile-path.txt"
    $profile = if (Test-Path $profileFile) { Get-Content $profileFile -Raw } else { $null }
    $profileToken = if ($profile) { [System.IO.Path]::GetFileName($profile) } else { $null }
    if (Test-Path $profileFile) { $profileToken = [System.IO.Path]::GetFileName($profile) }
    $processIds = @($trace | ForEach-Object { $_.pid } | Where-Object { $_ })
    if ($profileToken) {
      $candidates = @(Get-CimInstance Win32_Process -Filter "name='chrome.exe'" -ErrorAction SilentlyContinue)
      $processIds += @($candidates | Where-Object {
        $_.CommandLine -and $_.CommandLine.Contains($profileToken)
      } | ForEach-Object { $_.ProcessId })
      $processIds = @($processIds | Sort-Object -Unique)
    }
        $exitRows = @($trace | Where-Object { $_.event -eq "tracked-root-process-exited" })
        $samples = @($trace | Where-Object { $_.pid })
        $stderrPath = Join-Path (Split-Path $ResultPath) "chrome.stderr.txt"
        $stdoutPath = Join-Path (Split-Path $ResultPath) "chrome.stdout.txt"
        $stderr = if (Test-Path $stderrPath) { Get-Content $stderrPath -Raw } else { $null }
    $events = @()
    try {
      $events = @(Get-WinEvent -FilterHashtable @{
        LogName = "Application"
        StartTime = if ($samples.Count) { [datetime]$samples[0].timestamp } else { $now.AddMinutes(-20) }
        EndTime = $now
      } -ErrorAction SilentlyContinue |
        Where-Object { $_.ProviderName -match "Application Error|Windows Error Reporting" } |
        Select-Object TimeCreated, ProviderName, Id, LevelDisplayName, Message)
    } catch {}
    $windowEvents = @($events | Where-Object {
      $_.Message -match "chrome\.exe|$rootPid" -or $_.ProviderName -match "Application Error"
    })
    $crashDumps = @()
    if ($profile) {
      $crashDumps = @(Get-ChildItem (Join-Path $profile "Crashpad\reports") -File -ErrorAction SilentlyContinue |
        Where-Object { $samples.Count -and $_.LastWriteTime -ge [datetime]$samples[0].timestamp } |
        Select-Object FullName, Length, LastWriteTime)
    }
    $processIds = @($processIds | Sort-Object -Unique)
    $tracked = @($processIds | ForEach-Object { [int]$_ })
    $alive = @($tracked | Where-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue })
    [pscustomobject]@{
      startTime = if ($samples.Count) { $samples[0].timestamp } else { $null }
      endTime = $now.ToString("o")
        rootPid = $rootPid
        monitorPid = $MonitoredPid
      monitorExitedBeforeSummary = $true
          monitorExitObservedAt = $now.ToString("o")
      rootExitObservedAt = if ($exitRows.Count) { $exitRows[-1].timestamp } else { $null }
      rootBrowserStillAliveAtEnd = [bool]($alive -contains $rootPid)
      rootProcessLastObservedAlive = @($samples | Where-Object { $_.pid -eq $rootPid }).Count -gt 0
      rootProcessExitCodeAvailable = $false
      trackedProcessesAliveAtMonitorEnd = $alive
      processSamples = $samples.Count
      peakWorkingSetBytes = ($samples | Measure-Object workingSetBytes -Maximum).Maximum
      peakPrivateBytes = ($samples | Measure-Object privateBytes -Maximum).Maximum
      processIds = $processIds
        events = $windowEvents
      crashDumps = $crashDumps
      evidenceRebuiltByWatcher = $true
          monitorCommandLine = $monitor.CommandLine
          stdout = $stdoutPath
          stderr = $stderrPath
          stderrContent = $stderr
          tracerError = if (Test-Path (Join-Path (Split-Path $ResultPath) "tracer-error.txt")) {
            Get-Content (Join-Path (Split-Path $ResultPath) "tracer-error.txt") -Raw
          } else { $null }
    } | ConvertTo-Json -Depth 8 | Set-Content -Path "$ResultPath.watcher.tmp" -Encoding utf8
    try {
      [System.IO.File]::Move("$ResultPath.watcher.tmp", $ResultPath)
    } catch [System.IO.IOException] {
      Remove-Item -LiteralPath "$ResultPath.watcher.tmp" -Force -ErrorAction SilentlyContinue
    }
  }
} catch {
  try { Set-Content -Path "$ResultPath.watcher-error.txt" -Value $_.ToString() -Encoding utf8 } catch {}
}
'@ | Set-Content -Path $watcherPath -Encoding utf8
$arguments = @()
if ($ArgumentsJson) {
  $arguments = @($ArgumentsJson.Split("|", [System.StringSplitOptions]::RemoveEmptyEntries))
}
$launchArguments = @($arguments)
$monitorRootPid = if ($RootPid) { $RootPid } else { 0 }
$argumentList = $arguments -join " "
$traceArguments = @($arguments)
if ($ReadyProfile -and -not ($traceArguments | Where-Object { $_.StartsWith("--user-data-dir=") })) {
  $traceArguments += "--user-data-dir=$ReadyProfile"
}
if ($CdpEndpoint -and $CdpTransport -eq "tcp" -and
  -not ($traceArguments | Where-Object { $_.StartsWith("--remote-debugging-port=") })) {
  $traceArguments += "--remote-debugging-port=$RemoteDebuggingPort"
}
$argumentList = $traceArguments -join " "
$launchArguments = @($traceArguments)
try {
    $process = if ($RootPid -or $MonitorOnly) {
      Get-Process -Id $RootPid -ErrorAction Stop
} else {
  Start-Process -FilePath $Executable -ArgumentList $argumentList -PassThru `
    -RedirectStandardOutput $stdoutPath -RedirectStandardError $stderrPath
}
} catch {
  Set-Content -Path $traceErrorPath -Value $_.ToString() -Encoding utf8
  throw
}
$trackedRootId = if ($RootPid -or $MonitorOnly) { $RootPid } else { $process.Id }
$launcherRootId = $trackedRootId
$known[[string]$trackedRootId] = $true
$initializationComplete = $true
$profilePathToken = $ReadyProfile
$candidateToken = if ($ProfileToken) { $ProfileToken } elseif ($MonitorOnly -and $RootPid) { "waraqa-profile-$RootPid" } else { [System.IO.Path]::GetFileName($OutputDirectory) }
if ($MonitorOnly -and $ReadyProfile) {
  $profilePathToken = $ReadyProfile
  $profileToken = [System.IO.Path]::GetFileName($ReadyProfile)
  $candidateToken = $profileToken
}
if (-not $profileToken -and $RootPid -and $ReadyProfile) {
  $profileToken = [System.IO.Path]::GetFileName($ReadyProfile)
} elseif (-not $profileToken -and $RootPid) { $profileToken = "waraqa-profile-$RootPid" }
foreach ($arg in $traceArguments) {
  if ($arg.StartsWith("--user-data-dir=")) {
    $profileToken = [System.IO.Path]::GetFileName($arg.Substring("--user-data-dir=".Length))
  }
}
  $processCommandLine = if ($RootPid) {
    (Get-CimInstance Win32_Process -Filter "ProcessId=$trackedRootId" -ErrorAction SilentlyContinue).CommandLine
  } elseif ($MonitorOnly) { $null
  } else { (Get-CimInstance Win32_Process -Filter "ProcessId=$launcherRootId" -ErrorAction SilentlyContinue).CommandLine }
if (-not $profilePathToken -and $processCommandLine -match '--user-data-dir=(?:"([^"]+)"|([^ ]+))') {
  $profilePathToken = if ($Matches[1]) { $Matches[1] } else { $Matches[2] }
  $profileToken = [System.IO.Path]::GetFileName($profilePathToken)
}
if (-not $RootPid -and -not $MonitorOnly -and -not $profileToken) {
  $cmd = (Get-CimInstance Win32_Process -Filter "ProcessId=$($process.Id)" -ErrorAction SilentlyContinue).CommandLine
  if ($cmd -match 'HeadlessChrome\d+') { $profileToken = $Matches[0] }
}
$profileReady = $ReadyProfile
$launchDelayEnd = (Get-Date).AddMilliseconds($(if ($RootPid -or $MonitorOnly) { 0 } else { $LaunchDelayMilliseconds }))
$launchChildren = [System.Collections.Generic.List[object]]::new()
while ((Get-Date) -lt $launchDelayEnd) {
  try {
    foreach ($child in @(Get-CimInstance Win32_Process -Filter "ParentProcessId=$($process.Id)" |
      Select-Object ProcessId, ParentProcessId, Name, CommandLine)) { $launchChildren.Add($child) }
  } catch {}
  Start-Sleep -Milliseconds 100
}
  $launchChildren | ConvertTo-Json -Depth 4 | Set-Content -Path (Join-Path $OutputDirectory "launch-children.json") -Encoding utf8
  Set-Content -Path (Join-Path $OutputDirectory "tracked-root-pid.txt") -Value $trackedRootId -Encoding ascii
$watcherArgs = @(
  "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command",
  "Start-Sleep -Milliseconds 300; & '$watcherPath' -MonitoredPid $monitorPid -ResultPath '$resultPath'"
)
$watcherLauncher = Start-Process -FilePath "powershell.exe" -ArgumentList $watcherArgs -PassThru -WindowStyle Hidden
$monitorWatcherPid = $watcherLauncher.Id
$watcherLauncher | Select-Object Id, ProcessName, StartTime |
  ConvertTo-Json -Compress | Set-Content -Path (Join-Path $OutputDirectory "watcher-launch.json") -Encoding utf8
Set-Content -Path $monitorPidPath -Value $monitorPid -Encoding ascii
Set-Content -Path (Join-Path $OutputDirectory "tracked-root-pid.txt") -Value $trackedRootId -Encoding ascii
$deadline = $startTime.AddSeconds($TimeoutSeconds)
$readyMarkerWritten = $false
$currentJob = [System.Diagnostics.Process]::GetCurrentProcess().JobObjectName

while ((Get-Date) -lt $deadline) {
  if (-not $RootPid -and -not $MonitorOnly) { $process.Refresh() }
  try {
  $allChrome = @(Get-CimInstance Win32_Process -Filter "name='chrome.exe'")
  } catch {
    Add-Content -Path $traceErrorPath -Value "Process sampling failed: $($_.Exception.Message)"
    $allChrome = @()
  }
  $allProcesses = @()
  try { $allProcesses = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue) } catch {}
  if (-not $profileToken -and $RootPid) { $profileToken = "waraqa-profile-$RootPid" }
  $candidateToken = if ($profileToken) { $profileToken } else { [System.IO.Path]::GetFileName($OutputDirectory) }
  if ($candidateToken) {
    $launcherStillAlive = [bool](Get-Process -Id $launcherRootId -ErrorAction SilentlyContinue)
    $ownedBrowser = $allChrome | Where-Object {
      $_.CommandLine -and $_.CommandLine.Contains($candidateToken) -and $_.CommandLine -notmatch '--type='
    } | Select-Object -First 1
    if ($ownedBrowser -and $ownedBrowser.ProcessId -ne $trackedRootId -and
      (-not $RootPid -or $ownedBrowser.ProcessId -eq $RootPid)) {
      if ($trackedRootId -eq $launcherRootId) {
        $trackedRootId = [int]$ownedBrowser.ProcessId
        $known[[string]$trackedRootId] = $true
        $browserExitCode = if ($launcherStillAlive) { $null } else { $process.ExitCode }
        $browserExitTime = if ($launcherStillAlive) { $null } else { (Get-Date).ToString("o") }
        $browserExitSource = if ($launcherStillAlive) {
          "Tracking transferred from Playwright launcher to its isolated-profile Chrome browser."
        } else { "Playwright launcher exited; tracked browser via the unique profile path." }
      } elseif ($trackedRootId -ne [int]$ownedBrowser.ProcessId -and $RootPid) {
        $trackedRootId = [int]$ownedBrowser.ProcessId
        $known[[string]$trackedRootId] = $true
      }
    }
  }
  $parentIds = if ($RootPid -or $MonitorOnly) { @($trackedRootId) } else { @($trackedRootId, $launcherRootId) }
  foreach ($parentId in $parentIds) {
    try {
    foreach ($descendant in @($allProcesses |
      Where-Object { $_.ParentProcessId -eq $parentId -and $_.Name -eq "chrome.exe" -or
        ($profileToken -and $_.CommandLine -and $_.CommandLine.Contains($profileToken)) })) {
      if (-not $known.ContainsKey([string]$descendant.ProcessId)) {
        $known[[string]$descendant.ProcessId] = $true
      }
    }
    } catch {
    Add-Content -Path $traceErrorPath -Value "Descendant discovery failed: $($_.Exception.Message)"
    }
  }
  if (Get-Process -Id $trackedRootId -ErrorAction SilentlyContinue) {
    $known[[string]$trackedRootId] = $true
  }
  if ($profileToken) {
    foreach ($candidate in $allChrome) {
      if ($candidate.CommandLine -and $candidate.CommandLine.Contains($profileToken)) {
        $known[[string]$candidate.ProcessId] = $true
      }
    }
  }
  foreach ($candidate in $allChrome) {
    if ($candidate.ProcessId -eq $trackedRootId -or
      $candidate.ParentProcessId -eq $trackedRootId) {
      $known[[string]$candidate.ProcessId] = $true
    }
  }
  $changed = $true
  while ($changed) {
    $changed = $false
    foreach ($candidate in $allChrome) {
      if ($known.ContainsKey([string]$candidate.ParentProcessId) -and
        -not $known.ContainsKey([string]$candidate.ProcessId)) {
        $known[[string]$candidate.ProcessId] = $true
        $changed = $true
      }
    }
  }
  if ($ReadyFile -and -not $readyMarkerWritten -and $ReadyProfile -and
    (Test-Path (Join-Path $ReadyProfile "DevToolsActivePort"))) {
    Set-Content -Path $ReadyFile -Value $process.Id -Encoding ascii
    if ($CdpPortFile) {
      $port = Get-Content (Join-Path $ReadyProfile "DevToolsActivePort") -TotalCount 1
      Set-Content -Path $CdpPortFile -Value $port -Encoding ascii
    }
    $readyMarkerWritten = $true
  }
  if ($CdpEndpoint -and -not $cdpAttached) {
    try {
      if ($CdpTransport -eq "pipe") {
        $pipe = [System.IO.Pipes.NamedPipeClientStream]::new(".", $CdpEndpoint,
          [System.IO.Pipes.PipeDirection]::InOut, [System.IO.Pipes.PipeOptions]::Asynchronous)
        $pipe.Connect(150)
        $pipe.Dispose()
      } elseif ($CdpTransport -eq "tcp") {
        $socket = [System.Net.Sockets.TcpClient]::new()
        $task = $socket.ConnectAsync("127.0.0.1", $RemoteDebuggingPort)
        if ($task.Wait(150)) { $socket.Dispose() } else { $socket.Dispose(); throw "CDP TCP connection timed out" }
      } else {
        $socket = [System.Net.Sockets.TcpClient]::new()
        $task = $socket.ConnectAsync("127.0.0.1", [int]$CdpEndpoint)
        if ($task.Wait(150)) { $socket.Dispose() } else { $socket.Dispose(); throw "CDP pipe connection timed out" }
      }
      $cdpAttached = $true
      Add-Content -Path $timelinePath -Value (([pscustomobject]@{
        timestamp = (Get-Date).ToString("o"); event = "cdp-transport-ready"; transport = $CdpTransport
      }) | ConvertTo-Json -Compress)
    } catch { $cdpError = $_.Exception.Message }
  }
  $launcherHasExited = if (-not $RootPid -and -not $MonitorOnly -and $process) { $process.HasExited } else { $false }
  $rootHasExited = -not [bool]($allProcesses | Where-Object { $_.ProcessId -eq $trackedRootId } | Select-Object -First 1)
  if ($rootHasExited -and -not $rootExitObservedAt) {
    $rootExitObservedAt = Get-Date
    Add-Content -Path $timelinePath -Value (([pscustomobject]@{
      timestamp = $rootExitObservedAt.ToString("o")
      event = "tracked-root-process-exited"
      trackedRootPid = $trackedRootId
      launcherPid = $launcherRootId
    }) | ConvertTo-Json -Compress)
  }
  if (-not $rootHasExited) { $rootExitObservedAt = $null }
  $previousPids = @($known.Keys)
  foreach ($previousPid in $previousPids) {
    if (-not (Get-Process -Id ([int]$previousPid) -ErrorAction SilentlyContinue)) {
      $recentExit = $samples | Where-Object { $_.pid -eq [int]$previousPid } | Select-Object -Last 1
      if ($recentExit) {
        $rendererExits.Add([pscustomobject]@{
          pid = [int]$previousPid
          type = $recentExit.type
          lastSeen = $recentExit.timestamp
          observedAt = (Get-Date).ToString("o")
        })
      }
    }
  }
  $lastKnownRootAlive = -not $rootHasExited
  $lastSampleTime = Get-Date
  $live = @($allProcesses | Where-Object {
    $_.Name -eq "chrome.exe" -and $known.ContainsKey([string]$_.ProcessId)
  })
  if ($MonitorOnly -and (Get-Process -Id $trackedRootId -ErrorAction SilentlyContinue)) {
    $live = @($live + ($allProcesses | Where-Object { $_.ProcessId -eq $trackedRootId } | Select-Object -First 1))
  }
  $sampledIds = @{}
  foreach ($item in $live) {
    $sampledIds[[string]$item.ProcessId] = $true
  }
  if ($MonitorOnly -or (Get-Process -Id $trackedRootId -ErrorAction SilentlyContinue)) {
    $sampledIds[[string]$trackedRootId] = $true
  }
  foreach ($id in $sampledIds.Keys) {
    try {
      $p = Get-Process -Id ([int]$id) -ErrorAction Stop
      $item = $allProcesses | Where-Object { $_.ProcessId -eq [int]$id } | Select-Object -First 1
      $row = [pscustomobject]@{
        timestamp = (Get-Date).ToString("o")
        pid = [int]$id
        parentPid = if ($item) { $item.ParentProcessId } else { $null }
        type = if ($item -and $item.CommandLine -match '--type=([^ ]+)') { $Matches[1] } else { "browser" }
        workingSetBytes = $p.WorkingSet64
        privateBytes = $p.PrivateMemorySize64
        virtualBytes = $p.VirtualMemorySize64
        cpuSeconds = $p.CPU
        commandLine = if ($item) { $item.CommandLine } else { $null }
      }
      $samples.Add($row)
      Add-Content -Path $timelinePath -Value ($row | ConvertTo-Json -Compress -Depth 4)
    } catch {
      $errorMessage = "Memory sample PID ${id}: $($_.Exception.Message)"
      if (-not (Test-Path $traceErrorPath) -or -not (Select-String -Path $traceErrorPath -Pattern ([regex]::Escape($errorMessage)) -Quiet)) {
        Add-Content -Path $traceErrorPath -Value $errorMessage
      }
    }
  }
  if ($rootHasExited) {
    if (-not $rootExitObservedAt) {
      $rootExitObservedAt = Get-Date
      Add-Content -Path $timelinePath -Value (([pscustomobject]@{
        timestamp = $rootExitObservedAt.ToString("o")
        event = "owned-browser-exited"
        trackedRootPid = $trackedRootId
        launcherPid = $launcherRootId
      }) | ConvertTo-Json -Compress)
    }
    $ownedStillLive = $false
    if (-not $RootPid -and $candidateToken) {
      $ownedStillLive = [bool]($allChrome | Where-Object {
        $_.CommandLine -and $_.CommandLine.Contains($candidateToken) -and $_.CommandLine -notmatch '--type='
      } | Select-Object -First 1)
    }
    $trackedRootLive = [bool](Get-Process -Id $trackedRootId -ErrorAction SilentlyContinue)
    if ($live.Count -eq 0 -and -not $ownedStillLive -and -not $trackedRootLive -and
      (Get-Date) -gt $rootExitObservedAt.AddMilliseconds($SampleMilliseconds * 4)) { break }
    if ((Get-Date) -gt $rootExitObservedAt.AddSeconds($GraceAfterRootExitSeconds)) { break }
  }
  Start-Sleep -Milliseconds $SampleMilliseconds
}

$launcherHasExited = if (-not $RootPid -and $process) { $process.HasExited } else { $false }
  $rootHasExited = -not [bool](Get-Process -Id $trackedRootId -ErrorAction SilentlyContinue)
if (-not $RootPid) {
  $currentOwnedBrowser = @(Get-CimInstance Win32_Process -Filter "name='chrome.exe'" -ErrorAction SilentlyContinue |
    Where-Object {
      $_.CommandLine -and $_.CommandLine.Contains($candidateToken) -and $_.CommandLine -notmatch '--type='
    })
  $rootHasExited = $currentOwnedBrowser.Count -eq 0
}
  if ($MonitorOnly) {
    $currentRoot = $allProcesses | Where-Object { $_.ProcessId -eq $trackedRootId } | Select-Object -First 1
    $rootHasExited = -not [bool]$currentRoot
  }
if (-not $rootHasExited -and ($RootPid -or $MonitorOnly)) {
  $timedOut = $true
  if (-not $MonitorOnly) { Stop-Process -Id $trackedRootId -Force -ErrorAction SilentlyContinue }
}
$exitCode = if (-not $RootPid -and -not $MonitorOnly -and $process.HasExited) { $process.ExitCode } else { $null }
$finalChrome = @()
try { $finalChrome = @(Get-CimInstance Win32_Process -Filter "name='chrome.exe'" -ErrorAction SilentlyContinue) } catch {}
$rootHasExited = -not [bool](Get-Process -Id $trackedRootId -ErrorAction SilentlyContinue)
  $rootProcessAliveAtSummary = -not $rootHasExited
$eventFrom = if ($samples.Count) { ([datetime]$samples[0].timestamp).AddSeconds(-10) } else { $startTime.AddSeconds(-10) }
$eventTo = (Get-Date).AddSeconds(10)
$events = @(Get-WinEvent -FilterHashtable @{
    LogName = "Application"
    StartTime = $eventFrom
    EndTime = $eventTo
  } -ErrorAction SilentlyContinue |
  Where-Object { $_.ProviderName -match "Application Error|Windows Error Reporting" } |
  Select-Object TimeCreated, ProviderName, Id, LevelDisplayName, Message)
$windowsEvents = @($events | Where-Object {
  $_.Message -match "chrome\.exe|$trackedRootId" -or $_.ProviderName -match "Application Error"
})
$crashDumps = @()
if ($profileToken) {
  $profilePath = if ($profilePathToken) { $profilePathToken } else {
    Join-Path $env:LOCALAPPDATA "Temp\opencode\$profileToken"
  }
  $crashDumps += Get-ChildItem -Path (Join-Path $profilePath "Crashpad\reports") -File -ErrorAction SilentlyContinue |
    Where-Object { $_.LastWriteTime -ge $startTime } |
    Select-Object FullName, Length, LastWriteTime
}
      $result = [pscustomobject]@{
  startTime = $startTime.ToString("o")
  endTime = (Get-Date).ToString("o")
  executable = $Executable
  arguments = $launchArguments
  argumentList = $argumentList
  rootPid = $trackedRootId
    monitorPid = $monitorProcessId
  monitorWatcherPid = $monitorWatcherPid
  exitCode = $exitCode
  timedOutAndKilledByTracer = $timedOut
  launcherExitCode = if (-not $RootPid -and -not $MonitorOnly -and $process.HasExited) { $process.ExitCode } else { $null }
  rootProcessLastObservedAlive = @($samples | Where-Object {
    $_.pid -eq $trackedRootId
  }).Count -gt 0
  rootProcessExitCodeAvailable = $false
  browserExitCode = $browserExitCode
  browserExitTime = $browserExitTime
  browserExitSource = $browserExitSource
  rendererExits = @($rendererExits)
  rootBrowserStillAliveAtEnd = [bool]($finalChrome | Where-Object {
    $_.ProcessId -eq $trackedRootId -and $_.CommandLine -notmatch '--type='
  } | Select-Object -First 1)
  rootExitObservedAt = if ($rootExitObservedAt) { $rootExitObservedAt.ToString("o") } else { $null }
  aliveAtLastSample = $lastKnownRootAlive
  lastSampleTime = if ($lastSampleTime) { $lastSampleTime.ToString("o") } else { $null }
  cdpAttached = $cdpAttached
  cdpLastError = $cdpError
  processSamples = $samples.Count
  peakWorkingSetBytes = ($samples | Measure-Object workingSetBytes -Maximum).Maximum
  peakPrivateBytes = ($samples | Measure-Object privateBytes -Maximum).Maximum
  processIds = @($known.Keys)
  monitorOnly = [bool]$MonitorOnly
  monitorJobObject = $monitorSelfJob
  stdout = $stdoutPath
  stderr = $stderrPath
  rootProcessExitObservation = [pscustomobject]@{
    pid = $trackedRootId
    exitCode = $exitCode
    exitCodeAvailable = $false
    aliveAtLastSample = $lastKnownRootAlive
    aliveAtSummary = $rootProcessAliveAtSummary
    lastSampleTime = if ($lastSampleTime) { $lastSampleTime.ToString("o") } else { $null }
  }
  events = $windowsEvents
  crashDumps = $crashDumps
  traceRunId = $TraceRunId
  monitorExitedBeforeSummary = $false
  processSampleRange = if ($samples.Count) {
    [pscustomobject]@{
      first = ($samples | Select-Object -First 1).timestamp
      last = ($samples | Select-Object -Last 1).timestamp
    }
  } else { $null }
  eventQuery = [pscustomobject]@{
    log = "Application"
    from = $eventFrom.ToString("o")
    to = $eventTo.ToString("o")
    candidateEventCount = $events.Count
    matchedEventCount = $windowsEvents.Count
  }
  tracerError = if (Test-Path $traceErrorPath) { Get-Content $traceErrorPath -Raw } else { $null }
}
$pendingResult = "$resultPath.tmp"
    $result | ConvertTo-Json -Depth 8 | Set-Content -Path $pendingResult -Encoding utf8
Move-Item -Path $pendingResult -Destination $resultPath -Force
$processResult = $result
$windowsEvents | ConvertTo-Json -Depth 8 | Set-Content -Path $eventPath -Encoding utf8
Get-Content -Path $resultPath -Raw
} catch {
  $monitorFailed = $_.ToString()
  try { Add-Content -Path $traceErrorPath -Value $monitorFailed -ErrorAction SilentlyContinue } catch {}
} finally {
  try {
    $currentProcesses = @()
    try {
      $currentProcesses = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
        Where-Object {
          $known.ContainsKey([string]$_.ProcessId) -or
            $_.Name -eq "chrome.exe"
        })
    } catch {}
    $lastChrome = @()
    try { $lastChrome = @(Get-CimInstance Win32_Process -Filter "name='chrome.exe'" -ErrorAction SilentlyContinue) } catch {}
    $lastAllProcesses = @()
    try { $lastAllProcesses = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue) } catch {}
    $stillAlive = [bool](Get-Process -Id $trackedRootId -ErrorAction SilentlyContinue)
    $browserStillAlive = [bool]($lastChrome | Where-Object {
      $_.ProcessId -eq $trackedRootId -and $_.CommandLine -notmatch '--type='
    } | Select-Object -First 1)
    $finalResult = $null
    if (Test-Path $resultPath) {
      try { $finalResult = Get-Content $resultPath -Raw | ConvertFrom-Json } catch {}
    }
    $rootProcessAliveAtSummary = $browserStillAlive
    $stillAliveDescendants = @($lastAllProcesses | Where-Object {
      $known.ContainsKey([string]$_.ProcessId)
    } | Select-Object -ExpandProperty ProcessId)
    $eventFrom = if ($samples.Count) { ([datetime]$samples[0].timestamp).AddSeconds(-10) } else { $startTime.AddSeconds(-10) }
    $eventTo = (Get-Date).AddSeconds(10)
    $events = @(Get-WinEvent -FilterHashtable @{
      LogName = "Application"; StartTime = $eventFrom; EndTime = $eventTo
    } -ErrorAction SilentlyContinue | Where-Object {
      $_.ProviderName -match "Application Error|Windows Error Reporting"
    } | Select-Object TimeCreated, ProviderName, Id, LevelDisplayName, Message)
    $windowsEvents = @($events | Where-Object {
      $_.Message -match "chrome\.exe|$trackedRootId" -or $_.ProviderName -match "Application Error"
    })
    $profileFile = Join-Path $OutputDirectory "..\profile-path.txt"
    $profileValue = if (Test-Path $profileFile) { Get-Content $profileFile -Raw } else { $profilePathToken }
    if ($profileValue) {
      $crashDumps = @(Get-ChildItem (Join-Path $profileValue "Crashpad\reports") -File -ErrorAction SilentlyContinue |
        Where-Object { $samples.Count -and $_.LastWriteTime -ge [datetime]$samples[0].timestamp } |
        Select-Object FullName, Length, LastWriteTime)
    }
    $targetRows = @($trace | Where-Object { $_.pid -eq $rootPid })
    $targetLastObservedAlive = $targetRows.Count -gt 0
    $traceSampleIds = @($samples | ForEach-Object { $_.pid } | Where-Object { $_ } | Sort-Object -Unique)
    $result = if ($finalResult -and $finalResult.PSObject.Properties["monitorExitedBeforeSummary"]) {
      [pscustomobject]@{
        monitorPid = $finalResult.monitorPid
        rootPid = $finalResult.rootPid
        monitorExitedBeforeSummary = $true
        monitorExitObservedAt = $finalResult.monitorExitObservedAt
        recoveryObservedAt = (Get-Date).ToString("o")
        rootAliveAtMonitorEnd = $stillAlive
        trackedProcessesAliveAtMonitorEnd = @($stillAliveDescendants)
        rootBrowserStillAliveAtEnd = $browserStillAlive
        processSamples = $samples.Count
        peakWorkingSetBytes = ($samples | Measure-Object workingSetBytes -Maximum).Maximum
        peakPrivateBytes = ($samples | Measure-Object privateBytes -Maximum).Maximum
        processIds = $traceSampleIds
        stdout = Join-Path (Split-Path $ResultPath) "chrome.stdout.txt"
        stderr = Join-Path (Split-Path $ResultPath) "chrome.stderr.txt"
        stderrContent = if (Test-Path (Join-Path (Split-Path $ResultPath) "chrome.stderr.txt")) {
          Get-Content (Join-Path (Split-Path $ResultPath) "chrome.stderr.txt") -Raw
        } else { $null }
        rendererExits = @($rendererExits)
        rootProcessLastObservedAlive = $targetLastObservedAlive
        rootProcessExitCodeAvailable = $false
        timedOutAndKilledByTracer = $false
        monitorJobObject = $null
        tracerError = if (Test-Path (Join-Path (Split-Path $ResultPath) "tracer-error.txt")) {
          Get-Content (Join-Path (Split-Path $ResultPath) "tracer-error.txt") -Raw
        } else { $null }
        events = $windowsEvents
        crashDumps = $crashDumps
        traceRunId = $TraceRunId
        evidenceRebuiltAfterMonitorExit = $true
      }
    } elseif ($initializationComplete -and $processResult) {
      $processResult |
        Add-Member -NotePropertyName monitorProcessAliveAtFinalization -NotePropertyValue ([bool](Get-Process -Id $monitorProcessId -ErrorAction SilentlyContinue)) -Force -PassThru |
        Add-Member -NotePropertyName browserAliveAtFinalization -NotePropertyValue $browserStillAlive -Force -PassThru
    } else {
      [pscustomobject]@{
        startTime = $startTime.ToString("o")
        endTime = (Get-Date).ToString("o")
        executable = $Executable
        arguments = $launchArguments
        argumentList = $argumentList
        rootPid = $trackedRootId
        monitorPid = $monitorProcessId
        monitorWatcherPid = $monitorWatcherPid
        monitorOnly = [bool]$MonitorOnly
        rootAliveAtMonitorEnd = $stillAlive
        trackedProcessesAliveAtMonitorEnd = @($stillAliveDescendants)
        exitCode = $exitCode
        timedOutAndKilledByTracer = $timedOut
        launcherExitCode = if (-not $RootPid -and -not $MonitorOnly -and $process -and $process.HasExited) { $process.ExitCode } else { $null }
        browserExitCode = $browserExitCode
        browserExitTime = $browserExitTime
        browserExitSource = $browserExitSource
        rendererExits = @($rendererExits)
        rootBrowserStillAliveAtEnd = $browserStillAlive
        rootExitObservedAt = if ($rootExitObservedAt) { $rootExitObservedAt.ToString("o") } else { $null }
        aliveAtLastSample = $lastKnownRootAlive
        lastSampleTime = if ($lastSampleTime) { $lastSampleTime.ToString("o") } else { $null }
        cdpAttached = $cdpAttached
        cdpLastError = $cdpError
        processSamples = $samples.Count
        monitorExitedBeforeSummary = $false
        monitorJobObject = $monitorSelfJob
        peakWorkingSetBytes = ($samples | Measure-Object workingSetBytes -Maximum).Maximum
        peakPrivateBytes = ($samples | Measure-Object privateBytes -Maximum).Maximum
        stdout = $stdoutPath
        stderr = $stderrPath
        processIds = @($known.Keys)
        rootProcessExitCodeAvailable = $false
        events = $windowsEvents
        crashDumps = $crashDumps
        monitorError = $monitorFailed
        tracerError = if (Test-Path $traceErrorPath) { Get-Content $traceErrorPath -Raw } else { $null }
      }
    }
    $pendingResult = "$resultPath.tmp"
    $result | ConvertTo-Json -Depth 8 | Set-Content -Path $pendingResult -Encoding utf8
    Move-Item -Path $pendingResult -Destination $resultPath -Force
    if ($windowsEvents) { $windowsEvents | ConvertTo-Json -Depth 8 | Set-Content -Path $eventPath -Encoding utf8 }
  } catch {
    try { Set-Content -Path $script:traceErrorPath -Value "Finalization failed: $($_.ToString())" -Encoding utf8 } catch {}
  }
}
