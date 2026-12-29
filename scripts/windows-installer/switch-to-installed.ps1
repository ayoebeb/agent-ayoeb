# switch-to-installed.ps1
# One script for the switch from the daily run to the installed Ayo app (and back).
# It is section E of docs/windows-installer.md, as a program: Ayo closes halfway, so
# nobody can type steps then.
#
#   pwsh -NoProfile -File scripts\windows-installer\switch-to-installed.ps1 -Version 0.16.0 -Yes
#   pwsh -NoProfile -File scripts\windows-installer\switch-to-installed.ps1 -Version 0.16.0 -WhatIf
#   pwsh -NoProfile -File scripts\windows-installer\switch-to-installed.ps1 -SwitchBack -Yes
#
# What it does (the launcher is the part you start; the worker is the part that runs
# detached from Ayo, so it survives the window and the daemon stopping):
#   Launcher  1 get the installer (download a release, or -InstallerPath) and check its sha256
#             2 run check-switch.ps1; anything but READY stops here, nothing changed
#             3 list sessions that are in the middle of a turn
#             4 everything that needs permission, FIRST: the boot task is pointed at
#               "Ayo --daemon-only" (one UAC prompt, only when Windows asks for it).
#               Refused = nothing changed.
#             5 start the worker detached (a one-off scheduled task, so it is not a child of Ayo)
#   Worker    wait (up to -WaitIdleMinutes, default 20) until no session is mid-turn (still busy
#             then: stop, nothing changed, boot task put back; -Force goes on), record the phone
#             connection, check the idle state once more, back up, stop the
#             update watcher, the daily window and the daily daemon (graceful, agents keep
#             running), install silently, start Ayo, verify (daemon from ~/.ao/app-bin, owner
#             persistent, phone app /m/, ~/.ao/bin/ao.exe, every session id from before).
#             Any failed check = automatic way back to the daily run, with the same session
#             check. Then: sign-in start (minimized), boot task, PATH with ~/.ao/bin first.
#   Never: `ao stop`, killing agents, touching ~/.ao/data, deleting the daily checkout,
#          a recursive delete.
#
# The daily scripts are reused, not copied: this file loads scripts\daily-ao\daily-ao-common.ps1
# (daemon, sessions, tasks, PATH and notice helpers) and starts the daily run again with the
# same start-daily-ao.ps1 the shortcuts use.
#
# Log: ~/.ao/installer/logs. Result of the last run: ~/.ao/installer/last-result.json.
# Exit codes: 0 done | 2 permission refused, nothing changed | 3 not ready, nothing changed |
#             4 went back to the daily run | 5 went wrong and the way back did not finish.
#Requires -Version 7.4
[CmdletBinding()]
param(
	# Release to install (x.y.z). Without it and without -InstallerPath the latest release is used.
	[string]$Version,
	# An installer on disk instead of a download. Needs -Version (or a name like Ayo-Setup-x.y.z.exe) and -Sha256.
	[string]$InstallerPath,
	# The expected sha256 of the installer. For a download it comes from the release's sha256.txt.
	[string]$Sha256,
	[string]$Repo = 'ayoebeb/agent-ayoeb',
	# Where Ayo-Setup-<version>.exe and sha256.txt are downloaded from. Default: the GitHub release.
	[string]$ReleaseBaseUrl,
	# The way back on purpose: installed app -> daily run.
	[switch]$SwitchBack,
	# Print the steps and change nothing (check-switch.ps1 and reading are the only things that run).
	[switch]$WhatIf,
	# Do not ask "JA" first.
	[switch]$Yes,
	# Stay in the foreground until the worker is done; the exit code is the result.
	[switch]$Wait,
	[switch]$NoNotice,
	# Sessions in the middle of a turn: wait this long for them to become idle. Still busy after that:
	# stop with nothing changed, unless -Force (going on can cut that turn short).
	[double]$WaitIdleMinutes = 20,
	[switch]$Force,
	[int]$ReadyTimeoutSeconds = 240,
	[string]$ConfigFile,
	# Only for the isolated test run on a GitHub runner (refuses anywhere else).
	[ValidateSet('None', 'RefusePermission', 'BusySession', 'FailBeforeStop', 'FailVerification')][string]$TestFault = 'None',
	# Internal: the detached part.
	[switch]$Worker,
	[string]$PlanFile
)

$ErrorActionPreference = 'Stop'
if ($TestFault -ne 'None' -and $env:GITHUB_ACTIONS -ne 'true') { throw '-TestFault only runs on GitHub Actions (the isolated test run).' }
# A download address must be https (only this computer itself may use http); the sha256.txt next to the
# installer only guards against a damaged download, not against a hostile server.
if ($ReleaseBaseUrl -and $ReleaseBaseUrl -notmatch '^(https://|http://(127\.0\.0\.1|localhost)[:/])') { throw '-ReleaseBaseUrl moet met https:// beginnen.' }

$commonCandidates = @(
	(Join-Path $PSScriptRoot '..\daily-ao\daily-ao-common.ps1'),
	(Join-Path ([Environment]::GetFolderPath('UserProfile')) '.ao\daily\scripts\daily-ao-common.ps1'))
$common = $commonCandidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
if (-not $common) { throw "daily-ao-common.ps1 niet gevonden (gezocht: $($commonCandidates -join '; '))." }
. $common

# Variables created by a worker run in a detached process do not see the Ayo session's environment;
# a worker started by the fallback inherits it, so drop what belongs to that session.
if ($Worker) { Get-ChildItem env: | Where-Object { $_.Name -like 'AO_*' -or $_.Name -like 'VITE_*' } | ForEach-Object { Remove-Item "env:$($_.Name)" } }

$cfg = Get-DailyConfig -ConfigFile $ConfigFile
$InstallerHome = Join-Path $cfg.AoHome 'installer'
$LogDir = Join-Path $InstallerHome 'logs'
$BackupRoot = Join-Path $InstallerHome 'backup'
$DownloadDir = Join-Path $InstallerHome 'download'
$SwitchStateFile = Join-Path $InstallerHome 'switch-state.json'
$ResultFile = Join-Path $InstallerHome 'last-result.json'
$NoticeFile = Join-Path $InstallerHome 'notices.log'
$WorkerLock = Join-Path $InstallerHome 'worker.lock'
$AoBinDir = Join-Path $cfg.AoHome 'bin'
$AppBinDir = Join-Path $cfg.AoHome 'app-bin'
$CheckScript = Join-Path $PSScriptRoot 'check-switch.ps1'
$SwitchTaskName = 'Ayo overstap (tijdelijk)'
$StartupLinkPath = Join-Path $cfg.StartupDir 'Ayo.lnk'
# -WhatIf writes nothing at all: no folder, no log, no result file.
if (-not $WhatIf) { $null = New-Item -ItemType Directory -Force -Path $LogDir, $BackupRoot }

$script:Stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$script:Plan = $null
$script:ExitCode = 0

# ---------------------------------------------------------------------------------------------
# Small helpers
# ---------------------------------------------------------------------------------------------
function Get-Prop($Object, [string]$Name) {
	if ($null -eq $Object) { return $null }
	if ($Object -is [System.Collections.IDictionary]) { if ($Object.Contains($Name)) { return $Object[$Name] } else { return $null } }
	$p = $Object.PSObject.Properties[$Name]
	if ($p) { return $p.Value } else { return $null }
}

function Read-SwitchState {
	if (Test-Path -LiteralPath $SwitchStateFile) { return (Get-Content -Raw -LiteralPath $SwitchStateFile | ConvertFrom-Json -AsHashtable) }
	return @{}
}
function Write-SwitchState([hashtable]$Sw) {
	$tmp = "$SwitchStateFile.tmp"
	$Sw | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $tmp -Encoding utf8
	Move-Item -LiteralPath $tmp -Destination $SwitchStateFile -Force
}

# One line per outcome for whoever started the run (and for the isolated test).
function Write-Result([string]$Outcome, [string]$Text, [int]$Code, [hashtable]$Extra = @{}) {
	$r = @{ outcome = $Outcome; text = $Text; exitCode = $Code; at = (Get-Date).ToString('o'); planId = $script:Stamp } + $Extra
	if (-not $WhatIf) { $r | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $ResultFile -Encoding utf8 }
	Write-Step "Uitkomst: $Outcome | $Text"
}

# The small Windows notice, in simple Dutch. Recorded in notices.log even when not shown.
function Send-Notice([string]$Text, [int]$Linger = 16) {
	Add-Content -LiteralPath $NoticeFile -Value "$((Get-Date).ToString('o')) $Text"
	Write-Note "melding: $Text"
	if ($NoNotice -or ($script:Plan -and $script:Plan['noNotice']) -or $cfg.IsSimulation -or (Get-CurrentSessionId) -eq 0) { return }
	Show-Notice $Text 'Ayo' $Linger
}

