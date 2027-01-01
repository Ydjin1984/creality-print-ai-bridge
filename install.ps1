#requires -Version 5.1
<#
  Creality Print AI Bridge - installer / updater (one command)

  Installs (or updates) the local AI Bridge for Creality Print on this PC:
    * copies the bridge files to %LOCALAPPDATA%\CrealityPrintAIBridge
      (existing config.json, chat data and logs are preserved)
    * downloads portable Node.js LTS if Node 18+ is not installed
    * maps cxagent.crealitycloud.com to 127.0.0.1 in the hosts file
    * trusts the local self-signed certificate (LocalMachine\Root)
    * creates one desktop / Start Menu shortcut that starts the bridge and Creality Print
    * removes the stock Creality Print shortcuts (backed up, unless -KeepStockShortcuts)
    * adds the bridge to HKCU\Run (autostart at logon)
    * restarts the bridge and checks /health

  Running the same command again is safe: it updates the bridge code and
  re-applies the system integration while keeping the user's providers/config.

  One-liner:
    powershell -NoProfile -ExecutionPolicy Bypass -Command "irm https://raw.githubusercontent.com/Ydjin1984/creality-print-ai-bridge/main/install.ps1 | iex"
#>
[CmdletBinding()]
param(
  [string]$InstallDir = (Join-Path $env:LOCALAPPDATA "CrealityPrintAIBridge"),
  [string]$RepoZipUrl = "https://github.com/Ydjin1984/creality-print-ai-bridge/archive/refs/heads/main.zip",
  [string]$RepoRawUrl = "https://raw.githubusercontent.com/Ydjin1984/creality-print-ai-bridge/main",
  [string]$SourceDir = "",
  [switch]$KeepStockShortcuts,
  [switch]$NoDesktopShortcut,
  [switch]$NoStartMenuShortcut,
  [switch]$SkipBridgeRestart,
  [switch]$NoSystem,
  [switch]$NoElevate
)

$ErrorActionPreference = "Stop"
try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch {}

# remember bound parameters so self-elevation can pass them through
$script:BoundParams = @{}
foreach ($k in $PSBoundParameters.Keys) { $script:BoundParams[$k] = $PSBoundParameters[$k] }

function Write-Step([string]$m) { Write-Host ""; Write-Host ("== " + $m) -ForegroundColor Cyan }
function Write-Ok([string]$m) { Write-Host ("   [ok] " + $m) -ForegroundColor Green }
function Write-Info([string]$m) { Write-Host ("   " + $m) }
function Write-Warn2([string]$m) { Write-Host ("   [warn] " + $m) -ForegroundColor Yellow }

function Test-IsAdmin {
  try {
    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    $p = New-Object Security.Principal.WindowsPrincipal($id)
    return $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  } catch { return $false }
}

