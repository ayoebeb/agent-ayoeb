# Stand-in for the daily update watcher (update-daily-ao.ps1 -Watch), for the isolated test of
# switch-to-installed.ps1 only: it just stays alive, so the switch has a watcher to stop.
[CmdletBinding()]
param([switch]$Watch, [string]$ConfigFile)
if ($env:GITHUB_ACTIONS -ne 'true') { throw 'This stand-in only runs on GitHub Actions (the isolated test run).' }
Start-Sleep -Seconds 7200