function Get-ProcessLines([string]$Pattern) {
	@(Get-ProcessTable | Where-Object { $_.CommandLine -and $_.CommandLine -match $Pattern -and $_.ProcessId -ne $PID })
}

function Get-InstallerExeVersion {
	if (-not (Test-Path -LiteralPath $cfg.InstalledExe)) { return $null }
	return (Get-Item -LiteralPath $cfg.InstalledExe).VersionInfo.ProductVersion
}

function Get-BusySessions([int]$Port, [string[]]$Ignore = @()) {
	$list = @()
	try {
		$list = @(Get-Sessions $cfg $Port | Where-Object {
				-not $_.isTerminated -and (Get-SessionActivity $_) -eq 'active' -and ($Ignore -notcontains [string]$_.id)
			} | ForEach-Object {
				$n = if ($_.PSObject.Properties['displayName'] -and $_.displayName) { $_.displayName } elseif ($_.PSObject.Properties['name'] -and $_.name) { $_.name } else { '' }
				"$($_.id) $n".Trim()
			})
	} catch { }
	if ($TestFault -eq 'BusySession') { $list += 'test-busy (verzonnen sessie midden in een beurt)' }
	return @($list)
}

# ---------------------------------------------------------------------------------------------
# Installer: download or take from disk, and check the sha256
# ---------------------------------------------------------------------------------------------
function Resolve-ReleaseVersion {
	if ($Version) { return $Version.TrimStart('v') }
	if ($InstallerPath -and (Split-Path $InstallerPath -Leaf) -match '^Ayo-Setup-(\d+\.\d+\.\d+)\.exe$') { return $Matches[1] }
	if ($InstallerPath) { throw 'Geef bij -InstallerPath ook -Version (de versie van dit installatieprogramma).' }
	$latest = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases/latest" -Headers @{ 'User-Agent' = 'ayo-switch' } -TimeoutSec 30
	return ([string]$latest.tag_name).TrimStart('v')
}

# A GitHub release file comes back as raw bytes (Content-Type application/octet-stream), not as text: .Content is a
# byte[] then, which -split cannot read. Decode it (UTF-8, with or without a byte order mark); text passes through.
function ConvertTo-ChecksumText($Content) {
	if ($Content -is [byte[]]) {
		$text = [Text.Encoding]::UTF8.GetString($Content)
	} else { $text = [string]$Content }
	return $text.TrimStart([char]0xFEFF)
}

function Get-InstallerFile([string]$Ver, [switch]$DryRun) {
	$name = "Ayo-Setup-$Ver.exe"
	$base = if ($ReleaseBaseUrl) { $ReleaseBaseUrl.TrimEnd('/') } else { "https://github.com/$Repo/releases/download/v$Ver" }
	$expected = $Sha256
	$path = $InstallerPath
	if (-not $path) {
		$path = Join-Path $DownloadDir $name
		if ($DryRun) { Write-Note "zou downloaden: $base/$name (en $base/sha256.txt)"; return [pscustomobject]@{ Path = $path; Version = $Ver; Sha256 = $expected; Downloaded = $false } }
		$null = New-Item -ItemType Directory -Force -Path $DownloadDir
		Write-Step "Installatieprogramma downloaden: $base/$name"
		Invoke-WebRequest -Uri "$base/$name" -OutFile $path -TimeoutSec 600 -UseBasicParsing
		if (-not $expected) {
			$sumText = ConvertTo-ChecksumText (Invoke-WebRequest -Uri "$base/sha256.txt" -TimeoutSec 60 -UseBasicParsing).Content
			$line = @(($sumText -split "\r?\n") | Where-Object { $_ -match [regex]::Escape($name) } | Select-Object -First 1)
			if ($line.Count -eq 0 -or $line[0] -notmatch '^([0-9a-fA-F]{64})\s') { throw "sha256.txt van de release noemt $name niet." }
			$expected = $Matches[1]
		}
	}
	if (-not (Test-Path -LiteralPath $path)) { throw "Installatieprogramma niet gevonden: $path" }
	if (-not $expected) {
		$sumFile = Join-Path (Split-Path $path -Parent) 'sha256.txt'
		if (Test-Path -LiteralPath $sumFile) {
			$leaf = [regex]::Escape((Split-Path $path -Leaf))
			$line = @((Get-Content -LiteralPath $sumFile) | Where-Object { $_ -match $leaf } | Select-Object -First 1)
			if ($line.Count -gt 0 -and $line[0] -match '^([0-9a-fA-F]{64})\s') { $expected = $Matches[1] }
		}
	}
	if (-not $expected) { throw 'Geen sha256 om tegen te controleren: geef -Sha256, of laat de release (of sha256.txt naast het bestand) die leveren.' }
	$actual = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash
	if ($actual -ne $expected.ToUpperInvariant()) { throw "sha256 klopt niet: bestand $actual, verwacht $($expected.ToUpperInvariant()). Er is niets veranderd." }
	Write-Ok "sha256 klopt ($actual)"
	return [pscustomobject]@{ Path = (Resolve-Path -LiteralPath $path).Path; Version = $Ver; Sha256 = $actual; Downloaded = [bool](-not $InstallerPath) }
}

# check-switch.ps1 runs as its own program (it is standalone and changes nothing). Anything but
# READY (exit 0) means the switch does not start.
function Invoke-ReadinessCheck([string]$Direction, [string]$Installer) {
	$argList = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $CheckScript, '-Direction', $Direction, '-Port', [string]$cfg.Port)
	if ($Installer) { $argList += @('-InstallerPath', $Installer) }
	$lines = @(& (Get-PwshPath $cfg) @argList 2>&1)
	$code = $LASTEXITCODE
	foreach ($l in $lines) { Write-Note ([string]$l) }
	return ($code -eq 0)
}

# ---------------------------------------------------------------------------------------------
# Boot task: the one thing that needs permission
# ---------------------------------------------------------------------------------------------
# Tasks whose action starts the daily boot launcher (start-daily-ao.ps1 -Boot): the ones the daily
# state remembers, plus any task found by what it runs.
function Get-BootTaskCandidates($Daily) {
	$found = [ordered]@{}
	$items = Get-Prop $Daily 'installedLoginItems'
	foreach ($r in @(Get-Prop $items 'tasks' | Where-Object { $_ })) {
		$p = [string](Get-Prop $r 'path'); $n = [string](Get-Prop $r 'name')
		if ($n) { $found["$p|$n"] = @{ path = $p; name = $n } }
	}
	foreach ($t in Get-VisibleTasks $cfg) {
		$cmds = @($t.Actions | ForEach-Object { Get-TaskActionCommand $_ })
		if (@($cmds | Where-Object { $_ -and $_.EndsWith('conhost.exe', [StringComparison]::OrdinalIgnoreCase) }).Count -eq 0) { continue }
		$found["$($t.TaskPath)|$($t.TaskName)"] = @{ path = $t.TaskPath; name = $t.TaskName }
	}
	return @($found.Values)
}

# A boot task made from an elevated prompt is hidden from the normal user (admin-only permissions): the
# daily switch could read it before it changed it, this run cannot. Then the daily state's copy of the
# original definition is the base: repointed the same way the daily switch did it, which is what the
# task holds now.
function Get-BootTaskPlan($Daily) {
	$records = @(); $ops = @(); $purpose = @()
	$saved = @{}
	foreach ($r in @(Get-Prop (Get-Prop $Daily 'installedLoginItems') 'tasks' | Where-Object { $_ })) { $saved["$(Get-Prop $r 'path')|$(Get-Prop $r 'name')"] = $r }
	foreach ($c in Get-BootTaskCandidates $Daily) {
		$info = Get-TaskDefinitionInfo $c.path $c.name
		$rec = $saved["$($c.path)|$($c.name)"]
		$label = "$($c.path)$($c.name)"
		if ($info) {
			$baseXml = $info.Xml; $hash = $info.XmlHash; $dacl = $info.Dacl; $logon = $info.LogonType; $readable = $true
		} elseif ($rec -and (Get-Prop $rec 'mode') -eq 'repointed' -and (Get-Prop $rec 'originalXml')) {
			try { $baseXml = ConvertTo-RepointedTaskXml $cfg ([string](Get-Prop $rec 'originalXml')) }
			catch { Write-Warn2 "taak $label : de huidige definitie is niet te lezen en niet af te leiden ($_); overgeslagen"; continue }
			$hash = $null; $dacl = Get-Prop $rec 'originalDacl'; $logon = Get-Prop $rec 'logonType'; $readable = $false
			Write-Note "taak $label is voor jou niet leesbaar (alleen beheerder); de definitie wordt afgeleid uit de bewaarde kopie van de daily overstap"
		} else { continue }
		$newXml = ConvertTo-InstalledBootTaskXml $baseXml $cfg.InstalledExe
		if (-not $newXml) { continue }
		$records += @{ path = $c.path; name = $c.name; originalXml = $baseXml; originalHash = $hash; originalDacl = $dacl; logonType = $logon; readable = $readable; newHash = $null; restored = $false }
		$op = @{ op = 'register'; path = $c.path; name = $c.name; xml = $newXml; logonType = $logon; dacl = $dacl }
		if ($readable) { $op['expectXmlHash'] = $hash }
		$ops += $op
		$purpose += "Taak '$label' (draait bij het opstarten van de pc): start voortaan de geinstalleerde Ayo zonder venster (--daemon-only) in plaats van Ayo (daily). Trigger, account, opgeslagen wachtwoord en instellingen blijven gelijk."
	}
	[pscustomobject]@{ Records = @($records); Ops = @($ops); Purpose = @($purpose) }
}

