<#
.SYNOPSIS
  The phone app is embedded in the daemon binary, so a commit that changes what it is
  built from must make Update-Builds rebuild the daemon (and be classed 'daemon' by the
  updater), while a desktop-only change must not. Runs in a throwaway clone under %TEMP%;
  node is the only tool needed, no build, no network, nothing of the real ~/.ao.

  Run:  pwsh -NoProfile -File scripts\daily-ao\tests\sim-phone-app.ps1
  Against older scripts (to show the bug):  ... -ScriptsDir <folder with an old daily-ao-common.ps1>
#>
[CmdletBinding()]
param([string]$ScriptsDir, [switch]$Keep)
$ErrorActionPreference = 'Stop'
$here = Split-Path $PSScriptRoot -Parent
if (-not $ScriptsDir) { $ScriptsDir = $here }
$repoRoot = (& git -C $here rev-parse --show-toplevel).Trim()
. (Join-Path $PSScriptRoot 'sim-common.ps1')
$root = New-SimRoot 'phone-app'

try {
	. (Join-Path $ScriptsDir 'daily-ao-common.ps1')
	$inputsScript = Join-Path $repoRoot 'frontend\scripts\phone-app-inputs.mjs'

	Write-SimStep '0. Throwaway clone of this repository with the current inputs script'
	$checkout = Join-Path $root 'checkout'
	& git clone --quiet --local --no-hardlinks $repoRoot $checkout 2>&1 | Out-Null
	Copy-Item -LiteralPath $inputsScript -Destination (Join-Path $checkout 'frontend\scripts\phone-app-inputs.mjs') -Force
	function Invoke-SimGit { & git -C $checkout -c user.name=sim -c user.email=sim@example.invalid @args 2>&1 | Out-Null }
	Invoke-SimGit add -A
	Invoke-SimGit commit -q --allow-empty -m 'sim base'
	$cfg = [pscustomobject]@{ Checkout = $checkout; Frontend = (Join-Path $checkout 'frontend'); LogDir = $root }

	# Stand-ins: nothing is built, every build command is only recorded.
	$script:Calls = New-Object System.Collections.Generic.List[string]
	function Invoke-Checked { param($Exe, $Arguments, $WorkingDirectory, $LogFile) $script:Calls.Add(($Arguments -join ' ')) }
	function Update-DailyCli { param($cfg, $State) }
	function Get-DaemonManifestPath { param($cfg) return 'fake-daemon.exe' }
	function Write-Step { param($m) } ; function Write-Ok { param($m) } ; function Write-Note { param($m) }
	function Get-DaemonBuilds { @($script:Calls | Where-Object { $_ -match 'build-daemon' }).Count }
	function Test-DaemonRebuilt([hashtable]$State) {
		$script:Calls.Clear(); Update-Builds $cfg $State; return ((Get-DaemonBuilds) -gt 0)
	}
	function Add-SimCommit([string]$RelPath, [string]$What) {
		$p = Join-Path $checkout $RelPath
		Add-Content -LiteralPath $p -Value "`n// sim change: $What"
		Invoke-SimGit add -A; Invoke-SimGit commit -q -m "sim: $What"
	}

	Write-SimStep '1. The inputs list contains the real inputs, not the desktop UI'
	$inputs = @(& node $inputsScript --repo $checkout --rev HEAD)
	Assert-Sim ($LASTEXITCODE -eq 0 -and $inputs.Count -gt 20) "inputs script lists $($inputs.Count) files"
	foreach ($f in 'frontend/src/pwa/main.tsx', 'frontend/src/renderer/lib/stand-model.ts', 'frontend/src/api/schema.ts', 'frontend/vite.pwa.config.ts', 'frontend/scripts/build-phone-app.mjs', 'frontend/package-lock.json', 'frontend/src/pwa/public/manifest.webmanifest') {
		Assert-Sim ($inputs -contains $f) "input: $f"
	}
	Assert-Sim (-not ($inputs -contains 'frontend/src/renderer/components/AppLink.tsx')) 'a desktop-only component is not an input'

	Write-SimStep '2. First build, then nothing changed: no second daemon build'
	$state = @{}
	Assert-Sim (Test-DaemonRebuilt $state) 'empty state: the daemon is built'
	Assert-Sim (-not (Test-DaemonRebuilt $state)) 'same commit: the daemon is not rebuilt'

	Write-SimStep '3. A commit that only changes the phone app'
	Add-SimCommit 'frontend/src/pwa/screens/ChatsScreen.tsx' 'phone screen'
	Assert-Sim ((Get-TreeHash $cfg 'backend') -eq $state['daemonBackendTree']) 'backend tree is unchanged (the old, blind check)'
	Assert-Sim (Test-DaemonRebuilt $state) 'the daemon is rebuilt'
	Assert-Sim (-not (Test-DaemonRebuilt $state)) 'and only once'

	Write-SimStep '4. A commit in a shared file outside src/pwa that the phone app imports'
	Add-SimCommit 'frontend/src/renderer/lib/stand-model.ts' 'shared stand model'
	Assert-Sim (Test-DaemonRebuilt $state) 'the daemon is rebuilt'
	Add-SimCommit 'frontend/src/api/schema.ts' 'api schema'
	Assert-Sim (Test-DaemonRebuilt $state) 'the daemon is rebuilt (api/schema)'

	Write-SimStep '5. A desktop-only commit'
	Add-SimCommit 'frontend/src/renderer/components/AppLink.tsx' 'desktop component'
	Assert-Sim (-not (Test-DaemonRebuilt $state)) 'the daemon is not rebuilt'

	Write-SimStep '6. A state.json from before this change (no phoneAppKey)'
	$old = @{ daemonBackendTree = $state['daemonBackendTree']; depsKey = 'x'; extensionKey = 'y' }
	$threw = $false; $rebuilt = $false
	try { $rebuilt = Test-DaemonRebuilt $old } catch { $threw = $true }
	Assert-Sim (-not $threw) 'no crash'
	Assert-Sim $rebuilt 'one rebuild'
	Assert-Sim (-not (Test-DaemonRebuilt $old)) 'and then up to date'

	Write-SimStep '7. How the updater classes the commits'
	if (Get-Command Get-ChangeKind -ErrorAction SilentlyContinue) {
		$script:PhoneAppInputs = Get-PhoneAppInputSet $cfg @('HEAD')
		Assert-Sim ((Get-ChangeKind 'frontend/src/pwa/screens/ChatsScreen.tsx') -eq 'daemon') 'phone screen -> daemon'
		Assert-Sim ((Get-ChangeKind 'frontend/src/renderer/lib/stand-model.ts') -eq 'daemon') 'shared stand-model -> daemon'
		Assert-Sim ((Get-ChangeKind 'frontend/vite.pwa.config.ts') -eq 'daemon') 'vite.pwa.config.ts -> daemon'
		Assert-Sim ((Get-ChangeKind 'frontend/src/renderer/components/AppLink.tsx') -eq 'renderer') 'desktop component stays renderer'
		Assert-Sim ((Get-ChangeKind 'frontend/src/pwa/App.test.tsx') -eq 'none') 'a phone test stays none'
		foreach ($pkg in 'frontend/package.json', 'frontend/package-lock.json') {
			Assert-Sim ((Get-ChangeKind $pkg) -eq 'deps') "$pkg -> deps (with the input list)"
		}
		$kinds = @('frontend/package-lock.json', 'frontend/src/pwa/screens/ChatsScreen.tsx' | ForEach-Object { Get-ChangeKind $_ } | Sort-Object -Unique)
		Assert-Sim (($kinds -contains 'deps') -and ($kinds -contains 'daemon')) 'a lockfile + phone commit has both deps and daemon (needsDeps = RestKinds contains deps)'
		$script:PhoneAppInputs = $null
		foreach ($pkg in 'frontend/package.json', 'frontend/package-lock.json') {
			Assert-Sim ((Get-ChangeKind $pkg) -eq 'deps') "$pkg -> deps (fallback, no list)"
		}
		Assert-Sim ((Get-ChangeKind 'frontend/src/pwa/screens/ChatsScreen.tsx') -eq 'daemon') 'without a list the phone sources still count (safe fallback)'
	} else { Assert-Sim $false 'Get-ChangeKind is available to the test' }
} finally {
	if (-not $Keep -and (Test-Path -LiteralPath $root)) { Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue }
}
$fail = Write-SimSummary
exit ([int]($fail -gt 0))
