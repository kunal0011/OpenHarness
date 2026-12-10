$ErrorActionPreference = "Stop"

$Repo = if ($env:HARNESS_REPO) { $env:HARNESS_REPO } else { "kunal0011/harness" }
$Version = if ($env:HARNESS_VERSION) { $env:HARNESS_VERSION } else { "" }
$InstallDir = if ($env:HARNESS_INSTALL_DIR) {
  $env:HARNESS_INSTALL_DIR
} else {
  Join-Path $env:LOCALAPPDATA "Harness\bin"
}

$Arch = try {
  [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString().ToUpperInvariant()
} catch {
  $env:PROCESSOR_ARCHITECTURE.ToUpperInvariant()
}

switch ($Arch) {
  { $_ -in @("X64", "AMD64") } { $NormalizedArch = "x64" }
  { $_ -in @("ARM64") } { $NormalizedArch = "arm64" }
  default { throw "Unsupported Windows architecture: $Arch" }
}

$AssetName = "harness-windows-$NormalizedArch.exe"

if ($Version) {
  $Tag = if ($Version.StartsWith("v")) { $Version } else { "v$Version" }
  $BaseUrl = "https://github.com/$Repo/releases/download/$Tag"
} else {
  $BaseUrl = "https://github.com/$Repo/releases/latest/download"
}

$TempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("harness-install-" + [System.Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $TempDir -Force | Out-Null

try {
  $SumsPath = Join-Path $TempDir "SHA256SUMS.txt"
  $BinTempPath = Join-Path $TempDir $AssetName

  Write-Host "Downloading $AssetName from $BaseUrl..."
  Invoke-WebRequest -UseBasicParsing -Uri "$BaseUrl/SHA256SUMS.txt" -OutFile $SumsPath
  Invoke-WebRequest -UseBasicParsing -Uri "$BaseUrl/$AssetName" -OutFile $BinTempPath

  $ExpectedHash = $null
  foreach ($Line in Get-Content -Path $SumsPath) {
    $Trimmed = $Line.Trim()
    if ($Trimmed -match "^([a-fA-F0-9]{64})\s+\*?(.+)$") {
      $CandidateHash = $Matches[1].ToLowerInvariant()
      $CandidateName = ($Matches[2].Trim() -replace "^\./", "").Split("/")[-1]
      if ($CandidateName -eq $AssetName) {
        $ExpectedHash = $CandidateHash
        break
      }
    }
  }

  if (-not $ExpectedHash) {
    throw "Checksum entry for '$AssetName' not found in SHA256SUMS.txt"
  }

  $ActualHash = (Get-FileHash -Path $BinTempPath -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($ActualHash -ne $ExpectedHash) {
    throw "SHA-256 checksum mismatch for ${AssetName}: expected $ExpectedHash, got $ActualHash"
  }

  New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
  $TargetPath = Join-Path $InstallDir "harness.exe"
  $StagedPath = Join-Path $InstallDir (".harness-install-" + [System.Guid]::NewGuid().ToString("N") + ".exe")
  Copy-Item -Path $BinTempPath -Destination $StagedPath -Force
  Move-Item -Path $StagedPath -Destination $TargetPath -Force

  $CurrentUserPath = [Environment]::GetEnvironmentVariable("Path", "User")
  $PathEntries = if ($CurrentUserPath) {
    $CurrentUserPath.Split(";") | Where-Object { $_ -and $_.Trim() -ne "" }
  } else {
    @()
  }

  if (-not ($PathEntries | Where-Object { $_.TrimEnd("\") -ieq $InstallDir.TrimEnd("\") })) {
    $UpdatedPath = ($PathEntries + $InstallDir) -join ";"
    [Environment]::SetEnvironmentVariable("Path", $UpdatedPath, "User")
    $env:Path = "$env:Path;$InstallDir"
    Write-Host "Added $InstallDir to User PATH."
  }

  Write-Host "Installed verified harness ($AssetName) to $TargetPath"
} finally {
  if (Test-Path $TempDir) {
    Remove-Item -Path $TempDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}
