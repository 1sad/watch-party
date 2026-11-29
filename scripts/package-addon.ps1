# Packages the built add-on into the files a friend installs from (T222, ADR-057, D14).
#
#   npm run addon:package
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/package-addon.ps1
#
# It builds nothing: `npm run addon` writes extension/dist/chrome/ and
# extension/dist/firefox/, and this reads those two folders. It writes into
# release/ (git-ignored), which is where the owner attaches things from:
#
#   watchparty-addon-<version>-chrome.zip   unzip it, then Load unpacked in Chrome - nothing else
#   watchparty-addon-<version>-firefox.zip  the file the owner submits to Mozilla; the signed .xpi comes back
#   install-addon.md, images/               a copy of docs/install-addon.md and its pictures, so a friend
#                                           who cannot read this repo has the guide beside the zip (D14)
#
# The version is package.json's - the same number scripts/build-addon.mjs stamps into both manifests and
# both bundles, so the zip, the manifest a browser reads and the app are one number.
#
# It refuses, one line on stderr and exit 2, when a bundle folder or one of its five files is missing
# (run `npm run addon` first) and when docs/install-addon.md is missing.
#
# The zips are written entry by entry through System.IO.Compression, with '/'-separated names, rather than
# through Compress-Archive: Windows PowerShell 5.1's Compress-Archive writes a '\' into each entry name,
# and a downloaded file that other systems unzip must not carry backslashes. No package is added - this is
# the API Compress-Archive itself wraps (AGENTS.md rule 5 is untouched).
#
# Every zip's own entry list is read back from the finished file and printed beside its size, so "the
# five files sit at the root of the zip" is measured rather than assumed.
#
# It signs nothing, uploads nothing and attaches nothing: the Mozilla account is the owner's and the
# release is the owner's call (D14, AGENTS.md rule 11). The last line it prints says so.

param()

$ErrorActionPreference = 'Stop'

function Stop-WithLine([string]$message) {
  [Console]::Error.WriteLine("package-addon: $message")
  exit 2
}

