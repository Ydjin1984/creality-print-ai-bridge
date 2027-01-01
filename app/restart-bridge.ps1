# Restarts the local Creality Print AI Bridge server.
$ErrorActionPreference = "SilentlyContinue"
$App = Split-Path -Parent $MyInvocation.MyCommand.Path
$LogDir = Join-Path $App "logs"
if (-not (Test-Path -LiteralPath $LogDir)) { New-Item -ItemType Directory -Path $LogDir -Force | Out-Null }
$Log = Join-Path $LogDir "launcher.log"
function Log([string]$m) { try { Add-Content -Path $Log -Value ("[" + (Get-Date -Format o) + "] " + $m) } catch {} }

function Get-SettingsPort {
  try {
    $cfgPath = Join-Path $App "config.json"
    if (Test-Path -LiteralPath $cfgPath) {
      $c = Get-Content -LiteralPath $cfgPath -Raw | ConvertFrom-Json
      if ($c.settingsPort) { return [int]$c.settingsPort }
    }
  } catch {}
  return 8787
}
$Port = Get-SettingsPort

# stop the old bridge process (listens on settings port or runs this server.js)
$pids = @()
try {
  Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue | ForEach-Object {
    if ($_.OwningProcess -gt 0) { $pids += [int]$_.OwningProcess }
  }
} catch {}
try {
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue | ForEach-Object {
    if ($_.CommandLine -and ($_.CommandLine -like "*$App\server.js*")) { $pids += [int]$_.ProcessId }
  }
} catch {}
$pids = $pids | Select-Object -Unique
foreach ($p in $pids) {
  Log ("restart-bridge: stopping pid " + $p)
  Stop-Process -Id $p -Force -ErrorAction SilentlyContinue
}
if ($pids.Count -gt 0) { Start-Sleep -Milliseconds 600 }

& (Join-Path $App "start-bridge.ps1")
exit $LASTEXITCODE
