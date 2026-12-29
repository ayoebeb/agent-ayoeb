<#
.SYNOPSIS
  Installer end-to-end test for Ayo on Windows. RUNS ONLY ON A THROWAWAY MACHINE.

.DESCRIPTION
  Installs and uninstalls real builds, starts the real app and daemon, and writes into
  ~/.ao. It refuses to run outside GitHub Actions unless -ThrowawayMachine is given.
  Never run it on a computer whose Ayo you use: the installers share the real app's
  install identity and would take over its install.

  The three installers: the old stand-in (stamped 0.15.3 with the old product name), the BASE
  installer (the latest published release, which is what an owner really has installed) and the
  NEXT installer (this commit, stamped one version higher). Only NEXT is built from the commit.

  Steps (each prints PASS or FAIL; the first failure stops the rest and keeps evidence):
    1  Install an older build stamped 0.15.3 with the old name and folder, fill ~/.ao with
       invented data, then install Ayo (the BASE release) over it: same folder, not nested, Start menu link.
    2  Start Ayo: window up, daemon on :3001 from ~/.ao/app-bin, invented data visible, /m/ served.
    3  Start a long-running session, close the window: daemon and session live on; open again.
    4  Real update through the updater against a local fake release feed: asks first,
       restarts only on the click, session keeps running, daemon ends up on the new build.
    5  --daemon-only runs without a window; a normal start attaches to it; --start-minimized
       starts minimized.
    6  Uninstall: program gone, ~/.ao complete (file list and hashes unchanged).
    7  The installer of this commit over the old stand-in on the same ~/.ao, then start it:
       the migration path with the code under test (step 1 used the released installer).
