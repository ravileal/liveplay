#!/usr/bin/env bash
# LivePlay webOS PoC: toolchain, device registration, package+install+launch.
#
# Two quirks this script works around, both measured on the TV (webOS 2026):
#   1. ares-cli 2.4 crashes on Node >= 22 ("isDate is not a function"), so the
#      toolchain pins its own Node 20 under .webos-toolchain/node.
#   2. ares-install wipes /media/developer/temp before pushing the ipk, but on
#      Dev Mode the `prisoner` user cannot remove that directory (the parent is
#      root-owned). The patch below makes the wipe conditional.
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(dirname "$APP_DIR")"
TOOLCHAIN="$REPO_DIR/.webos-toolchain"
DIST="$REPO_DIR/.webos-dist"
ARES="$TOOLCHAIN/node_modules/@webosose/ares-cli"
NODE_VERSION="v20.19.5"
DEVICE="${DEVICE:-tv}"
APP_ID="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["id"])' "$APP_DIR/appinfo.json")"

ensure_toolchain() {
  if [ ! -x "$TOOLCHAIN/node/bin/node" ]; then
    echo "fetching node $NODE_VERSION"
    mkdir -p "$TOOLCHAIN/node"
    curl -sSL -o "$TOOLCHAIN/node.tar.xz" \
      "https://nodejs.org/dist/$NODE_VERSION/node-$NODE_VERSION-linux-x64.tar.xz"
    tar -xJf "$TOOLCHAIN/node.tar.xz" -C "$TOOLCHAIN/node" --strip-components=1
    rm -f "$TOOLCHAIN/node.tar.xz"
  fi
  export PATH="$TOOLCHAIN/node/bin:$PATH"

  if [ ! -d "$ARES" ]; then
    echo "installing ares-cli"
    npm install --prefix "$TOOLCHAIN" --no-audit --no-fund @webosose/ares-cli@latest
  fi

  # quirk 2: never wipe the Dev Mode temp dir the CLI cannot recreate.
  sed -i 's/"changeTempDir": true/"changeTempDir": false/' "$ARES/files/conf/config.json"
  sed -i 's/"changeTempDir" : true/"changeTempDir" : false/' "$ARES/files/conf-base/profile/config-ose.json"
  if ! grep -q 'config.changeTempDir' "$ARES/lib/install.js"; then
    python3 - "$ARES/lib/install.js" <<'PY'
import sys
path = sys.argv[1]
old = ("                    let cmd = '/bin/rm -rf ' + config.tempDirForIpk"
       " + ' && /bin/mkdir -p ' + config.tempDirForIpk;")
new = ("                    let cmd = config.changeTempDir\n"
       "                        ? '/bin/rm -rf ' + config.tempDirForIpk"
       " + ' && /bin/mkdir -p ' + config.tempDirForIpk\n"
       "                        : '/bin/mkdir -p ' + config.tempDirForIpk;")
src = open(path).read()
if old not in src:
    sys.exit("ares-cli install.js shape changed: patch the temp-dir wipe by hand")
open(path, "w").write(src.replace(old, new))
PY
  fi
}

ares() {
  ensure_toolchain
  local tool="ares-$1"; shift
  if command -v "$tool" >/dev/null 2>&1; then
    "$tool" "$@"
  else
    "$TOOLCHAIN/node_modules/.bin/$tool" "$@"
  fi
}

cmd="${1:-deploy}"
case "$cmd" in
  toolchain)
    ensure_toolchain
    ares package --version
    ;;

  device)
    ip="${2:-}"
    pass="${3:-}"
    [ -n "$ip" ] || { echo "usage: $0 device <tv-ip> [devmode-passphrase]" >&2; exit 1; }
    ensure_toolchain
    ares setup-device -m "$DEVICE" \
      -i "{'host':'$ip','port':'9922','username':'prisoner','passphrase':'$pass'}" 2>/dev/null ||
      ares setup-device -a "$DEVICE" \
        -i "{'name':'$DEVICE','host':'$ip','port':'9922','username':'prisoner','passphrase':'$pass'}"
    ares setup-device -l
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
    echo "usage: $0 {toolchain|device <tv-ip> [passphrase]|package|deploy}" >&2
    exit 1
    ;;
esac