# Puts the new boot action in place (one UAC prompt when Windows needs it). Records the original
# definition in the switch state BEFORE the change; if the change does not happen, the record goes.
function Set-BootTasks([hashtable]$Sw, $TaskPlan) {
	if (@($TaskPlan.Ops).Count -eq 0) { Write-Ok 'geen opstart-taak van Ayo (daily) gevonden: er is geen toestemming nodig; na de overstap start Ayo alleen bij het aanmelden'; return }
	$Sw['tasks'] = @($TaskPlan.Records)
	# Keep the new definition too: a -SwitchBack that stops (a session still busy) puts it back with it.
	foreach ($r in $Sw['tasks']) { $op = @($TaskPlan.Ops | Where-Object { $_.path -eq $r.path -and $_.name -eq $r.name })[0]; if ($op) { $r['newXml'] = $op.xml } }
	Write-SwitchState $Sw
	try {
		if ($TestFault -eq 'RefusePermission') { throw 'Geen toestemming gegeven (UAC); er is niets aangepast.' }
		Invoke-TaskOps $cfg $TaskPlan.Ops $TaskPlan.Purpose
	} catch {
		# A refused or failed change leaves no record, unless the definition did change after all.
		$Sw['tasks'] = @($Sw['tasks'] | Where-Object { $now = Get-TaskDefinitionInfo $_.path $_.name; $now -and $now.XmlHash -ne $_.originalHash })
		Write-SwitchState $Sw
		throw
	}
	foreach ($r in $Sw['tasks']) {
		$now = Get-TaskDefinitionInfo $r.path $r.name
		if ($now) {
			if ($now.XmlHash -eq $r.originalHash -or $now.Xml -notmatch '--daemon-only') { throw "Taak $($r.path)$($r.name) is niet aangepast." }
			$r['newHash'] = $now.XmlHash
		} else { Write-Note "taak $($r.path)$($r.name) is voor jou niet leesbaar; het toestemmingsprogramma meldde dat het gelukt is" }
		Write-Ok "taak $($r.path)$($r.name) start bij het opstarten nu de geinstalleerde Ayo (--daemon-only)"
	}
	Write-SwitchState $Sw
}

# Puts every changed boot task back exactly as it was (UAC again only if Windows needs it).
function Restore-BootTasks([hashtable]$Sw) {
	$ops = @(); $purpose = @(); $todo = @()
	foreach ($r in @($Sw['tasks'] | Where-Object { $_ })) {
		if ($r['restored']) { continue }
		$now = Get-TaskDefinitionInfo $r.path $r.name
		if ($now) {
			if ($r['originalHash'] -and $now.XmlHash -eq $r['originalHash']) { $r['restored'] = $true; continue }
			if ($r['newHash'] -and $now.XmlHash -ne $r['newHash']) { Write-Warn2 "taak $($r.path)$($r.name) is sinds de overstap door iets anders veranderd; hij wordt niet teruggezet. De oorspronkelijke definitie staat in $SwitchStateFile"; continue }
		}
		$ops += @{ op = 'register'; path = $r.path; name = $r.name; xml = $r.originalXml; logonType = $r.logonType; dacl = $r.originalDacl }
		$purpose += "Taak '$($r.path)$($r.name)': precies terugzetten zoals hij was (start weer Ayo (daily) bij het opstarten)."
		$todo += $r
	}
	if ($ops.Count -gt 0) { Invoke-TaskOps $cfg $ops $purpose }
	foreach ($r in $todo) {
		$now = Get-TaskDefinitionInfo $r.path $r.name
		if (-not $now) { $r['restored'] = $true; Write-Note "taak $($r.path)$($r.name) is voor jou niet leesbaar; het toestemmingsprogramma meldde dat het gelukt is" }
		elseif ($now.Xml -ceq $r.originalXml) { $r['restored'] = $true; Write-Ok "taak $($r.path)$($r.name) precies teruggezet" }
		else { $r['restored'] = $true; Write-Warn2 "taak $($r.path)$($r.name) is teruggezet maar de tekst wijkt af van het origineel (Windows schrijft hem soms anders op)" }
	}
	Write-SwitchState $Sw
	return (@($Sw['tasks'] | Where-Object { $_ -and -not $_['restored'] }).Count -eq 0)
}

# The reverse of Restore-BootTasks: a -SwitchBack that stops with nothing changed (the installed Ayo keeps
# running) must leave the boot task on the installed Ayo again, as the switch had set it.
function Restore-InstalledBootTasks([hashtable]$Sw) {
	$ops = @(); $purpose = @(); $todo = @()
	foreach ($r in @($Sw['tasks'] | Where-Object { $_ -and $_['restored'] })) {
		if (-not $r['newXml']) { Write-Warn2 "taak $($r.path)$($r.name): de definitie van de geinstalleerde Ayo is niet bewaard; niet opnieuw ingesteld"; continue }
		$ops += @{ op = 'register'; path = $r.path; name = $r.name; xml = $r.newXml; logonType = $r.logonType; dacl = $r.originalDacl }
		$purpose += "Taak '$($r.path)$($r.name)': weer de geinstalleerde Ayo laten starten (--daemon-only), omdat het terugzetten is gestopt."
		$todo += $r
	}
	if ($ops.Count -gt 0) { Invoke-TaskOps $cfg $ops $purpose }
	foreach ($r in $todo) {
		$now = Get-TaskDefinitionInfo $r.path $r.name
		if ($now -and $now.Xml -notmatch '--daemon-only') { Write-Warn2 "taak $($r.path)$($r.name) wijst niet naar de geinstalleerde Ayo na het opnieuw instellen"; continue }
		$r['restored'] = $false
		if ($now) { $r['newHash'] = $now.XmlHash }
		Write-Ok "taak $($r.path)$($r.name) start weer de geinstalleerde Ayo (--daemon-only)"
	}
	Write-SwitchState $Sw
	return (@($Sw['tasks'] | Where-Object { $_ -and $_['restored'] }).Count -eq 0)
}

