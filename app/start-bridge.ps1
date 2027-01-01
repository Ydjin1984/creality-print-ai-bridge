# Starts the local Creality Print AI Bridge server if it is not running.
# Hidden, no console window. Used by the launcher, the installer and HKCU\Run.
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

function Test-Bridge {
  try {
    $r = Invoke-WebRequest -UseBasicParsing -Uri ("http://127.0.0.1:" + $Port + "/health") -TimeoutSec 1
    return ($r.StatusCode -eq 200)
  } catch { return $false }
}

if (Test-Bridge) { exit 0 }

function Find-Node {
  $cands = @()
  $cands += (Join-Path $App "runtime\node\node.exe")
  if ($env:ProgramFiles) { $cands += (Join-Path $env:ProgramFiles "nodejs\node.exe") }
  if (${env:ProgramFiles(x86)}) { $cands += (Join-Path ${env:ProgramFiles(x86)} "nodejs\node.exe") }
  foreach ($c in $cands) { if ($c -and (Test-Path -LiteralPath $c)) { return $c } }
  $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  return $null
}

$node = Find-Node
if (-not $node) { Log "start-bridge: node.exe not found (run install.ps1)"; exit 1 }

Log "start-bridge: starting server with $node"
Start-Process -FilePath $node -ArgumentList @("`"$App\server.js`"") -WorkingDirectory $App -WindowStyle Hidden
for ($i = 0; $i -lt 60; $i++) {
  Start-Sleep -Milliseconds 250
  if (Test-Bridge) { Log "start-bridge: server ready"; exit 0 }
}
Log "start-bridge: WARNING server did not become ready"
exit 1
