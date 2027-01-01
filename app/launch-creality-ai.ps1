# Creality Print AI Bridge launcher.
# - ensures the local bridge server is running
# - finds the newest installed Creality Print (auto-detects after app updates)
# - starts Creality Print with WebView2 arguments that route the AI page to the local bridge
param([switch]$ForceNewInstance, [switch]$PrintExe)
$ErrorActionPreference = "Stop"
$App = Split-Path -Parent $MyInvocation.MyCommand.Path
$LogDir = Join-Path $App "logs"
if (-not (Test-Path -LiteralPath $LogDir)) { New-Item -ItemType Directory -Path $LogDir -Force | Out-Null }
$Log = Join-Path $LogDir "launcher.log"
function Log([string]$m) { try { Add-Content -Path $Log -Value ("[" + (Get-Date -Format o) + "] " + $m) } catch {} }

function Find-CrealityExe {
  $cands = @()
  if ($env:CREALITY_PRINT_EXE) { $cands += $env:CREALITY_PRINT_EXE }
  try {
    $cfgPath = Join-Path $App "config.json"
    if (Test-Path -LiteralPath $cfgPath) {
      $cfg = Get-Content -LiteralPath $cfgPath -Raw | ConvertFrom-Json
      if ($cfg.crealityExe) { $cands += [string]$cfg.crealityExe }
    }
  } catch {}

  $roots = @()
  if ($env:ProgramFiles) { $roots += (Join-Path $env:ProgramFiles "Creality") }
  if (${env:ProgramFiles(x86)}) { $roots += (Join-Path ${env:ProgramFiles(x86)} "Creality") }
  foreach ($root in $roots) {
    if (-not (Test-Path -LiteralPath $root)) { continue }
    $dirs = @(Get-ChildItem -LiteralPath $root -Directory -ErrorAction SilentlyContinue | Where-Object { $_.Name -like "Creality Print*" })
    $sorted = $dirs | Sort-Object -Property @{
      Expression = {
        $m = [regex]::Match($_.Name, '(\d+(\.\d+){0,3})')
        if ($m.Success) { try { [version]$m.Value } catch { [version]"0.0" } } else { [version]"0.0" }
      }; Descending = $true
    }, @{ Expression = { $_.LastWriteTime }; Descending = $true }
    foreach ($d in $sorted) { $cands += (Join-Path $d.FullName "CrealityPrint.exe") }
    $cands += (Join-Path $root "CrealityPrint.exe")
  }

  try {
    $uninstallRoots = @(
      "HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*",
      "HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*"
    )
    Get-ItemProperty $uninstallRoots -ErrorAction SilentlyContinue | Where-Object {
      $_.DisplayName -like "Creality Print*"
    } | ForEach-Object {
      if ($_.InstallLocation) { $cands += (Join-Path ([string]$_.InstallLocation) "CrealityPrint.exe") }
      if ($_.DisplayIcon) {
        $ico = ([string]$_.DisplayIcon) -replace ',\s*-?\d+\s*$', ''
        $ico = $ico.Trim('"')
        if ($ico -like "*CrealityPrint.exe") { $cands += $ico }
      }
    }
  } catch {}

  foreach ($c in $cands) {
    if ($c -and (Test-Path -LiteralPath $c)) {
      try { return (Resolve-Path -LiteralPath $c).Path } catch { return $c }
    }
  }
  return $null
}

function Start-Tray([string]$Exe) {
  try {
    $trayExe = Join-Path $App "tray\CrealityTray.exe"
    if (-not (Test-Path -LiteralPath $trayExe)) { return }
    if (Get-Process CrealityTray -ErrorAction SilentlyContinue) { return }
    $trayArgs = @()
    if ($Exe) { $trayArgs += @("--exe", ("`"" + $Exe + "`"")) }
    Start-Process -FilePath $trayExe -ArgumentList $trayArgs -WorkingDirectory (Split-Path -Parent $trayExe) -WindowStyle Hidden
  } catch {}
}

try {
  $exe = Find-CrealityExe
  if ($PrintExe) {
    if ($exe) { Write-Output $exe; exit 0 } else { Write-Output ""; exit 1 }
  }
  if (-not $exe) {
    Log "CrealityPrint.exe not found (searched Program Files\Creality, registry, CREALITY_PRINT_EXE)"
    exit 1
  }

  # 1) ensure the local bridge is running (starts hidden)
  $startBridge = Join-Path $App "start-bridge.ps1"
  if (Test-Path -LiteralPath $startBridge) { & $startBridge }

  # 2) do not open a second instance if Creality Print is already running:
  #    restore and bring its window to the foreground instead
  if (-not $ForceNewInstance) {
    $running = @(Get-Process CrealityPrint -ErrorAction SilentlyContinue)
    if ($running.Count -gt 0) {
      $withWindow = $running | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero } | Select-Object -First 1
      if ($withWindow) {
        try {
          if (-not ("CpabWin" -as [type])) {
            Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class CpabWin { [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow); [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd); }'
          }
          $h = $withWindow.MainWindowHandle
          [void][CpabWin]::ShowWindow($h, 9)
          [void][CpabWin]::SetForegroundWindow($h)
          Log ("Creality Print already running (pid " + $withWindow.Id + "); window restored; bridge ensured")
        } catch {
          Log ("Creality Print already running (pid " + $withWindow.Id + "); window restore failed: " + $_.Exception.Message)
        }
      } else {
        Log ("Creality Print already running (pid " + ($running | Select-Object -First 1).Id + "); no main window; bridge ensured")
      }
      Start-Tray $exe
      exit 0
    }
  }

  # 3) WebView2: route cxagent.crealitycloud.com to the local bridge
  #    (hosts + trusted certificate also work as a fallback)
  $spki = ""
  try {
    $spkiPath = Join-Path $App "certs\spki-hash.txt"
    if (Test-Path -LiteralPath $spkiPath) { $spki = (Get-Content -LiteralPath $spkiPath -Raw).Trim() }
  } catch {}
  $wvArgs = '--host-resolver-rules="MAP cxagent.crealitycloud.com 127.0.0.1" --ignore-certificate-errors'
  if ($spki) { $wvArgs = $wvArgs + ' --ignore-certificate-errors-spki-list=' + $spki }
  $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = $wvArgs

  Log "launching $exe"
  Start-Process -FilePath $exe -WorkingDirectory (Split-Path -Parent $exe)
  Start-Sleep -Milliseconds 700
  Start-Tray $exe
} catch {
  Log ("ERROR: " + $_.Exception.Message)
  exit 1
}
