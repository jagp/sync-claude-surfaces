# Starts the claude-sync HTTP server (if not running), opens a Cloudflare quick
# tunnel to it, and prints the claude.ai connector URL.
# NOTE: quick-tunnel URLs change every time cloudflared restarts (e.g. reboot).
$ErrorActionPreference = 'Stop'

$root    = Split-Path $PSScriptRoot -Parent
$dataDir = Join-Path $env:USERPROFILE '.claude-sync'
$binDir  = Join-Path $dataDir 'bin'
$cfExe   = Join-Path $binDir 'cloudflared.exe'
$port    = if ($env:SYNC_PORT) { $env:SYNC_PORT } else { '8787' }
$local   = "http://127.0.0.1:$port"
New-Item -ItemType Directory -Force $binDir | Out-Null

function Test-Health {
    try { (Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 "$local/health").StatusCode -eq 200 } catch { $false }
}

# 1. HTTP server
if (Test-Health) {
    Write-Host "HTTP server already answering on $local"
} else {
    Write-Host "Starting http.ts in background..."
    $httpEntry = Join-Path $root 'src\http.ts'
    Start-Process -FilePath 'node' -ArgumentList "`"$httpEntry`"" -WorkingDirectory $root -WindowStyle Hidden `
        -RedirectStandardOutput (Join-Path $dataDir 'http.out.log') -RedirectStandardError (Join-Path $dataDir 'http.err.log')
    $ok = $false
    for ($i = 0; $i -lt 30; $i++) { Start-Sleep -Milliseconds 500; if (Test-Health) { $ok = $true; break } }
    if (-not $ok) { throw "http.ts did not answer $local/health; see $dataDir\http.err.log" }
    Write-Host "HTTP server up on $local"
}

# 2. Token
$token = $env:SYNC_TOKEN
if (-not $token) {
    $tokenFile = Join-Path $dataDir 'token'
    if (-not (Test-Path $tokenFile)) { throw "No SYNC_TOKEN and no token file at $tokenFile" }
    $token = ([System.IO.File]::ReadAllText($tokenFile)).Trim()
}

# 3. cloudflared
if (-not (Test-Path $cfExe)) {
    Write-Host "Downloading cloudflared.exe to $binDir ..."
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    $ProgressPreference = 'SilentlyContinue'
    Invoke-WebRequest -UseBasicParsing -OutFile $cfExe `
        'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe'
}

# 4. Quick tunnel (cloudflared logs to stderr)
$cfLog = Join-Path $dataDir 'cloudflared.log'
$cfOut = Join-Path $dataDir 'cloudflared.out.log'
Remove-Item $cfLog, $cfOut -ErrorAction SilentlyContinue
Write-Host "Starting cloudflared quick tunnel -> $local"
$cf = Start-Process -FilePath $cfExe -ArgumentList 'tunnel', '--no-autoupdate', '--url', $local -WindowStyle Hidden -PassThru `
    -RedirectStandardError $cfLog -RedirectStandardOutput $cfOut

$url = $null
for ($i = 0; $i -lt 60 -and -not $url; $i++) {
    Start-Sleep -Milliseconds 500
    if ($cf.HasExited) { throw "cloudflared exited (code $($cf.ExitCode)); see $cfLog" }
    foreach ($f in @($cfLog, $cfOut)) {
        if (Test-Path $f) {
            $text = Get-Content $f -Raw -ErrorAction SilentlyContinue
            if ($text -match 'https://[a-z0-9-]+\.trycloudflare\.com') { $url = $Matches[0]; break }
        }
    }
}
if (-not $url) { throw "Could not find trycloudflare URL in $cfLog within 30s" }

$connector = "$url/mcp/$token"
[System.IO.File]::WriteAllText((Join-Path $dataDir 'connector-url.txt'), $connector)
Write-Host ""
Write-Host "Connector URL (contains your secret; also saved to $dataDir\connector-url.txt):"
Write-Host $connector
Write-Host ""
Write-Host "cloudflared PID $($cf.Id). Quick-tunnel URLs change when cloudflared restarts; re-add the connector after a reboot."
