# Stand-in for the daily update watcher (update-daily-ao.ps1 -Watch), for the isolated test of
# switch-to-installed.ps1 only: it just stays alive, so the switch has a watcher to stop.
[CmdletBinding()]
param([switch]$Watch, [string]$ConfigFile)
if (-not (Test-Path -LiteralPath (Join-Path $env:USERPROFILE '.ao\daily\e2e-simulation.marker'))) { throw 'This stand-in only runs in the isolated test run (no simulation marker).' }
Start-Sleep -Seconds 7200
