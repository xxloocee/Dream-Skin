[CmdletBinding()]
param([Parameter(Mandatory = $true)][string]$Root)

$ErrorActionPreference = 'Stop'
. (Join-Path $Root 'scripts\localization-windows.ps1')
$startPath = Join-Path $Root 'scripts\start-dream-skin.ps1'
$source = [System.IO.File]::ReadAllText($startPath)
$dotSourcePattern = '(?m)^\.\s+\(Join-Path \$PSScriptRoot ''(?:common-windows|theme-windows|localization-windows)\.ps1''\)\r?\n'
if ([regex]::Matches($source, $dotSourcePattern).Count -ne 3) {
  throw 'Post-launch failure fixture could not isolate the three runtime imports.'
}
$source = [regex]::Replace($source, $dotSourcePattern, '')
$source = $source.Replace(
  '$Injector = Join-Path $PSScriptRoot ''injector.mjs''',
  '$Injector = ''mock-injector.mjs'''
)
$source = $source.Replace('Split-Path -Parent (Split-Path -Parent $PSScriptRoot)', '''mock-engine-root''')
$source = $source.Replace('(Split-Path -Parent $PSScriptRoot)', '''mock-skill-root''')
$source = $source.Replace('$ConfigPath = Join-Path $HOME ''.codex\config.toml''',
  '$ConfigPath = Join-Path $StateRoot ''fixture-config.toml''')
# Isolate the selected-theme child and optional animation references too.
$source = $source.Replace('Join-Path $PSScriptRoot ''platform-theme.ps1''', "'mock-manager.ps1'")
$source = $source.Replace('Join-Path $PSScriptRoot ''manager-platform.ps1''', "'mock-platform.ps1'")
$source = $source.Replace('Join-Path $PSScriptRoot ''play-startup-animation.mjs''', "'mock-animation.mjs'")
if ($source.Contains('$PSScriptRoot')) {
  throw 'Post-launch failure fixture left a real script-root dependency in isolated source.'
}
$startBlock = [scriptblock]::Create($source)

$script:scenario = ''
$script:cdpReady = $false
$script:events = @()
$script:installCalls = 0
$script:restoreCalls = 0
$script:lockEnters = 0
$script:lockExits = 0
$script:themeFingerprint = 'theme-before'

