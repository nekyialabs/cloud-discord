#!/usr/bin/env bash
# Store one mind's Discord bot token. Run by a person on the host:  sudo scripts/set-token.sh <mind>
# The token is typed at a hidden prompt: it never appears on the command line, in history or on screen.
set -euo pipefail

if [[ $EUID -ne 0 ]]; then echo "run with sudo" >&2; exit 1; fi
mind="${1:-}"
if [[ ! "$mind" =~ ^[a-z][a-z0-9_-]{0,31}$ ]]; then echo "usage: sudo $0 <mind>   (lowercase name, e.g. lantern)" >&2; exit 1; fi
dir=/etc/doorkeeper/tokens
[[ -d "$dir" ]] || { echo "$dir missing: run scripts/install.sh first" >&2; exit 1; }

IFS= read -r -s -p "Discord bot token for $mind: " token
echo
if [[ -z "$token" ]]; then echo "empty token, nothing written" >&2; exit 1; fi

umask 0137
tmp="$(mktemp "$dir/.$mind.XXXXXX")"
printf '%s' "$token" > "$tmp"
unset token
chown root:doorkeeper "$tmp"
chmod 0640 "$tmp"
mv -f "$tmp" "$dir/$mind"
echo "wrote $dir/$mind (0640 root:doorkeeper). Restart to pick it up: sudo systemctl restart doorkeeper"