# ---------------------------------------------------------------------------------------------
# The plan, printed for -WhatIf and at the start of a real run
# ---------------------------------------------------------------------------------------------
function Get-StepList([string]$Direction, $Installer, $TaskPlan) {
	if ($Direction -eq 'ToInstalled') {
		$perm = if (@($TaskPlan.Ops).Count -gt 0) { "Toestemming (een UAC-venster van Windows): de opstart-taak (" + ((@($TaskPlan.Records) | ForEach-Object { "$($_.path)$($_.name)" }) -join ', ') + ") start voortaan de geinstalleerde Ayo met --daemon-only. Geweigerd = er is niets veranderd." } else { 'Toestemming: niet nodig (er is geen opstart-taak van Ayo (daily)).' }
		return @(
			"Installatieprogramma $($Installer.Version) staat klaar en de sha256 is gecontroleerd; check-switch.ps1 zegt READY.",
			$perm,
			"Het overstapprogramma gaat los van Ayo draaien (een eenmalige taak), zodat het blijft draaien als Ayo sluit.",
			"Wachten (maximaal $WaitIdleMinutes minuten) tot geen sessie midden in een beurt zit; zit er daarna nog een in een beurt, dan stopt het programma met 'er is niets veranderd' (met -Force gaat het toch door).",
			'De telefoonverbinding (aan/uit, poort, instellingen) wordt vastgelegd en na de overstap alleen gecontroleerd, nooit aan- of uitgezet.',
			"Vastleggen in $BackupRoot : daily-status, running.json, de lopende sessie-id's, de gebruikers-PATH, de opstart-taak.",
			'Update-watcher stoppen, het daily venster sluiten, de daily daemon netjes stoppen (POST /shutdown, niet het stopcommando van ao; agents blijven lopen).',
			"'Ayo (daily) autostart.lnk' naar de backup verplaatsen (niet verwijderen).",
			"Ayo $($Installer.Version) stil installeren (/S /currentuser) en starten.",
			"Controleren: daemon vanuit ~/.ao/app-bin, owner persistent, telefoonverbinding weer aan op dezelfde poort met /m/ (als hij aan stond; anders nog uit), ~/.ao/bin/ao.exe, en elke sessie van daarvoor loopt nog.",
			'Een controle mislukt = automatisch terug naar de daily run (zelfde sessiecontrole) en een melding "teruggezet".',
			"Gelukt: start bij aanmelden (geminimaliseerd) via $StartupLinkPath, ~/.ao/bin vooraan in de gebruikers-PATH, daily status uit (watcher en autostart starten niet meer vanzelf), melding 'gelukt'.",
			"Log: $LogDir ; uitkomst: $ResultFile ; terugdraaien later: dit script met -SwitchBack.")
	}
	return @(
		'check-switch.ps1 -Direction ToDaily zegt READY.',
		'Toestemming (een UAC-venster van Windows) alleen als een opstart-taak teruggezet moet worden.',
		'Het programma gaat los van Ayo draaien; wacht tot geen sessie midden in een beurt zit.',
		'De geinstalleerde Ayo netjes stoppen (daemon via POST /shutdown, agents blijven lopen).',
		"Terugzetten uit $SwitchStateFile : opstart-taak, 'Ayo (daily) autostart.lnk', gebruikers-PATH; de Startup-snelkoppeling 'Ayo' en de daily status.",
		'start-daily-ao.ps1 starten; controleren dat de daily daemon draait en elke sessie van daarvoor nog loopt; melding "teruggezet".')
}

# ---------------------------------------------------------------------------------------------
# Detach: a one-off scheduled task runs the worker, so it is not a child of Ayo
# ---------------------------------------------------------------------------------------------
function Start-DetachedWorker([string]$Plan) {
	$pwsh = Get-PwshPath $cfg
	$argLine = "--headless `"$pwsh`" -NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`" -Worker -PlanFile `"$Plan`""
	if ($cfg.ConfigFile) { $argLine += " -ConfigFile `"$($cfg.ConfigFile)`"" }
	$marker = "$Plan.started"
	$conhost = Join-Path $env:SystemRoot 'System32\conhost.exe'
	$viaTask = $false
	try {
		if ($null -ne (Get-UserDesktopSessionId)) {
			$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
			$x = { param($s) [Security.SecurityElement]::Escape([string]$s) }
			$xml = @"
<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="$($script:TaskNs)">
  <RegistrationInfo><Description>$(& $x 'Eenmalig: voert de overstap naar de geinstalleerde Ayo uit, los van Ayo. Het overstapprogramma haalt deze taak zelf weg.')</Description></RegistrationInfo>
  <Principals><Principal id="Author"><UserId>$sid</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><ExecutionTimeLimit>PT3H</ExecutionTimeLimit><Enabled>true</Enabled></Settings>
  <Actions Context="Author"><Exec><Command>$(& $x $conhost)</Command><Arguments>$(& $x $argLine)</Arguments><WorkingDirectory>$(& $x $PSScriptRoot)</WorkingDirectory></Exec></Actions>
</Task>
"@
			$svc = New-Object -ComObject Schedule.Service
			$svc.Connect()
			$folder = $svc.GetFolder((Get-ComTaskFolderPath $cfg.FrontendTaskPath))
			$task = $folder.RegisterTask($SwitchTaskName, $xml, 6, $null, $null, 3, $null)
			[void]$task.Run($null)
			$deadline = (Get-Date).AddSeconds(45)
			while (-not (Test-Path -LiteralPath $marker) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 500 }
			$viaTask = Test-Path -LiteralPath $marker
			if (-not $viaTask) { Write-Warn2 'de eenmalige taak startte het overstapprogramma niet binnen 45 seconden; het wordt direct gestart'; try { $folder.DeleteTask($SwitchTaskName, 0) } catch { } }
		}
	} catch { Write-Warn2 "eenmalige taak maken of starten mislukt ($_); het overstapprogramma wordt direct gestart" }
	if ($viaTask) { Write-Ok "overstapprogramma draait los van Ayo (via taak '$SwitchTaskName')"; return }
	Disable-StdHandleInheritance
	$p = Start-Process -FilePath $conhost -ArgumentList $argLine -WindowStyle Hidden -PassThru
	Write-Ok "overstapprogramma gestart (PID $($p.Id)), zonder bureaublad-taak"
}

function Remove-SwitchTask {
	try {
		$svc = New-Object -ComObject Schedule.Service
		$svc.Connect()
		$svc.GetFolder((Get-ComTaskFolderPath $cfg.FrontendTaskPath)).DeleteTask($SwitchTaskName, 0)
	} catch { }
}

# =============================================================================================
# WORKER
# =============================================================================================
function Wait-ForIdleSessions($Plan, [double]$Minutes = -1) {
	$daemon = Get-CurrentDaemon $cfg
	if (-not $daemon) { return }
	$ignore = @($Plan['ignoreSessions'] | Where-Object { $_ })
	if ($Minutes -lt 0) { $Minutes = [double]$Plan['waitIdleMinutes'] }
	$deadline = (Get-Date).AddMinutes($Minutes)
	$last = ''
	while ($true) {
		$busy = @(Get-BusySessions $daemon.Port $ignore)
		if ($busy.Count -eq 0) { Write-Ok 'geen enkele sessie zit midden in een beurt'; return }
		$key = ($busy -join '|')
		if ($key -ne $last) { Write-Warn2 "$($busy.Count) sessie(s) zitten midden in een beurt; wachten tot ze klaar zijn:"; $busy | ForEach-Object { Write-Note "  $_" }; $last = $key }
		if ((Get-Date) -ge $deadline) {
			if ($Plan['force']) {
				Write-Warn2 "na $Minutes minuten zitten er nog $($busy.Count) sessie(s) midden in een beurt; ik ga door omdat -Force is gegeven. Die beurten kunnen worden afgebroken; de agents blijven lopen."
				return
			}
			throw "na $Minutes minuten zitten er nog $($busy.Count) sessie(s) midden in een beurt ($($busy -join '; ')). Doorgaan kan die beurt afbreken, dus er is niets veranderd. Probeer het later opnieuw, of gebruik -Force."
		}
		Start-Sleep -Seconds 5
	}
}

function Stop-UpdateWatcher([hashtable]$Daily) {
	$watchers = @(Get-ProcessLines 'update-daily-ao\.ps1.*-Watch|-Watch.*update-daily-ao\.ps1')
	$ids = @($watchers | ForEach-Object { [int]$_.ProcessId })
	$wp = Get-Prop $Daily 'watcherPid'
	if ($wp -and ($ids -notcontains [int]$wp)) {
		$p = Get-ProcessTable | Where-Object { $_.ProcessId -eq [int]$wp -and $_.CommandLine -match 'update-daily-ao\.ps1' }
		if ($p) { $ids += [int]$wp }
	}
	foreach ($id in $ids) { Stop-ExactProcess $cfg $id 'update-watcher (daily)' }
	if ($ids.Count -gt 0) { [void](Wait-ProcessesGone $ids 15) } else { Write-Note 'er draait geen update-watcher' }
	$Daily['watcherPid'] = $null
}

# The phone connection (Connect Mobile) as the owner has it. Only reads: it is never switched on or off
# here. The password field of the status is never read into this record, so it cannot end up in a log.
function Get-PhoneState([int]$Port) {
	try {
		$st = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/v1/mobile/status" -TimeoutSec 15
		return @{
			known = $true; enabled = [bool](Get-Prop $st 'enabled'); port = [int](Get-Prop $st 'port')
			browserRemoteAccess = [bool](Get-Prop $st 'browserRemoteAccess'); loopbackOnly = [bool](Get-Prop $st 'loopbackOnly'); noPublicTunnel = [bool](Get-Prop $st 'noPublicTunnel')
		}
	} catch { return @{ known = $false } }
}

function Format-PhoneState($S) {
	if (-not $S -or -not $S['known']) { return 'onbekend' }
	if (-not $S['enabled']) { return 'uit' }
	return "aan, poort $($S['port']), browser-toegang $($S['browserRemoteAccess']), alleen-lokaal $($S['loopbackOnly']), geen publieke tunnel $($S['noPublicTunnel'])"
}

