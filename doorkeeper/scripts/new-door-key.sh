#!/usr/bin/env bash
# Mint a door key for one mind. Run on the host:  sudo scripts/new-door-key.sh <mind>
# Prints the key ONCE (give it to the mind's door); only its sha256 is stored in config.json.
# Running it again replaces the key and locks out the old one.
set -euo pipefail

if [[ $EUID -ne 0 ]]; then echo "run with sudo" >&2; exit 1; fi
mind="${1:-}"
cfg="${DOORKEEPER_CONFIG:-/etc/doorkeeper/config.json}"
if [[ ! "$mind" =~ ^[a-z][a-z0-9_-]{0,31}$ ]]; then echo "usage: sudo $0 <mind>" >&2; exit 1; fi
[[ -f "$cfg" ]] || { echo "$cfg not found" >&2; exit 1; }

key="dk_$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
hash="$(printf '%s' "$key" | sha256sum | cut -d' ' -f1)"

# Edit with node (already on the host): keeps everything else in the file as it is, swaps the file in atomically.
MIND="$mind" HASH="$hash" CFG="$cfg" node -e '
const fs = require("fs");
const { MIND, HASH, CFG } = process.env;
const c = JSON.parse(fs.readFileSync(CFG, "utf8"));
if (!c.minds || !c.minds[MIND]) { console.error("no mind named " + MIND + " in " + CFG); process.exit(2); }
c.minds[MIND].doorKeySha256 = HASH;
const tmp = CFG + ".tmp";
fs.writeFileSync(tmp, JSON.stringify(c, null, 2) + "\n");
const st = fs.statSync(CFG);
fs.chmodSync(tmp, st.mode & 0o777);
fs.chownSync(tmp, st.uid, st.gid);
fs.renameSync(tmp, CFG);
'

echo "door key for $mind (shown once, not stored anywhere in the clear):"
echo
echo "  $key"
echo
echo "config updated. Restart to apply: sudo systemctl restart doorkeeper"
