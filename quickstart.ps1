#!/usr/bin/env pwsh
$ErrorActionPreference = "Stop"

Write-Host ""
Write-Host "=== TokenShare Quickstart ===" -ForegroundColor Green

# Ensure Cargo is on PATH for this session
$cargoBin = Join-Path $env:USERPROFILE ".cargo\bin"
if (Test-Path $cargoBin) {
    $env:PATH = "$cargoBin;$env:PATH"
}

if (-not (Get-Command cargo -ErrorAction SilentlyContinue)) {
    Write-Host "[!] Rust/Cargo not found. Install via: winget install Rustlang.Rustup" -ForegroundColor Red
    exit 1
}
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Host "[!] Node.js not found. Install Node 20+ from https://nodejs.org" -ForegroundColor Red
    exit 1
}

if (-not (Test-Path "node_modules")) {
    Write-Host "[1/3] Installing frontend dependencies..." -ForegroundColor Cyan
    npm install
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} else {
    Write-Host "[1/3] Frontend dependencies already installed." -ForegroundColor DarkGray
}

Write-Host "[2/3] Building the T3 Code connector and the tokenshare command..." -ForegroundColor Cyan
cargo build -p tokenshare-shim -p tokenshare-cli
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Write-Host "[3/3] Launching TokenShare desktop app..." -ForegroundColor Cyan
Write-Host "      T3 Code HTTP Quota Source: http://127.0.0.1:4242/quotas" -ForegroundColor Yellow
Write-Host ""
npm run tauri dev
