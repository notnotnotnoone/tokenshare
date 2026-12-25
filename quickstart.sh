#!/usr/bin/env bash
set -euo pipefail

echo ""
echo "=== TokenShare Quickstart ==="

if [ -d "$HOME/.cargo/bin" ]; then
  export PATH="$HOME/.cargo/bin:$PATH"
fi

if ! command -v cargo >/dev/null 2>&1; then
  echo "[!] Rust/Cargo not found. Install from https://rustup.rs"
  exit 1
fi
if ! command -v node >/dev/null 2>&1; then
  echo "[!] Node.js not found. Install Node 20+ from https://nodejs.org"
  exit 1
fi

if [ ! -d "node_modules" ]; then
  echo "[1/3] Installing frontend dependencies..."
  npm install
else
  echo "[1/3] Frontend dependencies already installed."
fi

echo "[2/3] Building the T3 Code connector and the tokenshare command..."
cargo build -p tokenshare-shim -p tokenshare-cli

echo "[3/3] Launching TokenShare desktop app..."
echo "      T3 Code HTTP Quota Source: http://127.0.0.1:4242/quotas"
echo ""
npm run tauri dev
