#!/usr/bin/env bash
# Build here, ship to the host, restart, check health. Run from any bash (Git Bash on Windows works) in doorkeeper/:
#   DEPLOY_TARGET=user@host [DEPLOY_KEY=~/.ssh/key] npm run deploy
# Needs: ssh access to the host as a user with passwordless sudo there.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

TARGET="${DEPLOY_TARGET:?set DEPLOY_TARGET=user@host}"
PORT="${DOORKEEPER_PORT:-8780}"
KEYOPT=()
[[ -n "${DEPLOY_KEY:-}" ]] && KEYOPT=(-i "$DEPLOY_KEY")
SSH=(ssh "${KEYOPT[@]}" -o BatchMode=yes "$TARGET")
SCP=(scp "${KEYOPT[@]}" -o BatchMode=yes)

echo "[1/6] npm ci + build"
npm ci
npm run build

echo "[2/6] packing"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
mkdir -p "$STAGE/pkg"
cp -r dist package.json package-lock.json deploy scripts "$STAGE/pkg/"
# Everything sent to the host must be LF: CRLF in a .sh or unit file breaks it there.
if grep -rIl $'\r' "$STAGE/pkg" >/dev/null 2>&1; then
  echo "CRLF found; converting to LF"
  grep -rIl $'\r' "$STAGE/pkg" | while read -r f; do sed -i 's/\r$//' "$f"; done
fi
if grep -rIl $'\r' "$STAGE/pkg" >/dev/null 2>&1; then echo "still CRLF somewhere, stopping" >&2; exit 1; fi
tar -czf "$STAGE/doorkeeper.tgz" -C "$STAGE/pkg" dist package.json package-lock.json deploy scripts

echo "[3/6] copying to $TARGET"
REMOTE_TMP="$("${SSH[@]}" 'd=$(mktemp -d) && chmod 0700 "$d" && echo "$d"')"
"${SCP[@]}" "$STAGE/doorkeeper.tgz" "$TARGET:$REMOTE_TMP/doorkeeper.tgz"

echo "[4/6] unpacking into /opt/doorkeeper"
"${SSH[@]}" "set -e
  sudo -n mkdir -p /opt/doorkeeper
  sudo -n rm -rf /opt/doorkeeper/dist
  sudo -n tar -xzf $REMOTE_TMP/doorkeeper.tgz -C /opt/doorkeeper --no-same-owner
  rm -rf $REMOTE_TMP
  sudo -n bash /opt/doorkeeper/scripts/install.sh"

echo "[5/6] npm ci --omit=dev on the host"
"${SSH[@]}" 'cd /opt/doorkeeper && sudo -n npm ci --omit=dev --ignore-scripts --no-audit --no-fund'

echo "[6/6] restart + health"
"${SSH[@]}" "sudo -n systemctl restart doorkeeper
  for i in 1 2 3 4 5 6 7 8 9 10; do
    if curl -fsS http://127.0.0.1:$PORT/healthz; then echo; echo 'doorkeeper is up'; exit 0; fi
    sleep 1
  done
  echo 'healthz did not answer; recent log:' >&2
  sudo -n journalctl -u doorkeeper -n 30 --no-pager >&2
  exit 1"
