# Registers (or with -Remove, unregisters) a per-user Scheduled Task that runs
# tunnel.ps1 hidden at logon. No admin needed.
param([switch]$Remove)
$ErrorActionPreference = 'Stop'

$taskName = 'claude-sync-tunnel'

if ($Remove) {
    if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) {
        Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
        Write-Host "Removed scheduled task '$taskName'."
    } else {
        Write-Host "Scheduled task '$taskName' not found; nothing to remove."
    }
    return
}

$tunnel = Join-Path $PSScriptRoot 'tunnel.ps1'
$user = "$env:USERDOMAIN\$env:USERNAME"
$action = New-ScheduledTaskAction -Execute 'powershell.exe' `
    -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$tunnel`"" `
    -WorkingDirectory (Split-Path $PSScriptRoot -Parent)
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero)

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
Write-Host "Registered scheduled task '$taskName' (at logon of $user) -> $tunnel"
Write-Host "The connector URL changes on each run; read it from $env:USERPROFILE\.claude-sync\connector-url.txt"
Write-Host "Remove with: scripts\autostart.ps1 -Remove"
