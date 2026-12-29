<#
.SYNOPSIS
  Read-only check before moving between the daily run and the installed Ayo app.

.DESCRIPTION
  Changes NOTHING. It reads the registry, scheduled tasks, shortcuts, processes
  and files, and asks the running daemon for /healthz and its session list. It
  writes no file, starts and stops nothing, and never calls /shutdown.

  Direction ToInstalled (default): can you install "Ayo Setup" and start the
  installed app without losing data or agents?
  Direction ToDaily: can you go back to the daily run?

  Ends with READY or NOT READY (n) and exits 0 or 1. Plan: docs/windows-installer.md.

.EXAMPLE
  pwsh -NoProfile -File scripts\windows-installer\check-switch.ps1 -InstallerPath "$HOME\Downloads\Ayo-Setup-0.14.8.exe"
#>
param(
	[ValidateSet('ToInstalled', 'ToDaily')][string]$Direction = 'ToInstalled',
	[string]$InstallerPath,
	[int]$Port = 3001
)
$ErrorActionPreference = 'Continue'
$problems = 0
function Ok([string]$m) { Write-Host "  OK        $m" -ForegroundColor Green }
function Info([string]$m) { Write-Host "  .         $m" }
function Bad([string]$m) { $script:problems++; Write-Host "  LET OP    $m" -ForegroundColor Yellow }
function Head([string]$m) { Write-Host ""; Write-Host "== $m" -ForegroundColor Cyan }
function Inside([string]$child, [string]$parent) {
	if (-not $child -or -not $parent) { return $false }
	try { return [IO.Path]::GetFullPath($child).StartsWith(([IO.Path]::GetFullPath($parent).TrimEnd('\') + '\'), [StringComparison]::OrdinalIgnoreCase) } catch { return $false }
}

$aoHome = Join-Path ([Environment]::GetFolderPath('UserProfile')) '.ao'
$runFile = Join-Path $aoHome 'running.json'
$installDir = Join-Path $env:LOCALAPPDATA 'Programs\agent-orchestrator'
$appGuid = 'd06535a3-65f7-5495-a483-b4bc9f28c80a'   # electron-builder's id for appId dev.agent-orchestrator.desktop

Write-Host "Ayo switch check ($Direction), read-only"

Head 'Disk'
$freeGb = [math]::Round((Get-PSDrive -Name ([IO.Path]::GetPathRoot($aoHome).Substring(0, 1))).Free / 1GB, 1)
if ($freeGb -ge 3) { Ok "$freeGb GB free (the installer needs well under 1 GB)" } else { Bad "only $freeGb GB free" }

Head 'Installed app (same appId)'
$uninstallKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\$appGuid"
$u = Get-ItemProperty -Path $uninstallKey -ErrorAction SilentlyContinue
$loc = (Get-ItemProperty -Path "HKCU:\Software\$appGuid" -ErrorAction SilentlyContinue).InstallLocation
if ($u) {
	Info "registered as '$($u.DisplayName)' version $($u.DisplayVersion), publisher '$($u.Publisher)'"
	Info "install folder: $loc"
	if ($loc -and -not (Test-Path -LiteralPath (Join-Path $loc 'agent-orchestrator.exe'))) { Bad 'the registered install folder has no agent-orchestrator.exe' }
	Info 'The new installer upgrades this entry in place (same appId); it runs the old uninstaller first, with --updated, which keeps app data.'
} else {
	Info 'no installed app registered: the installer makes a fresh install in %LOCALAPPDATA%\Programs\Ayo'
}
$inInstall = @()
if ($loc) { $inInstall = @(Get-CimInstance Win32_Process | Where-Object { Inside $_.ExecutablePath $loc }) }
if ($Direction -eq 'ToDaily') {
	# Going back, the installed Ayo is what is running; it is stopped on purpose (daemon first, agents keep running).
	if ($inInstall.Count -gt 0) { Info "$($inInstall.Count) process(es) run from the install folder (the installed Ayo; the way back stops it)" }
} elseif ($inInstall.Count -gt 0) {
	Bad "$($inInstall.Count) process(es) run from the install folder; the installer stops all of them: $((($inInstall | Select-Object -First 4).Name | Sort-Object -Unique) -join ', ')"
} else { Ok 'nothing runs from the install folder, so the installer stops nothing' }
$pending = Join-Path $env:LOCALAPPDATA 'agent-orchestrator-updater\pending'
if (Test-Path -LiteralPath $pending) { Info "leftover download of the previous maker's updater: $pending (never read by Ayo; safe to delete later)" }

if ($Direction -eq 'ToInstalled') {
	Head 'Installer file'
	if (-not $InstallerPath) { Info 'no -InstallerPath given; skipping' }
	elseif (-not (Test-Path -LiteralPath $InstallerPath)) { Bad "not found: $InstallerPath" }
	else {
		$f = Get-Item -LiteralPath $InstallerPath
		Ok ("{0} ({1} MB), sha256 {2}" -f $f.Name, [math]::Round($f.Length / 1MB, 1), (Get-FileHash -LiteralPath $InstallerPath -Algorithm SHA256).Hash)
		$sig = Get-AuthenticodeSignature -LiteralPath $InstallerPath
		Info "signature: $($sig.Status) (unsigned is expected; SmartScreen may ask once)"
	}
}

Head 'Running daemon and agents'
$run = $null
if (Test-Path -LiteralPath $runFile) { try { $run = Get-Content -Raw -LiteralPath $runFile | ConvertFrom-Json } catch { } }
$health = $null
if ($run -and $run.port) { try { $health = Invoke-RestMethod -Uri "http://127.0.0.1:$($run.port)/healthz" -TimeoutSec 3 } catch { } }
if (-not $health) {
	Info 'no daemon answers (nothing to carry over)'
} else {
	$kind = if (Inside $health.executablePath (Join-Path $aoHome 'app-bin')) { 'installed (staged copy)' }
		elseif ($loc -and (Inside $health.executablePath $loc)) { 'installed, running IN PLACE' }
		elseif (Inside $health.executablePath (Join-Path $aoHome 'daily')) { 'daily' } else { 'other' }
	Info "daemon pid $($run.pid) on port $($run.port), owner '$($run.owner)', kind: $kind"
	Info "binary: $($health.executablePath)"
	if ($run.port -ne $Port) { Bad "port is $($run.port), the plan assumes $Port" } else { Ok "port $Port" }
	if ($run.owner -ne 'persistent') { Bad "owner is '$($run.owner)': this daemon stops its agents when its window closes (the daily run is 'persistent')" } else { Ok 'daemon is persistent: it outlives the window' }
	if ($kind -eq 'installed, running IN PLACE') { Bad 'the daemon runs from the install folder: an update or uninstall would stop every agent' }
	try {
		$r = Invoke-RestMethod -Uri "http://127.0.0.1:$($run.port)/api/v1/sessions?includeTerminated=false" -TimeoutSec 15
		$all = if ($r.PSObject.Properties.Name -contains 'data') { @($r.data) } elseif ($r.PSObject.Properties.Name -contains 'sessions') { @($r.sessions) } else { @($r) }
		$live = @($all | Where-Object { -not $_.isTerminated })
		Ok "$($live.Count) live session(s) to carry over; save this number, the plan compares it afterwards"
	} catch { Bad "could not read the session list: $($_.Exception.Message)" }
}
$mine = $null
try { $mine = (Get-Process -Id $PID).Id } catch { }
$electron = @(Get-CimInstance Win32_Process | Where-Object { $_.Name -in 'electron.exe', 'agent-orchestrator.exe' -and $_.CommandLine -notmatch '--type=' })
foreach ($e in $electron) { Info "window process $($e.ProcessId): $($e.ExecutablePath)" }
if ($Direction -eq 'ToInstalled' -and ($electron | Where-Object { Inside $_.ExecutablePath (Join-Path $aoHome 'daily') }).Count -eq 0 -and $health) { Info 'no daily window is open (the daemon runs on its own)' }

Head 'Starts with Windows'
$startup = [Environment]::GetFolderPath('Startup')
Get-ChildItem -LiteralPath $startup -Filter '*.lnk' -ErrorAction SilentlyContinue | Where-Object { $_.Name -match 'Ayo|Orchestrator' } | ForEach-Object { Info "sign-in shortcut: $($_.Name)" }
$tasks = @(Get-ScheduledTask -ErrorAction SilentlyContinue | Where-Object {
		$a = ($_.Actions | ForEach-Object { "$($_.Execute) $($_.Arguments)" }) -join ' '
		$a -match 'agent-orchestrator\.exe|start-daily-ao|Ayo'
	})
if ($tasks.Count -eq 0) { Info 'no scheduled task starts Ayo (before sign-in nothing starts it)' }
foreach ($t in $tasks) {
	$trig = ($t.Triggers | ForEach-Object { $_.CimClass.CimClassName -replace '^MSFT_Task', '' -replace 'Trigger$', '' }) -join ','
	Info ("task {0}{1}: trigger [{2}], runs: {3}" -f $t.TaskPath, $t.TaskName, $trig, (($t.Actions | ForEach-Object { "$($_.Execute) $($_.Arguments)".Trim() }) -join ' | '))
}
# A boot task the daily switch repointed can be hidden from a normal user's task
# list (admin-only ACL); the daily state file remembers it.
$knownBoot = @()
try { $knownBoot = @((Get-Content -Raw -LiteralPath (Join-Path $aoHome 'daily\state.json') | ConvertFrom-Json).installedLoginItems.tasks) } catch { }
foreach ($k in $knownBoot) { Info "boot task (from the daily state, runs before sign-in): $($k.path)$($k.name), mode $($k.mode); the original action started the installed app" }
if ($Direction -eq 'ToInstalled' -and $knownBoot.Count -eq 0 -and ($tasks | Where-Object { ($_.Triggers | ForEach-Object { $_.CimClass.CimClassName }) -contains 'MSFT_TaskBootTrigger' }).Count -eq 0) {
	Info 'no boot task: after the switch Ayo starts at sign-in only, not before it'
}

Head 'Daily setup'
$stateFile = Join-Path $aoHome 'daily\state.json'
if (Test-Path -LiteralPath $stateFile) {
	try {
		$s = Get-Content -Raw -LiteralPath $stateFile | ConvertFrom-Json
		Info "daily active: $($s.active), started commit: $($s.startedCommit)"
		if ($s.watcherPid -and (Get-Process -Id $s.watcherPid -ErrorAction SilentlyContinue)) { Info "daily update watcher is running (pid $($s.watcherPid)); stop it before the switch so it cannot restart the daily window" }
	} catch { Bad 'daily state.json is unreadable' }
} else { Info 'no daily setup on this machine' }
$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
$parts = @($userPath -split ';' | Where-Object { $_ })
foreach ($p in $parts) { if ($p -ieq (Join-Path $aoHome 'daily\bin')) { Info "user PATH has $p (the daily ao.exe)" } elseif ($p -ieq (Join-Path $aoHome 'bin')) { Info "user PATH has $p (the installed app's ao.exe)" } }

Head 'Data that must stay exactly where it is'
foreach ($name in 'data', 'electron', 'running.json', 'remotes.json', 'cloud-auth.bin', 'ui-settings.json') {
	$p = Join-Path $aoHome $name
	if (Test-Path -LiteralPath $p) { Ok "$p" } else { Info "missing (fine if never used): $p" }
}
Info 'The installed app reads the same places as the daily run: data dir ~/.ao/data, Electron profile ~/.ao/electron, run file ~/.ao/running.json, port 3001. Nothing is copied.'

Write-Host ""
if ($problems -eq 0) { Write-Host "READY ($Direction): nothing in the way. This check changed nothing." -ForegroundColor Green; exit 0 }
Write-Host "NOT READY ($problems thing(s) above marked LET OP). This check changed nothing." -ForegroundColor Yellow
exit 1
