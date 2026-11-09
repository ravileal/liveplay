#!/usr/bin/env bash
# LivePlay webOS PoC: toolchain, device registration, package+install+launch.
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(dirname "$APP_DIR")"
TOOLCHAIN="$REPO_DIR/.webos-toolchain"
DIST="$REPO_DIR/.webos-dist"
DEVICE="${DEVICE:-tv}"
APP_ID="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["id"])' "$APP_DIR/appinfo.json")"

ares() {
  local tool="ares-$1"; shift
  if command -v "$tool" >/dev/null 2>&1; then
    "$tool" "$@"
  elif [ -x "$TOOLCHAIN/node_modules/.bin/$tool" ]; then
    "$TOOLCHAIN/node_modules/.bin/$tool" "$@"
  else
    echo "missing $tool — run: $0 toolchain" >&2
    exit 1
  fi
}

cmd="${1:-deploy}"
case "$cmd" in
  toolchain)
    mkdir -p "$TOOLCHAIN"
    npm install --prefix "$TOOLCHAIN" --no-audit --no-fund @webosose/ares-cli@latest
    ares package --version
    ;;

  device)
    ip="${2:-}"
    [ -n "$ip" ] || { echo "usage: $0 device <tv-ip>" >&2; exit 1; }
    key="$HOME/.ssh/webos_$DEVICE"
    mkdir -p "$HOME/.ssh"
    [ -f "$key" ] || ssh-keygen -q -t rsa -b 2048 -N '' -f "$key"
    ares setup-device -a "$DEVICE" \
      -i "{\"name\":\"$DEVICE\",\"host\":\"$ip\",\"port\":\"9922\",\"username\":\"prisoner\",\"privatekey\":\"$key\"}"
    echo "Now run (needs the Dev Mode passphrase): ares-novacom -d $DEVICE --getkey"
    ;;

  package)
    rm -rf "$DIST"
    mkdir -p "$DIST"
    ares package "$APP_DIR" -o "$DIST" \
      -e README.md -e install.sh -e '*.md'
    ls -1 "$DIST"
    ;;

  deploy)
    "$0" package
    ipk="$(find "$DIST" -maxdepth 1 -name '*.ipk' -print -quit)"
    [ -n "$ipk" ] || { echo "no .ipk produced" >&2; exit 1; }
    ares install -d "$DEVICE" "$ipk"
    ares launch -d "$DEVICE" "$APP_ID"
    ;;

  *)
    echo "usage: $0 {toolchain|device <tv-ip>|package|deploy}" >&2
    exit 1
    ;;
esac