function Test-SamePhoneState($A, $B) {
	foreach ($k in 'enabled', 'port', 'browserRemoteAccess', 'loopbackOnly', 'noPublicTunnel') { if ([string]$A[$k] -ne [string]$B[$k]) { return $false } }
	return $true
}

# Compares the phone connection after a start with the one recorded before the old daemon stopped.
# Was on: wait up to $WaitSeconds until it is back by itself, on the same port with the same settings,
# then /m/ must answer. Was off: it must still be off (/m/ is skipped). Returns $null when fine, else the reason.
function Test-PhoneApp([int]$Port, $Before, [int]$WaitSeconds = 60) {
	if (-not $Before -or -not $Before['known']) { Write-Note 'telefoonverbinding: de stand van voor de overstap is niet bekend; niet gecontroleerd'; return $null }
	if (-not $Before['enabled']) {
		$now = Get-PhoneState $Port
		if (-not $now['known']) { return 'telefoonverbinding: de stand na de overstap is niet te lezen' }
		if ($now['enabled']) { return 'telefoonverbinding stond uit en staat nu aan' }
		Write-Ok 'telefoonverbinding stond uit en staat nog uit (/m/ niet gecontroleerd)'
		return $null
	}
	$deadline = (Get-Date).AddSeconds($WaitSeconds)
	$now = $null
	while ($true) {
		$now = Get-PhoneState $Port
		if ($now['known'] -and (Test-SamePhoneState $now $Before)) { break }
		if ((Get-Date) -ge $deadline) { return "telefoonverbinding is na $WaitSeconds seconden niet terug zoals voor de overstap (voor: $(Format-PhoneState $Before); nu: $(Format-PhoneState $now))" }
		Start-Sleep -Seconds 2
	}
	$page = $null
	$pageDeadline = (Get-Date).AddSeconds(30)
	while (-not $page -and (Get-Date) -lt $pageDeadline) {
		try { $page = Invoke-WebRequest -Uri "http://127.0.0.1:$($Before['port'])/m/" -TimeoutSec 10 -UseBasicParsing } catch { Start-Sleep -Seconds 1 }
	}
	if (-not $page -or $page.StatusCode -ne 200 -or $page.Content.Length -lt 200) { return 'de telefoon-app (/m/) antwoordt niet' }
	Write-Ok "telefoonverbinding is terug op poort $($Before['port']) met dezelfde instellingen; /m/ antwoordt ($($page.Content.Length) bytes)"
	return $null
}
# Every check of step "Controleren". Returns the list of failures (empty = all good).
function Test-InstalledRun($Ready, [string[]]$Before, [string]$ExpectedVersion, $PhoneBefore) {
	$fail = [Collections.Generic.List[string]]::new()
	if (Test-PathInside $Ready.Exe $AppBinDir) { Write-Ok "daemon draait vanuit ~/.ao/app-bin ($($Ready.Exe))" } else { $fail.Add("de daemon draait niet vanuit ~/.ao/app-bin maar uit $($Ready.Exe)") }
	if (Test-PathInside $Ready.Exe $cfg.InstalledDir) { $fail.Add('de daemon draait in de installatiemap: een update of verwijdering zou alle agents stoppen') }
	$owner = Get-Prop (Read-RunFile $cfg) 'owner'
	if ($owner -eq 'persistent') { Write-Ok 'owner is persistent: de daemon overleeft het venster' } else { $fail.Add("owner is '$owner' in plaats van persistent") }
	$ver = Get-InstallerExeVersion
	if ($ExpectedVersion -and $ver -ne $ExpectedVersion) { $fail.Add("geinstalleerde versie is $ver, verwacht $ExpectedVersion") } else { Write-Ok "geinstalleerde Ayo $ver" }
	$phone = Test-PhoneApp $Ready.Port $PhoneBefore
	if ($phone) { $fail.Add($phone) }
	$ao = Join-Path $AoBinDir 'ao.exe'
	if (-not (Test-Path -LiteralPath $ao)) { $fail.Add("$ao bestaat niet") }
	else {
		$out = @(& $ao version 2>&1); $code = $LASTEXITCODE
		if ($code -eq 0) { Write-Ok "ao version antwoordt: $(([string]$out[0]).Trim())" } else { $fail.Add("ao version in ~/.ao/bin faalde (exit $code)") }
	}
	$missing = @(Confirm-SessionsSurvived $cfg $Ready.Port $Before $Ready.Exe 90 -NoRestore)
	if ($missing.Count -gt 0) { $fail.Add("sessie(s) lopen niet meer: $($missing -join ', ')") }
	$title = @(Get-Process -Name 'agent-orchestrator' -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowTitle } | ForEach-Object { $_.MainWindowTitle })
	if ($title.Count -gt 0) { Write-Note "venstertitel: $($title[0])" }
	if ($TestFault -eq 'FailVerification') { $fail.Add('geforceerde testfout (-TestFault FailVerification)') }
	return @($fail)
}

function Enable-InstalledSettings([hashtable]$Sw, [hashtable]$Daily, [string]$BackupDir) {
	# 1. Start at sign-in, minimized.
	$null = New-Item -ItemType Directory -Force -Path $cfg.StartupDir
	$Sw['startupLinkExisted'] = Test-Path -LiteralPath $StartupLinkPath
	$sh = New-Object -ComObject WScript.Shell
	$lnk = $sh.CreateShortcut($StartupLinkPath)
	$lnk.TargetPath = $cfg.InstalledExe
	$lnk.Arguments = '--start-minimized'
	$lnk.WorkingDirectory = $cfg.InstalledDir
	$lnk.WindowStyle = 7
	$lnk.IconLocation = $cfg.InstalledExe
	$lnk.Save()
	$Sw['startupLink'] = $StartupLinkPath
	Write-SwitchState $Sw
	Write-Ok "Ayo start voortaan bij aanmelden, geminimaliseerd ($StartupLinkPath)"
	# 2. ~/.ao/bin first on the user PATH (the daily bin stays behind it). The same helper the
	#    daily run uses, pointed at ~/.ao/bin, with the backup of the old value in this run's folder.
	$cfgBin = $cfg | Select-Object *
	$cfgBin.BinDir = $AoBinDir
	$cfgBin.BackupDir = $BackupDir
	Enable-DailyCliPath $cfgBin $Sw
	Write-SwitchState $Sw
	# 3. The daily run is off: its watcher, autostart and boot start do nothing when it is not active.
	$Daily['active'] = $false
	$Daily['switchedToInstalledAt'] = (Get-Date).ToString('o')
	$Daily['pendingSessions'] = @()
	Write-DailyState $cfg $Daily
	Write-Ok 'daily status uit: de watcher en de autostart van Ayo (daily) starten niet meer vanzelf'
}

