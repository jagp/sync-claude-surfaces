# Registers the claude-sync stdio MCP server with Claude Code (user scope) and
# adds a session-start instruction block to ~/.claude/CLAUDE.md. Safe to re-run.
$ErrorActionPreference = 'Stop'

$root = Split-Path $PSScriptRoot -Parent
$entry = Join-Path $root 'src\stdio.ts'
if (-not (Test-Path $entry)) { Write-Warning "Entry not found yet: $entry (registering anyway)" }

Write-Host "Removing any existing claude-sync registration (errors ignored)..."
try { & claude mcp remove claude-sync -s user 2>$null | Out-Null } catch {}

Write-Host "Registering claude-sync -> node `"$entry`""
& claude mcp add claude-sync -s user -- node "$entry"
if ($LASTEXITCODE -ne 0) { throw "claude mcp add failed (exit $LASTEXITCODE)" }

$claudeMd = Join-Path $env:USERPROFILE '.claude\CLAUDE.md'
$marker = '<!-- claude-sync:begin -->'
$block = @"

$marker
## claude-sync
At the start of a session call the claude-sync ``register`` tool (surface: claude-code, project: the repo folder name) and read its log; before ending, call ``log`` with decisions made.
<!-- claude-sync:end -->
"@

$existing = ''
if (Test-Path $claudeMd) { $existing = [System.IO.File]::ReadAllText($claudeMd) }
if ($existing.Contains($marker)) {
    Write-Host "CLAUDE.md block already present: $claudeMd (unchanged)"
} else {
    New-Item -ItemType Directory -Force (Split-Path $claudeMd -Parent) | Out-Null
    [System.IO.File]::AppendAllText($claudeMd, $block, (New-Object System.Text.UTF8Encoding($false)))
    Write-Host "Appended claude-sync block to $claudeMd"
}

Write-Host "Done. Verify with: claude mcp list"