#>
[CmdletBinding()]
param(
	[Parameter(Mandatory)][string]$LegacyInstaller,
	[Parameter(Mandatory)][string]$BaseInstaller,
	[Parameter(Mandatory)][string]$NextInstaller,
	[Parameter(Mandatory)][string]$OutDir,
	[string]$LegacyVersion = '0.15.3',
	[string]$BaseVersion = '0.16.1',
	[string]$NextVersion = '0.16.2',
	[switch]$ThrowawayMachine
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

if ($env:GITHUB_ACTIONS -ne 'true' -and -not $ThrowawayMachine) {
	throw 'This test installs and uninstalls Ayo for real. It only runs on GitHub Actions, or with -ThrowawayMachine on a machine you can lose.'
}

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..')).Path
$UserHome = $env:USERPROFILE
$AoHome = Join-Path $UserHome '.ao'
$InstallDir = Join-Path $env:LOCALAPPDATA 'Programs\agent-orchestrator'   # the previous maker's folder name
$AppExe = Join-Path $InstallDir 'agent-orchestrator.exe'
$UninstallKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\d06535a3-65f7-5495-a483-b4bc9f28c80a'   # derived from the appId
$StartMenu = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs'
$Port = 3001
$FeedPort = 8099
$DebugPort = 9333
$Api = "http://127.0.0.1:$Port"
# A shipped daemon has no test agent, so the test uses aider with a stand-in program (stub-agent.go,
# built as aider.exe by the workflow) and an invented API key, which makes the daemon treat aider as
# signed in. Nothing here is a real key.
$StubDir = Join-Path $UserHome 'e2e-stub-bin'
$StubSeconds = Join-Path $UserHome '.e2e-stub-seconds'
function Set-StubSeconds([int]$Seconds) { Set-Content -Path $StubSeconds -Value $Seconds }
$null = New-Item -ItemType Directory -Force $OutDir
$OutDir = (Resolve-Path $OutDir).Path
$LogFile = Join-Path $OutDir 'run.log'
$Results = [System.Collections.Generic.List[object]]::new()
$script:Failed = $false
$script:Procs = @()   # processes this script started, stopped at the end

# --- the AO_* and VITE_* variables of the runner must not leak into the app -------------------------
Get-ChildItem env: | Where-Object { $_.Name -like 'AO_*' -or $_.Name -like 'VITE_*' } | ForEach-Object { Remove-Item "env:$($_.Name)" }

function Log([string]$Message) {
	$line = "$(Get-Date -Format 'HH:mm:ss') $Message"
	Write-Host $line
	Add-Content -Path $LogFile -Value $line
}

function Assert([bool]$Condition, [string]$Message) {
	if (-not $Condition) { throw $Message }
	Log "  ok: $Message"
}

function Wait-Until([scriptblock]$Condition, [int]$TimeoutSec, [string]$What) {
	$deadline = (Get-Date).AddSeconds($TimeoutSec)
	while ((Get-Date) -lt $deadline) {
		try { $value = & $Condition; if ($value) { return $value } } catch { }
		Start-Sleep -Milliseconds 700
	}
	throw "timed out after ${TimeoutSec}s waiting for: $What"
}

# --- windows, screenshots, processes ----------------------------------------------------------------
Add-Type -AssemblyName System.Drawing, System.Windows.Forms
Add-Type @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class AoWin {
	delegate bool EnumProc(IntPtr h, IntPtr l);
	[DllImport("user32.dll")] static extern bool EnumWindows(EnumProc p, IntPtr l);
	[DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
	[DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
	[DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
	[DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
	[DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
	// One line per top-level window of the given processes: pid|visible|iconic|class|title
	public static string[] Windows(uint[] pids) {
		var wanted = new HashSet<uint>(pids);
		var found = new List<string>();
		EnumWindows((h, l) => {
			uint pid; GetWindowThreadProcessId(h, out pid);
			if (!wanted.Contains(pid)) return true;
			var title = new StringBuilder(256); GetWindowText(h, title, 256);
			var cls = new StringBuilder(128); GetClassName(h, cls, 128);
			found.Add(pid + "|" + IsWindowVisible(h) + "|" + IsIconic(h) + "|" + cls + "|" + title);
			return true;
		}, IntPtr.Zero);
		return found.ToArray();
	}
}
'@

function Save-Screenshot([string]$Name) {
	try {
		$bounds = [System.Windows.Forms.SystemInformation]::VirtualScreen
		$bitmap = New-Object System.Drawing.Bitmap $bounds.Width, $bounds.Height
		$graphics = [System.Drawing.Graphics]::FromImage($bitmap)
		$graphics.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)
		$path = Join-Path $OutDir "$Name.png"
		$bitmap.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
		$graphics.Dispose(); $bitmap.Dispose()
		Log "screenshot: $path"
	} catch { Log "screenshot failed: $($_.Exception.Message)" }
}

function Get-ProcessTable {
	Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, ExecutablePath, CommandLine
}

# Electron starts several processes; the main one is the one without --type=.
function Get-AppMain {
	@(Get-ProcessTable | Where-Object { $_.ExecutablePath -eq $AppExe -and $_.CommandLine -notmatch '--type=' })
}
function Get-AppPids { @(Get-ProcessTable | Where-Object { $_.ExecutablePath -eq $AppExe } | ForEach-Object { [uint32]$_.ProcessId }) }

function Get-AppWindows {
	$pids = Get-AppPids
	if ($pids.Count -eq 0) { return @() }
	@([AoWin]::Windows($pids) | ForEach-Object {
		$p = $_ -split '\|', 5
		[pscustomobject]@{ Pid = [int]$p[0]; Visible = ($p[1] -eq 'True'); Iconic = ($p[2] -eq 'True'); Class = $p[3]; Title = $p[4] }
	} | Where-Object { $_.Class -eq 'Chrome_WidgetWin_1' })
}

# Processes that run from the staged daemon folder: the daemon and the session hosts.
function Get-StagedProcs {
	@(Get-ProcessTable | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith((Join-Path $AoHome 'app-bin') + '\', [StringComparison]::OrdinalIgnoreCase) })
}

# --- the daemon's own API -----------------------------------------------------------------------------
function Get-Health { try { Invoke-RestMethod -Uri "$Api/healthz" -TimeoutSec 4 } catch { $null } }

function ConvertTo-List($Response) {
	if ($null -eq $Response) { return @() }
	foreach ($name in 'data', 'sessions', 'projects', 'items') {
		if ($Response.PSObject.Properties.Name -contains $name) { return @($Response.$name) }
	}
	@($Response)
}
function Get-Sessions { ConvertTo-List (Invoke-RestMethod -Uri "$Api/api/v1/sessions?includeTerminated=true" -TimeoutSec 15) }
function Get-Projects { ConvertTo-List (Invoke-RestMethod -Uri "$Api/api/v1/projects" -TimeoutSec 15) }
function Find-Session([string]$Name) { Get-Sessions | Where-Object { $_.displayName -eq $Name -or $_.name -eq $Name } | Select-Object -First 1 }

function Stop-DaemonGracefully {
	if (-not (Get-Health)) { return }
	try { Invoke-RestMethod -Method Post -Uri "$Api/shutdown" -TimeoutSec 15 | Out-Null } catch { Log "shutdown call: $($_.Exception.Message)" }
	Wait-Until { -not (Get-Health) } 30 'the daemon to stop'
}

# --- the app ------------------------------------------------------------------------------------------
function Start-Ayo([string[]]$AppArgs = @(), [string]$Tag = 'app') {
	$out = Join-Path $OutDir "$Tag-$(Get-Date -Format 'HHmmss').out.log"
	$start = @{ FilePath = $AppExe; PassThru = $true; RedirectStandardOutput = $out; RedirectStandardError = ($out -replace '\.out\.log$', '.err.log') }
	if ($AppArgs.Count -gt 0) { $start.ArgumentList = $AppArgs }
	$process = Start-Process @start
	$script:Procs += $process
	Log "started $AppExe $($AppArgs -join ' ') (pid $($process.Id))"
	$process
}

# Closes the window the way a user does; whatever still runs afterwards (a tray icon, or Electron
# helpers) is stopped, as quitting would. The daemon is not touched.
function Close-Ayo {
	foreach ($main in Get-AppMain) {
		$p = Get-Process -Id $main.ProcessId -ErrorAction SilentlyContinue
		if ($p) { $null = $p.CloseMainWindow() }
	}
	$gone = $false
	try { Wait-Until { (Get-AppPids).Count -eq 0 } 12 'the app to close'; $gone = $true } catch { }
	if (-not $gone) {
		Log 'the app stayed in the background after the window closed (tray); stopping it like a quit'
		foreach ($id in Get-AppPids) { Stop-Process -Id $id -Force -ErrorAction SilentlyContinue }
		Wait-Until { (Get-AppPids).Count -eq 0 } 20 'the app processes to end'
	}
}

function Invoke-Ao([string[]]$ArgList) {
	$ao = if (Test-Path (Join-Path $AoHome 'bin\ao.exe')) { Join-Path $AoHome 'bin\ao.exe' } else { Join-Path $InstallDir 'resources\daemon\ao.exe' }
	# The command line finds the daemon through the run file; name it explicitly, only for this call.
	$env:AO_RUN_FILE = Join-Path $AoHome 'running.json'
	try { $text = & $ao @ArgList 2>&1 | Out-String; $code = $LASTEXITCODE } finally { Remove-Item env:AO_RUN_FILE -ErrorAction SilentlyContinue }
	Log "ao $($ArgList -join ' ') -> exit $code`n$text"
	if ($code -ne 0) { throw "ao $($ArgList -join ' ') failed (exit $code): $text" }
	$text
}

function Invoke-Cdp([string]$Expression) {
	$text = & node (Join-Path $PSScriptRoot 'cdp-eval.mjs') $DebugPort $Expression 2>&1 | Out-String
	if ($LASTEXITCODE -ne 0) { throw "devtools call failed ($LASTEXITCODE): $text" }
	$text.Trim() | ConvertFrom-Json
}

function Get-InstalledVersion { try { (Get-ItemProperty $UninstallKey -ErrorAction Stop).DisplayVersion } catch { $null } }

function Install-Build([string]$Installer, [string[]]$Extra = @()) {
	$installerArgs = @('/S', '/currentuser') + $Extra
	Log "installing $(Split-Path $Installer -Leaf) $($installerArgs -join ' ')"
	$p = Start-Process -FilePath $Installer -ArgumentList $installerArgs -Wait -PassThru
	Assert ($p.ExitCode -eq 0) "installer exit code is 0 (was $($p.ExitCode))"
}

# --- file snapshots for the uninstall comparison --------------------------------------------------
function Get-AoSnapshot {
	$skip = '^(app-bin|bin|electron)\\|\\logs\\|^running\.json$|-wal$|-shm$|\.tmp$'
	Get-ChildItem $AoHome -Recurse -File -Force -ErrorAction SilentlyContinue | ForEach-Object {
		$rel = $_.FullName.Substring($AoHome.Length + 1)
		if ($rel -notmatch $skip) { [pscustomobject]@{ Path = $rel; Hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $_.FullName).Hash } }
	} | Sort-Object Path
}

function Save-Evidence([string]$Name) {
	Save-Screenshot "screenshot-$Name"
	try { Get-ProcessTable | Where-Object { $_.ExecutablePath -match 'agent-orchestrator|\.ao\\|Ayo|Orchestrator' -or $_.Name -match '^(sh|bash|sleep)\.exe$' } | Format-List | Out-String | Set-Content (Join-Path $OutDir "processes-$Name.txt") } catch { }
	try { Get-AppWindows | Format-Table | Out-String | Set-Content (Join-Path $OutDir "windows-$Name.txt") } catch { }
	try { (Get-Health) | ConvertTo-Json -Depth 5 | Set-Content (Join-Path $OutDir "healthz-$Name.json") } catch { }
	try { Get-Sessions | ConvertTo-Json -Depth 6 | Set-Content (Join-Path $OutDir "sessions-$Name.json") } catch { }
	$ev = Join-Path $OutDir "ao-home-$Name"
	$null = New-Item -ItemType Directory -Force $ev
	foreach ($file in 'running.json', 'update-settings.json', 'staged-update.json') {
		if (Test-Path (Join-Path $AoHome $file)) { Copy-Item (Join-Path $AoHome $file) $ev -ErrorAction SilentlyContinue }
	}
	Get-ChildItem $AoHome -Recurse -Include *.log -File -ErrorAction SilentlyContinue | Select-Object -First 40 | ForEach-Object {
		$dest = Join-Path $ev ($_.FullName.Substring($AoHome.Length + 1) -replace '[\\/:]', '_')
		Copy-Item $_.FullName $dest -ErrorAction SilentlyContinue
	}
	Get-ChildItem $AoHome -Recurse -Depth 2 -ErrorAction SilentlyContinue | Select-Object -First 400 FullName | Out-String | Set-Content (Join-Path $OutDir "ao-home-tree-$Name.txt")
}

function Step([string]$Name, [scriptblock]$Body) {
	if ($script:Failed) {
		Write-Host "SKIPPED  $Name (an earlier step failed)"
		$Results.Add([pscustomobject]@{ Step = $Name; Result = 'SKIPPED'; Detail = 'an earlier step failed' })
		return
	}
	Log "=== $Name"
	$started = Get-Date
	try {
		& $Body
		$seconds = [int]((Get-Date) - $started).TotalSeconds
		Write-Host "PASS     $Name (${seconds}s)"
		$Results.Add([pscustomobject]@{ Step = $Name; Result = 'PASS'; Detail = "${seconds}s" })
	} catch {
		$script:Failed = $true
		$detail = ($_.Exception.Message -split "`n")[0]
		Write-Host "FAIL     $Name : $($_.Exception.Message)"
		Log ($_.ScriptStackTrace)
		$Results.Add([pscustomobject]@{ Step = $Name; Result = 'FAIL'; Detail = $detail })
		Save-Evidence ($Name -replace '[^0-9A-Za-z]+', '-')
	}
}

$invented = Join-Path $OutDir 'invented'
$sessionInfo = @{}

try {
	Log "runner: $([System.Environment]::OSVersion.VersionString), user $env:USERNAME, home $UserHome"
	Log "sh on PATH: $((Get-Command sh -ErrorAction SilentlyContinue).Source)   git: $((Get-Command git -ErrorAction SilentlyContinue).Source)"
	Assert (-not (Test-Path $AoHome)) 'the runner starts without a ~/.ao'
	Assert (-not (Get-Health)) "nothing listens on port $Port yet"

	# =====================================================================================================
	Step '1 install the old build, fill ~/.ao, upgrade in place' {
		Install-Build $LegacyInstaller @("/D=$InstallDir")   # /D must be the last argument
		# Whatever folder the old build really chose is the folder the upgrade must reuse.
		$registered = (Get-ItemProperty 'HKCU:\Software\d06535a3-65f7-5495-a483-b4bc9f28c80a' -ErrorAction SilentlyContinue).InstallLocation
		Log "  install folder registered by the old build: $registered"
		Assert ($registered -and (Test-Path (Join-Path $registered 'agent-orchestrator.exe'))) 'the old build registered its install folder and is in it'
		if ((Split-Path $registered -Leaf) -ne 'agent-orchestrator') { Log "  NOTE: wanted the folder name agent-orchestrator, the old build used $(Split-Path $registered -Leaf)" }
		$script:InstallDir = $registered
		$script:AppExe = Join-Path $registered 'agent-orchestrator.exe'
		Assert ((Get-InstalledVersion) -eq $LegacyVersion) "Windows lists version $LegacyVersion (was $(Get-InstalledVersion))"
		$oldLinks = @(Get-ChildItem $StartMenu -Filter '*.lnk' | Where-Object { $_.BaseName -eq 'Orchestrator.inc' })
		Log "  old Start menu links: $($oldLinks.Name -join ', ')"
		Assert ($oldLinks.Count -eq 1) 'the old build has its Start menu link (Orchestrator.inc)'

		# Invented data, written by the old build's own daemon, exactly like an owner's ~/.ao.
		$env:AO_DATA_DIR = Join-Path $AoHome 'data'
		$env:AO_RUN_FILE = Join-Path $AoHome 'running.json'
		$env:AO_OWNER = 'persistent'
		$env:AIDER_API_KEY = 'invented-not-a-real-key'
		$env:PATH = "$StubDir;$env:PATH"
		Set-StubSeconds 6   # invented sessions are short
		$null = New-Item -ItemType Directory -Force $env:AO_DATA_DIR, $invented
		$seed = Start-Process -FilePath (Join-Path $InstallDir 'resources\daemon\ao.exe') -ArgumentList 'daemon' -PassThru -WindowStyle Hidden `
			-RedirectStandardOutput (Join-Path $OutDir 'seed-daemon.out.log') -RedirectStandardError (Join-Path $OutDir 'seed-daemon.err.log')
		$script:Procs += $seed
		Wait-Until { (Get-Health) } 90 'the old build''s daemon to answer'
		foreach ($name in 'alpha', 'beta') {
			$repo = Join-Path $invented "invented-$name"
			$origin = Join-Path $invented "origin-$name.git"   # a local remote, so the daemon can resolve the default branch
			$seedClone = Join-Path $invented "seed-$name"
			git init -q --bare -b main $origin
			git clone -q $origin $seedClone 2>$null
			git -C $seedClone checkout -q -B main
			Set-Content (Join-Path $seedClone 'README.md') "invented project $name"
			git -C $seedClone add -A
			git -C $seedClone -c user.name=e2e -c user.email=e2e@example.invalid commit -q -m 'invented'
			git -C $seedClone push -q -u origin main
			git clone -q $origin $repo
			git -C $repo remote set-head origin main
			Invoke-Ao @('project', 'add', '--path', $repo, '--name', "Invented $name") | Out-Null
		}
		$projects = Get-Projects
		Log "  projects: $((($projects | ForEach-Object { "$($_.id)/$($_.name)" })) -join ', ')"
		Assert ($projects.Count -ge 2) 'two invented projects are registered'
		foreach ($p in $projects) {
			Invoke-Ao @('spawn', '--project', $p.id, '--harness', 'aider', '--mode', 'tui', '--name', "invented session in $($p.name)", '--skip-agent-check') | Out-Null
		}
		Invoke-Ao @('spawn', '--standalone', '--harness', 'aider', '--mode', 'tui', '--name', 'invented standalone session', '--skip-agent-check') | Out-Null
		Start-Sleep -Seconds 8
		$sessions = Get-Sessions
		Log "  sessions: $((($sessions | ForEach-Object { $_.displayName })) -join ', ')"
		Assert (@($sessions | Where-Object { $_.displayName -like 'invented*' }).Count -ge 3) 'three invented sessions exist'
		$sessionInfo.inventedSessions = @($sessions | Where-Object { $_.displayName -like 'invented*' } | ForEach-Object { $_.displayName })
		$sessionInfo.inventedProjects = @($projects | ForEach-Object { $_.name })
		# Sentinels: plain files the app and the uninstaller must never change.
		$sentinel = Join-Path $AoHome 'e2e-sentinel'
		$null = New-Item -ItemType Directory -Force $sentinel
		1..5 | ForEach-Object { Set-Content (Join-Path $sentinel "note-$_.txt") "invented note $_ $([guid]::NewGuid())" }
		Set-Content (Join-Path $env:AO_DATA_DIR 'e2e-sentinel.json') '{"invented":true}'
		Stop-DaemonGracefully
		Wait-Until { -not (Get-Process -Id $seed.Id -ErrorAction SilentlyContinue) } 30 'the seed daemon process to exit'
		'AO_DATA_DIR', 'AO_RUN_FILE', 'AO_OWNER' | ForEach-Object { Remove-Item "env:$_" -ErrorAction SilentlyContinue }

		# Now Ayo over the old build.
		Install-Build $BaseInstaller
		Assert ((Get-InstalledVersion) -eq $BaseVersion) "Windows lists version $BaseVersion (was $(Get-InstalledVersion))"
		Assert (Test-Path $AppExe) "Ayo is in the same folder as the old build ($InstallDir)"
		Assert (-not (Test-Path (Join-Path $InstallDir 'agent-orchestrator\agent-orchestrator.exe')) -and -not (Test-Path (Join-Path $InstallDir 'Ayo'))) 'not nested inside the old folder'
		Assert (-not (Test-Path (Join-Path $env:LOCALAPPDATA 'Programs\Ayo'))) 'no second install in Programs\Ayo'
		$link = Join-Path $StartMenu 'Ayo.lnk'
		Assert (Test-Path $link) 'the Ayo Start menu link exists'
		$target = (New-Object -ComObject WScript.Shell).CreateShortcut($link).TargetPath
		Assert ($target -eq $AppExe) "the link points at the installed app ($target)"
		Assert (Test-Path (Join-Path $AoHome 'e2e-sentinel\note-1.txt')) '~/.ao is untouched by the upgrade'
	}

	# =====================================================================================================
	Step '2 start Ayo on the invented data' {
		$env:AIDER_API_KEY = 'invented-not-a-real-key'
		Set-StubSeconds 3000   # the long session lives far longer than this test
		$app = Start-Ayo @()
		$health = Wait-Until { Get-Health } 150 "the daemon to answer on port $Port"
		$sessionInfo.daemonPid1 = [int]$health.pid
		Log "  daemon pid $($health.pid) from $($health.executablePath), version $($health.version)"
		Assert ($health.executablePath.StartsWith((Join-Path $AoHome 'app-bin') + '\', [StringComparison]::OrdinalIgnoreCase)) 'the daemon runs from ~/.ao/app-bin, not from the install folder'
		Assert (-not $health.executablePath.StartsWith($InstallDir, [StringComparison]::OrdinalIgnoreCase)) 'nothing runs from the install folder'
		Wait-Until { @(Get-AppWindows | Where-Object { $_.Visible }).Count -ge 1 } 120 'the Ayo window to show'
		Log "  windows: $((Get-AppWindows | ForEach-Object { "$($_.Title) iconic=$($_.Iconic)" }) -join '; ')"
		Start-Sleep -Seconds 20
		Assert ((Get-AppMain).Count -ge 1) 'the app process is still up after 20 seconds'
		Assert (@(Get-AppWindows | Where-Object { $_.Visible }).Count -ge 1) 'the window is still showing'
		$projectNames = @(Get-Projects | ForEach-Object { $_.name })
		foreach ($n in $sessionInfo.inventedProjects) { Assert ($projectNames -contains $n) "invented project '$n' is there" }
		$sessionNames = @(Get-Sessions | ForEach-Object { $_.displayName })
		foreach ($n in $sessionInfo.inventedSessions) { Assert ($sessionNames -contains $n) "invented session '$n' is there" }
		# The phone app is served by the second listener that Connect Mobile switches on (no public tunnel).
		$mobile = Invoke-RestMethod -Method Post -Uri "$Api/api/v1/mobile/enable-lan-only" -TimeoutSec 30
		Log "  mobile status: enabled=$($mobile.enabled) port=$($mobile.port)"
		Assert ($mobile.enabled -and $mobile.port -gt 0) 'Connect Mobile (LAN only) came up on a port'
		try {
			$page = Wait-Until { Invoke-WebRequest -Uri "http://127.0.0.1:$($mobile.port)/m/" -TimeoutSec 20 -UseBasicParsing } 30 'the phone app to answer'
			Assert ($page.StatusCode -eq 200 -and $page.Content -match '<html' -and $page.Content.Length -gt 200) "/m/ serves the phone app ($($page.Content.Length) bytes)"
			$manifest = Invoke-WebRequest -Uri "http://127.0.0.1:$($mobile.port)/m/manifest.webmanifest" -TimeoutSec 20 -UseBasicParsing
			Assert ($manifest.StatusCode -eq 200) '/m/manifest.webmanifest is there (the phone app can be installed)'
		} finally {
			try { Invoke-RestMethod -Method Post -Uri "$Api/api/v1/mobile/disable" -TimeoutSec 30 | Out-Null } catch { Log "  disable mobile: $($_.Exception.Message)" }
		}
		Assert (Test-Path (Join-Path $AoHome 'bin\ao.exe')) '~/.ao/bin/ao.exe (the stable ao) exists'
		$version = & (Join-Path $AoHome 'bin\ao.exe') version 2>&1 | Out-String
		Log "  ao version: $($version.Trim())"
	}

	# =====================================================================================================
	Step '3 a long session survives closing the window' {
		$before = @(Get-StagedProcs | ForEach-Object { $_.ProcessId })
		$spawned = $false
		foreach ($mode in @(@('--mode', 'tui'), @())) {
			try {
				Invoke-Ao (@('spawn', '--standalone', '--harness', 'aider', '--name', 'e2e long session', '--skip-agent-check') + $mode) | Out-Null
				$spawned = $true; break
			} catch { Log "  spawn with [$($mode -join ' ')] failed: $($_.Exception.Message)" }
		}
		Assert $spawned 'the long session was started through the daemon'
		$session = Wait-Until { Find-Session 'e2e long session' } 30 'the session to be listed'
		$sessionInfo.sessionId = $session.id
		Start-Sleep -Seconds 10
		$session = Find-Session 'e2e long session'
		Assert (-not $session.isTerminated) "the session is running (id $($session.id))"
		$health = Get-Health
		$daemonPid = [int]$health.pid
		# The session's own processes: its pty-host (a copy of the daemon exe) and the agent it runs. The daemon
		# also starts short probes of the same program; those are not part of the session.
		$host1 = Wait-Until { Get-ProcessTable | Where-Object { $_.CommandLine -match "pty-host $([regex]::Escape($session.id)) " } | Select-Object -First 1 } 30 'the session host process' 
		$agent1 = Wait-Until { Get-ProcessTable | Where-Object { $_.ParentProcessId -eq $host1.ProcessId -and $_.ExecutablePath -like "$StubDir*" } | Select-Object -First 1 } 30 'the agent process under the session host'
		$hosts = @([int]$host1.ProcessId, [int]$agent1.ProcessId)
		Log "  session host pid $($host1.ProcessId) ($($host1.ExecutablePath)), agent pid $($agent1.ProcessId)"
		Assert ($host1.ExecutablePath.StartsWith((Join-Path $AoHome 'app-bin'), [StringComparison]::OrdinalIgnoreCase)) 'the session host runs from ~/.ao/app-bin, not from the install folder'
		$sessionInfo.hosts = $hosts

		Close-Ayo
		Start-Sleep -Seconds 5
		$health = Get-Health
		Assert ($null -ne $health -and [int]$health.pid -eq $daemonPid) "the daemon lives on after the window is closed (pid $daemonPid)"
		foreach ($h in $hosts) { Assert ($null -ne (Get-Process -Id $h -ErrorAction SilentlyContinue)) "session process $h lives on" }
		Assert (-not (Find-Session 'e2e long session').isTerminated) 'the session is still running'

		Start-Ayo @() | Out-Null
		Wait-Until { @(Get-AppWindows | Where-Object { $_.Visible }).Count -ge 1 } 120 'the window to show again'
		$again = Wait-Until { Get-Health } 60 'the daemon to answer after reopening'
		# A new launch retires the daemon of the earlier launch gracefully (sessions detach and are adopted
		# again), exactly as the daily run does today. What must hold is that nothing of the session is lost.
		Log "  daemon pid before reopening $daemonPid, after $([int]$again.pid) ($(if ([int]$again.pid -eq $daemonPid) { 'same daemon' } else { 'replaced gracefully' }))"
		Assert ($again.executablePath -eq $health.executablePath) 'the daemon after reopening is the same build'
		$sameSession = Wait-Until { $s = Find-Session 'e2e long session'; if ($s -and -not $s.isTerminated) { $s } } 60 'the long session to be listed again'
		$same = Find-Session 'e2e long session'
		Assert ($same.id -eq $sessionInfo.sessionId -and -not $same.isTerminated) 'the same session is still there and running'
		foreach ($h in $hosts) { Assert ($null -ne (Get-Process -Id $h -ErrorAction SilentlyContinue)) "session process $h is still the same process" }
	}

	# =====================================================================================================
	Step '4 a real update through the updater, installed on the click' {
		Close-Ayo
		$daemonPid = [int](Get-Health).pid
		$oldBuild = (Get-Health).executablePath
		# The local fake release feed: the same address shape as GitHub, on localhost.
		$yml = Join-Path $OutDir 'latest.yml'
		& node (Join-Path $RepoRoot 'frontend\makers\release-feed.ts') latest-yml $NextInstaller $NextVersion $yml 2>&1 | Out-Null
		Assert ($LASTEXITCODE -eq 0 -and (Test-Path $yml)) 'latest.yml was written for the higher version'
		$feed = Start-Process -FilePath node -ArgumentList @((Join-Path $PSScriptRoot 'fake-feed.mjs'), $FeedPort, "v$NextVersion", $NextInstaller, $yml) -PassThru -WindowStyle Hidden `
			-RedirectStandardOutput (Join-Path $OutDir 'fake-feed.out.log') -RedirectStandardError (Join-Path $OutDir 'fake-feed.err.log')
		$script:Procs += $feed
		Start-Sleep -Seconds 2
		# Point the installed copy's feed file at the local feed; the app's own updater does the rest.
		$feedFile = Join-Path $InstallDir 'resources\app-update.yml'
		Log "  feed file before: $((Get-Content $feedFile -Raw).Trim() -replace "`r?`n", ' | ')"
		Set-Content $feedFile "provider: github`nowner: ayoebeb`nrepo: agent-ayoeb`nhost: 127.0.0.1:$FeedPort`nprotocol: http`nupdaterCacheDirName: ayo-updater`n"

		$app = Start-Ayo @("--remote-debugging-port=$DebugPort", '--remote-allow-origins=*') 'update'
		Wait-Until { @(Get-AppWindows | Where-Object { $_.Visible }).Count -ge 1 } 120 'the window to show'
		$mainBefore = (Get-AppMain | Select-Object -First 1).ProcessId
		# A new launch retires the daemon of the one before (sessions are adopted again); this is the daemon the update has to replace.
		$daemonPid = [int](Wait-Until { Get-Health } 60 'the daemon to answer').pid
		$status = Wait-Until {
			$s = Invoke-Cdp 'window.ao.updates.getStatus()'
			if ($s.state -eq 'downloaded') { $s }
		} 240 'the update to be downloaded and shown as ready'
		Log "  update status: $($status | ConvertTo-Json -Compress)"
		Assert ("$($status.version)" -eq $NextVersion) "the app found version $NextVersion (it says $($status.version))"
		# It asks first: nothing restarts by itself.
		Start-Sleep -Seconds 30
		Assert ((Get-AppMain | Select-Object -First 1).ProcessId -eq $mainBefore) 'the app did not restart on its own'
		Assert ((Get-InstalledVersion) -eq $BaseVersion) "the installed version is still $BaseVersion until the click"
		Assert ([int](Get-Health).pid -eq $daemonPid) 'the daemon did not restart on its own'

		# The click: the same call the Restart button makes.
		Log '  clicking restart (window.ao.updates.install)'
		try { Invoke-Cdp 'window.ao.updates.install()' | Out-Null } catch { Log "  (the window went away during the call: $($_.Exception.Message))" }
		Wait-Until { (Get-InstalledVersion) -eq $NextVersion } 300 "Windows to list version $NextVersion"
		Log "  installed version is now $(Get-InstalledVersion)"
		$health = Wait-Until { $h = Get-Health; if ($h -and $h.executablePath -ne $oldBuild) { $h } } 240 'a daemon from the new build to answer'
		Wait-Until { (Get-AppMain).Count -ge 1 } 120 'the app to come back after the update'
		Wait-Until { @(Get-AppWindows | Where-Object { $_.Visible }).Count -ge 1 } 120 'the window to show after the update'
		Log "  new daemon pid $($health.pid) from $($health.executablePath), version $($health.version)"
		Assert ($health.executablePath -like "*$NextVersion-*") "the daemon is now the new build ($($health.executablePath))"
		Assert ([int]$health.pid -ne $daemonPid) 'a new daemon replaced the old one'
		Assert ((Get-AppMain | Select-Object -First 1).ProcessId -ne $mainBefore) 'the window restarted (new process)'
		$same = Find-Session 'e2e long session'
		Assert ($same.id -eq $sessionInfo.sessionId -and -not $same.isTerminated) 'the session is still there and running after the update'
		foreach ($h in $sessionInfo.hosts) { Assert ($null -ne (Get-Process -Id $h -ErrorAction SilentlyContinue)) "session process $h kept running through the update" }
		Assert (@($sessionInfo.inventedSessions | Where-Object { (Get-Sessions | ForEach-Object { $_.displayName }) -notcontains $_ }).Count -eq 0) 'the invented sessions are all still listed'
		$sessionInfo.daemonPid2 = [int]$health.pid
		$sessionInfo.build2 = $health.executablePath
	}

	# =====================================================================================================
	Step '5 --daemon-only without a window, then a normal start, then minimized' {
		Close-Ayo
		Stop-DaemonGracefully
		foreach ($h in $sessionInfo.hosts) { Assert ($null -ne (Get-Process -Id $h -ErrorAction SilentlyContinue)) "session process $h lives on with no daemon" }
		Assert ((Get-AppPids).Count -eq 0 -and -not (Get-Health)) 'nothing of Ayo runs now except the session'

		$daemonOnly = Start-Ayo @('--daemon-only') 'daemon-only'
		$health = Wait-Until { Get-Health } 120 'the daemon to answer after --daemon-only'
		$daemonPid = [int]$health.pid
		Log "  daemon-only: daemon pid $daemonPid from $($health.executablePath)"
		$sawWindow = $false
		1..12 | ForEach-Object { if (@(Get-AppWindows | Where-Object { $_.Visible }).Count -gt 0) { $sawWindow = $true }; Start-Sleep -Seconds 1 }
		Assert (-not $sawWindow) '--daemon-only opened no window'
		Assert ($health.executablePath -like "*$NextVersion-*") 'the daemon is the new build'
		$adopted = Wait-Until { $s = Find-Session 'e2e long session'; if ($s -and -not $s.isTerminated) { $s } } 60 'the session to be adopted by the new daemon'
		Assert ($adopted.id -eq $sessionInfo.sessionId) 'the long session was adopted again by the daemon that started without a window'
		foreach ($h in $sessionInfo.hosts) { Assert ($null -ne (Get-Process -Id $h -ErrorAction SilentlyContinue)) "session process $h is the same process" }

		Start-Ayo @() 'normal' | Out-Null
		Wait-Until { @(Get-AppWindows | Where-Object { $_.Visible -and -not $_.Iconic }).Count -ge 1 } 120 'the window to show on a normal start'
		$after = Wait-Until { Get-Health } 60 'the daemon to answer after the normal start'
		Log "  daemon pid after --daemon-only $daemonPid, after the normal start $([int]$after.pid) ($(if ([int]$after.pid -eq $daemonPid) { 'attached to the same daemon' } else { 'replaced gracefully' }))"
		Assert ($after.executablePath -eq $health.executablePath) 'the normal start runs on the same daemon build'
		$still = Wait-Until { $s = Find-Session 'e2e long session'; if ($s -and -not $s.isTerminated) { $s } } 60 'the long session to be listed after the normal start'
		Assert ($still.id -eq $sessionInfo.sessionId) 'the normal start shows the same long session, still running'
		foreach ($h in $sessionInfo.hosts) { Assert ($null -ne (Get-Process -Id $h -ErrorAction SilentlyContinue)) "session process $h lives on after the normal start" }

		Close-Ayo
		Start-Ayo @('--start-minimized') 'minimized' | Out-Null
		$min = Wait-Until { $w = @(Get-AppWindows | Where-Object { $_.Visible }); if ($w.Count -ge 1) { $w } } 120 'the window to exist'
		Start-Sleep -Seconds 8
		$w = @(Get-AppWindows | Where-Object { $_.Visible })
		Log "  windows: $(($w | ForEach-Object { "$($_.Title) iconic=$($_.Iconic)" }) -join '; ')"
		Assert (@($w | Where-Object { -not $_.Iconic }).Count -eq 0 -and $w.Count -ge 1) '--start-minimized opens the window minimized to the taskbar'
		Assert ($null -ne (Wait-Until { Get-Health } 60 'the daemon to answer after the minimized start')) 'the daemon answers after the minimized start'
		Assert (-not (Find-Session 'e2e long session').isTerminated) 'the long session is still running after the minimized start'
	}

	# =====================================================================================================
	Step '6 uninstall removes the program and leaves ~/.ao whole' {
		Close-Ayo
		Stop-DaemonGracefully
		$before = Get-AoSnapshot
		Log "  ~/.ao: $($before.Count) files hashed before the uninstall"
		Assert (($before | Where-Object { $_.Path -like 'e2e-sentinel\*' }).Count -ge 5) 'the invented data is in the snapshot'
		$uninstall = (Get-ItemProperty $UninstallKey).UninstallString
		Log "  uninstall command: $uninstall"
		$exe = ($uninstall -replace '^"([^"]+)".*$', '$1')
		Assert (Test-Path $exe) 'the uninstaller exists'
		Start-Process -FilePath $exe -ArgumentList '/currentuser', '/S' -Wait | Out-Null
		Wait-Until { -not (Test-Path $AppExe) } 180 'the program to be removed'
		Start-Sleep -Seconds 5
		Assert (-not (Test-Path $AppExe)) 'the program is gone from the install folder'
		Assert (-not (Test-Path (Join-Path $StartMenu 'Ayo.lnk'))) 'the Start menu link is gone'
		Assert ($null -eq (Get-InstalledVersion)) 'Windows no longer lists the app'
		Assert (Test-Path $AoHome) '~/.ao is still there'
		$after = Get-AoSnapshot
		# The long session is still running and writes its own files; the uninstaller never touches
		# ~/.ao, so those few paths are reported but not judged.
		$live = [regex]::Escape("$($sessionInfo.sessionId)")
		$lost = @($before | Where-Object { $_.Path -notin $after.Path -and $_.Path -notmatch $live })
		$changed = @($before | Where-Object { $p = $_.Path; $h = $_.Hash; $p -notmatch $live -and ($after | Where-Object { $_.Path -eq $p -and $_.Hash -ne $h }) })
		$added = @($after | Where-Object { $_.Path -notin $before.Path -and $_.Path -notmatch $live })
		Log "  after: $($after.Count) files; lost $($lost.Count), changed $($changed.Count), new $($added.Count)"
		Assert ($lost.Count -eq 0) "no file of ~/.ao was deleted ($(($lost | Select-Object -First 5).Path -join ', '))"
		Assert ($changed.Count -eq 0) "no file of ~/.ao was changed ($(($changed | Select-Object -First 5).Path -join ', '))"
		Assert ($added.Count -eq 0) 'no file was added to ~/.ao'
		foreach ($h in $sessionInfo.hosts) { Assert ($null -ne (Get-Process -Id $h -ErrorAction SilentlyContinue)) "session process $h kept running through the uninstall" }
	}

	# =====================================================================================================
	Step '7 the installer of this commit over the old build, started on the same data' {
		# Step 1 upgrades the old build with the released installer and step 4 updates to this commit
		# through the updater. This step runs the installer of the commit under test over the old
		# build and starts the result, so a change to the installer itself, the install folder, the
		# shortcuts or the first start is tested with its own code.
		foreach ($h in $sessionInfo.hosts) { Stop-Process -Id $h -Force -ErrorAction SilentlyContinue }
		Install-Build $LegacyInstaller @("/D=$InstallDir")
		Assert ((Get-InstalledVersion) -eq $LegacyVersion) "the old build is installed again (Windows lists $(Get-InstalledVersion))"
		Install-Build $NextInstaller
		Assert ((Get-InstalledVersion) -eq $NextVersion) "Windows lists version $NextVersion (was $(Get-InstalledVersion))"
		Assert (Test-Path $AppExe) "Ayo is in the same folder as the old build ($InstallDir)"
		Assert (-not (Test-Path (Join-Path $InstallDir 'agent-orchestrator\agent-orchestrator.exe')) -and -not (Test-Path (Join-Path $InstallDir 'Ayo'))) 'not nested inside the old folder'
		$link = Join-Path $StartMenu 'Ayo.lnk'
		Assert (Test-Path $link) 'the Ayo Start menu link exists'
		Assert ((New-Object -ComObject WScript.Shell).CreateShortcut($link).TargetPath -eq $AppExe) 'the link points at the installed app'
		Assert (Test-Path (Join-Path $AoHome 'e2e-sentinel\note-1.txt')) '~/.ao is untouched by the upgrade'
		$env:AIDER_API_KEY = 'invented-not-a-real-key'
		Set-StubSeconds 6
		Start-Ayo @() 'this-commit' | Out-Null
		$health = Wait-Until { Get-Health } 150 'the daemon of this commit to answer'
		Assert ($health.executablePath -like "*$NextVersion-*") "the daemon is the build of this commit ($($health.executablePath))"
		Assert ($health.executablePath.StartsWith((Join-Path $AoHome 'app-bin') + '\', [StringComparison]::OrdinalIgnoreCase)) 'the daemon runs from ~/.ao/app-bin'
		Wait-Until { @(Get-AppWindows | Where-Object { $_.Visible }).Count -ge 1 } 120 'the Ayo window to show'
		$projectNames = @(Get-Projects | ForEach-Object { $_.name })
		foreach ($n in $sessionInfo.inventedProjects) { Assert ($projectNames -contains $n) "invented project '$n' is there" }
		Close-Ayo
		Stop-DaemonGracefully
	}
}
finally {
	foreach ($p in Get-Process -Name aider -ErrorAction SilentlyContinue) { if ($p.Path -like "$StubDir*") { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue } }
	foreach ($p in $script:Procs) { if ($p -and -not $p.HasExited) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue } }
	foreach ($proc in Get-StagedProcs) { Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue }
	foreach ($id in Get-AppPids) { Stop-Process -Id $id -Force -ErrorAction SilentlyContinue }

	$lines = @('| Step | Result | Detail |', '| --- | --- | --- |') + ($Results | ForEach-Object { "| $($_.Step) | $($_.Result) | $($_.Detail -replace '\|', '/') |" })
	$summary = "## Installer end-to-end test`n`n" + ($lines -join "`n") + "`n"
	Set-Content (Join-Path $OutDir 'summary.md') $summary
	if ($env:GITHUB_STEP_SUMMARY) { Add-Content $env:GITHUB_STEP_SUMMARY $summary }
	$Results | ConvertTo-Json | Set-Content (Join-Path $OutDir 'results.json')
	Write-Host ''
	$Results | Format-Table -AutoSize | Out-String | Write-Host
}

if (@($Results | Where-Object Result -eq 'FAIL').Count -gt 0 -or $Results.Count -eq 0) { exit 1 }