function Invoke-SwitchWorker($Plan) {
	$Sw = Read-SwitchState
	$Sw['phase'] = 'worker'
	$daily = Read-DailyState $cfg
	$backupDir = [string]$Sw['backupDir']
	$before = @()

	# Everything from here on is inside the try: the launcher has already repointed the boot task, so
	# any failure (also in the backup, the snapshot or the idle wait) must take the way back, which
	# puts the boot task back too.
	try {
		$null = New-Item -ItemType Directory -Force -Path $backupDir
		Send-Notice "Ayo wordt nu vervangen door de geinstalleerde app (versie $($Plan['version'])). Dit duurt een paar minuten; je sessies blijven lopen." 8
		Wait-ForIdleSessions $Plan

		$daemon = Get-CurrentDaemon $cfg
		Write-Step '1/6 Vastleggen'
		foreach ($f in @($cfg.StateFile, $cfg.RunFile)) { if (Test-Path -LiteralPath $f) { Copy-Item -LiteralPath $f -Destination (Join-Path $backupDir (Split-Path $f -Leaf)) -Force } }
		$pathNow = Get-UserPathValue $cfg
		$Sw['pathBefore'] = @{ exists = $pathNow.Exists; raw = $pathNow.Raw; kind = $pathNow.Kind }
		$Sw['dailyWasActive'] = [bool]$daily['active']
		if ($daemon) {
			$before = @(Save-SessionSnapshot $cfg $daemon.Port 'before-installed-switch' $daily)
			Copy-Item -LiteralPath (Join-Path $cfg.DailyDir 'sessions-before-installed-switch.json') -Destination $backupDir -Force
		} else { Write-Note 'er draait geen daemon; er zijn geen sessies om te controleren' }
		$Sw['sessionsBefore'] = @($before)
		Write-SwitchState $Sw
		if ($TestFault -eq 'FailBeforeStop') { throw 'geforceerde testfout voor het stoppen (-TestFault FailBeforeStop)' }

		# A new turn may have started since the first wait: look once more right before anything is stopped.
		Wait-ForIdleSessions $Plan 5
		# The phone connection as it is now, read only (no password), before the daemon stops.
		$dNow = Get-CurrentDaemon $cfg
		$Sw['phoneBefore'] = if ($dNow) { Get-PhoneState $dNow.Port } else { @{ known = $false } }
		Write-Note "telefoonverbinding voor de overstap: $(Format-PhoneState $Sw['phoneBefore'])"
		$Sw['phase'] = 'stopping'; Write-SwitchState $Sw

		Write-Step '2/6 Stoppen (agents blijven lopen)'
		Stop-UpdateWatcher $daily
		Stop-DailyFrontend $cfg
		$d = Get-CurrentDaemon $cfg
		if ($d) { Stop-DaemonGracefully $cfg $d }
		Start-Sleep -Seconds 3
		if (Get-CurrentDaemon $cfg) { throw 'er kwam weer een daemon terug; die wordt niet door dit programma gestart.' }
		Write-DailyState $cfg $daily
		$Sw['phase'] = 'stopped'; Write-SwitchState $Sw
		$auto = Get-AutostartLinkPath $cfg
		if (Test-Path -LiteralPath $auto) {
			$dest = Join-Path $backupDir (Split-Path $auto -Leaf)
			Move-Item -LiteralPath $auto -Destination $dest -Force
			$Sw['autostart'] = @{ original = $auto; backup = $dest }
			Write-SwitchState $Sw
			Write-Ok "autostart van Ayo (daily) naar de backup verplaatst ($dest)"
		}

		Write-Step '3/6 Installeren'
		Write-Note "installatieprogramma: $($Plan['installer'])"
		$p = Start-Process -FilePath $Plan['installer'] -ArgumentList @('/S', '/currentuser') -PassThru
		if (-not $p.WaitForExit(900000)) { throw 'het installatieprogramma was na 15 minuten niet klaar' }
		if ($p.ExitCode -ne 0) { throw "het installatieprogramma eindigde met code $($p.ExitCode)" }
		if (-not (Test-Path -LiteralPath $cfg.InstalledExe)) { throw "na de installatie ontbreekt $($cfg.InstalledExe)" }
		Write-Ok "geinstalleerd: Ayo $(Get-InstallerExeVersion)"
		$Sw['phase'] = 'installed'; Write-SwitchState $Sw

		Write-Step '4/6 Ayo starten'
		Disable-StdHandleInheritance
		$since = (Get-Date).ToUniversalTime()
		$app = Start-Process -FilePath $cfg.InstalledExe -WorkingDirectory $cfg.InstalledDir -PassThru
		Write-Note "Ayo PID $($app.Id)"
		$ready = Wait-DaemonReady $cfg $since 'installed' ([int]$Plan['readyTimeoutSeconds'])
		Write-Ok "daemon PID $($ready.Pid) op poort $($ready.Port) ($($ready.Exe))"
		$Sw['phase'] = 'started'; Write-SwitchState $Sw

		Write-Step '5/6 Controleren'
		$failures = @(Test-InstalledRun $ready $before ([string]$Plan['version']) $Sw['phoneBefore'])
		if ($failures.Count -gt 0) { throw "controle mislukt: $($failures -join ' | ')" }
		$Sw['phase'] = 'verified'; Write-SwitchState $Sw

		Write-Step '6/6 Blijvend instellen'
		Enable-InstalledSettings $Sw $daily $backupDir
		$Sw['phase'] = 'done'
		$Sw['completedAt'] = (Get-Date).ToString('o')
		Write-SwitchState $Sw
	} catch {
		$why = "$($_.Exception.Message)"
		Write-Warn2 "Er ging iets mis: $why"
		if ($Sw['phase'] -eq 'worker') {
			# Nothing was stopped yet: the daily run is untouched and keeps running. Only the boot task,
			# which the launcher already repointed, has to go back. No restart of the daily run.
			Write-Warn2 'Er is nog niets gestopt of veranderd; alleen de opstart-taak wordt teruggezet.'
			$tasksOk = $false
			try { $tasksOk = [bool](Restore-BootTasks $Sw) } catch { Write-Warn2 "opstart-taak terugzetten mislukt: $($_.Exception.Message)" }
			$Sw['phase'] = 'rolledback'; $Sw['failure'] = $why; Write-SwitchState $Sw
			$text = if ($tasksOk) { "Gestopt zonder iets te veranderen: $why" } else { "Gestopt, maar de opstart-taak terugzetten lukte niet ($why). Herstel: dit script met -SwitchBack. Zie het logboek $($script:LogFile)." }
			$code = if ($tasksOk) { 3 } else { 5 }
			Write-Result $(if ($tasksOk) { 'niet-gereed' } else { 'mislukt' }) $text $code @{ reason = $why; nothingChanged = [bool]$tasksOk }
			Send-Notice $text
			$script:ExitCode = $code
			return
		}
		Write-Warn2 'Automatisch terug naar de daily run.'
		$Sw['phase'] = 'failed'; $Sw['failure'] = $why; Write-SwitchState $Sw
		$back = Invoke-WayBack $Sw $before "overstap mislukt: $why"
		$allBack = $back.DailyBack -and $back.SessionsOk -and $back.PhoneOk -and $back.TasksOk
		$text = if ($allBack) { "Teruggezet: de overstap lukte niet ($why). Ayo (daily) draait weer en alle $($before.Count) sessie(s) lopen." }
			elseif ($back.DailyBack) { "Teruggezet, maar niet alles: $($back.Problems -join '; '). Zie het logboek $($script:LogFile)." }
			else { "Terugzetten is niet gelukt: $($back.Problems -join '; '). Zie het logboek $($script:LogFile)." }
		$code = if ($back.DailyBack) { 4 } else { 5 }
		Write-Result $(if ($back.DailyBack) { 'teruggezet' } else { 'mislukt' }) $text $code @{ reason = $why; allBack = [bool]$allBack }
		Send-Notice $text
		$script:ExitCode = $code
		return
	}
	$text = "Gelukt: Ayo $(Get-InstallerExeVersion) draait nu als geinstalleerde app. Alle $($before.Count) sessie(s) lopen nog."
	Write-Result 'gelukt' $text 0 @{ version = (Get-InstallerExeVersion); sessions = @($before) }
	Send-Notice $text
}

