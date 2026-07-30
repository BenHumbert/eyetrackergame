<#
  serve.ps1 — Zero-dependency local static web server for EyeScore Games.

  Why this exists:
    Browsers only allow webcam access (getUserMedia) in a "secure context".
    https:// pages qualify, and so does http://localhost. Opening index.html
    directly via file:// will NOT reliably grant camera access. This script
    serves the app over http://localhost so the webcam works, while keeping
    everything 100% on your machine — nothing is uploaded anywhere.

  Usage:
    Right-click > Run with PowerShell, or from a terminal:
      powershell -ExecutionPolicy Bypass -File .\serve.ps1
      powershell -ExecutionPolicy Bypass -File .\serve.ps1 -Port 8080

  Stop the server with Ctrl+C.
#>
param(
  [int]$Port = 8080,
  [string]$Root = $PSScriptRoot,
  [switch]$NoLaunch   # pass -NoLaunch to NOT auto-open the browser
)

$ErrorActionPreference = 'Stop'

# Minimal, explicit MIME map (no external dependencies).
$mime = @{
  '.html' = 'text/html; charset=utf-8'
  '.htm'  = 'text/html; charset=utf-8'
  '.js'   = 'text/javascript; charset=utf-8'
  '.mjs'  = 'text/javascript; charset=utf-8'
  '.css'  = 'text/css; charset=utf-8'
  '.json' = 'application/json; charset=utf-8'
  '.png'  = 'image/png'
  '.jpg'  = 'image/jpeg'
  '.jpeg' = 'image/jpeg'
  '.gif'  = 'image/gif'
  '.svg'  = 'image/svg+xml'
  '.webp' = 'image/webp'
  '.ico'  = 'image/x-icon'
  '.wasm' = 'application/wasm'
  '.task' = 'application/octet-stream'
  '.bin'  = 'application/octet-stream'
  '.data' = 'application/octet-stream'
  '.txt'  = 'text/plain; charset=utf-8'
  '.map'  = 'application/json; charset=utf-8'
}

$prefix = "http://localhost:$Port/"
$listener = New-Object System.Net.HttpListener
$listener.Prefixes.Add($prefix)

try {
  $listener.Start()
} catch {
  Write-Host "Could not start server on port $Port. Is it already in use?" -ForegroundColor Red
  Write-Host "Try a different port:  .\serve.ps1 -Port 8090" -ForegroundColor Yellow
  exit 1
}

Write-Host ""
Write-Host "  EyeScore Games — local server running" -ForegroundColor Cyan
Write-Host "  URL:  $prefix" -ForegroundColor Green
Write-Host "  Serving folder: $Root" -ForegroundColor DarkGray
Write-Host "  Press Ctrl+C to stop." -ForegroundColor DarkGray
Write-Host ""

# Open in the REAL default web browser (Edge/Chrome) — NOT VS Code's built-in
# Simple Browser, which cannot access a webcam. Start-Process hands the URL to
# the operating system's default http handler, i.e. your normal browser.
if (-not $NoLaunch) {
  try {
    Start-Process $prefix | Out-Null
    Write-Host "  Opening your default web browser..." -ForegroundColor DarkGray
  } catch {
    Write-Host "  (Could not auto-open a browser; open $prefix manually in Chrome/Edge.)" -ForegroundColor DarkYellow
  }
}

# Resolve the real, canonical root so we can block path-traversal attempts.
$rootFull = [System.IO.Path]::GetFullPath($Root)

while ($listener.IsListening) {
  try {
    $context = $listener.GetContext()
  } catch {
    break
  }

  $req = $context.Request
  $res = $context.Response

  try {
    $relPath = [System.Uri]::UnescapeDataString($req.Url.AbsolutePath).TrimStart('/')
    if ([string]::IsNullOrWhiteSpace($relPath)) { $relPath = 'index.html' }

    $candidate = [System.IO.Path]::GetFullPath((Join-Path $rootFull $relPath))

    # Path-traversal guard: the resolved file must stay inside the root folder.
    if (-not $candidate.StartsWith($rootFull, [System.StringComparison]::OrdinalIgnoreCase)) {
      $res.StatusCode = 403
      $res.Close()
      continue
    }

    if ((Test-Path $candidate) -and (Get-Item $candidate).PSIsContainer) {
      $candidate = Join-Path $candidate 'index.html'
    }

    if (Test-Path $candidate -PathType Leaf) {
      $ext = [System.IO.Path]::GetExtension($candidate).ToLowerInvariant()
      $contentType = if ($mime.ContainsKey($ext)) { $mime[$ext] } else { 'application/octet-stream' }
      $bytes = [System.IO.File]::ReadAllBytes($candidate)
      $res.ContentType = $contentType
      $res.ContentLength64 = $bytes.Length
      # The app is fully client-side; these headers just keep the browser happy.
      $res.Headers.Add('Cache-Control', 'no-store')
      $res.OutputStream.Write($bytes, 0, $bytes.Length)
      Write-Host ("  200  {0}" -f $relPath) -ForegroundColor DarkGray
    } else {
      $res.StatusCode = 404
      $msg = [System.Text.Encoding]::UTF8.GetBytes("404 Not Found: $relPath")
      $res.OutputStream.Write($msg, 0, $msg.Length)
      Write-Host ("  404  {0}" -f $relPath) -ForegroundColor Yellow
    }
  } catch {
    try { $res.StatusCode = 500 } catch {}
    Write-Host ("  500  {0}" -f $_.Exception.Message) -ForegroundColor Red
  } finally {
    try { $res.Close() } catch {}
  }
}

$listener.Stop()
