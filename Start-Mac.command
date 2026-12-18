#!/bin/bash
# ダブルクリックで起動（Mac）。初めての時だけ、右クリック →「開く」で開いてください。
cd "$(dirname "$0")"
xattr -dr com.apple.quarantine . 2>/dev/null
ARCH=$(uname -m)
if [ "$ARCH" = "arm64" ]; then BIN=./bin/mac-arm64; else BIN=./bin/mac-amd64; fi
chmod +x "$BIN" 2>/dev/null
"$BIN"