function Enter-DreamSkinOperationLock {
  param([int]$TimeoutMilliseconds)
  $script:lockEnters += 1
  return "mock-lock-$($script:lockEnters)"
}
function Exit-DreamSkinOperationLock {
  param([object]$Mutex)
  $script:lockExits += 1
}
function Assert-DreamSkinPort { param([int]$Port) }
function Get-DreamSkinNodeRuntime {
  return [pscustomobject]@{ Path = 'Invoke-MockForegroundInjector'; Version = '22.23.1' }
}
function Get-DreamSkinCodexInstall {
  return [pscustomobject]@{
    Executable = 'C:\Program Files\WindowsApps\OpenAI.Codex\app\ChatGPT.exe'
    PackageRoot = 'C:\Program Files\WindowsApps\OpenAI.Codex'
    PackageFullName = 'OpenAI.Codex_fixture'
    PackageFamilyName = 'OpenAI.Codex_fixture'
    Version = '26.803.5235.0'
  }
}
function Get-DreamSkinThemePaths {
  param([string]$StateRoot)
  return [pscustomobject]@{
    Root = $StateRoot
    Active = (Join-Path $StateRoot 'active-theme')
    PauseFile = (Join-Path $StateRoot 'paused')
  }
}
function Ensure-DreamSkinManagedDirectory { param([string]$Path, [string]$Root) }
function Initialize-DreamSkinThemeStore {
  param([string]$SkillRoot, [string]$StateRoot, [switch]$PrepareOnly)
  $paths = Get-DreamSkinThemePaths -StateRoot $StateRoot
  New-Item -ItemType Directory -Path $paths.Active -Force | Out-Null
  [System.IO.File]::WriteAllText((Join-Path $paths.Active 'theme.json'), '{}')
  $publicationDirectory = Join-Path $StateRoot 'manager-operations'
  New-Item -ItemType Directory -Path $publicationDirectory -Force | Out-Null
  $script:publicationPath = Join-Path $publicationDirectory 'current.json'
  [System.IO.File]::WriteAllText($script:publicationPath, '{"requestFile":"old.json","revision":"same-theme-bytes"}')
  return $paths
}
function Read-DreamSkinUtf8File { param([string]$Path); return [System.IO.File]::ReadAllText($Path, [System.Text.Encoding]::UTF8) }
function Test-DreamSkinPaused { param([string]$StateRoot); return $false }
function Invoke-DreamSkinLiveRemove { param([string]$StateRoot)
  $script:nativeCleanupCalls += 1
  return [pscustomobject]@{ Attempted = $true; Removed = $true }
}
function Test-DreamSkinPendingAppearanceTransaction { param([string]$BackupPath); return $false }
function Read-DreamSkinState { param([string]$Path); return $script:watcherState }
function Write-DreamSkinState { param([string]$Path, [object]$State); $script:watcherState = $State }
function ConvertTo-DreamSkinProcessArgument { param([string]$Value); return $Value }
function Get-DreamSkinProcessStartedAt { param([int]$ProcessId); return '2026-11-30T00:00:00Z' }
function Get-DreamSkinCodexStatePathCandidate { param([object]$State); return $null }
function Get-DreamSkinCodexInstallFromState { param([object]$State); return $null }
function Test-DreamSkinPathEqual { param([string]$Left, [string]$Right); return $true }
function Get-DreamSkinCodexProcesses {
  param([object]$Codex)
  if ($script:cdpReady) { return @([pscustomobject]@{ ProcessId = 4242 }) }
  return @()
}
function Get-DreamSkinVerifiedCdpIdentity {
  param([int]$Port, [object]$Codex)
  if ($script:cdpReady) { return [pscustomobject]@{ BrowserId = 'fixture-browser' } }
  return $null
}
function Get-DreamSkinVerifiedCdpIdentityForAnyRegistered { param([int]$Port); return $null }
function Test-DreamSkinPortAvailable { param([int]$Port); return $true }
function Get-DreamSkinActiveThemeAppearance { param([string]$ThemeDirectory); return 'dark' }
function Get-DreamSkinThemeRuntimeContentFingerprint {
  param([string]$ThemeDirectory)
  return $script:themeFingerprint
}
function Install-DreamSkinBaseTheme {
  param(
    [string]$ConfigPath, [string]$BackupPath, [string]$AppearanceTheme,
    [switch]$PassThruTransaction
  )
  $script:installCalls += 1
  return [pscustomobject]@{ SchemaVersion = 1 }
}
function Start-DreamSkinCodexForDebugging {
  param([object]$Codex, [string[]]$Arguments, [int]$Port, [int[]]$PreserveProcessIds)
  $script:events += 'launch'
  $script:cdpReady = $true
  return [pscustomobject]@{ Strategy = 'package-activation' }
}
function Stop-DreamSkinRecordedInjector { param([object]$State); return $true }
function Set-DreamSkinPaused {
  param([bool]$Paused, [string]$StateRoot)
  $script:paused = $Paused
  if ($script:scenario -ceq 'pause' -and -not $Paused) {
    throw 'forced pause clear failure'
  }
  return $true
}
function Stop-DreamSkinCodex {
  param([object]$Codex, [int[]]$PreserveProcessIds, [switch]$AllowForce)
  $script:events += 'stop'
  $script:cdpReady = $false
}
function Restore-DreamSkinManagedAppearanceSnapshot {
  param([string]$ConfigPath, [string]$BackupPath, [object]$Transaction)
  $script:events += 'restore'
  $script:restoreCalls += 1
  return [pscustomobject]@{ ConflictedKeys = @(); MarkerStatus = 'restored' }
}
function Complete-DreamSkinAppearanceTransaction { param([string]$BackupPath, [object]$Transaction) }
function Start-DreamSkinCodex {
  param([object]$Codex)
  $script:events += 'start'
  return 909
}
function Start-Process {
  [CmdletBinding()]
  param([string]$FilePath, [object[]]$ArgumentList, [switch]$NoNewWindow, [switch]$PassThru)
  if (-not $NoNewWindow -or -not $PassThru) { throw 'Foreground output was not inherited from the child process.' }
  $child = [pscustomobject]@{ Id = 123; HasExited = $true; ExitCode = 2 }
  $child | Add-Member -MemberType ScriptMethod -Name WaitForExit -Value {
    if ($script:lockEnters -ne $script:lockExits -or $script:watcherState.injectorPid -ne $this.Id -or
      -not $script:watcherState.injectorStartedAt) {
      throw 'Foreground did not publish its own child identity and release the lock before waiting.'
    }
    if ($script:scenario -ceq 'foreground-superseded') {
      $script:themeFingerprint = 'theme-newer'
    } elseif ($script:scenario -ceq 'foreground-replaced-state') {
      $script:watcherState = [pscustomobject]@{ injectorPid = 456; injectorStartedAt = 'newer'; browserId = 'fixture-browser' }
    } elseif ($script:scenario -ceq 'foreground-same-bytes-publication') {
      [System.IO.File]::WriteAllText($script:publicationPath, '{"requestFile":"new.json","revision":"same-theme-bytes"}')
    }
  }
  return $child
}
function Remove-Item {
  [CmdletBinding()]
  param([string]$LiteralPath, [switch]$Force)
}
function Write-Host { param([Parameter(ValueFromRemainingArguments = $true)][object[]]$Object) }

