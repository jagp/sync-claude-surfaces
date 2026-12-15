# Registers (or with -Remove, unregisters) the per-user Scheduled Task that runs
# `node scripts\push-usage.ts poll` every 10 minutes. No admin needed.
# conhost --headless keeps node's console window from flashing on each run.
# Output goes to %USERPROFILE%\Documents\claude-sync-push.log (written by push-usage.ts).
param([switch]$Remove)
$ErrorActionPreference = 'Stop'

$taskName = 'claude-sync-usage-poll'

if ($Remove) {
    if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) {
        Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
        Write-Host "Removed scheduled task '$taskName'."
    } else {
        Write-Host "Scheduled task '$taskName' not found; nothing to remove."
    }
    return
}

$node = (Get-Command node -ErrorAction Stop).Source
$script = Join-Path $PSScriptRoot 'push-usage.ts'
$user = "$env:USERDOMAIN\$env:USERNAME"

# Step 1: the action -- headless console host -> node -> push-usage.ts poll
$action = New-ScheduledTaskAction -Execute 'conhost.exe' `
    -Argument "--headless `"$node`" `"$script`" poll" `
    -WorkingDirectory (Split-Path $PSScriptRoot -Parent)

# Step 2: the trigger -- now, then every 10 minutes, indefinitely
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 10)

# Step 3: run as this user, only while logged on (the token lives in this user's profile)
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 2)

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
Write-Host "Registered '$taskName' (every 10 min as $user) -> $script poll"
Write-Host "Log: $env:USERPROFILE\Documents\claude-sync-push.log   Remove with: scripts\usage-task.ps1 -Remove"
