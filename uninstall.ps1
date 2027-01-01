#requires -Version 5.1
<#
  Creality Print AI Bridge - uninstaller

  Removes system integration (hosts entry, trusted certificate, autostart,
  shortcuts), stops the bridge and deletes the install folder.
  The stock Creality Print shortcuts that were backed up during install
  are restored from backup-shortcuts\.

  Usage:
    powershell -NoProfile -ExecutionPolicy Bypass -File uninstall.ps1
    powershell -NoProfile -ExecutionPolicy Bypass -File uninstall.ps1 -KeepInstallDir
#>
[CmdletBinding()]
param(
  [string]$InstallDir = (Join-Path $env:LOCALAPPDATA "CrealityPrintAIBridge"),
  [switch]$KeepInstallDir,
  [switch]$KeepData,
  [switch]$NoElevate
)

$ErrorActionPreference = "Stop"
$script:BoundParams = @{}
foreach ($k in $PSBoundParameters.Keys) { $script:BoundParams[$k] = $PSBoundParameters[$k] }

function Test-IsAdmin {
  try {
    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    $p = New-Object Security.Principal.WindowsPrincipal($id)
    return $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  } catch { return $false }
}

if (-not (Test-IsAdmin) -and -not $NoElevate) {
  $self = $PSCommandPath
  if ([string]::IsNullOrEmpty($self)) {
    Write-Host "Run uninstall.ps1 from a file (e.g. from the cloned repository)."
    if ($PSCommandPath) { exit 1 }
    return
  }
  $argList = @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", ("`"" + $self + "`""))
  foreach ($k in $script:BoundParams.Keys) {
    if ($k -eq "NoElevate") { continue }
    $v = $script:BoundParams[$k]
    if ($v -is [switch]) { if ($v.IsPresent) { $argList += ("-" + $k) } }
    else { $argList += ("-" + $k); $argList += ("`"" + [string]$v + "`"") }
  }
  $argList += "-NoElevate"
  $ps = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"
  $p = Start-Process -FilePath $ps -Verb RunAs -ArgumentList $argList -Wait -PassThru
  if ($PSCommandPath) { exit $p.ExitCode }
  return
}

Write-Host "Creality Print AI Bridge - uninstall" -ForegroundColor White

function Get-SettingsPort([string]$Dst) {
  try {
    $cfgPath = Join-Path $Dst "config.json"
    if (Test-Path -LiteralPath $cfgPath) {
      $c = Get-Content -LiteralPath $cfgPath -Raw | ConvertFrom-Json
      if ($c.settingsPort) { return [int]$c.settingsPort }
    }
  } catch {}
  return 8787
}

# 1) stop the bridge
$port = Get-SettingsPort $InstallDir
$pids = @()
try {
  Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue | ForEach-Object {
    if ($_.OwningProcess -gt 0) { $pids += [int]$_.OwningProcess }
  }
} catch {}
try {
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue | ForEach-Object {
    if ($_.CommandLine -and ($_.CommandLine -like "*$InstallDir\server.js*")) { $pids += [int]$_.ProcessId }
  }
} catch {}
$pids = $pids | Select-Object -Unique
foreach ($p in $pids) { try { Stop-Process -Id $p -Force -ErrorAction Stop; Write-Host ("stopped bridge pid " + $p) } catch {} }
if ($pids.Count -gt 0) { Start-Sleep -Milliseconds 500 }
Get-Process CrealityTray -ErrorAction SilentlyContinue | ForEach-Object {
  try { Stop-Process -Id $_.Id -Force -ErrorAction Stop; Write-Host "stopped tray helper" } catch {}
}

# 2) shortcuts
$sh = New-Object -ComObject WScript.Shell
$desktop = [Environment]::GetFolderPath("Desktop")
$programs = [Environment]::GetFolderPath("Programs")
foreach ($folder in @($desktop, $programs)) {
  if (-not $folder -or -not (Test-Path -LiteralPath $folder)) { continue }
  Get-ChildItem -LiteralPath $folder -Filter *.lnk -ErrorAction SilentlyContinue | ForEach-Object {
    try {
      $l = $sh.CreateShortcut($_.FullName)
      if ($l.Arguments -and ($l.Arguments -like "*launch-creality-ai.ps1*")) {
        Remove-Item -LiteralPath $_.FullName -Force
        Write-Host ("removed shortcut: " + $_.Name)
      }
    } catch {}
  }
}

# restore stock shortcuts from backup
$backup = Join-Path $InstallDir "backup-shortcuts"
if (Test-Path -LiteralPath $backup) {
  $pub = Join-Path $env:PUBLIC "Desktop"
  Get-ChildItem -LiteralPath $backup -Filter "*.lnk" -ErrorAction SilentlyContinue | ForEach-Object {
    try {
      $dst = Join-Path $pub $_.Name
      if (-not (Test-Path -LiteralPath $dst)) { Copy-Item -LiteralPath $_.FullName -Destination $dst -Force; Write-Host ("restored shortcut: " + $_.Name) }
    } catch {}
  }
  $bkDir = Join-Path $backup "StartMenu-CrealityPrint"
  if (Test-Path -LiteralPath $bkDir) {
    try {
      $pmDir = Join-Path $env:ProgramData "Microsoft\Windows\Start Menu\Programs\Creality Print"
      if (-not (Test-Path -LiteralPath $pmDir)) {
        Copy-Item -LiteralPath $bkDir -Destination $pmDir -Recurse -Force
        Write-Host "restored Start Menu folder: Creality Print"
      }
    } catch {}
  }
}

# 3) HKCU Run
try {
  Remove-ItemProperty -Path "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run" -Name "CrealityPrintAIBridge" -ErrorAction SilentlyContinue
  Write-Host "autostart entry removed"
} catch {}

# 4) hosts
try {
  $hosts = Join-Path $env:SystemRoot "System32\drivers\etc\hosts"
  if (Test-Path -LiteralPath $hosts) {
    $lines = @(Get-Content -LiteralPath $hosts -ErrorAction SilentlyContinue)
    $out = @()
    $changed = $false
    foreach ($line in $lines) {
      $s = [string]$line
      if ($s -match '(?i)^\s*127\.0\.0\.1\s+cxagent\.crealitycloud\.com\s*$') { $changed = $true; continue }
      if ($s -match '^\s*#\s*Creality Print AI Bridge \(local\)\s*$') { $changed = $true; continue }
      if ($s -match '^\s*# \[CPAB\]\s*(.*)$') { $out += $Matches[1]; $changed = $true; continue }
      $out += $s
    }
    if ($changed) { Set-Content -LiteralPath $hosts -Value $out; Write-Host "hosts entry removed" }
  }
} catch {}

# 5) certificate
try {
  $crt = Join-Path $InstallDir "certs\server.crt"
  if (Test-Path -LiteralPath $crt) {
    $cert = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2($crt)
    $store = New-Object System.Security.Cryptography.X509Certificates.X509Store("Root", "LocalMachine")
    $store.Open("ReadWrite")
    try {
      $found = @()
      foreach ($c in $store.Certificates) { if ($c.Thumbprint -eq $cert.Thumbprint) { $found += $c } }
      foreach ($c in $found) { $store.Remove($c) }
      if ($found.Count -gt 0) { Write-Host "certificate removed from LocalMachine\Root" }
    } finally { $store.Close() }
  }
} catch { Write-Host ("certificate cleanup warning: " + $_.Exception.Message) }

# 6) install dir
if (-not $KeepInstallDir -and (Test-Path -LiteralPath $InstallDir)) {
  if ($KeepData) {
    try {
      $dataDst = Join-Path $env:LOCALAPPDATA "CrealityPrintAIBridge-backup"
      New-Item -ItemType Directory -Path $dataDst -Force | Out-Null
      foreach ($name in @("config.json", "data")) {
        $src = Join-Path $InstallDir $name
        if (Test-Path -LiteralPath $src) { Copy-Item -LiteralPath $src -Destination (Join-Path $dataDst $name) -Recurse -Force -ErrorAction SilentlyContinue }
      }
      Write-Host ("config and data backed up to " + $dataDst)
    } catch {}
  }
  try {
    Remove-Item -LiteralPath $InstallDir -Recurse -Force
    Write-Host ("removed " + $InstallDir)
  } catch { Write-Host ("could not remove " + $InstallDir + " (close Creality Print / node and retry): " + $_.Exception.Message) }
} else {
  Write-Host "install folder kept"
}

Write-Host "Done."
if ($PSCommandPath) { exit 0 }
return
