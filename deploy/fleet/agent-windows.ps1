#Requires -Version 5.1
<#
.SYNOPSIS
    Zero-dependency Windows fleet telemetry agent for the-assistant.
    Collects CPU, RAM, disks, uptime, Tailscale IP, LAN IP, battery, and optional NVIDIA GPU metrics.
#>
[CmdletBinding()]
param(
    [string]$Endpoint = $env:FLEET_ENDPOINT,
    [string]$Token = $env:FLEET_TOKEN,
    [string]$NodeId = $(if ($env:FLEET_NODE_ID) { $env:FLEET_NODE_ID } else { $env:COMPUTERNAME.ToLowerInvariant() }),
    [string]$DisplayName = $(if ($env:FLEET_DISPLAY_NAME) { $env:FLEET_DISPLAY_NAME } else { $env:COMPUTERNAME }),
    [string]$EnvFile = 'C:\etc\the-assistant\fleet-agent.env',
    [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# Load simple KEY=VALUE env file if present (never prints secret values)
if ((Test-Path -LiteralPath $EnvFile -PathType Leaf)) {
    foreach ($line in Get-Content -LiteralPath $EnvFile) {
        $trimmed = $line.Trim()
        if (-not $trimmed -or $trimmed.StartsWith('#')) { continue }
        $eq = $trimmed.IndexOf('=')
        if ($eq -lt 1) { continue }
        $k = $trimmed.Substring(0, $eq).Trim()
        $v = $trimmed.Substring($eq + 1).Trim()
        if ($k -eq 'FLEET_ENDPOINT' -and -not $Endpoint) { $Endpoint = $v }
        if ($k -eq 'FLEET_TOKEN' -and -not $Token) { $Token = $v }
        if ($k -eq 'FLEET_NODE_ID' -and -not $env:FLEET_NODE_ID) { $NodeId = $v }
        if ($k -eq 'FLEET_DISPLAY_NAME' -and -not $env:FLEET_DISPLAY_NAME) { $DisplayName = $v }
    }
}

$os = Get-CimInstance Win32_OperatingSystem
$uptimeSec = [int][Math]::Floor(((Get-Date) - $os.LastBootUpTime).TotalSeconds)

$cpuSamples = @(Get-CimInstance Win32_Processor | Select-Object -ExpandProperty LoadPercentage)
$cpuPct = if ($cpuSamples.Count -gt 0) {
    [Math]::Round(($cpuSamples | Measure-Object -Average).Average, 1)
} else { $null }

$memTotalMb = [Math]::Round($os.TotalVisibleMemorySize / 1024)
$memFreeMb = [Math]::Round($os.FreePhysicalMemory / 1024)
$memUsedMb = [Math]::Max(0, $memTotalMb - $memFreeMb)
$memPct = if ($memTotalMb -gt 0) { [Math]::Round(($memUsedMb / $memTotalMb) * 100, 1) } else { 0 }

$disks = @()
foreach ($drv in Get-PSDrive -PSProvider FileSystem | Where-Object { $_.Used -ne $null -and $_.Free -ne $null }) {
    $total = [double]($drv.Used + $drv.Free)
    if ($total -le 0) { continue }
    $disks += @{
        mount   = "$($drv.Name):"
        totalGb = [Math]::Round($total / 1GB, 1)
        usedGb  = [Math]::Round([double]$drv.Used / 1GB, 1)
        usedPct = [Math]::Round(([double]$drv.Used / $total) * 100, 1)
    }
}

$metrics = @{
    hostname   = $env:COMPUTERNAME
    osVersion  = $os.Caption.Trim()
    arch       = $env:PROCESSOR_ARCHITECTURE
    uptimeSec  = $uptimeSec
    cpuCores   = [Environment]::ProcessorCount
    memTotalMb = $memTotalMb
    memUsedMb  = $memUsedMb
    memPct     = $memPct
    disks      = $disks
}
if ($null -ne $cpuPct) { $metrics.cpuPct = $cpuPct }

# Optional NVIDIA GPU metrics
if (Get-Command nvidia-smi -ErrorAction SilentlyContinue) {
    try {
        $gpuRaw = (& nvidia-smi --query-gpu=name,temperature.gpu,power.draw,utilization.gpu,memory.used,memory.total --format=csv,noheader,nounits 2>$null | Select-Object -First 1)
        if ($gpuRaw) {
            $p = $gpuRaw.Split(',') | ForEach-Object { $_.Trim() }
            if ($p.Count -ge 6) {
                $gpu = @{ name = $p[0] }
                $tmp = 0.0
                if ([double]::TryParse($p[1], [ref]$tmp)) { $gpu.tempC = [Math]::Round($tmp, 1) }
                if ([double]::TryParse($p[2], [ref]$tmp)) { $gpu.powerW = [Math]::Round($tmp, 1) }
                if ([double]::TryParse($p[3], [ref]$tmp)) { $gpu.utilPct = [Math]::Round($tmp, 1) }
                if ([double]::TryParse($p[4], [ref]$tmp)) { $gpu.memUsedMb = [Math]::Round($tmp) }
                if ([double]::TryParse($p[5], [ref]$tmp)) { $gpu.memTotalMb = [Math]::Round($tmp) }
                $metrics.gpu = $gpu
            }
        }
    } catch { }
}

# Optional battery (laptop)
try {
    $bat = Get-CimInstance Win32_Battery -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($bat -and $null -ne $bat.EstimatedChargeRemaining) {
        $metrics.batteryPct = [double]$bat.EstimatedChargeRemaining
        $metrics.batteryCharging = ($bat.BatteryStatus -eq 2)
    }
} catch { }

$tailscaleIp = $null
if (Get-Command tailscale -ErrorAction SilentlyContinue) {
    try {
        $tsOut = (& tailscale ip -4 2>$null | Select-Object -First 1)
        if ($tsOut) { $tailscaleIp = $tsOut.Trim() }
    } catch { }
}

$lanIp = $null
try {
    $lanIp = (Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
        Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '100.*' -and $_.IPAddress -notlike '169.254.*' -and $_.InterfaceAlias -notlike '*Loopback*' } |
        Select-Object -First 1 -ExpandProperty IPAddress)
} catch { }

$payload = @{
    nodeId      = $NodeId
    displayName = $DisplayName
    platform    = 'windows'
    metrics     = $metrics
}
if ($tailscaleIp) { $payload.tailscaleIp = $tailscaleIp }
if ($lanIp) { $payload.lanIp = $lanIp }

$json = $payload | ConvertTo-Json -Depth 6 -Compress
if ($DryRun) {
    $payload | ConvertTo-Json -Depth 6
    return
}

if (-not $Endpoint -or -not $Token) {
    throw 'FLEET_ENDPOINT and FLEET_TOKEN are required (pass parameters or create fleet-agent.env).'
}

Invoke-RestMethod -Uri $Endpoint -Method Post -ContentType 'application/json' -Headers @{
    Authorization = "Bearer $Token"
} -Body $json -TimeoutSec 10 | Out-Null
