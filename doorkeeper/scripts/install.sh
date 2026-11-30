#!/usr/bin/env bash
# One-time (and safe to repeat) setup of the doorkeeper on a Linux host with systemd. Run with sudo.
# Creates the system user and directories, installs the systemd unit, and puts the example config in
# place ONLY if there is no config yet. Never touches an existing config.json, tokens or database.
set -euo pipefail

if [[ $EUID -ne 0 ]]; then echo "run with sudo" >&2; exit 1; fi
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

id doorkeeper >/dev/null 2>&1 || useradd --system --home-dir /var/lib/doorkeeper --shell /usr/sbin/nologin doorkeeper

install -d -m 0755 -o root -g root /opt/doorkeeper
install -d -m 0750 -o root -g doorkeeper /etc/doorkeeper
install -d -m 0750 -o root -g doorkeeper /etc/doorkeeper/tokens
# Storage is readable by the service user alone: private-room wakes live here.
install -d -m 0700 -o doorkeeper -g doorkeeper /var/lib/doorkeeper

# Tokens: group-readable by the service, nobody else (repair modes if they drifted).
if compgen -G "/etc/doorkeeper/tokens/*" >/dev/null; then
  chown root:doorkeeper /etc/doorkeeper/tokens/*
  chmod 0640 /etc/doorkeeper/tokens/*
fi

if [[ ! -e /etc/doorkeeper/config.json ]]; then
  if [[ -f "$HERE/deploy/config.example.json" ]]; then
    install -m 0640 -o root -g doorkeeper "$HERE/deploy/config.example.json" /etc/doorkeeper/config.json
    echo "installed example config at /etc/doorkeeper/config.json (edit it, then set tokens and door keys)"
  else
    echo "no /etc/doorkeeper/config.json and no example next to this script; create one" >&2
  fi
else
  chown root:doorkeeper /etc/doorkeeper/config.json
  chmod 0640 /etc/doorkeeper/config.json
  echo "kept existing /etc/doorkeeper/config.json"
fi

if [[ -f "$HERE/deploy/doorkeeper.service" ]]; then
  install -m 0644 -o root -g root "$HERE/deploy/doorkeeper.service" /etc/systemd/system/doorkeeper.service
  systemctl daemon-reload
  systemctl enable doorkeeper >/dev/null 2>&1 || true
fi
echo "install: ok"
