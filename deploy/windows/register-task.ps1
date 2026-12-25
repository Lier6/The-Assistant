#Requires -Version 5.1
<#
.SYNOPSIS
    Registers (or unregisters) a 24/7 Windows Task Scheduler job for the-assistant on host.

.DESCRIPTION
    Configures the-assistant to run continuously in the background at startup without requiring
    an interactive logon session. Supports:
      - -LogonType Password (default, recommended for agy OAuth so Windows DPAPI credentials remain accessible).
        Prompts securely via Get-Credential; never accepts plaintext passwords on the command line or logs them.
      - -LogonType S4U (backward-compatible legacy option; emits a warning because S4U cannot access DPAPI).
      - -UseSystemAccount (runs as NT AUTHORITY\SYSTEM).
    The script enforces fail-closed checks:
      - The external .env file must exist and MUST reside outside the git repository.
      - Node.js must be version 24 or newer (required for native strip-types and node:sqlite).
      - Runs `check-env --json` as a preflight unless -SkipEnvCheck is passed (never prints secrets).
      - Sets unlimited execution time (TimeSpan::Zero) and automatic restart on failure.
      - Administrative privileges are checked only when mutating Task Scheduler, so -WhatIf works
        from a standard PowerShell session.

    Recommended NTFS lockdown for the external .env file (run as Administrator on host):
      icacls "C:\etc\the-assistant\the-assistant.env" /inheritance:r /grant:r "$env:USERNAME:(R)" "SYSTEM:(R)" "Administrators:(F)"

.EXAMPLE
    .\deploy\windows\register-task.ps1 -WhatIf
    Preview Task Scheduler registration without making changes (runs check-env preflight).

.EXAMPLE
    .\deploy\windows\register-task.ps1 -LogonType Password -StartNow
    Register the TheAssistant task with secure Get-Credential prompt (recommended for agy OAuth) and start it.

.EXAMPLE
    .\deploy\windows\register-task.ps1 -LogonType S4U -StartNow
    Register using legacy S4U logon (prints DPAPI warning for agy OAuth).

.EXAMPLE
    .\deploy\windows\register-task.ps1 -UseSystemAccount -StartNow
    Register the task under NT AUTHORITY\SYSTEM (useful for unattended Linux/Windows servers).

