# Stand-in for the daily run's start-daily-ao.ps1, for the isolated test of switch-to-installed.ps1 only.
# The real script builds and starts the daily Electron; this one starts the same KINDS of things with
# invented data: a daemon (owner persistent, from <checkout>\frontend\daemon), a "window" process at the
# path Stop-DailyFrontend looks for, and an update-watcher process. It takes the flags the real one takes.
# It refuses to run anywhere but GitHub Actions.
[CmdletBinding()]
param(
	[switch]$Boot, [switch]$AutoStart, [switch]$SwitchFromInstalled, [switch]$Notify, [switch]$NoWatcher, [switch]$Prepare,
	[string]$ConfigFile
)
$ErrorActionPreference = 'Stop'
if (-not (Test-Path -LiteralPath (Join-Path $env:USERPROFILE '.ao\daily\e2e-simulation.marker'))) { throw 'This stand-in only runs in the isolated test run (no simulation marker).' }

# Children must not inherit this script's stdout/stderr: whoever waits for this script through a pipe
# (the switch worker does) would otherwise wait for the daemon too. The real daily scripts do the same.
Add-Type -Namespace AoSim -Name Kernel32 -MemberDefinition @'
[DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr GetStdHandle(int nStdHandle);
[DllImport("kernel32.dll", SetLastError = true)] public static extern bool SetHandleInformation(IntPtr hObject, uint dwMask, uint dwFlags);
'@
foreach ($n in -10, -11, -12) {
	$h = [AoSim.Kernel32]::GetStdHandle($n)
	if ($h -ne [IntPtr]::Zero -and $h -ne [IntPtr]::new(-1)) { [void][AoSim.Kernel32]::SetHandleInformation($h, 1, 0) }
}

$ao = Join-Path $env:USERPROFILE '.ao'
$daily = Join-Path $ao 'daily'
$frontend = Join-Path $daily 'agent-ayoeb\frontend'
$logs = Join-Path $daily 'logs'
$null = New-Item -ItemType Directory -Force -Path $logs
$stamp = Get-Date -Format 'HHmmss'
$health = 'http://127.0.0.1:3001'
function Get-Up { try { Invoke-RestMethod -Uri "$health/healthz" -TimeoutSec 3 } catch { $null } }

# A new daily start replaces the daemon that is still up (gracefully; the sessions detach and are adopted again).
$old = Get-Up
if ($old) {
	Invoke-RestMethod -Method Post -Uri "$health/shutdown" -TimeoutSec 15 | Out-Null
	$deadline = (Get-Date).AddSeconds(40)
	while ((Get-Process -Id ([int]$old.pid) -ErrorAction SilentlyContinue) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 500 }
	if (Get-Process -Id ([int]$old.pid) -ErrorAction SilentlyContinue) { throw "daemon $($old.pid) did not stop" }
}

$manifest = Get-Content -Raw -LiteralPath (Join-Path $frontend 'daemon\dev-daemon.json') | ConvertFrom-Json
$env:AO_DATA_DIR = Join-Path $ao 'data'
$env:AO_RUN_FILE = Join-Path $ao 'running.json'
$env:AO_OWNER = 'persistent'
$env:AIDER_API_KEY = 'invented-not-a-real-key'
$env:PATH = "$(Join-Path $env:USERPROFILE 'e2e-stub-bin');$env:PATH"
# Output goes to files: a child that kept this script's pipes open would hold up whoever waits for the script.
$daemon = Start-Process -FilePath $manifest.path -ArgumentList 'daemon' -WorkingDirectory $frontend -WindowStyle Hidden -PassThru `
	-RedirectStandardOutput (Join-Path $logs "sim-daemon-$stamp.out.log") -RedirectStandardError (Join-Path $logs "sim-daemon-$stamp.err.log")
$deadline = (Get-Date).AddSeconds(120)
$up = $null
while (-not $up -and (Get-Date) -lt $deadline) {
	$up = Get-Up
	if ($up) { try { Invoke-RestMethod -Uri "$health/api/v1/sessions" -TimeoutSec 5 | Out-Null } catch { $up = $null } }
	if (-not $up) { Start-Sleep -Seconds 1 }
}
if (-not $up) { throw 'the simulated daily daemon did not come up' }
Remove-Item env:AO_DATA_DIR, env:AO_RUN_FILE, env:AO_OWNER -ErrorAction SilentlyContinue

# The "window": a process at exactly the path the daily scripts treat as the daily Electron.
$electron = Join-Path $frontend 'node_modules\electron\dist\electron.exe'
$running = @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -eq $electron })
if ($running.Count -eq 0) {
	$null = Start-Process -FilePath $electron -ArgumentList '-t', '127.0.0.1' -WindowStyle Hidden `
		-RedirectStandardOutput (Join-Path $logs "sim-window-$stamp.out.log") -RedirectStandardError (Join-Path $logs "sim-window-$stamp.err.log")
}

# The update watcher.
$watcher = $null
if (-not $NoWatcher) {
	$watching = @(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'update-daily-ao\.ps1.*-Watch' })
	if ($watching.Count -eq 0) {
		$watcher = Start-Process -FilePath (Get-Process -Id $PID).Path -ArgumentList '-NoProfile', '-File', (Join-Path $PSScriptRoot 'update-daily-ao.ps1'), '-Watch' -WindowStyle Hidden -PassThru `
			-RedirectStandardOutput (Join-Path $logs "sim-watcher-$stamp.out.log") -RedirectStandardError (Join-Path $logs "sim-watcher-$stamp.err.log")
	}
}

# The daily state, the way the real script leaves it.
$stateFile = Join-Path $daily 'state.json'
$state = if (Test-Path -LiteralPath $stateFile) { Get-Content -Raw -LiteralPath $stateFile | ConvertFrom-Json -AsHashtable } else { @{} }
$state['active'] = $true
if ($watcher) { $state['watcherPid'] = $watcher.Id }
$state['startedAt'] = (Get-Date).ToString('o')
$state | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $stateFile -Encoding utf8
Write-Host "simulated daily run: daemon $($daemon.Id) on port 3001"
