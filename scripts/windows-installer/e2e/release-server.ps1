# A tiny local web server that serves the files of one folder the way a GitHub release does: every file
# as raw bytes (Content-Type application/octet-stream). Only for the test on a GitHub runner
# (switch.ps1), on 127.0.0.1. Stops when its process is stopped.
param([Parameter(Mandatory)][string]$Root, [Parameter(Mandatory)][int]$Port)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true') { throw 'This test server only runs on GitHub Actions (the isolated test run).' }
$listener = [Net.HttpListener]::new()
$listener.Prefixes.Add("http://127.0.0.1:$Port/")
$listener.Start()
while ($listener.IsListening) {
	$context = $listener.GetContext()
	$file = Join-Path $Root (Split-Path $context.Request.Url.AbsolutePath -Leaf)
	if (Test-Path -LiteralPath $file -PathType Leaf) {
		$bytes = [IO.File]::ReadAllBytes($file)
		$context.Response.ContentType = 'application/octet-stream'
		$context.Response.ContentLength64 = $bytes.Length
		if ($context.Request.HttpMethod -ne 'HEAD') { $context.Response.OutputStream.Write($bytes, 0, $bytes.Length) }
	} else { $context.Response.StatusCode = 404 }
	$context.Response.Close()
}
