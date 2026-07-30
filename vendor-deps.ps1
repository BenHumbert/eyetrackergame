<#
  vendor-deps.ps1 — Download, VERIFY, virus-SCAN, and vendor the one third-party
  dependency (Google MediaPipe Tasks Vision) so EyeScore runs 100% offline with
  zero runtime network requests.

  What it does:
    1. Downloads the PINNED MediaPipe JS bundle + WASM + face-landmarker model
       from their official origins (jsDelivr / Google's model bucket).
    2. Computes a SHA-256 for every file and writes vendor/mediapipe/checksums.json
       (so verify-deps.ps1 can detect any later tampering).
    3. Runs a Microsoft Defender malware scan over the downloaded folder.
    4. Flips src/config.js to 'local' and tightens the CSP in index.html so the
       app can ONLY load from its own origin (no exfiltration possible).

  Run it once:
      powershell -ExecutionPolicy Bypass -File .\vendor-deps.ps1

  Provenance / how to independently verify these are genuine Google packages:
    - Package: @mediapipe/tasks-vision  (official Google AI Edge team, Apache-2.0)
    - npm:     npm view @mediapipe/tasks-vision@0.10.35 dist.integrity
    - GitHub:  https://github.com/google-ai-edge/mediapipe
    Treat ANY similarly-named package (typosquats) as untrusted.
#>
param(
  [string]$Version = '0.10.35',
  [switch]$SkipScan
)

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$vendor = Join-Path $root 'vendor\mediapipe'
$wasmDir = Join-Path $vendor 'wasm'

$cdn = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@$Version"
$modelUrl = 'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task'

# (relativePath, url). nosimd files are best-effort (modern browsers use SIMD).
$required = @(
  @{ path = 'vision_bundle.mjs';                 url = "$cdn/vision_bundle.mjs";                       must = $true },
  @{ path = 'wasm\vision_wasm_internal.js';      url = "$cdn/wasm/vision_wasm_internal.js";            must = $true },
  @{ path = 'wasm\vision_wasm_internal.wasm';    url = "$cdn/wasm/vision_wasm_internal.wasm";          must = $true },
  @{ path = 'wasm\vision_wasm_nosimd_internal.js';   url = "$cdn/wasm/vision_wasm_nosimd_internal.js";   must = $false },
  @{ path = 'wasm\vision_wasm_nosimd_internal.wasm'; url = "$cdn/wasm/vision_wasm_nosimd_internal.wasm"; must = $false },
  @{ path = 'face_landmarker.task';              url = $modelUrl;                                      must = $true }
)

Write-Host ""
Write-Host "  EyeScore — vendoring MediaPipe Tasks Vision @ $Version" -ForegroundColor Cyan
Write-Host "  Target: $vendor" -ForegroundColor DarkGray
Write-Host ""

New-Item -ItemType Directory -Force -Path $wasmDir | Out-Null

# TLS 1.2 for older Windows PowerShell.
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$checksums = @{}
foreach ($f in $required) {
  $dest = Join-Path $vendor $f.path
  New-Item -ItemType Directory -Force -Path (Split-Path $dest) | Out-Null
  Write-Host ("  ↓ {0}" -f $f.path) -ForegroundColor Gray
  try {
    Invoke-WebRequest -Uri $f.url -OutFile $dest -UseBasicParsing
  } catch {
    if ($f.must) {
      Write-Host ("    FAILED (required): {0}" -f $_.Exception.Message) -ForegroundColor Red
      exit 1
    } else {
      Write-Host "    skipped (optional, not published for this version)" -ForegroundColor DarkYellow
      continue
    }
  }
  $hash = (Get-FileHash -Path $dest -Algorithm SHA256).Hash.ToLower()
  $size = (Get-Item $dest).Length
  $checksums[$f.path.Replace('\','/')] = @{ sha256 = $hash; bytes = $size }
  Write-Host ("    sha256 {0}  ({1:N0} bytes)" -f $hash.Substring(0,16), $size) -ForegroundColor DarkGray
}

# Write the manifest.
$manifest = [ordered]@{
  package   = '@mediapipe/tasks-vision'
  version   = $Version
  vendoredAt = (Get-Date).ToString('o')
  source    = $cdn
  modelUrl  = $modelUrl
  files     = $checksums
}
$manifestPath = Join-Path $vendor 'checksums.json'
$manifest | ConvertTo-Json -Depth 6 | Out-File -FilePath $manifestPath -Encoding utf8
Write-Host ("  ✔ wrote {0}" -f $manifestPath) -ForegroundColor Green

# ---------------------------------------------------------------------------
# Malware scan (Microsoft Defender).
# ---------------------------------------------------------------------------
if (-not $SkipScan) {
  Write-Host ""
  Write-Host "  Running a Microsoft Defender scan over the downloaded files…" -ForegroundColor Cyan
  $scanned = $false
  try {
    if (Get-Command Start-MpScan -ErrorAction SilentlyContinue) {
      Start-MpScan -ScanType CustomScan -ScanPath $vendor -ErrorAction Stop
      $scanned = $true
    }
  } catch {
    Write-Host ("    Start-MpScan failed: {0}" -f $_.Exception.Message) -ForegroundColor DarkYellow
  }
  if (-not $scanned) {
    $mpCmd = Join-Path $env:ProgramData 'Microsoft\Windows Defender\Platform'
    $exe = Get-ChildItem -Path $mpCmd -Recurse -Filter 'MpCmdRun.exe' -ErrorAction SilentlyContinue |
           Select-Object -First 1
    if ($exe) {
      & $exe.FullName -Scan -ScanType 3 -File $vendor | Out-Null
      $scanned = $true
    }
  }
  if ($scanned) {
    $threats = @(Get-MpThreatDetection -ErrorAction SilentlyContinue |
      Where-Object { $_.Resources -match 'vendor\\mediapipe' })
    if ($threats.Count -gt 0) {
      Write-Host "  ✖ DEFENDER FLAGGED A THREAT — do NOT use these files:" -ForegroundColor Red
      $threats | ForEach-Object { Write-Host ("     {0}" -f $_.ThreatName) -ForegroundColor Red }
      exit 2
    }
    Write-Host "  ✔ Defender scan completed — no threats detected." -ForegroundColor Green
  } else {
    Write-Host "  ! Could not run Defender automatically. Please right-click the" -ForegroundColor Yellow
    Write-Host "    'vendor' folder and 'Scan with Microsoft Defender' manually." -ForegroundColor Yellow
  }
}

# ---------------------------------------------------------------------------
# Switch the app to local/offline mode.
# ---------------------------------------------------------------------------
$configPath = Join-Path $root 'src\config.js'
$cfg = Get-Content -Raw -Path $configPath
$cfgNew = [regex]::Replace($cfg, "export const MEDIAPIPE_SOURCE = '(cdn|local)';", "export const MEDIAPIPE_SOURCE = 'local';")
if ($cfgNew -ne $cfg) {
  $cfgNew | Out-File -FilePath $configPath -Encoding utf8 -NoNewline
  Write-Host "  ✔ src/config.js switched to MEDIAPIPE_SOURCE = 'local'" -ForegroundColor Green
}

# Tighten the CSP to self-only (offline; outbound requests become impossible).
$indexPath = Join-Path $root 'index.html'
$html = Get-Content -Raw -Path $indexPath
$strictCsp = @'
  <!-- CSP-START -->
  <meta http-equiv="Content-Security-Policy" content="
    default-src 'self';
    script-src 'self' 'wasm-unsafe-eval';
    worker-src 'self' blob:;
    connect-src 'self';
    img-src 'self' blob: data:;
    media-src 'self' blob:;
    style-src 'self' 'unsafe-inline';
    base-uri 'self';
    object-src 'none';
  " />
  <!-- CSP-END -->
'@
$htmlNew = [regex]::Replace($html, '(?s)<!-- CSP-START -->.*?<!-- CSP-END -->', $strictCsp)
if ($htmlNew -ne $html) {
  $htmlNew | Out-File -FilePath $indexPath -Encoding utf8 -NoNewline
  Write-Host "  ✔ index.html CSP tightened to 'self'-only (offline)" -ForegroundColor Green
}

Write-Host ""
Write-Host "  Done. Start the app:  .\serve.ps1   then open http://localhost:8080" -ForegroundColor Cyan
Write-Host "  Verify integrity any time:  .\verify-deps.ps1" -ForegroundColor DarkGray
Write-Host ""
