#Requires -Version 5.1
<#
.SYNOPSIS
    Installs a 1-minute Windows Scheduled Task running agent-windows.ps1 (win-node-1).
    Stores token outside git at C:\etc\the-assistant\fleet-agent.env.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$Endpoint,
    [Parameter(Mandatory = $true)][string]$Token,
    [string]$NodeId = 'win-node-1',
    [string]$DisplayName = 'WIN-NODE-1',
    [string]$EnvFile = 'C:\etc\the-assistant\fleet-agent.env',
    [string]$TaskName = 'TheAssistantFleetAgent'
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$agentPath = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot 'agent-windows.ps1'))
if (-not (Test-Path -LiteralPath $agentPath -PathType Leaf)) {
    throw "Agent script not found: $agentPath"
}

$envDir = Split-Path -Parent $EnvFile
if (-not (Test-Path -LiteralPath $envDir)) {
    New-Item -ItemType Directory -Path $envDir -Force | Out-Null
}

@(
    "FLEET_ENDPOINT=$Endpoint"
    "FLEET_TOKEN=$Token"
    "FLEET_NODE_ID=$NodeId"
    "FLEET_DISPLAY_NAME=$DisplayName"
) | Set-Content -LiteralPath $EnvFile -Encoding UTF8

# Wrap powershell.exe in a GUI-subsystem wscript.exe launcher to prevent a console flash every minute.
$vbsPath = Join-Path $envDir 'run-agent-hidden.vbs'
$psArgs = "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$agentPath`" -EnvFile `"$EnvFile`""
$vbsCmd = "powershell.exe $psArgs"
$vbsContent = "CreateObject(`"WScript.Shell`").Run `"$($vbsCmd.Replace('"', '""'))`", 0, False"
Set-Content -LiteralPath $vbsPath -Value $vbsContent -Encoding ASCII

$action = New-ScheduledTaskAction `
    -Execute 'wscript.exe' `
    -Argument "//B //Nologo `"$vbsPath`""

$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) `
    -RepetitionInterval (New-TimeSpan -Minutes 1)

$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -MultipleInstances IgnoreNew

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName $TaskName
Write-Output "Installed and started '$TaskName'. Config saved to $EnvFile."
