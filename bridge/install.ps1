# Installs the cswap bridge native messaging host for Chrome, Chromium and Brave
# on Windows (per-user, no admin). -Uninstall removes it.
#
#   powershell -ExecutionPolicy Bypass -File bridge\install.ps1 [-ExtensionId ID,...] [-Uninstall]
param(
  [string[]]$ExtensionId = @(),
  [switch]$Uninstall
)
# Every copy of Lockstep (lib/ids.js has the same list): GitHub, then the Chrome Web Store.
$GitHubId = "gnchncfdfflcghlhhccjdlgjkmjfgcba"
$StoreId = "edkkekeommhnneecpbpmkbegggemifmb" # Chrome Web Store
$ExtensionIds = @($GitHubId) + @($StoreId | Where-Object { $_ }) + $ExtensionId
foreach ($id in $ExtensionIds) {
  if ($id -notmatch '^[a-p]{32}$') { throw "not an extension ID: $id" }
}
$ErrorActionPreference = "Stop"

$HostName = "io.github.graymansam.lockstep"
$OldHostName = "com.claude_account_switcher.cswap_bridge"

$Share = Join-Path $env:LOCALAPPDATA "lockstep"
$RegRoots = @(
  "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$HostName",
  "HKCU:\Software\Chromium\NativeMessagingHosts\$HostName",
  "HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\$HostName"
)

# The bridge as it was registered before the Lockstep name.
$OldShare = Join-Path $env:LOCALAPPDATA "claude-account-switcher"
foreach ($key in ($RegRoots | ForEach-Object { $_.Replace($HostName, $OldHostName) })) {
  if (Test-Path $key) { Remove-Item $key -Recurse -Force }
}
if (Test-Path $OldShare) { Remove-Item $OldShare -Recurse -Force }

if ($Uninstall) {
  foreach ($key in $RegRoots) { if (Test-Path $key) { Remove-Item $key -Recurse -Force } }
  if (Test-Path $Share) { Remove-Item $Share -Recurse -Force }
  Write-Host "Removed the cswap bridge."
  exit 0
}

$Python = (Get-Command python -ErrorAction SilentlyContinue).Source
if (-not $Python) { $Python = (Get-Command py -ErrorAction SilentlyContinue).Source }
if (-not $Python) { throw "Python 3 not found on PATH." }
$Cswap = (Get-Command cswap -ErrorAction SilentlyContinue).Source
$FirstChair = (Get-Command firstchair -ErrorAction SilentlyContinue).Source  # optional

New-Item -ItemType Directory -Force -Path $Share | Out-Null
Copy-Item (Join-Path $PSScriptRoot "cswap_bridge.py") (Join-Path $Share "cswap_bridge.py") -Force

# Chrome on Windows launches the host through cmd, so a .bat launcher pins the
# interpreter and cswap path.
$Launcher = Join-Path $Share "cswap-bridge.bat"
$lines = @("@echo off")
if ($Cswap) { $lines += "set `"CSWAP_BIN=$Cswap`"" }
if ($FirstChair) { $lines += "set `"FIRSTCHAIR_BIN=$FirstChair`"" }
$lines += "`"$Python`" -I `"$(Join-Path $Share 'cswap_bridge.py')`" %*"
Set-Content -Path $Launcher -Value $lines -Encoding ASCII

$ManifestPath = Join-Path $Share "$HostName.json"
@{
  name = $HostName
  description = "cswap bridge for Lockstep"
  path = $Launcher
  type = "stdio"
  allowed_origins = @($ExtensionIds | ForEach-Object { "chrome-extension://$_/" })
} | ConvertTo-Json | Set-Content -Path $ManifestPath -Encoding UTF8

foreach ($key in $RegRoots) {
  New-Item -Path $key -Force | Out-Null
  Set-ItemProperty -Path $key -Name "(default)" -Value $ManifestPath
  Write-Host "  $key"
}
Write-Host "Installed the cswap bridge for Lockstep $($ExtensionIds -join ', ')."
Write-Host "Reload the extension (or restart the browser) to connect."
