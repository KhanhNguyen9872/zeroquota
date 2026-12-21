param(
  [switch]$Portable,
  [switch]$Silent,
  [string]$InstallDir = "$env:LOCALAPPDATA\Programs\ZeroQuota"
)

$ErrorActionPreference = "Stop"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$Repo = "KhanhNguyen9872/zeroquota"

$OsArch = try {
  [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString().ToLower()
} catch {
  $env:PROCESSOR_ARCHITECTURE.ToLower()
}

$ArchKey = switch ($OsArch) {
  "arm64" { "arm64" }
  "aarch64" { "arm64" }
  "x86" { "x86" }
  default { "x64" }
}

Write-Host "[ZeroQuota] Detected Windows architecture: $ArchKey" -ForegroundColor Cyan
Write-Host "[ZeroQuota] Fetching latest release from $Repo..." -ForegroundColor Cyan
$Headers = @{
  "User-Agent" = "ZeroQuota-Installer"
  "Accept"     = "application/vnd.github+json"
}

try {
  $Release = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases/latest" -Headers $Headers
} catch {
  $List = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases?per_page=1" -Headers $Headers
  $Release = $List | Select-Object -First 1
}

if (-not $Release) {
  throw "No releases found for $Repo."
}

$Version = $Release.tag_name
Write-Host "[ZeroQuota] Latest version: $Version" -ForegroundColor Green

$ArchPattern = switch ($ArchKey) {
  "arm64" { "(arm64|aarch64)" }
  "x86" { "([_-]x86|i686|win32)" }
  default { "(x64|x86_64|amd64)" }
}

$Asset = $null
if ($Portable) {
  $Asset = $Release.assets | Where-Object { $_.name -match "$ArchPattern.*portable\.zip$" } | Select-Object -First 1
} else {
  $Asset = $Release.assets | Where-Object { $_.name -match "$ArchPattern.*-setup\.exe$" } | Select-Object -First 1
  if (-not $Asset) {
    $Asset = $Release.assets | Where-Object { $_.name -match "$ArchPattern.*\.exe$" } | Select-Object -First 1
  }
  if (-not $Asset) {
    $Asset = $Release.assets | Where-Object { $_.name -match "$ArchPattern.*\.msi$" } | Select-Object -First 1
  }
}

if (-not $Asset) {
  throw "No compatible Windows ($ArchKey) asset found in release $Version."
}

$TmpDir = Join-Path $env:TEMP "zeroquota-install"
New-Item -ItemType Directory -Force -Path $TmpDir | Out-Null
$OutFile = Join-Path $TmpDir $Asset.name

Write-Host "[ZeroQuota] Downloading $($Asset.name) ($([math]::Round($Asset.size / 1MB, 2)) MB)..." -ForegroundColor Cyan
Invoke-WebRequest -Uri $Asset.browser_download_url -OutFile $OutFile -UseBasicParsing

if ($Portable) {
  Write-Host "[ZeroQuota] Extracting portable build to $InstallDir..." -ForegroundColor Cyan
  New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
  Expand-Archive -Path $OutFile -DestinationPath $InstallDir -Force
  Write-Host "[ZeroQuota] Installed to $InstallDir\zeroquota.exe" -ForegroundColor Green
  exit 0
}

Write-Host "[ZeroQuota] Launching installer..." -ForegroundColor Cyan
if ($Asset.name.ToLower().EndsWith(".msi")) {
  $MsiArgs = @("/i", "`"$OutFile`"")
  if ($Silent) { $MsiArgs += "/qn" }
  Start-Process -FilePath "msiexec.exe" -ArgumentList $MsiArgs -Wait
} else {
  if ($Silent) {
    Start-Process -FilePath $OutFile -ArgumentList "/S" -Wait
  } else {
    Start-Process -FilePath $OutFile -Wait
  }
}

Write-Host "[ZeroQuota] Installation complete ($Version, $ArchKey)!" -ForegroundColor Green