# =============================================================================================
# WAY BACK (also what runs after a failed switch)
# =============================================================================================
function Invoke-WayBack([hashtable]$Sw, [string[]]$Before, [string]$Reason, [switch]$TasksFirst) {
	$problems = [Collections.Generic.List[string]]::new()
	$daily = Read-DailyState $cfg
	$backupDir = [string]$Sw['backupDir']
	$tasksOk = $true
	Write-Step "Terug naar de daily run ($Reason)"
	if ($TasksFirst) { try { $tasksOk = Restore-BootTasks $Sw } catch { $tasksOk = $false; $problems.Add("opstart-taak terugzetten: $($_.Exception.Message)") } }

	# 1. Stop what the new install started (daemon gracefully, window by its exact process; no agent is touched).
	try {
		$d = Get-CurrentDaemon $cfg
		$mains = @(Get-InstalledMainProcesses $cfg $d)
		if ($d -and $d.Kind -eq 'installed') {
			[void](Stop-InstalledForSwitch $cfg $daily)
		} else {
			foreach ($m in $mains) { Stop-ExactProcess $cfg ([int]$m.ProcessId) 'Ayo (geinstalleerd)' }
			[void](Wait-ProcessesGone @($mains | ForEach-Object { [int]$_.ProcessId }) 15)
		}
	} catch { $problems.Add("geinstalleerde Ayo stoppen: $($_.Exception.Message)"); Write-Warn2 "$_" }
	# The reference list stays the one from before the switch (Stop-InstalledForSwitch just wrote the current one).
	$daily['pendingSessions'] = @($Before)

	# 2. Undo the permanent settings and the moved autostart, each only if the switch did it.
	try {
		if ($Sw['startupLink'] -and -not $Sw['startupLinkExisted'] -and (Test-Path -LiteralPath $Sw['startupLink'])) {
			Remove-Item -LiteralPath $Sw['startupLink'] -Force
			Write-Note "Startup-snelkoppeling 'Ayo' weggehaald"
		}
		$Sw['startupLink'] = $null
		if ($Sw['userPath']) {
			$cfgBin = $cfg | Select-Object *
			$cfgBin.BinDir = $AoBinDir
			$cfgBin.BackupDir = $backupDir
			Disable-DailyCliPath $cfgBin $Sw
		}
		$auto = $Sw['autostart']
		if ($auto -and (Test-Path -LiteralPath $auto.backup) -and -not (Test-Path -LiteralPath $auto.original)) {
			Move-Item -LiteralPath $auto.backup -Destination $auto.original -Force
			Write-Note "autostart van Ayo (daily) teruggezet ($($auto.original))"
		}
		$Sw['autostart'] = $null
		$daily['active'] = [bool]$Sw['dailyWasActive']
		Write-DailyState $cfg $daily
		Write-SwitchState $Sw
	} catch { $problems.Add("instellingen terugzetten: $($_.Exception.Message)"); Write-Warn2 "$_" }

	# 3. Start the daily run again with the script the shortcuts use; it starts the watcher and the
	#    window and adopts the sessions.
	$dailyBack = $false; $sessionsOk = $false; $phoneOk = $true
	try {
		$start = Join-Path $cfg.ScriptsDir 'start-daily-ao.ps1'
		if (-not (Test-Path -LiteralPath $start)) { $start = Join-Path $PSScriptRoot '..\daily-ao\start-daily-ao.ps1' }
		$argList = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $start)
		if ($cfg.ConfigFile) { $argList += @('-ConfigFile', $cfg.ConfigFile) }
		Write-Step "Ayo (daily) starten: $start"
		Disable-StdHandleInheritance
		$since = (Get-Date).ToUniversalTime()
		foreach ($line in @(& (Get-PwshPath $cfg) @argList 2>&1)) { Write-Note ([string]$line) }
		if ($LASTEXITCODE -ne 0) { throw "start-daily-ao.ps1 eindigde met code $LASTEXITCODE" }
		$ready = Wait-DaemonReady $cfg $since 'daily' ([int]$script:Plan['readyTimeoutSeconds'])
		$dailyBack = $true
		Write-Ok "daily daemon PID $($ready.Pid) op poort $($ready.Port)"
		$exe = Get-DaemonManifestPath $cfg
		if (-not $exe) { $exe = $ready.Exe }
		$missing = @(Confirm-SessionsSurvived $cfg $ready.Port $Before $exe 90)
		$left = @($Before | Where-Object { (Get-LiveSessionIds $cfg $ready.Port) -notcontains $_ })
		$sessionsOk = ($left.Count -eq 0)
		if (-not $sessionsOk) { $problems.Add("sessie(s) lopen niet meer: $($left -join ', ')") }
		# The same phone check as after the switch: back on its own, on the same port, never switched by this script.
		$ph = Test-PhoneApp $ready.Port $Sw['phoneBefore']
		if ($ph) { $phoneOk = $false; $problems.Add($ph) }
		$daily = Read-DailyState $cfg
		$daily['pendingSessions'] = @()
		Write-DailyState $cfg $daily
	} catch { $problems.Add("daily run starten: $($_.Exception.Message)"); Write-Warn2 "$_" }

	# 4. The boot task last (it may need a permission prompt), unless it was done first.
	if (-not $TasksFirst) { try { $tasksOk = Restore-BootTasks $Sw } catch { $tasksOk = $false; $problems.Add("opstart-taak terugzetten: $($_.Exception.Message)") } }
	if (-not $tasksOk -and -not ($problems -match 'opstart-taak')) { $problems.Add('de opstart-taak staat nog op de nieuwe app (herstel: dit script met -SwitchBack)') }
	$Sw['phase'] = 'rolledback'
	Write-SwitchState $Sw
	[pscustomobject]@{ DailyBack = $dailyBack; SessionsOk = $sessionsOk; PhoneOk = $phoneOk; TasksOk = $tasksOk; Problems = @($problems) }
}

# The way back on purpose (-SwitchBack), worker part.
function Invoke-SwitchBackWorker($Plan) {
	$Sw = Read-SwitchState
	$before = @()
	$d = Get-CurrentDaemon $cfg
	Send-Notice 'Ayo gaat terug naar de daily run. Dit duurt een paar minuten; je sessies blijven lopen.' 8
	# Nothing is stopped yet in this part. The launcher already put the boot task back on the daily launcher,
	# so a stop here (a session still busy after the wait, or any other failure) sets it back on the
	# installed Ayo, which keeps running: nothing changed.
	try {
		Wait-ForIdleSessions $Plan
		if ($d) {
			$daily = Read-DailyState $cfg; $before = @(Save-SessionSnapshot $cfg $d.Port 'before-switch-back' $daily)
			$Sw['phoneBefore'] = Get-PhoneState $d.Port
			Write-Note "telefoonverbinding voor het terugzetten: $(Format-PhoneState $Sw['phoneBefore'])"
			Write-SwitchState $Sw
		}
		if ($TestFault -eq 'FailBeforeStop') { throw 'geforceerde testfout voor het stoppen (-TestFault FailBeforeStop)' }
		# A new turn may have started since the first wait: look once more right before anything is stopped.
		Wait-ForIdleSessions $Plan 5
	} catch {
		$why = "$($_.Exception.Message)"
		Write-Warn2 "Er ging iets mis: $why"
		Write-Warn2 'Er is nog niets gestopt of veranderd; alleen de opstart-taak wordt weer op de geinstalleerde Ayo gezet.'
		$tasksOk = $false
		try { $tasksOk = [bool](Restore-InstalledBootTasks $Sw) } catch { Write-Warn2 "opstart-taak opnieuw instellen mislukt: $($_.Exception.Message)" }
		$text = if ($tasksOk) { "Gestopt zonder iets te veranderen: $why" } else { "Gestopt, maar de opstart-taak staat nog op Ayo (daily) ($why). Herstel: dit script opnieuw zonder -SwitchBack, of -SwitchBack nog eens. Zie het logboek $($script:LogFile)." }
		$code = if ($tasksOk) { 3 } else { 5 }
		Write-Result $(if ($tasksOk) { 'niet-gereed' } else { 'mislukt' }) $text $code @{ reason = $why; nothingChanged = [bool]$tasksOk }
		Send-Notice $text
		$script:ExitCode = $code
		return
	}
	$back = Invoke-WayBack $Sw $before 'op verzoek: terug naar de daily run' -TasksFirst
	$ok = $back.DailyBack -and $back.SessionsOk -and $back.PhoneOk -and $back.TasksOk
	$text = if ($ok) { "Teruggezet: Ayo (daily) draait weer en alle $($before.Count) sessie(s) lopen." } else { "Terugzetten niet helemaal gelukt: $($back.Problems -join '; '). Zie het logboek $($script:LogFile)." }
	$code = if ($ok) { 4 } elseif ($back.DailyBack) { 4 } else { 5 }
	Write-Result $(if ($back.DailyBack) { 'teruggezet' } else { 'mislukt' }) $text $code @{ allBack = [bool]$ok }
	Send-Notice $text
	$script:ExitCode = $code
}

# =============================================================================================
# MAIN
# =============================================================================================
if ($Worker) {
	$plan = Get-Content -Raw -LiteralPath $PlanFile | ConvertFrom-Json -AsHashtable
	$script:Plan = $plan
	# The launcher checked the GitHub-only guard; a detached worker does not get the runner's environment.
	$TestFault = [string]$plan['testFault']
	$script:Stamp = [string]$plan['stamp']
	$script:LogFile = Join-Path $LogDir "switch-$($script:Stamp)-worker.log"
	Start-Transcript -LiteralPath $script:LogFile -Append | Out-Null
	Set-Content -LiteralPath "$PlanFile.started" -Value (Get-Date).ToString('o')
	Set-Content -LiteralPath $WorkerLock -Value $PID
	try {
		Write-Step "Overstapprogramma (los van Ayo) | AO-map $($cfg.AoHome) | Windows-sessie $(Get-CurrentSessionId) | $($plan['direction'])"
		if ($plan['direction'] -eq 'ToInstalled') { Invoke-SwitchWorker $plan } else { Invoke-SwitchBackWorker $plan }
	} catch {
		Write-Warn2 "onverwachte fout: $_"
		# Last resort: a switch that did not finish must not leave the boot task on an app that is not there.
		if ($plan['direction'] -eq 'ToInstalled') {
			try { $swNow = Read-SwitchState; if ($swNow['phase'] -ne 'done' -and $swNow['phase'] -ne 'rolledback') { [void](Restore-BootTasks $swNow); Write-Note 'opstart-taak teruggezet' } }
			catch { Write-Warn2 "opstart-taak terugzetten mislukt: $($_.Exception.Message)" }
		}
		Write-Result 'mislukt' "Onverwachte fout: $($_.Exception.Message). Zie het logboek $($script:LogFile)." 5
		$script:ExitCode = 5
	} finally {
		Remove-SwitchTask
		Remove-Item -LiteralPath $WorkerLock -Force -ErrorAction SilentlyContinue
		Stop-Transcript | Out-Null
	}
	exit $script:ExitCode
}

