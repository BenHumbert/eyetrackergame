<#
  verify-deps.ps1 — Re-checks that the vendored MediaPipe files are byte-for-byte
  the ones vendor-deps.ps1 downloaded and verified (tamper detection), and runs a
  fresh Microsoft Defender scan. Run this any time, and in CI.

      powershell -ExecutionPolicy Bypass -File .\verify-deps.ps1

  Exit codes:  0 = OK   1 = manifest/file missing   2 = hash mismatch (tampered)
               3 = Defender flagged a threat
#>
param([switch]$SkipScan)

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$vendor = Join-Path $root 'vendor\mediapipe'
$manifestPath = Join-Path $vendor 'checksums.json'

Write-Host ""
Write-Host "  EyeScore — verifying vendored dependencies" -ForegroundColor Cyan

if (-not (Test-Path $manifestPath)) {
  Write-Host "  ✖ No checksums.json found. Run vendor-deps.ps1 first." -ForegroundColor Red
  exit 1
}

$manifest = Get-Content -Raw -Path $manifestPath | ConvertFrom-Json
Write-Host ("  Package: {0}@{1}  (vendored {2})" -f $manifest.package, $manifest.version, $manifest.vendoredAt) -ForegroundColor DarkGray

$ok = $true
foreach ($prop in $manifest.files.PSObject.Properties) {
  $rel = $prop.Name
  $expected = $prop.Value.sha256.ToLower()
  $path = Join-Path $vendor ($rel -replace '/', '\')
  if (-not (Test-Path $path)) {
    Write-Host ("  ✖ MISSING  {0}" -f $rel) -ForegroundColor Red
    $ok = $false
    continue
  }
  $actual = (Get-FileHash -Path $path -Algorithm SHA256).Hash.ToLower()
  if ($actual -ne $expected) {
    Write-Host ("  ✖ TAMPERED {0}" -f $rel) -ForegroundColor Red
    Write-Host ("      expected {0}" -f $expected) -ForegroundColor DarkRed
    Write-Host ("      actual   {0}" -f $actual) -ForegroundColor DarkRed
    $ok = $false
  } else {
    Write-Host ("  ✔ {0}" -f $rel) -ForegroundColor Green
  }
}

if (-not $ok) {
  Write-Host "  ✖ Verification FAILED — re-run vendor-deps.ps1 to re-download cleanly." -ForegroundColor Red
  exit 2
}

if (-not $SkipScan -and (Get-Command Start-MpScan -ErrorAction SilentlyContinue)) {
  Write-Host "  Running Defender scan…" -ForegroundColor Cyan
  try {
    Start-MpScan -ScanType CustomScan -ScanPath $vendor -ErrorAction Stop
    $threats = @(Get-MpThreatDetection -ErrorAction SilentlyContinue |
      Where-Object { $_.Resources -match 'vendor\\mediapipe' })
    if ($threats.Count -gt 0) {
      Write-Host "  ✖ Defender flagged a threat." -ForegroundColor Red
      exit 3
    }
    Write-Host "  ✔ Defender scan clean." -ForegroundColor Green
  } catch {
    Write-Host ("  ! Defender scan could not run: {0}" -f $_.Exception.Message) -ForegroundColor DarkYellow
  }
}

Write-Host "  ✔ All vendored files verified." -ForegroundColor Green
Write-Host ""
exit 0