.EXAMPLE
    .\deploy\windows\register-task.ps1 -Unregister
    Stop (if running) and remove the TheAssistant scheduled task.
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [string]$TaskName = 'TheAssistant',
    [string]$RepoDir = 'C:\the-assistant',
    [string]$EnvFile = 'C:\etc\the-assistant\the-assistant.env',
    [string]$NodePath = '',
    [string]$RunAsUser = '',
    [ValidateSet('Password', 'S4U')]
    [string]$LogonType = 'Password',
    [switch]$UseSystemAccount,
    [switch]$HighestPrivileges,
    [ValidateRange(1, 999)]
    [int]$RestartCount = 999,
    [ValidateRange(1, 1440)]
    [int]$RestartIntervalMinutes = 1,
    [ValidateRange(0, 600)]
    [int]$StartupDelaySeconds = 15,
    [switch]$SkipEnvCheck,
    [switch]$StartNow,
    [switch]$Unregister
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Test-IsAdministrator {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Assert-Administrator {
    if (-not (Test-IsAdministrator)) {
        throw 'Administrator privileges are required to modify Windows Task Scheduler. Re-run in an elevated PowerShell window (or use -WhatIf to preview).'
    }
}

if ($Unregister) {
    if ($PSCmdlet.ShouldProcess($TaskName, 'Unregister Scheduled Task')) {
        Assert-Administrator
        $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
        if ($null -eq $existing) {
            Write-Output "Task '$TaskName' does not exist; nothing to unregister."
            return
        }
        if ($existing.State -eq 'Running') {
            Stop-ScheduledTask -TaskName $TaskName
        }
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
        Write-Output "Unregistered scheduled task '$TaskName'."
    }
    return
}

# Resolve and validate paths (fail-closed)
$resolvedRepoDir = [System.IO.Path]::GetFullPath($RepoDir)
$resolvedEnvFile = [System.IO.Path]::GetFullPath($EnvFile)
$entryScript = [System.IO.Path]::GetFullPath((Join-Path $resolvedRepoDir 'bin\the-assistant.ts'))

if (-not (Test-Path -LiteralPath $resolvedRepoDir -PathType Container)) {
    throw "Repository directory not found: $resolvedRepoDir"
}

if (-not (Test-Path -LiteralPath $entryScript -PathType Leaf)) {
    throw "Entry script not found: $entryScript"
}

if (-not (Test-Path -LiteralPath $resolvedEnvFile -PathType Leaf)) {
    throw "External env file not found: $resolvedEnvFile"
}

# Fail-closed guard: never allow an env file located inside the git repository
$repoPrefix = $resolvedRepoDir.TrimEnd('\', '/') + [System.IO.Path]::DirectorySeparatorChar
$isInsideRepo = $resolvedEnvFile.Equals($resolvedRepoDir.TrimEnd('\', '/'), [System.StringComparison]::OrdinalIgnoreCase) -or
    $resolvedEnvFile.StartsWith($repoPrefix, [System.StringComparison]::OrdinalIgnoreCase)

if ($isInsideRepo) {
    throw "Refusing to register task: env file must reside outside the repository ($resolvedRepoDir). Got: $resolvedEnvFile"
}

# Resolve and validate Node.js runtime (>= 24)
if ([string]::IsNullOrWhiteSpace($NodePath)) {
    $resolvedNodePath = (Get-Command node -ErrorAction Stop).Source
} else {
    $resolvedNodePath = [System.IO.Path]::GetFullPath($NodePath)
}

if (-not (Test-Path -LiteralPath $resolvedNodePath -PathType Leaf)) {
    throw "Node.js executable not found: $resolvedNodePath"
}

$nodeVersionRaw = (& $resolvedNodePath -v 2>&1 | Out-String).Trim()
if ($LASTEXITCODE -ne 0 -or $nodeVersionRaw -notmatch '^v(\d+)\.') {
    throw "Failed to determine Node.js version from '$resolvedNodePath': $nodeVersionRaw"
}

$nodeMajor = [int]$Matches[1]
if ($nodeMajor -lt 24) {
    throw "Node.js >= 24 is required (found $nodeVersionRaw at $resolvedNodePath)."
}

# Preflight env check without reading or printing secret values
if (-not $SkipEnvCheck) {
    & $resolvedNodePath "--env-file=$resolvedEnvFile" $entryScript check-env --json
    if ($LASTEXITCODE -ne 0) {
        throw "check-env preflight failed with exit code $LASTEXITCODE. Fix $resolvedEnvFile before registering the task."
    }
}

# Determine execution account
if ($UseSystemAccount) {
    $principal = New-ScheduledTaskPrincipal -UserId 'NT AUTHORITY\SYSTEM' -LogonType ServiceAccount -RunLevel Highest
    $principalSummary = 'NT AUTHORITY\SYSTEM (ServiceAccount, Highest)'
} else {
    if ([string]::IsNullOrWhiteSpace($RunAsUser)) {
        if (-not [string]::IsNullOrWhiteSpace($env:USERDOMAIN)) {
            $effectiveUser = "$env:USERDOMAIN\$env:USERNAME"
        } else {
            $effectiveUser = $env:USERNAME
        }
    } else {
        $effectiveUser = $RunAsUser
    }

    if ($HighestPrivileges) {
        $runLevel = 'Highest'
    } else {
        $runLevel = 'Limited'
    }

    if ($LogonType -eq 'S4U') {
        Write-Warning "Using -LogonType S4U for '$TaskName'. S4U tasks cannot access Windows DPAPI credentials, which may break 'agy' OAuth tokens. Use -LogonType Password (recommended) for agy OAuth workloads."
        $principal = New-ScheduledTaskPrincipal -UserId $effectiveUser -LogonType S4U -RunLevel $runLevel
        $principalSummary = "$effectiveUser (S4U, $runLevel)"
    } else {
        $principal = $null
        $principalSummary = "$effectiveUser (Password, $runLevel)"
    }
}

# Build Task Scheduler action, trigger, and resilient 24/7 settings
$actionArgs = "--env-file=`"$resolvedEnvFile`" `"$entryScript`" start"
$action = New-ScheduledTaskAction -Execute $resolvedNodePath -Argument $actionArgs -WorkingDirectory $resolvedRepoDir

$trigger = New-ScheduledTaskTrigger -AtStartup
if ($StartupDelaySeconds -gt 0) {
    $trigger.Delay = "PT${StartupDelaySeconds}S"
}

$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -RestartCount $RestartCount `
    -RestartInterval (New-TimeSpan -Minutes $RestartIntervalMinutes) `
    -MultipleInstances IgnoreNew

Write-Verbose "TaskName=$TaskName"
Write-Verbose "Execute=$resolvedNodePath"
Write-Verbose "Arguments=$actionArgs"
Write-Verbose "WorkingDirectory=$resolvedRepoDir"
Write-Verbose "Principal=$principalSummary"
Write-Verbose "StartupDelay=PT${StartupDelaySeconds}S; RestartCount=$RestartCount; RestartInterval=${RestartIntervalMinutes}m"

$description = 'the-assistant (Self-hosted orchestrator with outbound Discord HITL, external .env)'

if ($PSCmdlet.ShouldProcess($TaskName, "Register Scheduled Task (Principal=$principalSummary, Node=$nodeVersionRaw)")) {
    Assert-Administrator

    if (-not $UseSystemAccount -and $LogonType -eq 'Password') {
        $credential = Get-Credential -UserName $effectiveUser -Message "Enter credentials for scheduled task '$TaskName' (required for -LogonType Password and DPAPI/agy OAuth access)."
        if ($null -eq $credential) {
            throw "Credential prompt cancelled; aborted registration of scheduled task '$TaskName'."
        }

        $bstr = [IntPtr]::Zero
        $plainPassword = $null
        try {
            $bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($credential.Password)
            $plainPassword = [System.Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr)
            if ([string]::IsNullOrEmpty($plainPassword)) {
                throw 'Password cannot be empty for -LogonType Password.'
            }

            $passwordPrincipal = New-ScheduledTaskPrincipal -UserId $credential.UserName -LogonType Password -RunLevel $runLevel
            $taskObject = New-ScheduledTask `
                -Action $action `
                -Trigger $trigger `
                -Principal $passwordPrincipal `
                -Settings $settings `
                -Description $description

            Register-ScheduledTask `
                -TaskName $TaskName `
                -InputObject $taskObject `
                -User $credential.UserName `
                -Password $plainPassword `
                -Force | Out-Null
        } finally {
            if ($bstr -ne [IntPtr]::Zero) {
                [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
            }
            $plainPassword = $null
        }
    } else {
        Register-ScheduledTask `
            -TaskName $TaskName `
            -Action $action `
            -Trigger $trigger `
            -Principal $principal `
            -Settings $settings `
            -Description $description `
            -Force | Out-Null
    }

    Write-Output "Registered scheduled task '$TaskName' ($principalSummary)."

    if ($StartNow) {
        Start-ScheduledTask -TaskName $TaskName
        Write-Output "Started scheduled task '$TaskName'."
    }
}
