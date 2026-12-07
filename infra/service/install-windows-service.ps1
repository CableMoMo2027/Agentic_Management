#Requires -Version 5.1
<#
.SYNOPSIS
    Registers or removes the Agentic Management local runner as a Windows 11 x64
    background Scheduled Task independent of browser lifecycle.

.DESCRIPTION
    Reference: docs/development/DEPLOYMENT.md (Local & Hybrid modes).
    - Runs the local runner strictly on loopback (127.0.0.1) in the background so
      closing browser tabs/windows never stops active tasks or local runner state.
    - Stores ZERO plaintext secrets in this script, Task Scheduler XML, or process
      command-line arguments. Runtime secrets (e.g. LOCAL_PG_URL or
      LOCAL_POSTGRES_PASSWORD) are loaded from an owner-only ACL-restricted env file
      at process startup.
    - Enforces bounded Node.js heap (--max-old-space-size=1536) and checks WSL2
      .wslconfig memory-cap configuration when present.

.EXAMPLE
    .\infra\service\install-windows-service.ps1 -InstallDir "C:\Users\Me\agentic-management"

.EXAMPLE
    .\infra\service\install-windows-service.ps1 -Uninstall
#>

[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [Parameter()]
    [ValidatePattern('^[A-Za-z0-9._-]{3,64}$')]
    [string]$TaskName = 'AgenticLocalRunner',

    [Parameter()]
    [string]$InstallDir = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path,

    [Parameter()]
    [string]$NodePath = '',

    [Parameter()]
    [string]$EnvFilePath = (Join-Path $env:LOCALAPPDATA 'AgenticManagement\runner.env'),

    [Parameter()]
    [ValidateRange(1024, 65535)]
    [int]$RunnerPort = 4100,

    [Parameter()]
    [ValidateRange(1024, 65535)]
    [int]$OfficePort = 4200,

    [Parameter()]
    [ValidateRange(256, 4096)]
    [int]$MaxOldSpaceSizeMb = 1536,

    [Parameter()]
    [switch]$StartNow,

    [Parameter()]
    [switch]$Uninstall
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Assert-SupportedArchitecture {
    if (-not [Environment]::Is64BitOperatingSystem) {
        throw 'UNSUPPORTED_OS_ARCH: Agentic Local Runner requires 64-bit Windows (x64).'
    }
}

function Resolve-NodeExecutable {
    param([string]$RequestedPath)

    $resolved = $RequestedPath
    if ([string]::IsNullOrWhiteSpace($resolved)) {
        $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
        if (-not $cmd) {
            throw 'NODE_NOT_FOUND: node.exe was not found on PATH. Provide -NodePath explicitly.'
        }
        $resolved = $cmd.Source
    }

    if (-not (Test-Path -LiteralPath $resolved -PathType Leaf)) {
        throw "NODE_NOT_FOUND: Node.js executable does not exist at '$resolved'."
    }

    $versionOutput = (& $resolved --version).Trim()
    if ($versionOutput -notmatch '^v(\d+)\.') {
        throw "NODE_VERSION_UNPARSEABLE: Unexpected Node.js version output '$versionOutput'."
    }
    $major = [int]$Matches[1]
    if ($major -lt 24 -or $major -ge 27) {
        throw "NODE_VERSION_UNSUPPORTED: Detected Node.js $versionOutput; supported range is >=24.0.0 <27.0.0."
    }

    return $resolved
}

function Test-WslConfigMemoryCap {
    $wslConfig = Join-Path $env:USERPROFILE '.wslconfig'
    if (Test-Path -LiteralPath $wslConfig -PathType Leaf) {
        $content = Get-Content -LiteralPath $wslConfig -Raw
        if ($content -notmatch '(?mi)^\s*memory\s*=') {
            Write-Warning "WSL2 detected (.wslconfig present) without an explicit 'memory=' cap. Consider capping WSL2 RAM for 16 GB reference hosts."
        }
    }
}

function Ensure-OwnerOnlyDirectory {
    param([string]$DirPath)

    if (-not (Test-Path -LiteralPath $DirPath -PathType Container)) {
        New-Item -ItemType Directory -Path $DirPath -Force | Out-Null
    }
    $currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
    $acl = Get-Acl -LiteralPath $DirPath
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($rule in @($acl.Access)) {
        $null = $acl.RemoveAccessRule($rule)
    }
    $ownerRule = New-Object System.Security.AccessControl.FileSystemAccessRule(
        $currentUser,
        'FullControl',
        'ContainerInherit,ObjectInherit',
        'None',
        'Allow'
    )
    $acl.SetAccessRule($ownerRule)
    Set-Acl -LiteralPath $DirPath -AclObject $acl
}

if ($Uninstall) {
    $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if (-not $existing) {
        Write-Output "Scheduled task '$TaskName' is not registered."
        exit 0
    }
    if ($PSCmdlet.ShouldProcess($TaskName, 'Unregister Agentic Local Runner scheduled task')) {
        Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
        Write-Output "Unregistered scheduled task '$TaskName'."
    }
    exit 0
}

Assert-SupportedArchitecture
$resolvedNode = Resolve-NodeExecutable -RequestedPath $NodePath
Test-WslConfigMemoryCap

$resolvedInstallDir = (Resolve-Path -LiteralPath $InstallDir).Path
$launcherScript = Join-Path $resolvedInstallDir 'scripts\dev-launcher.mjs'
if (-not (Test-Path -LiteralPath $launcherScript -PathType Leaf)) {
    throw "INSTALL_DIR_INVALID: Expected runner entrypoint at '$launcherScript'."
}

$stateDir = Split-Path -Parent $EnvFilePath
if ([string]::IsNullOrWhiteSpace($stateDir)) {
    throw 'ENV_FILE_INVALID: EnvFilePath must include a parent directory.'
}

if (-not (Test-Path -LiteralPath $EnvFilePath -PathType Leaf)) {
    Write-Warning "Environment file '$EnvFilePath' does not exist yet. Create it (owner-readable only) with LOCAL_PG_URL or LOCAL_POSTGRES_PASSWORD before starting the task."
}

$wrapperPath = Join-Path $stateDir 'run-local-runner.ps1'

# Launcher wrapper reads owner-scoped env file at runtime so no secret ever enters Task Scheduler XML or CLI args.
$wrapperContent = @"
#Requires -Version 5.1
Set-StrictMode -Version Latest
`$ErrorActionPreference = 'Stop'

`$envFile = '$($EnvFilePath.Replace("'", "''"))'
if (-not (Test-Path -LiteralPath `$envFile -PathType Leaf)) {
    Write-Error 'Fail-closed: local runner environment file is missing. Provide LOCAL_PG_URL or LOCAL_POSTGRES_PASSWORD in your owner-only runner.env file.'
    exit 2
}

foreach (`$rawLine in Get-Content -LiteralPath `$envFile) {
    `$line = `$rawLine.Trim()
    if ([string]::IsNullOrWhiteSpace(`$line) -or `$line.StartsWith('#')) {
        continue
    }
    `$sep = `$line.IndexOf('=')
    if (`$sep -lt 1) {
        continue
    }
    `$key = `$line.Substring(0, `$sep).Trim()
    `$val = `$line.Substring(`$sep + 1).Trim()
    if (`$key -match '^[A-Za-z_][A-Za-z0-9_]*$') {
        [Environment]::SetEnvironmentVariable(`$key, `$val, 'Process')
    }
}

[Environment]::SetEnvironmentVariable('NODE_ENV', 'production', 'Process')
[Environment]::SetEnvironmentVariable('DEPLOYMENT_MODE', 'local', 'Process')
[Environment]::SetEnvironmentVariable('LOCAL_RUNNER_HOST', '127.0.0.1', 'Process')
[Environment]::SetEnvironmentVariable('LOCAL_RUNNER_PORT', '$RunnerPort', 'Process')
[Environment]::SetEnvironmentVariable('OFFICE_PORT', '$OfficePort', 'Process')
[Environment]::SetEnvironmentVariable('NODE_OPTIONS', '--max-old-space-size=$MaxOldSpaceSizeMb', 'Process')

Set-Location -LiteralPath '$($resolvedInstallDir.Replace("'", "''"))'
& '$($resolvedNode.Replace("'", "''"))' './scripts/dev-launcher.mjs' '--runner-only'
exit `$LASTEXITCODE
"@

if ($PSCmdlet.ShouldProcess($TaskName, 'Register loopback-only Agentic Local Runner background scheduled task')) {
    Ensure-OwnerOnlyDirectory -DirPath $stateDir
    Set-Content -LiteralPath $wrapperPath -Value $wrapperContent -Encoding UTF8

    $pwshExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $action = New-ScheduledTaskAction `
        -Execute $pwshExe `
        -Argument "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$wrapperPath`"" `
        -WorkingDirectory $resolvedInstallDir

    $currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $currentUser
    $principal = New-ScheduledTaskPrincipal -UserId $currentUser -LogonType Interactive -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet `
        -AllowStartIfOnBatteries `
        -DontStopIfGoingOnBatteries `
        -ExecutionTimeLimit (New-TimeSpan -Days 0) `
        -RestartCount 3 `
        -RestartInterval (New-TimeSpan -Minutes 1) `
        -StartWhenAvailable `
        -MultipleInstances IgnoreNew

    Register-ScheduledTask `
        -TaskName $TaskName `
        -Description 'Agentic Management loopback-only local runner service (independent of browser closure)' `
        -Action $action `
        -Trigger $trigger `
        -Principal $principal `
        -Settings $settings `
        -Force | Out-Null

    Write-Output "Registered scheduled task '$TaskName' (loopback 127.0.0.1:$RunnerPort, browser-independent, zero plaintext secrets)."

    if ($StartNow) {
        Start-ScheduledTask -TaskName $TaskName
        Write-Output "Started scheduled task '$TaskName'."
    }
}
