<#
Isolated test of scripts/windows-installer/switch-to-installed.ps1 on a throwaway GitHub Windows runner.
It never runs on the owner's computer: it installs Ayo, changes a scheduled task, the Startup folder and
the user PATH for real. It refuses to run anywhere but GitHub Actions.

A simulated daily run, with invented data, stands in for the owner's daily setup: a daemon (owner
persistent) with two long sessions, a "window" and an update watcher (stand-in processes at the paths the
daily scripts look for), a Startup autostart shortcut, a boot-style scheduled task that starts the daily
launcher, and a daily state file. Then:

  A  sha256 does not match   -> stops before any change (exit 3)
  B  permission refused      -> nothing changed, the daily run keeps running (exit 2)
  C  forced failure          -> after the real install and start, a check fails on purpose and the script
                                goes back to the daily run by itself, sessions intact (exit 4)
  D  success                 -> installed app from ~/.ao/app-bin, owner persistent, phone app, same sessions,
                                sign-in start, boot task --daemon-only, PATH, daily run off (exit 0)
  E  switch back (-SwitchBack) -> daily run again, everything as it was
#>
[CmdletBinding()]
param(
	[Parameter(Mandatory)][string]$LegacyInstaller,
	[Parameter(Mandatory)][string]$NextInstaller,
	[Parameter(Mandatory)][string]$OutDir,
	[string]$NextVersion = '0.16.2'
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if ($env:GITHUB_ACTIONS -ne 'true') { throw 'This test installs Ayo and changes tasks, shortcuts and the PATH for real. It only runs on GitHub Actions.' }

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..')).Path
$UserHome = $env:USERPROFILE
$AoHome = Join-Path $UserHome '.ao'
$InstallDir = Join-Path $env:LOCALAPPDATA 'Programs\agent-orchestrator'
$AppExe = Join-Path $InstallDir 'agent-orchestrator.exe'
$UninstallKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\d06535a3-65f7-5495-a483-b4bc9f28c80a'
$Daily = Join-Path $AoHome 'daily'
$Frontend = Join-Path $Daily 'agent-ayoeb\frontend'
$ScriptsDir = Join-Path $Daily 'scripts'
$Startup = [Environment]::GetFolderPath('Startup')
$AutostartLink = Join-Path $Startup 'Ayo (daily) autostart.lnk'
$AyoLink = Join-Path $Startup 'Ayo.lnk'
$InstallerHome = Join-Path $AoHome 'installer'
$SwitchScript = Join-Path $RepoRoot 'scripts\windows-installer\switch-to-installed.ps1'
$StubDir = Join-Path $UserHome 'e2e-stub-bin'
$Api = 'http://127.0.0.1:3001'
$TaskPath = '\AoE2e\'
$TaskName = 'Boot'
$null = New-Item -ItemType Directory -Force $OutDir
$OutDir = (Resolve-Path $OutDir).Path
$LogFile = Join-Path $OutDir 'switch-run.log'
$Results = [System.Collections.Generic.List[object]]::new()
$script:Failed = $false

Get-ChildItem env: | Where-Object { $_.Name -like 'AO_*' -or $_.Name -like 'VITE_*' } | ForEach-Object { Remove-Item "env:$($_.Name)" }

function Log([string]$Message) { $line = "$(Get-Date -Format 'HH:mm:ss') $Message"; Write-Host $line; Add-Content -Path $LogFile -Value $line }
function Assert([bool]$Condition, [string]$Message) { if (-not $Condition) { throw $Message }; Log "  ok: $Message" }
function Wait-Until([scriptblock]$Condition, [int]$TimeoutSec, [string]$What) {
	$deadline = (Get-Date).AddSeconds($TimeoutSec)
	while ((Get-Date) -lt $deadline) { try { $v = & $Condition; if ($v) { return $v } } catch { }; Start-Sleep -Milliseconds 700 }
	throw "timed out after ${TimeoutSec}s waiting for: $What"
}
function Get-Health { try { Invoke-RestMethod -Uri "$Api/healthz" -TimeoutSec 4 } catch { $null } }
function ConvertTo-List($R) {
	if ($null -eq $R) { return @() }
	foreach ($n in 'data', 'sessions', 'projects', 'items') { if ($R.PSObject.Properties.Name -contains $n) { return @($R.$n) } }
	@($R)
}
# The phone connection as the status endpoint reports it (never the password).
function Get-PhoneNow {
	try {
		$s = Invoke-RestMethod -Uri "$Api/api/v1/mobile/status" -TimeoutSec 8
		@{ enabled = [bool]$s.enabled; port = [int]$s.port; browserRemoteAccess = [bool]$s.browserRemoteAccess; loopbackOnly = [bool]$s.loopbackOnly; noPublicTunnel = [bool]$s.noPublicTunnel }
	} catch { $null }
}
function Test-SamePhone($A, $B) { if (-not $A -or -not $B) { return $false }; foreach ($k in 'enabled', 'port', 'browserRemoteAccess', 'loopbackOnly', 'noPublicTunnel') { if ([string]$A[$k] -ne [string]$B[$k]) { return $false } }; $true }
# The phone connection was on before: it must be back by itself, on the same port with the same settings, and /m/ must answer.
function Assert-PhoneSame([string]$Why) {
	$null = Wait-Until { Test-SamePhone (Get-PhoneNow) $ctx.Phone } 60 "$Why : the phone connection is back with the same settings"
	Log "  ok: $Why : the phone connection is on, port $($ctx.Phone.port), same settings"
	$null = Wait-Until { (Invoke-WebRequest -Uri "http://127.0.0.1:$($ctx.Phone.port)/m/" -UseBasicParsing -TimeoutSec 8).StatusCode -eq 200 } 30 "$Why : /m/ answers"
	Log "  ok: $Why : the phone app /m/ answers"
}
function Get-LiveIds {
	@(ConvertTo-List (Invoke-RestMethod -Uri "$Api/api/v1/sessions?includeTerminated=false" -TimeoutSec 15) | Where-Object { -not $_.isTerminated } | ForEach-Object { [string]$_.id } | Sort-Object)
}
function Get-PtyHostPids { @(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match ' pty-host ' } | ForEach-Object { [int]$_.ProcessId } | Sort-Object) }
function Get-Procs([string]$Path) { @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath -ieq $Path } | ForEach-Object { [int]$_.ProcessId }) }
function Get-WatcherPids { @(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'update-daily-ao\.ps1.*-Watch' } | ForEach-Object { [int]$_.ProcessId }) }
function Get-FakeWindowPids { Get-Procs (Join-Path $Frontend 'node_modules\electron\dist\electron.exe') }
function Get-InstalledAppPids { Get-Procs $AppExe }
function Get-InstalledVersion { try { (Get-ItemProperty $UninstallKey -ErrorAction Stop).DisplayVersion } catch { $null } }
function Get-TaskXml {
	$svc = New-Object -ComObject Schedule.Service; $svc.Connect()
	$svc.GetFolder($TaskPath.TrimEnd('\')).GetTask($TaskName).Xml
}
function Get-UserPath { [Environment]::GetEnvironmentVariable('Path', 'User') }
function Get-DailyState { Get-Content -Raw (Join-Path $Daily 'state.json') | ConvertFrom-Json }
function Get-LastResult { Get-Content -Raw (Join-Path $InstallerHome 'last-result.json') | ConvertFrom-Json }

function Invoke-Ao([string[]]$ArgList) {
	$ao = Join-Path $Frontend 'daemon\dev-sim\ao.exe'
	$env:AO_RUN_FILE = Join-Path $AoHome 'running.json'
	try { $text = & $ao @ArgList 2>&1 | Out-String; $code = $LASTEXITCODE } finally { Remove-Item env:AO_RUN_FILE -ErrorAction SilentlyContinue }
	Log "ao $($ArgList -join ' ') -> exit $code`n$text"
	if ($code -ne 0) { throw "ao $($ArgList -join ' ') failed (exit $code)" }
}

function Invoke-Switch([string[]]$ArgList) {
	$started = Get-Date
	$text = & pwsh -NoProfile -ExecutionPolicy Bypass -File $SwitchScript @ArgList 2>&1 | Out-String
	$code = $LASTEXITCODE
	Set-Content (Join-Path $OutDir "switch-output-$(Get-Date -Format 'HHmmss').txt") $text
	Log "switch-to-installed $($ArgList -join ' ') -> exit $code ($([int]((Get-Date) - $started).TotalSeconds)s)"
	[pscustomobject]@{ Code = $code; Output = $text }
}

function Save-Evidence([string]$Name) {
	$ev = Join-Path $OutDir "evidence-$Name"
	$null = New-Item -ItemType Directory -Force $ev
	foreach ($p in @($InstallerHome, (Join-Path $Daily 'logs'))) {
		if (Test-Path $p) { Get-ChildItem $p -Recurse -File -ErrorAction SilentlyContinue | Where-Object { $_.Extension -in '.log', '.json', '.txt' } | ForEach-Object { Copy-Item $_.FullName (Join-Path $ev ($_.FullName.Substring($AoHome.Length + 1) -replace '[\\/:]', '_')) -ErrorAction SilentlyContinue } }
	}
	try { Copy-Item (Join-Path $Daily 'state.json') $ev -ErrorAction SilentlyContinue } catch { }
	try { Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -match 'agent-orchestrator|\.ao\\|ping|aider|pwsh' } | Select-Object ProcessId, Name, ExecutablePath, CommandLine | Format-List | Out-String | Set-Content (Join-Path $ev 'processes.txt') } catch { }
	try { Get-Health | ConvertTo-Json -Depth 5 | Set-Content (Join-Path $ev 'healthz.json') } catch { }
}

function Step([string]$Name, [scriptblock]$Body) {
	if ($script:Failed) { Write-Host "SKIPPED  $Name (an earlier step failed)"; $Results.Add([pscustomobject]@{ Step = $Name; Result = 'SKIPPED'; Detail = 'an earlier step failed' }); return }
	Log "=== $Name"
	$started = Get-Date
	try {
		& $Body
		$s = [int]((Get-Date) - $started).TotalSeconds
		Write-Host "PASS     $Name (${s}s)"; $Results.Add([pscustomobject]@{ Step = $Name; Result = 'PASS'; Detail = "${s}s" })
	} catch {
		$script:Failed = $true
		Write-Host "FAIL     $Name : $($_.Exception.Message)"; Log $_.ScriptStackTrace
		$Results.Add([pscustomobject]@{ Step = $Name; Result = 'FAIL'; Detail = ($_.Exception.Message -split "`n")[0] })
		Save-Evidence ($Name -replace '[^0-9A-Za-z]+', '-')
	}
}

# What must be true whenever the daily run is the one running (at the start, and after a way back).
function Assert-DailyRunning([string[]]$Sessions, [int[]]$PtyPids, [string]$TaskXml, [string]$PathBefore, [string]$Why) {
	$h = Get-Health
	Assert ($null -ne $h) "$Why : a daemon answers"
	Assert ($h.executablePath.StartsWith((Join-Path $Frontend 'daemon') + '\', [StringComparison]::OrdinalIgnoreCase)) "$Why : it is the daily daemon ($($h.executablePath))"
	Assert ((Get-Content -Raw (Join-Path $AoHome 'running.json') | ConvertFrom-Json).owner -eq 'persistent') "$Why : owner is persistent"
	Assert (((Get-LiveIds) -join ',') -eq ($Sessions -join ',')) "$Why : the same live sessions ($($Sessions -join ', '))"
	Assert (((Get-PtyHostPids) -join ',') -eq ($PtyPids -join ',')) "$Why : the very same session processes (nothing was restarted)"
	Assert ((Get-FakeWindowPids).Count -ge 1) "$Why : the daily window is open"
	Assert ((Get-WatcherPids).Count -ge 1) "$Why : the update watcher runs"
	Assert (Test-Path $AutostartLink) "$Why : 'Ayo (daily) autostart.lnk' is in the Startup folder"
	Assert (-not (Test-Path $AyoLink)) "$Why : no 'Ayo.lnk' sign-in start"
	Assert ((Get-TaskXml) -ceq $TaskXml) "$Why : the boot task is exactly as it was"
	Assert ((Get-UserPath) -ceq $PathBefore) "$Why : the user PATH is exactly as it was"
	Assert ((Get-DailyState).active -eq $true) "$Why : the daily state is active"
	Assert ((Get-InstalledAppPids).Count -eq 0) "$Why : the installed Ayo is not running"
	Assert-PhoneSame $Why
}

$sessionNames = @('invented session one', 'invented session two')
$ctx = @{}

try {
	Log "runner: $([Environment]::OSVersion.VersionString), user $env:USERNAME"
	Assert (-not (Test-Path $AoHome)) 'the runner starts without a ~/.ao'

	Step 'setup: the simulated daily run' {
		# The old app, as on the owner's PC (the daily run replaced it, but it is still installed).
		$p = Start-Process -FilePath $LegacyInstaller -ArgumentList @('/S', '/currentuser', "/D=$InstallDir") -Wait -PassThru
		Assert ($p.ExitCode -eq 0) 'the old build installed'
		# Its daemon binary stands in for the daily daemon.
		$sim = Join-Path $Frontend 'daemon\dev-sim'
		$null = New-Item -ItemType Directory -Force $sim, (Join-Path $Frontend 'node_modules\electron\dist'), $ScriptsDir, (Join-Path $Daily 'logs')
		Set-Content (Join-Path $Daily 'e2e-simulation.marker') 'made by switch.ps1 on a GitHub runner'
		Copy-Item (Join-Path $InstallDir 'resources\daemon\ao.exe') (Join-Path $sim 'ao.exe')
		@{ path = (Join-Path $sim 'ao.exe') } | ConvertTo-Json | Set-Content (Join-Path $Frontend 'daemon\dev-daemon.json')
		Copy-Item (Join-Path $env:SystemRoot 'System32\PING.EXE') (Join-Path $Frontend 'node_modules\electron\dist\electron.exe')
		Copy-Item (Join-Path $PSScriptRoot 'daily-sim\*.ps1') $ScriptsDir
		# The stand-in agent finds itself through the user PATH, which a detached worker sees.
		[Environment]::SetEnvironmentVariable('Path', "$StubDir;" + (Get-UserPath), 'User')
		[Environment]::SetEnvironmentVariable('AIDER_API_KEY', 'invented-not-a-real-key', 'User')
		Set-Content (Join-Path $UserHome '.e2e-stub-seconds') 3000
		$env:PATH = "$StubDir;$env:PATH"
		$env:AIDER_API_KEY = 'invented-not-a-real-key'
		# Invented files that must never change.
		$null = New-Item -ItemType Directory -Force (Join-Path $AoHome 'e2e-sentinel'), (Join-Path $AoHome 'data')
		1..3 | ForEach-Object { Set-Content (Join-Path $AoHome "e2e-sentinel\note-$_.txt") "invented note $_ $([guid]::NewGuid())" }
		Set-Content (Join-Path $AoHome 'data\e2e-sentinel.json') '{"invented":true}'
		$ctx.Sentinels = Get-ChildItem (Join-Path $AoHome 'e2e-sentinel'), (Join-Path $AoHome 'data\e2e-sentinel.json') -File -Recurse | ForEach-Object { "$($_.FullName)|$((Get-FileHash $_.FullName).Hash)" }
		# The sign-in autostart of the daily run.
		$null = New-Item -ItemType Directory -Force $Startup
		$lnk = (New-Object -ComObject WScript.Shell).CreateShortcut($AutostartLink)
		$lnk.TargetPath = Join-Path $env:SystemRoot 'System32\conhost.exe'
		$lnk.Arguments = "--headless pwsh -NoProfile -File `"$ScriptsDir\start-daily-ao.ps1`" -AutoStart"
		$lnk.Save()
		# The boot-style task that starts the daily launcher (a logon trigger: only a real boot trigger needs more rights).
		$action = New-ScheduledTaskAction -Execute (Join-Path $env:SystemRoot 'System32\conhost.exe') -Argument "--headless `"$((Get-Command pwsh).Source)`" -NoProfile -ExecutionPolicy Bypass -File `"$ScriptsDir\start-daily-ao.ps1`" -Boot" -WorkingDirectory $ScriptsDir
		$null = Register-ScheduledTask -TaskPath $TaskPath -TaskName $TaskName -Action $action -Trigger (New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME) -Description 'invented boot task of the simulated daily run'
		$ctx.TaskXml = Get-TaskXml
		# The daily state the daily scripts would have written.
		@{ active = $true; installedLoginItems = @{ runValues = @(); startupLinks = @(); tasks = @(@{ path = $TaskPath; name = $TaskName; mode = 'repointed'; originalXml = $ctx.TaskXml; logonType = 3 }) }; autostartLink = $AutostartLink } |
			ConvertTo-Json -Depth 8 | Set-Content (Join-Path $Daily 'state.json')
		# Through files, not a pipe, and WaitForExit instead of Start-Process -Wait: -Wait also waits for every
		# process the start leaves running (the daemon, the window, the watcher), which is forever.
		$startOut = Join-Path $OutDir 'daily-start.out.log'
		$sp = Start-Process -FilePath (Get-Command pwsh).Source -ArgumentList '-NoProfile', '-File', (Join-Path $ScriptsDir 'start-daily-ao.ps1') -PassThru -WindowStyle Hidden `
			-RedirectStandardOutput $startOut -RedirectStandardError "$startOut.err"
		Assert ($sp.WaitForExit(180000)) 'the simulated daily start finished within 3 minutes'
		Log "  daily start: $(Get-Content $startOut -Raw) $(Get-Content "$startOut.err" -Raw)"
		Assert ($sp.ExitCode -eq 0) 'the simulated daily start exited with 0'
		Wait-Until { Get-Health } 60 'the daily daemon'
		$projectless = $sessionNames | ForEach-Object { Invoke-Ao @('spawn', '--standalone', '--harness', 'aider', '--mode', 'tui', '--name', $_, '--skip-agent-check') }
		Start-Sleep -Seconds 8
		# The owner's phone connection is on (private network only); it must survive every scenario untouched.
		Invoke-RestMethod -Method Post -Uri "$Api/api/v1/mobile/enable-lan-only" -TimeoutSec 30 | Out-Null
		$ctx.Phone = Get-PhoneNow
		Assert ($ctx.Phone -and $ctx.Phone.enabled -and $ctx.Phone.port -gt 0) "the phone connection is on (port $($ctx.Phone.port))"
		$ctx.Sessions = Get-LiveIds
		$ctx.PtyPids = Get-PtyHostPids
		$ctx.PathBefore = Get-UserPath
		$ctx.DailyDaemonPid = [int](Get-Health).pid
		Log "  live sessions: $($ctx.Sessions -join ', '); session processes: $($ctx.PtyPids -join ', ')"
		Assert ($ctx.Sessions.Count -ge 2) 'two invented sessions are live'
		Assert ($ctx.PtyPids.Count -ge 2) 'their session processes run'
		Assert-DailyRunning $ctx.Sessions $ctx.PtyPids $ctx.TaskXml $ctx.PathBefore 'start'
		Assert ((Get-InstalledVersion) -eq '0.15.3') 'the old app is installed (0.15.3)'
	}

	Step 'A: a wrong sha256 stops before any change' {
		$r = Invoke-Switch @('-Version', $NextVersion, '-InstallerPath', $NextInstaller, '-Sha256', ('0' * 64), '-Yes', '-Wait', '-NoNotice')
		Assert ($r.Code -eq 3) "exit code 3 (was $($r.Code))"
		Assert ((Get-LastResult).outcome -eq 'niet-gereed' -and (Get-LastResult).text -match 'sha256') 'the result says the sha256 did not match'
		Assert ((Get-Health).pid -eq $ctx.DailyDaemonPid) 'the daily daemon was never touched'
		Assert ((Get-InstalledVersion) -eq '0.15.3') 'nothing was installed'
		Assert-DailyRunning $ctx.Sessions $ctx.PtyPids $ctx.TaskXml $ctx.PathBefore 'after A'
	}

	# A GitHub release file comes back as raw bytes (application/octet-stream), also sha256.txt. The script must read it
	# as text. A local server stands in for GitHub; the switch stops right after the download and the sha256 check
	# (a session that is still busy), so nothing changes.
	Step 'A2: a sha256.txt that arrives as bytes is read, and a wrong one is refused' {
		$served = Join-Path $OutDir 'release-served'
		$null = New-Item -ItemType Directory -Force $served
		Copy-Item $NextInstaller (Join-Path $served "Ayo-Setup-$NextVersion.exe")
		$hash = (Get-FileHash $NextInstaller).Hash.ToLowerInvariant()
		$port = 18765
		$srv = Start-Process -FilePath (Get-Command pwsh).Source -ArgumentList '-NoProfile', '-File', (Join-Path $PSScriptRoot 'release-server.ps1'), $served, $port -PassThru -WindowStyle Hidden -RedirectStandardOutput (Join-Path $OutDir 'serve.out.log') -RedirectStandardError (Join-Path $OutDir 'serve.err.log')
		try {
			$null = Wait-Until { (Invoke-WebRequest -Uri "http://127.0.0.1:$port/sha256.txt" -UseBasicParsing -TimeoutSec 3 -SkipHttpErrorCheck).StatusCode -in 200, 404 } 40 'the local release server'
			$ct = (Invoke-WebRequest -Uri "http://127.0.0.1:$port/Ayo-Setup-$NextVersion.exe" -Method Head -UseBasicParsing).Headers['Content-Type']
			Assert ("$ct" -match 'octet-stream') "the server answers like a GitHub release file (Content-Type $ct)"
			$common = @('-Version', $NextVersion, '-ReleaseBaseUrl', "http://127.0.0.1:$port", '-Yes', '-Wait', '-NoNotice', '-TestFault', 'BusySession', '-WaitIdleMinutes', '0.05')
			# 1. The right sha256.txt (with a byte order mark and Windows line endings, as a hand-made one can have).
			[IO.File]::WriteAllBytes((Join-Path $served 'sha256.txt'), [byte[]]((0xEF, 0xBB, 0xBF) + [Text.Encoding]::UTF8.GetBytes("$hash  Ayo-Setup-$NextVersion.exe`r`n")))
			$r = Invoke-Switch $common
			$res = Get-LastResult
			Assert ($r.Code -eq 3 -and $res.text -match 'midden in een beurt') "the download and the sha256 check passed; the switch then stopped for the busy session ($($res.text))"
			Assert ($null -ne (Get-ChildItem $InstallerHome -Recurse -Filter "Ayo-Setup-$NextVersion.exe" -ErrorAction SilentlyContinue | Select-Object -First 1)) 'the installer was downloaded'
			# 2. A sha256.txt with another hash is refused before anything changes.
			Set-Content (Join-Path $served 'sha256.txt') ("0" * 64 + "  Ayo-Setup-$NextVersion.exe")
			$r = Invoke-Switch $common
			$res = Get-LastResult
			Assert ($r.Code -eq 3 -and $res.text -match 'sha256 klopt niet') "a wrong sha256.txt is refused ($($res.text))"
		} finally {
			if ($srv -and -not $srv.HasExited) { Stop-Process -Id $srv.Id -Force }
		}
		Assert ((Get-Health).pid -eq $ctx.DailyDaemonPid) 'the daily daemon was never touched'
		Assert ((Get-InstalledVersion) -eq '0.15.3') 'nothing was installed'
		Assert-DailyRunning $ctx.Sessions $ctx.PtyPids $ctx.TaskXml $ctx.PathBefore 'after A2'
	}
	Step 'B: a refused permission changes nothing' {
		$r = Invoke-Switch @('-Version', $NextVersion, '-InstallerPath', $NextInstaller, '-Sha256', (Get-FileHash $NextInstaller).Hash, '-Yes', '-Wait', '-NoNotice', '-TestFault', 'RefusePermission')
		Assert ($r.Code -eq 2) "exit code 2 (was $($r.Code))"
		$res = Get-LastResult
		Assert ($res.outcome -eq 'geweigerd') "the result says the permission was refused ($($res.outcome))"
		Assert ((Get-Health).pid -eq $ctx.DailyDaemonPid) 'the daily daemon was never touched'
		Assert ((Get-InstalledVersion) -eq '0.15.3') 'nothing was installed'
		Assert-DailyRunning $ctx.Sessions $ctx.PtyPids $ctx.TaskXml $ctx.PathBefore 'after B'
	}

	# The boot task is already repointed when the worker starts; a failure before anything is stopped must put it
	# back and leave the daily run completely alone (no restart at all).
	Step 'B2: a failure before the stop changes nothing' {
		$r = Invoke-Switch @('-Version', $NextVersion, '-InstallerPath', $NextInstaller, '-Sha256', (Get-FileHash $NextInstaller).Hash, '-Yes', '-Wait', '-NoNotice', '-TestFault', 'FailBeforeStop')
		Assert ($r.Code -eq 3) "exit code 3, nothing changed (was $($r.Code))"
		$res = Get-LastResult
		Assert ($res.outcome -eq 'niet-gereed' -and $res.nothingChanged -eq $true) "the result says nothing changed ($($res.text))"
		Assert ((Get-Health).pid -eq $ctx.DailyDaemonPid) 'the daily daemon was never touched (same process)'
		Assert ((Get-InstalledVersion) -eq '0.15.3') 'nothing was installed'
		Assert ((Get-Content (Get-ChildItem (Join-Path $InstallerHome 'logs') -Filter 'switch-*-worker.log' | Sort-Object LastWriteTime | Select-Object -Last 1).FullName -Raw) -match 'testfout voor het stoppen') 'the log names the forced failure'
		Assert-DailyRunning $ctx.Sessions $ctx.PtyPids $ctx.TaskXml $ctx.PathBefore 'after B2'
	}

	# A session still in the middle of a turn after the waiting time: stop, nothing changed, boot task put back (no -Force).
	Step 'B3: a session still busy after the wait stops the switch' {
		$r = Invoke-Switch @('-Version', $NextVersion, '-InstallerPath', $NextInstaller, '-Sha256', (Get-FileHash $NextInstaller).Hash, '-Yes', '-Wait', '-NoNotice', '-TestFault', 'BusySession', '-WaitIdleMinutes', '0.05')
		Assert ($r.Code -eq 3) "exit code 3, nothing changed (was $($r.Code))"
		$res = Get-LastResult
		Assert ($res.outcome -eq 'niet-gereed' -and $res.nothingChanged -eq $true -and $res.text -match 'midden in een beurt') "the result says a session was still busy and nothing changed ($($res.text))"
		Assert ((Get-Health).pid -eq $ctx.DailyDaemonPid) 'the daily daemon was never touched (same process)'
		Assert ((Get-InstalledVersion) -eq '0.15.3') 'nothing was installed'
		Assert-DailyRunning $ctx.Sessions $ctx.PtyPids $ctx.TaskXml $ctx.PathBefore 'after B3'
	}
	Step 'C: a forced failure goes back by itself' {
		$r = Invoke-Switch @('-Version', $NextVersion, '-InstallerPath', $NextInstaller, '-Sha256', (Get-FileHash $NextInstaller).Hash, '-Yes', '-Wait', '-NoNotice', '-TestFault', 'FailVerification')
		Assert ($r.Code -eq 4) "exit code 4, back at the daily run (was $($r.Code))"
		$res = Get-LastResult
		Assert ($res.outcome -eq 'teruggezet' -and $res.allBack -eq $true) "the result says 'teruggezet' and everything came back ($($res.text))"
		Assert ((Get-InstalledVersion) -eq $NextVersion) 'the installer did run (the failure came after it)'
		Assert-DailyRunning $ctx.Sessions $ctx.PtyPids $ctx.TaskXml $ctx.PathBefore 'after C'
		Assert ((Get-Content (Join-Path $InstallerHome 'notices.log') -Raw) -match 'Teruggezet') "the notice says 'Teruggezet'"
		Assert ((Get-Content (Get-ChildItem (Join-Path $InstallerHome 'logs') -Filter 'switch-*-worker.log' | Sort-Object LastWriteTime | Select-Object -Last 1).FullName -Raw) -match 'geforceerde testfout') 'the log names the forced failure'
		Assert ($null -ne (Get-ChildItem (Join-Path $InstallerHome 'backup') -Directory | Select-Object -First 1)) 'there is a backup folder'
	}

	Step 'D: the switch succeeds' {
		$r = Invoke-Switch @('-Version', $NextVersion, '-InstallerPath', $NextInstaller, '-Sha256', (Get-FileHash $NextInstaller).Hash, '-Yes', '-Wait', '-NoNotice')
		Assert ($r.Code -eq 0) "exit code 0 (was $($r.Code))"
		$res = Get-LastResult
		Assert ($res.outcome -eq 'gelukt') "the result says 'gelukt' ($($res.text))"
		$h = Get-Health
		Assert ($h.executablePath.StartsWith((Join-Path $AoHome 'app-bin') + '\', [StringComparison]::OrdinalIgnoreCase)) "the daemon runs from ~/.ao/app-bin ($($h.executablePath))"
		Assert ((Get-Content -Raw (Join-Path $AoHome 'running.json') | ConvertFrom-Json).owner -eq 'persistent') 'owner is persistent'
		Assert (((Get-LiveIds) -join ',') -eq ($ctx.Sessions -join ',')) 'every live session from before is still live'
		Assert (((Get-PtyHostPids) -join ',') -eq ($ctx.PtyPids -join ',')) 'the very same session processes run'
		Assert-PhoneSame 'after D'
		Assert ((Get-InstalledAppPids).Count -ge 1) 'the installed Ayo runs'
		Assert ((Get-InstalledVersion) -eq $NextVersion) "Windows lists version $NextVersion"
		Assert (Test-Path (Join-Path $AoHome 'bin\ao.exe')) '~/.ao/bin/ao.exe exists'
		Assert ((Get-FakeWindowPids).Count -eq 0 -and (Get-WatcherPids).Count -eq 0) 'the daily window and the update watcher are gone'
		Assert (-not (Test-Path $AutostartLink)) "'Ayo (daily) autostart.lnk' is out of the Startup folder"
		Assert ((Get-ChildItem (Join-Path $InstallerHome 'backup') -Recurse -Filter 'Ayo (daily) autostart.lnk').Count -ge 1) 'it is in the backup, not deleted'
		Assert (Test-Path $AyoLink) "'Ayo.lnk' is in the Startup folder"
		$sc = (New-Object -ComObject WScript.Shell).CreateShortcut($AyoLink)
		Assert ($sc.TargetPath -eq $AppExe -and $sc.Arguments -eq '--start-minimized') "it starts $AppExe --start-minimized"
		$xml = Get-TaskXml
		Assert ($xml -match '--daemon-only' -and $xml -match 'agent-orchestrator\.exe' -and $xml -notmatch 'start-daily-ao') 'the boot task now starts Ayo with --daemon-only'
		Assert (([xml]$xml).Task.Triggers.InnerXml -eq ([xml]$ctx.TaskXml).Task.Triggers.InnerXml -and ([xml]$xml).Task.Principals.InnerXml -eq ([xml]$ctx.TaskXml).Task.Principals.InnerXml) 'its trigger and account are unchanged'
		Assert (((Get-UserPath) -split ';')[0] -ieq (Join-Path $AoHome 'bin')) '~/.ao/bin is first on the user PATH'
		Assert ((Get-DailyState).active -eq $false) 'the daily state is off, so the daily scripts do not start again by themselves'
		Assert ((Get-Content (Join-Path $InstallerHome 'notices.log') -Raw) -match 'Gelukt') "the notice says 'Gelukt'"
		Assert (Test-Path (Join-Path $Daily 'agent-ayoeb\frontend\daemon\dev-daemon.json')) 'the daily checkout is still there'
		$now = Get-ChildItem (Join-Path $AoHome 'e2e-sentinel'), (Join-Path $AoHome 'data\e2e-sentinel.json') -File -Recurse | ForEach-Object { "$($_.FullName)|$((Get-FileHash $_.FullName).Hash)" }
		Assert (($now -join ';') -eq ($ctx.Sentinels -join ';')) '~/.ao/data and the sentinel files did not change'
	}

	# -SwitchBack with a session still busy after the wait: the launcher already put the boot task back on the daily
	# launcher, so the worker must set it on the installed Ayo again and leave everything running.
	Step 'D2: -SwitchBack with a busy session stops with nothing changed' {
		$pidBefore = [int](Get-Health).pid
		$r = Invoke-Switch @('-SwitchBack', '-Yes', '-Wait', '-NoNotice', '-TestFault', 'BusySession', '-WaitIdleMinutes', '0.05')
		Assert ($r.Code -eq 3) "exit code 3, nothing changed (was $($r.Code))"
		$res = Get-LastResult
		Assert ($res.outcome -eq 'niet-gereed' -and $res.nothingChanged -eq $true -and $res.text -match 'midden in een beurt') "the result says a session was still busy and nothing changed ($($res.text))"
		$h = Get-Health
		Assert ([int]$h.pid -eq $pidBefore -and $h.executablePath.StartsWith((Join-Path $AoHome 'app-bin') + '\', [StringComparison]::OrdinalIgnoreCase)) 'the installed daemon was never touched (same process)'
		Assert (((Get-LiveIds) -join ',') -eq ($ctx.Sessions -join ',')) 'every live session is still live'
		Assert (((Get-PtyHostPids) -join ',') -eq ($ctx.PtyPids -join ',')) 'the very same session processes run'
		Assert ((Get-InstalledAppPids).Count -ge 1) 'the installed Ayo still runs'
		$xml = Get-TaskXml
		Assert ($xml -match '--daemon-only' -and $xml -notmatch 'start-daily-ao') 'the boot task is back on the installed Ayo (--daemon-only)'
		Assert ((Get-DailyState).active -eq $false) 'the daily state is still off'
		Assert (Test-Path $AyoLink) "'Ayo.lnk' is still in the Startup folder"
		Assert (((Get-UserPath) -split ';')[0] -ieq (Join-Path $AoHome 'bin')) '~/.ao/bin is still first on the user PATH'
		Assert-PhoneSame 'after D2'
	}
	Step 'E: -SwitchBack returns to the daily run' {
		$r = Invoke-Switch @('-SwitchBack', '-Yes', '-Wait', '-NoNotice')
		Assert ($r.Code -eq 4) "exit code 4, at the daily run (was $($r.Code))"
		$res = Get-LastResult
		Assert ($res.outcome -eq 'teruggezet' -and $res.allBack -eq $true) "the result says 'teruggezet' ($($res.text))"
		Assert-DailyRunning $ctx.Sessions $ctx.PtyPids $ctx.TaskXml $ctx.PathBefore 'after E'
	}
} finally {
	Log '--- summary'
	$Results | Format-Table -AutoSize | Out-String | ForEach-Object { Log $_ }
	if ($env:GITHUB_STEP_SUMMARY) {
		"### switch-to-installed.ps1 on a clean runner`n`n| Step | Result | Detail |`n|---|---|---|`n" + (($Results | ForEach-Object { "| $($_.Step) | $($_.Result) | $($_.Detail) |" }) -join "`n") | Add-Content $env:GITHUB_STEP_SUMMARY
	}
}
# The last native command here is the switch script, whose exit code (4 = back at the daily run) would otherwise become this one's.
if ($script:Failed) { exit 1 }
exit 0