# Backslashes to forward slashes, and the repo root dropped: the printed paths read the way a caller
# types them. Not [System.IO.Path]::GetRelativePath, which Windows PowerShell 5.1's .NET does not have.
function Show-Path([string]$exact) {
  $relative = $exact
  if ($relative.StartsWith($root, [System.StringComparison]::OrdinalIgnoreCase)) {
    $relative = $relative.Substring($root.Length)
  }
  return ($relative.TrimStart([char]'\') -split '\\') -join '/'
}

$root = Split-Path -Parent $PSScriptRoot
$release = Join-Path $root 'release'
$version = $null
try { $version = (Get-Content -Raw -LiteralPath (Join-Path $root 'package.json') | ConvertFrom-Json).version }
catch { Stop-WithLine "package.json is not readable JSON - nothing packaged" }
if ([string]::IsNullOrWhiteSpace($version)) { Stop-WithLine "package.json carries no version - nothing packaged" }

# The five files each bundle must hold - the toolbar card's page and its script are two of them
# (T254) - and the two bundles.
$files = @('manifest.json', 'content.js', 'background.js', 'popup.html', 'popup.js')
$bundles = @(
  @{ browser = 'chrome'; folder = 'extension\dist\chrome' },
  @{ browser = 'firefox'; folder = 'extension\dist\firefox' }
)

try {
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  Add-Type -AssemblyName System.IO.Compression
} catch {
  Stop-WithLine "System.IO.Compression is not loadable here ($($_.Exception.Message)) - run this in a normal PowerShell"
}

# Before anything is written: both bundles and the guide, or one line naming what is missing.
$sources = @()
foreach ($bundle in $bundles) {
  $folder = Join-Path $root $bundle.folder
  if (-not (Test-Path -LiteralPath $folder -PathType Container)) {
    Stop-WithLine "$($bundle.folder) is missing - run 'npm run addon' first"
  }
  foreach ($file in $files) {
    if (-not (Test-Path -LiteralPath (Join-Path $folder $file) -PathType Leaf)) {
      Stop-WithLine "$($bundle.folder)\$file is missing - run 'npm run addon' first"
    }
  }
  $sources += [pscustomobject]@{ browser = $bundle.browser; folder = $folder }
}
$guideSource = Join-Path $root 'docs\install-addon.md'
if (-not (Test-Path -LiteralPath $guideSource -PathType Leaf)) {
  Stop-WithLine "docs/install-addon.md is missing - nothing packaged"
}
$imagesSource = Join-Path $root 'docs\images'

if (-not (Test-Path -LiteralPath $release -PathType Container)) {
  New-Item -ItemType Directory -Path $release -Force | Out-Null
}

function Write-BundleZip([string]$folder, [string]$destination) {
  if (Test-Path -LiteralPath $destination) { Remove-Item -LiteralPath $destination -Force }
  $zip = [System.IO.Compression.ZipFile]::Open($destination, [System.IO.Compression.ZipArchiveMode]::Create)
  try {
    foreach ($name in (Get-ChildItem -LiteralPath $folder -File | Sort-Object Name | Select-Object -ExpandProperty Name)) {
      $entry = $zip.CreateEntry($name, [System.IO.Compression.CompressionLevel]::Optimal)
      $from = [System.IO.File]::OpenRead((Join-Path $folder $name))
      try {
        $to = $entry.Open()
        try { $from.CopyTo($to) } finally { $to.Dispose() }
      } finally { $from.Dispose() }
    }
  } finally { $zip.Dispose() }
}

function Read-ZipListing([string]$path) {
  $zip = [System.IO.Compression.ZipFile]::OpenRead($path)
  try { return @($zip.Entries | ForEach-Object { $_.FullName }) } finally { $zip.Dispose() }
}

$written = @()
foreach ($source in $sources) {
  $destination = Join-Path $release "watchparty-addon-$version-$($source.browser).zip"
  Write-BundleZip -folder $source.folder -destination $destination

  $entries = Read-ZipListing -path $destination
  $size = (Get-Item -LiteralPath $destination).Length
  Write-Output ("{0}: {1} {2} bytes" -f $source.browser, (Show-Path $destination), $size.ToString('N0'))
  Write-Output ("  entries at its root: {0}" -f ($entries -join ' '))

  # A separator in an entry name means the three files did not land at the root, which is what
  # Load unpacked and Mozilla both read; that is a fault here, not a fault of the caller.
  $misplaced = @($entries | Where-Object { $_.Contains('/') -or $_.Contains('\') })
  if ($misplaced.Count -gt 0) {
    Stop-WithLine "the entries are not at the root: $($misplaced -join ' ') - nothing further packaged"
  }
  foreach ($file in $files) {
    if ($entries -notcontains $file) {
      Stop-WithLine "$(Show-Path $destination) does not hold $file at its root"
    }
  }
  $written += $destination
}

# The guide and its pictures, beside the zips: D14's shape, because release/ is what the owner
# attaches from and a friend cannot read a private repo. The copy keeps the same relative
# `images/...` references the committed one uses.
$guideTarget = Join-Path $release 'install-addon.md'
Copy-Item -LiteralPath $guideSource -Destination $guideTarget -Force
Write-Output ("guide: {0} {1} bytes" -f (Show-Path $guideTarget), (Get-Item -LiteralPath $guideTarget).Length.ToString('N0'))

if (Test-Path -LiteralPath $imagesSource -PathType Container) {
  $imagesTarget = Join-Path $release 'images'
  # Emptied first, because a second run would otherwise copy the folder into itself.
  if (Test-Path -LiteralPath $imagesTarget) { Remove-Item -LiteralPath $imagesTarget -Recurse -Force }
  Copy-Item -LiteralPath $imagesSource -Destination $imagesTarget -Recurse -Force
  $pictures = @(Get-ChildItem -LiteralPath $imagesTarget -File)
  Write-Output ("images: {0} {1} files: {2}" -f (Show-Path $imagesTarget), $pictures.Count, (($pictures.Name | Sort-Object) -join ' '))
}

Write-Output ("version: {0} (package.json), stamped into both manifests by npm run addon" -f $version)
Write-Output "next: signing and attaching are the owner's - nothing was uploaded or attached here (D14, AGENTS.md rule 11)"