# --- launcher ---------------------------------------------------------------------------------
# A function, so every early `return` ends up at the one `exit` below with the right code.
function Invoke-Launcher {
	$direction = if ($SwitchBack) { 'ToDaily' } else { 'ToInstalled' }
	Write-Step "Overstap | richting $direction | AO-map $($cfg.AoHome) | Windows-sessie $(Get-CurrentSessionId)$(if ($WhatIf) { ' | -WhatIf: er verandert niets' })"
	if ((Get-CurrentSessionId) -eq 0) { throw 'Deze Windows-sessie heeft geen bureaublad (sessie 0); start dit vanuit je eigen sessie.' }
	if (Test-Path -LiteralPath $WorkerLock) {
		$other = Get-Content -LiteralPath $WorkerLock -ErrorAction SilentlyContinue
		if ($other -and (Get-Process -Id ([int]$other) -ErrorAction SilentlyContinue)) { throw "Er loopt al een overstap (PID $other). Wacht tot die klaar is (log: $LogDir)." }
	}
	$daily = Read-DailyState $cfg
	$Sw = Read-SwitchState
	$daemon = Get-CurrentDaemon $cfg
	$installer = $null
	$taskPlan = [pscustomobject]@{ Records = @(); Ops = @(); Purpose = @() }

	if ($direction -eq 'ToInstalled') {
		if ($daemon -and $daemon.Kind -eq 'installed') { throw "De geinstalleerde Ayo draait al ($($daemon.Exe)); er is niets om naar over te stappen. Voor terug: -SwitchBack." }
		if ($daemon -and $daemon.Kind -eq 'other') { throw "Een andere AO-daemon ($($daemon.Exe)) gebruikt $($cfg.RunFile). Stop die eerst." }
		$ver = Resolve-ReleaseVersion
		Write-Step "Installatieprogramma voor Ayo $ver"
		$installer = Get-InstallerFile $ver -DryRun:$WhatIf
		if (-not $installer.Sha256 -and $WhatIf) { Write-Note 'de sha256 komt uit de release (sha256.txt) en wordt bij de echte run gecontroleerd' }
		$taskPlan = Get-BootTaskPlan $daily
	} else {
		if ($Sw.Count -eq 0 -or -not $Sw.ContainsKey('backupDir')) { throw "Geen eerdere overstap gevonden ($SwitchStateFile); er is niets om terug te zetten." }
		if ($daemon -and $daemon.Kind -eq 'daily') { throw 'Ayo (daily) draait al.' }
		$taskPlan = [pscustomobject]@{ Records = @($Sw['tasks'] | Where-Object { $_ -and -not $_['restored'] }); Ops = @(); Purpose = @() }
	}

	Write-Step 'Controle (alleen lezen)'
	$ready = Invoke-ReadinessCheck $direction $(if ($installer -and (Test-Path -LiteralPath $installer.Path)) { $installer.Path } else { '' })
	if (-not $ready) { throw 'check-switch.ps1 zegt NOT READY (zie LET OP hierboven). Er is niets veranderd.' }
	Write-Ok 'check-switch.ps1: READY'

	# The session that starts this script only counts as idle together with -Wait (then it sits in this very command,
	# not in the middle of an answer). Without -Wait it is a normal chat turn that is still finishing its reply to
	# the owner, and a switch now would cut that reply off, so it is waited for like every other session.
	$ignore = @(if ($env:AO_SESSION_ID -and $Wait) { $env:AO_SESSION_ID })
	if ($daemon) {
		$busy = @(Get-BusySessions $daemon.Port $ignore)
		if ($busy.Count -gt 0) { Write-Warn2 "$($busy.Count) sessie(s) zitten nu midden in een beurt; het overstapprogramma wacht daar op (maximaal $WaitIdleMinutes min; daarna stopt het zonder iets te veranderen, behalve met -Force):"; $busy | ForEach-Object { Write-Note "  $_" } }
		else { Write-Ok 'geen enkele andere sessie zit midden in een beurt' }
		if ($ignore.Count -gt 0) { Write-Note "deze sessie ($($ignore[0])) telt niet mee: die wacht in dit commando (-Wait)" }
	}

	$steps = @(Get-StepList $direction $installer $taskPlan)
	Write-Step 'Stappen'
	for ($i = 0; $i -lt $steps.Count; $i++) { Write-Note ("{0,2}. {1}" -f ($i + 1), $steps[$i]) }
	if ($WhatIf) { Write-Ok '-WhatIf: tot hier is er niets veranderd en er is niets gestart.'; return }

	if (-not $Yes) {
		$answer = Read-Host 'Typ JA om dit te doen'
		if ($answer -ne 'JA') { Write-Result 'afgebroken' 'Niet bevestigd; er is niets veranderd.' 3; $script:ExitCode = 3; return }
	}

	$backupDir = Join-Path $BackupRoot $script:Stamp
	if ($direction -eq 'ToInstalled') {
		$null = New-Item -ItemType Directory -Force -Path $backupDir
		$Sw = @{ startedAt = (Get-Date).ToString('o'); backupDir = $backupDir; version = $installer.Version; installer = $installer.Path; phase = 'permission' }
		Write-SwitchState $Sw
		Write-Step 'Toestemming (voordat Ayo sluit)'
		try { Set-BootTasks $Sw $taskPlan }
		catch {
			Write-Result 'geweigerd' "Geen toestemming of de taak kon niet worden aangepast: $($_.Exception.Message) Er is niets veranderd; Ayo (daily) draait gewoon door." 2
			Send-Notice 'Er is niets veranderd: Windows kreeg geen toestemming. Ayo (daily) draait gewoon door.'
			$script:ExitCode = 2
			return
		}
	} else {
		if (@($taskPlan.Records).Count -gt 0) {
			Write-Step 'Toestemming (voordat Ayo sluit)'
			try { [void](Restore-BootTasks $Sw) }
			catch {
				Write-Result 'geweigerd' "Geen toestemming: $($_.Exception.Message) Er is niets veranderd." 2
				$script:ExitCode = 2
				return
			}
		}
	}

	$planFile = Join-Path $InstallerHome "plan-$($script:Stamp).json"
	@{
		stamp = $script:Stamp; direction = $direction; version = if ($installer) { $installer.Version } else { '' }
		installer = if ($installer) { $installer.Path } else { '' }; waitIdleMinutes = $WaitIdleMinutes; force = [bool]$Force; readyTimeoutSeconds = $ReadyTimeoutSeconds
		ignoreSessions = @($ignore); noNotice = [bool]$NoNotice; testFault = $TestFault
	} | ConvertTo-Json | Set-Content -LiteralPath $planFile -Encoding utf8
	Write-Step 'Het overstapprogramma starten (los van Ayo)'
	Start-DetachedWorker $planFile
	Write-Ok "Vanaf nu loopt het zelf verder. Volg het in $LogDir (switch-$($script:Stamp)-worker.log) of lees $ResultFile."
	if ($Wait) {
		Write-Step 'Wachten op het resultaat (-Wait)'
		$deadline = (Get-Date).AddMinutes(60)
		$result = $null
		while ((Get-Date) -lt $deadline -and -not $result) {
			Start-Sleep -Seconds 3
			if (Test-Path -LiteralPath $ResultFile) {
				try { $r = Get-Content -Raw -LiteralPath $ResultFile | ConvertFrom-Json -AsHashtable; if ($r['planId'] -eq $script:Stamp) { $result = $r } } catch { }
			}
		}
		if (-not $result) { throw 'Geen resultaat na 60 minuten; kijk in het logboek.' }
		Write-Ok "uitkomst: $($result['outcome']) | $($result['text'])"
		$script:ExitCode = [int]$result['exitCode']
	}
}

$script:LogFile = Join-Path $LogDir "switch-$($script:Stamp).log"
if (-not $WhatIf) { Start-Transcript -LiteralPath $script:LogFile -Append | Out-Null }
try { Invoke-Launcher }
catch {
	Write-Warn2 "$_"
	Write-Result 'niet-gereed' "$($_.Exception.Message)" 3
	$script:ExitCode = 3
}
finally { if (-not $WhatIf) { Stop-Transcript | Out-Null } }
exit $script:ExitCode