function Invoke-SelfElevate {
  $self = $PSCommandPath
  if ([string]::IsNullOrEmpty($self)) {
    $tmp = Join-Path $env:TEMP "cpab-install.ps1"
    Write-Host "Downloading installer script..."
    Invoke-WebRequest -UseBasicParsing -Uri ($RepoRawUrl + "/install.ps1") -OutFile $tmp
    $self = $tmp
  }
  $argList = @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", ("`"" + $self + "`""))
  foreach ($k in $script:BoundParams.Keys) {
    if ($k -eq "NoElevate") { continue }
    $v = $script:BoundParams[$k]
    if ($v -is [switch]) {
      if ($v.IsPresent) { $argList += ("-" + $k) }
    } else {
      $argList += ("-" + $k)
      $argList += ("`"" + [string]$v + "`"")
    }
  }
  if (-not ($script:BoundParams.Keys -contains "NoElevate")) { $argList += "-NoElevate" }
  Write-Host "Requesting administrator rights (UAC)..."
  $ps = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"
  $p = Start-Process -FilePath $ps -Verb RunAs -ArgumentList $argList -Wait -PassThru
  if ($PSCommandPath) { exit $p.ExitCode }
  return $p.ExitCode
}

if (-not $NoSystem -and -not (Test-IsAdmin) -and -not $NoElevate) {
  Invoke-SelfElevate
  return
}

$isAdmin = Test-IsAdmin
Write-Host ""
Write-Host "Creality Print AI Bridge - installer / updater" -ForegroundColor White
Write-Host ("Install dir: " + $InstallDir)

# ---------------------------------------------------------------- source files
function Resolve-Source {
  if ($SourceDir) {
    $s = (Resolve-Path -LiteralPath $SourceDir).Path
    if (Test-Path -LiteralPath (Join-Path $s "app\server.js")) { return @{ Root = $s; App = (Join-Path $s "app"); Temp = $null } }
    if (Test-Path -LiteralPath (Join-Path $s "server.js")) { return @{ Root = $s; App = $s; Temp = $null } }
    throw ("SourceDir does not contain app\server.js: " + $SourceDir)
  }
  $here = $PSScriptRoot
  if ($here -and (Test-Path -LiteralPath (Join-Path $here "app\server.js"))) {
    return @{ Root = $here; App = (Join-Path $here "app"); Temp = $null }
  }
  Write-Info "Downloading latest release archive..."
  $work = Join-Path $env:TEMP ("cpab-dl-" + [Guid]::NewGuid().ToString("N"))
  New-Item -ItemType Directory -Path $work -Force | Out-Null
  $zip = Join-Path $work "source.zip"
  $extract = Join-Path $work "src"
  Invoke-WebRequest -UseBasicParsing -Uri $RepoZipUrl -OutFile $zip
  Expand-Archive -LiteralPath $zip -DestinationPath $extract -Force
  $root = Get-ChildItem -LiteralPath $extract -Directory | Select-Object -First 1
  if (-not $root) { throw "Downloaded archive is empty" }
  $appDir = Join-Path $root.FullName "app"
  if (-not (Test-Path -LiteralPath (Join-Path $appDir "server.js"))) { throw "Archive does not contain app\server.js" }
  return @{ Root = $root.FullName; App = $appDir; Temp = $work }
}

function Copy-ChildItems([string]$SrcDir, [string]$DstDir, [string[]]$Exclude) {
  New-Item -ItemType Directory -Path $DstDir -Force | Out-Null
  Get-ChildItem -LiteralPath $SrcDir -Force | ForEach-Object {
    if ($Exclude -contains $_.Name) { return }
    $target = Join-Path $DstDir $_.Name
    if ($_.PSIsContainer) {
      New-Item -ItemType Directory -Path $target -Force | Out-Null
      Get-ChildItem -LiteralPath $_.FullName -Force | ForEach-Object {
        Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $target $_.Name) -Recurse -Force
      }
    } else {
      Copy-Item -LiteralPath $_.FullName -Destination $target -Force
    }
  }
}

function Copy-AppFiles([string]$SrcRoot, [string]$SrcApp, [string]$Dst) {
  Write-Step "Copying bridge files"
  New-Item -ItemType Directory -Path $Dst -Force | Out-Null
  $exclude = @("config.json", "config.json.bak", "data", "logs", "backup-shortcuts", "runtime", "node_modules", ".git")
  Copy-ChildItems -SrcDir $SrcApp -DstDir $Dst -Exclude $exclude
  foreach ($d in @("logs", "data", "backup-shortcuts")) {
    New-Item -ItemType Directory -Path (Join-Path $Dst $d) -Force | Out-Null
  }
  $cfg = Join-Path $Dst "config.json"
  if (-not (Test-Path -LiteralPath $cfg)) {
    $example = Join-Path $SrcApp "config.example.json"
    if (Test-Path -LiteralPath $example) {
      Copy-Item -LiteralPath $example -Destination $cfg -Force
      Write-Ok "created config.json from config.example.json"
    } else {
      Write-Info "config.json will be created by the bridge on first start"
    }
  } else {
    Write-Ok "existing config.json preserved (providers and keys kept)"
  }
  $readme = Join-Path $SrcRoot "README.md"
  if (Test-Path -LiteralPath $readme) {
    try { Copy-Item -LiteralPath $readme -Destination (Join-Path $Dst "README.md") -Force } catch {}
  }
  Write-Ok ("files copied to " + $Dst)
}

# ---------------------------------------------------------------- system tray helper
function Stop-Tray {
  Get-Process CrealityTray -ErrorAction SilentlyContinue | ForEach-Object {
    try { Stop-Process -Id $_.Id -Force -ErrorAction Stop } catch {}
  }
  Start-Sleep -Milliseconds 200
}

function Build-Tray([string]$Dst) {
  Write-Step "Building system tray helper"
  $srcDir = Join-Path $Dst "tray"
  $src = Join-Path $srcDir "CrealityTray.cs"
  $out = Join-Path $srcDir "CrealityTray.exe"
  if (-not (Test-Path -LiteralPath $src)) { Write-Info "CrealityTray.cs not found, skipping"; return }
  $csc = Join-Path $env:SystemRoot "Microsoft.NET\Framework64\v4.0.30319\csc.exe"
  if (-not (Test-Path -LiteralPath $csc)) { $csc = Join-Path $env:SystemRoot "Microsoft.NET\Framework\v4.0.30319\csc.exe" }
  if (-not (Test-Path -LiteralPath $csc)) { Write-Warn2 "csc.exe not found - tray helper will not be built"; return }
  try {
    $outArg = "/out:" + $out
    & $csc /nologo /target:winexe /codepage:65001 $outArg /r:System.Windows.Forms.dll /r:System.Drawing.dll $src | Out-Null
    if (Test-Path -LiteralPath $out) { Write-Ok "system tray helper built (tray\CrealityTray.exe)" }
    else { Write-Warn2 "system tray helper build failed" }
  } catch { Write-Warn2 ("tray helper build error: " + $_.Exception.Message) }
}

function Start-Tray([string]$Dst, [string]$Exe) {
  try {
    $trayExe = Join-Path $Dst "tray\CrealityTray.exe"
    if (-not (Test-Path -LiteralPath $trayExe)) { return }
    if (Get-Process CrealityTray -ErrorAction SilentlyContinue) { return }
    $trayArgs = @()
    if ($Exe) { $trayArgs += @("--exe", ("`"" + $Exe + "`"")) }
    Start-Process -FilePath $trayExe -ArgumentList $trayArgs -WorkingDirectory (Join-Path $Dst "tray") -WindowStyle Hidden
  } catch {}
}

# ---------------------------------------------------------------- node.js
function Get-NodeVersion([string]$exe) {
  try {
    $v = & $exe -p "process.versions.node" 2>$null
    if ($LASTEXITCODE -eq 0 -and $v) { return ([string]$v).Trim() }
  } catch {}
  return $null
}

function Find-NodeExe([string]$Dst) {
  $cands = @()
  $cands += (Join-Path $Dst "runtime\node\node.exe")
  if ($env:ProgramFiles) { $cands += (Join-Path $env:ProgramFiles "nodejs\node.exe") }
  if (${env:ProgramFiles(x86)}) { $cands += (Join-Path ${env:ProgramFiles(x86)} "nodejs\node.exe") }
  $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($cmd) { $cands += $cmd.Source }
  foreach ($c in $cands) {
    if ($c -and (Test-Path -LiteralPath $c)) {
      $v = Get-NodeVersion $c
      if ($v) {
        $major = 0
        try { $major = [int]($v.Split(".")[0]) } catch {}
        if ($major -ge 18) { return $c }
      }
    }
  }
  return $null
}

function Install-PortableNode([string]$Dst) {
  $nodeDir = Join-Path $Dst "runtime\node"
  $existing = Join-Path $nodeDir "node.exe"
  if (Test-Path -LiteralPath $existing) {
    $ev = Get-NodeVersion $existing
    if ($ev) {
      $maj = 0; try { $maj = [int]($ev.Split(".")[0]) } catch {}
      if ($maj -ge 18) { return $existing }
    }
  }
  Write-Info "Node.js 18+ not found - downloading portable Node.js LTS..."
  $url = $null
  $version = $null
  try {
    $idx = Invoke-RestMethod -UseBasicParsing -Uri "https://nodejs.org/dist/index.json" -TimeoutSec 25
    $entry = $idx | Where-Object { $_.lts -and ($_.files -contains "win-x64-zip") } | Select-Object -First 1
    if ($entry) {
      $version = [string]$entry.version
      $url = "https://nodejs.org/dist/$version/node-$version-win-x64.zip"
    }
  } catch {}
  if (-not $url) {
    $version = "v22.12.0"
    $url = "https://nodejs.org/dist/v22.12.0/node-v22.12.0-win-x64.zip"
  }
  $work = Join-Path $env:TEMP ("cpab-node-" + [Guid]::NewGuid().ToString("N"))
  New-Item -ItemType Directory -Path $work -Force | Out-Null
  try {
    $zip = Join-Path $work "node.zip"
    Write-Info ("downloading " + $url)
    Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $zip
    $x = Join-Path $work "x"
    Expand-Archive -LiteralPath $zip -DestinationPath $x -Force
    $inner = Get-ChildItem -LiteralPath $x -Directory | Select-Object -First 1
    if (-not $inner) { throw "Node archive is empty" }
    $runtimeDir = Join-Path $Dst "runtime"
    New-Item -ItemType Directory -Path $runtimeDir -Force | Out-Null
    if (Test-Path -LiteralPath $nodeDir) { Remove-Item -LiteralPath $nodeDir -Recurse -Force -ErrorAction SilentlyContinue }
    Move-Item -LiteralPath $inner.FullName -Destination $nodeDir
  } finally {
    try { Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue } catch {}
  }
  if (-not (Test-Path -LiteralPath $existing)) { throw "Portable Node.js install failed" }
  return $existing
}

function Ensure-Node([string]$Dst) {
  Write-Step "Checking Node.js"
  $node = Find-NodeExe $Dst
  if ($node) {
    Write-Ok ("using Node.js " + (Get-NodeVersion $node) + " (" + $node + ")")
    return $node
  }
  $node = Install-PortableNode $Dst
  Write-Ok ("portable Node.js installed: " + (Get-NodeVersion $node) + " (" + $node + ")")
  return $node
}

# ---------------------------------------------------------------- Creality Print detection
function Find-CrealityExe([string]$Dst) {
  $cands = @()
  if ($env:CREALITY_PRINT_EXE) { $cands += $env:CREALITY_PRINT_EXE }
  try {
    $cfgPath = Join-Path $Dst "config.json"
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

# ---------------------------------------------------------------- system integration
function Set-HostsEntry {
  Write-Step "Configuring hosts"
  $hosts = Join-Path $env:SystemRoot "System32\drivers\etc\hosts"
  $bak = Join-Path $InstallDir "backup-shortcuts\hosts.bak"
  if (-not (Test-Path -LiteralPath $bak)) {
    try { Copy-Item -LiteralPath $hosts -Destination $bak -Force } catch {}
  }
  $lines = @()
  try { $lines = @(Get-Content -LiteralPath $hosts -ErrorAction SilentlyContinue) } catch {}
  $hasOurLine = $false
  $changed = $false
  for ($i = 0; $i -lt $lines.Count; $i++) {
    $line = [string]$lines[$i]
    if ($line -match '(?i)^\s*127\.0\.0\.1\s+cxagent\.crealitycloud\.com\s*$') { $hasOurLine = $true; continue }
    if ($line -match '(?i)cxagent\.crealitycloud\.com' -and $line -notmatch '^\s*#') {
      $lines[$i] = "# [CPAB] " + $line
      $changed = $true
    }
  }
  if (-not $hasOurLine) {
    $lines += ""
    $lines += "# Creality Print AI Bridge (local)"
    $lines += "127.0.0.1 cxagent.crealitycloud.com"
    $changed = $true
  }
  if ($changed) {
    Set-Content -LiteralPath $hosts -Value $lines
    Write-Ok "hosts: 127.0.0.1 cxagent.crealitycloud.com"
  } else {
    Write-Ok "hosts: already configured"
  }
}

function Add-CertTrust {
  Write-Step "Trusting local certificate"
  $crt = Join-Path $InstallDir "certs\server.crt"
  if (-not (Test-Path -LiteralPath $crt)) { Write-Warn2 "certs\server.crt not found, skipping"; return }
  try {
    $cert = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2($crt)
    $store = New-Object System.Security.Cryptography.X509Certificates.X509Store("Root", "LocalMachine")
    $store.Open("ReadWrite")
    try {
      $exists = $false
      foreach ($c in $store.Certificates) { if ($c.Thumbprint -eq $cert.Thumbprint) { $exists = $true; break } }
      if (-not $exists) { $store.Add($cert); Write-Ok ("certificate added to LocalMachine\Root (" + $cert.Thumbprint + ")") }
      else { Write-Ok "certificate already trusted" }
    } finally { $store.Close() }
  } catch {
    Write-Warn2 ("could not trust certificate: " + $_.Exception.Message)
  }
}

function Set-RunKey {
  Write-Step "Configuring autostart"
  try {
    $runKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run"
    if (-not (Test-Path $runKey)) { New-Item -Path $runKey -Force | Out-Null }
    $cmd = 'powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + (Join-Path $InstallDir "start-bridge.ps1") + '"'
    Set-ItemProperty -Path $runKey -Name "CrealityPrintAIBridge" -Value $cmd
    Write-Ok "HKCU\Run\CrealityPrintAIBridge"
  } catch { Write-Warn2 ("could not set HKCU Run: " + $_.Exception.Message) }
}

function Get-OurShortcuts([string]$Folder) {
  $res = @()
  if (-not (Test-Path -LiteralPath $Folder)) { return $res }
  $sh = New-Object -ComObject WScript.Shell
  Get-ChildItem -LiteralPath $Folder -Filter *.lnk -ErrorAction SilentlyContinue | ForEach-Object {
    try {
      $l = $sh.CreateShortcut($_.FullName)
      if ($l.Arguments -and ($l.Arguments -like "*launch-creality-ai.ps1*")) { $res += $_ }
    } catch {}
  }
  return $res
}

function Set-ShortcutFile([string]$LnkPath, [string]$Exe) {
  $sh = New-Object -ComObject WScript.Shell
  $sc = $sh.CreateShortcut($LnkPath)
  $ps = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"
  $sc.TargetPath = $ps
  $sc.Arguments = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + (Join-Path $InstallDir "launch-creality-ai.ps1") + '"'
  $sc.WorkingDirectory = $InstallDir
  if ($Exe -and (Test-Path -LiteralPath $Exe)) { $sc.IconLocation = ($Exe + ",0") } else { $sc.IconLocation = ($ps + ",0") }
  $sc.Description = "Creality Print with local AI Bridge"
  $sc.Save()
}

function Get-UserDesktop {
  try { return [Environment]::GetFolderPath("Desktop") } catch { return (Join-Path $env:USERPROFILE "Desktop") }
}
function Get-UserStartPrograms {
  try { return [Environment]::GetFolderPath("Programs") } catch { return (Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs") }
}

function Refresh-ShellIcons {
  try {
    $sig = '[DllImport("shell32.dll")] public static extern void SHChangeNotify(int eventId, int flags, IntPtr item1, IntPtr item2);'
    $type = Add-Type -MemberDefinition $sig -Name CpabShellNotify -Namespace Win32 -PassThru -ErrorAction SilentlyContinue
    if ($type) { $type::SHChangeNotify(0x08000000, 0x0000, [IntPtr]::Zero, [IntPtr]::Zero) }
  } catch {}
  try {
    $ie = Join-Path $env:SystemRoot "System32\ie4uinit.exe"
    if (Test-Path -LiteralPath $ie) { Start-Process -FilePath $ie -ArgumentList "-show" -WindowStyle Hidden -Wait -ErrorAction SilentlyContinue }
  } catch {}
}

function Set-Shortcuts([string]$Exe) {
  Write-Step "Creating shortcuts"
  $desktop = Get-UserDesktop
  $programs = Get-UserStartPrograms
  if (-not $NoDesktopShortcut -and $desktop -and (Test-Path -LiteralPath $desktop)) {
    $ours = @(Get-OurShortcuts $desktop)
    if ($ours.Count -gt 0) {
      foreach ($s in $ours) { Set-ShortcutFile $s.FullName $Exe; Write-Ok ("updated desktop shortcut: " + $s.Name) }
    } else {
      $p = Join-Path $desktop "Creality Print (AI Bridge).lnk"
      Set-ShortcutFile $p $Exe
      Write-Ok ("desktop shortcut: " + $p)
    }
  }
  if (-not $NoStartMenuShortcut -and $programs -and (Test-Path -LiteralPath $programs)) {
    $ours = @(Get-OurShortcuts $programs)
    if ($ours.Count -gt 0) {
      foreach ($s in $ours) { Set-ShortcutFile $s.FullName $Exe; Write-Ok ("updated Start Menu shortcut: " + $s.Name) }
    } else {
      $p = Join-Path $programs "Creality Print (AI Bridge).lnk"
      Set-ShortcutFile $p $Exe
      Write-Ok ("Start Menu shortcut: " + $p)
    }
  }
  Refresh-ShellIcons
}

function Remove-StockShortcuts {
  if ($KeepStockShortcuts) { Write-Info "stock Creality shortcuts kept (-KeepStockShortcuts)"; return }
  Write-Step "Replacing stock Creality Print shortcuts (one launcher)"
  $backup = Join-Path $InstallDir "backup-shortcuts"
  New-Item -ItemType Directory -Path $backup -Force | Out-Null
  $sh = New-Object -ComObject WScript.Shell
  function Test-StockShortcut([string]$Path) {
    try {
      $n = [IO.Path]::GetFileNameWithoutExtension($Path)
      if ($n -notmatch '(?i)^Creality Print') { return $false }
      $l = $sh.CreateShortcut($Path)
      if ($l.Arguments -and ($l.Arguments -like "*launch-creality-ai.ps1*")) { return $false }
      return $true
    } catch { return $true }
  }
  $pub = Join-Path $env:PUBLIC "Desktop"
  if (Test-Path -LiteralPath $pub) {
    Get-ChildItem -LiteralPath $pub -Filter "Creality Print*.lnk" -ErrorAction SilentlyContinue | ForEach-Object {
      if (Test-StockShortcut $_.FullName) {
        try {
          $bk = Join-Path $backup ($_.Name)
          if (-not (Test-Path -LiteralPath $bk)) { Copy-Item -LiteralPath $_.FullName -Destination $bk -Force }
          Remove-Item -LiteralPath $_.FullName -Force
          Write-Ok ("removed stock shortcut: " + $_.Name + " (backup kept)")
        } catch { Write-Warn2 ("could not remove " + $_.FullName + ": " + $_.Exception.Message) }
      }
    }
  }
  $pmRoot = Join-Path $env:ProgramData "Microsoft\Windows\Start Menu\Programs"
  if (Test-Path -LiteralPath $pmRoot) {
    Get-ChildItem -LiteralPath $pmRoot -Filter "Creality Print*.lnk" -ErrorAction SilentlyContinue | ForEach-Object {
      if (Test-StockShortcut $_.FullName) {
        try {
          $bk = Join-Path $backup ($_.Name)
          if (-not (Test-Path -LiteralPath $bk)) { Copy-Item -LiteralPath $_.FullName -Destination $bk -Force }
          Remove-Item -LiteralPath $_.FullName -Force
          Write-Ok ("removed stock Start Menu shortcut: " + $_.Name + " (backup kept)")
        } catch { Write-Warn2 ("could not remove " + $_.FullName + ": " + $_.Exception.Message) }
      }
    }
    $pmDir = Join-Path $pmRoot "Creality Print"
    if (Test-Path -LiteralPath $pmDir) {
      try {
        $bkDir = Join-Path $backup "StartMenu-CrealityPrint"
        if (-not (Test-Path -LiteralPath $bkDir)) { Copy-Item -LiteralPath $pmDir -Destination $bkDir -Recurse -Force -ErrorAction SilentlyContinue }
        Remove-Item -LiteralPath $pmDir -Recurse -Force
        Write-Ok "removed stock Start Menu folder: Creality Print (backup kept)"
      } catch { Write-Warn2 ("could not remove folder " + $pmDir + ": " + $_.Exception.Message) }
    }
  }
}

function Stop-Bridge([string]$Dst) {
  $port = 8787
  try {
    $cfgPath = Join-Path $Dst "config.json"
    if (Test-Path -LiteralPath $cfgPath) {
      $c = Get-Content -LiteralPath $cfgPath -Raw | ConvertFrom-Json
      if ($c.settingsPort) { $port = [int]$c.settingsPort }
    }
  } catch {}
  $pids = @()
  try {
    Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue | ForEach-Object {
      if ($_.OwningProcess -gt 0) { $pids += [int]$_.OwningProcess }
    }
  } catch {}
  try {
    Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue | ForEach-Object {
      if ($_.CommandLine -and ($_.CommandLine -like "*$Dst\server.js*")) { $pids += [int]$_.ProcessId }
    }
  } catch {}
  $pids = $pids | Select-Object -Unique
  foreach ($p in $pids) {
    try { Stop-Process -Id $p -Force -ErrorAction Stop; Write-Info ("stopped bridge pid " + $p) } catch {}
  }
  if ($pids.Count -gt 0) { Start-Sleep -Milliseconds 600 }
}

function Get-BridgeHealth([string]$Dst) {
  $port = 8787
  try {
    $cfgPath = Join-Path $Dst "config.json"
    if (Test-Path -LiteralPath $cfgPath) {
      $c = Get-Content -LiteralPath $cfgPath -Raw | ConvertFrom-Json
      if ($c.settingsPort) { $port = [int]$c.settingsPort }
    }
  } catch {}
  try {
    $r = Invoke-WebRequest -UseBasicParsing -Uri ("http://127.0.0.1:" + $port + "/health") -TimeoutSec 2
    if ($r.StatusCode -eq 200) { return [string]$r.Content }
  } catch {}
  return ""
}

# ---------------------------------------------------------------- main
$downloadTemp = $null
try {
  $src = Resolve-Source
  $downloadTemp = $src.Temp
  Stop-Tray
  Copy-AppFiles -SrcRoot $src.Root -SrcApp $src.App -Dst $InstallDir
  Build-Tray -Dst $InstallDir
  $nodeExe = Ensure-Node -Dst $InstallDir
  $crealityExe = Find-CrealityExe -Dst $InstallDir
  if ($crealityExe) { Write-Info ("Creality Print: " + $crealityExe) }
  else { Write-Warn2 "Creality Print was not found - install it and run this installer again (or use the shortcut after installing)" }

  if (-not $NoSystem) {
    if (-not $isAdmin) { Write-Warn2 "not running as administrator: hosts / certificate / autostart were not changed" }
    else {
      Set-HostsEntry
      Add-CertTrust
      Set-RunKey
      Set-Shortcuts -Exe $crealityExe
      Remove-StockShortcuts
    }
  } else {
    Write-Info "system integration skipped (-NoSystem)"
  }

  if (-not $SkipBridgeRestart) {
    Write-Step "Restarting bridge"
    Stop-Bridge -Dst $InstallDir
    & (Join-Path $InstallDir "start-bridge.ps1")
    $health = Get-BridgeHealth -Dst $InstallDir
    if ($health) { Write-Ok ("bridge is running: " + $health) }
    else { Write-Warn2 "bridge did not respond on /health - check logs\bridge.log"; throw "bridge failed to start" }
  } else {
    Write-Info "bridge restart skipped (-SkipBridgeRestart)"
  }

  if (Get-Process CrealityPrint -ErrorAction SilentlyContinue) {
    Start-Tray -Dst $InstallDir -Exe $crealityExe
  }

  Write-Host ""
  Write-Host "============================================================" -ForegroundColor Green
  Write-Host " Creality Print AI Bridge is installed / updated" -ForegroundColor Green
  Write-Host "============================================================" -ForegroundColor Green
  Write-Host (" Install dir : " + $InstallDir)
  Write-Host (" Node.js     : " + (Get-NodeVersion $nodeExe) + " (" + $nodeExe + ")")
  if ($crealityExe) { Write-Host (" Creality    : " + $crealityExe) }
  Write-Host ""
  Write-Host " Next steps:"
  Write-Host "   1. Launch Creality Print from the desktop shortcut."
  Write-Host "      (If Creality Print is already open, reload the AI panel:"
  Write-Host "       open 'Providers' settings and click 'Save all', or restart the app.)"
  Write-Host "   2. In the AI panel click the Providers button and add an"
  Write-Host "      OpenAI-compatible provider (Ollama / LM Studio / llama.cpp / OpenRouter / DeepSeek)."
  Write-Host "   3. Write a request in the chat - the agent can control the scene and print settings."
  Write-Host ""
  Write-Host " Re-run this installer after a Creality Print update: your config.json is kept."
  if ($PSCommandPath) { exit 0 }
  return
} catch {
  Write-Host ""
  Write-Host ("INSTALL FAILED: " + $_.Exception.Message) -ForegroundColor Red
  if ($PSCommandPath) { exit 1 }
  return
} finally {
  if ($downloadTemp) { try { Remove-Item -LiteralPath $downloadTemp -Recurse -Force -ErrorAction SilentlyContinue } catch {} }
}