function Invoke-PostLaunchFailureFixture {
  param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('pause', 'foreground', 'foreground-superseded', 'foreground-replaced-state', 'foreground-same-bytes-publication')]
    [string]$Scenario
  )
  $script:scenario = $Scenario
  $script:cdpReady = $false
  $script:events = @()
  $script:installCalls = 0
  $script:restoreCalls = 0
  $script:lockEnters = 0
  $script:lockExits = 0
  $script:themeFingerprint = 'theme-before'
  $script:nativeCleanupCalls = 0
  $script:paused = $false
  $script:watcherState = $null
  $failure = $null
  try {
    if ($Scenario.StartsWith('foreground', [System.StringComparison]::Ordinal)) {
      & $startBlock -Port 9335 -ForegroundInjector
    } else {
      & $startBlock -Port 9335
    }
  } catch {
    $failure = $_
  }
  if ($Scenario -in @('foreground-superseded', 'foreground-replaced-state', 'foreground-same-bytes-publication')) {
    if ($script:paused -or $script:nativeCleanupCalls -ne 0 -or
      ($Scenario -ceq 'foreground-superseded' -and $script:themeFingerprint -cne 'theme-newer')) {
      throw 'An older foreground failure paused or removed the newer theme.'
    }
  } elseif (-not $script:paused -or $script:nativeCleanupCalls -ne 1) {
    throw 'An owned post-launch failure did not pause and restore the native panel.'
  }
  return [pscustomobject]@{
    Failure = $failure
    Events = ($script:events -join ',')
    InstallCalls = $script:installCalls
    RestoreCalls = $script:restoreCalls
    LockEnters = $script:lockEnters
    LockExits = $script:lockExits
  }
}

$originalLocalAppData = $env:LOCALAPPDATA
$fixtureRoot = Join-Path ([System.IO.Path]::GetTempPath()) `
  ('dreamskin-post-launch-failure-' + [guid]::NewGuid().ToString('N'))
$env:LOCALAPPDATA = $fixtureRoot
try {
  $pause = Invoke-PostLaunchFailureFixture -Scenario 'pause'
  if ($null -eq $pause.Failure -or
    $pause.Failure.Exception.Message -cne 'forced pause clear failure' -or
    $pause.Events -cne 'launch,stop,restore,start' -or
    $pause.InstallCalls -ne 1 -or $pause.RestoreCalls -ne 1 -or
    $pause.LockEnters -ne 1 -or $pause.LockExits -ne 1) {
    throw 'Pause-clear failure did not close Codex, restore appearance, and reopen normally.'
  }

  $foreground = Invoke-PostLaunchFailureFixture -Scenario 'foreground'
  if ($null -eq $foreground.Failure -or
    $foreground.Failure.Exception.Message -cne 'The foreground injector exited during startup (exit code 2).' -or
    $foreground.Events -cne 'launch,stop,restore,start' -or
    $foreground.InstallCalls -ne 1 -or $foreground.RestoreCalls -ne 1 -or
    $foreground.LockEnters -ne 2 -or $foreground.LockExits -ne 2) {
    throw 'Immediate foreground failure did not reacquire the lock and restore this launch.'
  }

  $superseded = Invoke-PostLaunchFailureFixture -Scenario 'foreground-superseded'
  if ($null -eq $superseded.Failure -or
    $superseded.Failure.Exception.Message -cne 'The foreground injector exited during startup (exit code 2).' -or
    $superseded.Events -cne 'launch' -or
    $superseded.InstallCalls -ne 1 -or $superseded.RestoreCalls -ne 0 -or
    $superseded.LockEnters -ne 2 -or $superseded.LockExits -ne 2) {
    throw 'Foreground recovery overwrote a newer active-theme selection made while its lock was released.'
  }
  $replaced = Invoke-PostLaunchFailureFixture -Scenario 'foreground-replaced-state'
  if ($null -eq $replaced.Failure -or $replaced.Events -cne 'launch' -or
    $replaced.RestoreCalls -ne 0 -or $script:watcherState.injectorPid -ne 456) {
    throw 'Foreground recovery overwrote a newer watcher state with the same active theme.'
  }
  $sameBytes = Invoke-PostLaunchFailureFixture -Scenario 'foreground-same-bytes-publication'
  if ($null -eq $sameBytes.Failure -or
    $sameBytes.Failure.Exception.Message -cne 'The foreground injector exited during startup (exit code 2).' -or
    $sameBytes.Events -cne 'launch' -or $sameBytes.RestoreCalls -ne 0 -or
    $sameBytes.LockEnters -ne 2 -or $sameBytes.LockExits -ne 2 -or
    $script:themeFingerprint -cne 'theme-before' -or
    (Read-DreamSkinUtf8File -Path $script:publicationPath) -cne '{"requestFile":"new.json","revision":"same-theme-bytes"}') {
    throw 'Foreground recovery overwrote a newer publication containing the same theme bytes.'
  }
} finally {
  $env:LOCALAPPDATA = $originalLocalAppData
  $resolvedFixture = [System.IO.Path]::GetFullPath($fixtureRoot)
  $tempPrefix = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath()).TrimEnd('\') + '\'
  if (-not $resolvedFixture.StartsWith($tempPrefix, [StringComparison]::OrdinalIgnoreCase) -or
    [System.IO.Path]::GetFileName($resolvedFixture) -notlike 'dreamskin-post-launch-failure-*') {
    throw 'Unsafe post-launch fixture cleanup path.'
  }
  Microsoft.PowerShell.Management\Remove-Item -LiteralPath $resolvedFixture -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Output 'PASS: post-launch startup failures recover this attempt before normal reopen.'
