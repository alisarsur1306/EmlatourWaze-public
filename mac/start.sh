#!/bin/bash
# Start everything, headless, in one command:   bash mac/start.sh
#
# The watchdog is the only thing that needs launching: it cold boots the emulator when the
# device is missing and starts the bridge when it is down, so it doubles as the bootstrap.
# HEADLESS=0 shows the emulator window — needed the first time, to sign in to Google/Waze.

set -euo pipefail

# Homebrew lives in the PATH that zsh sets up (~/.zprofile). This script runs under bash,
# which never reads that, so node/adb/cloudflared are invisible and every step fails
# silently. Put them back on the PATH explicitly.
for b in /opt/homebrew/bin/brew /usr/local/bin/brew; do
  [ -x "$b" ] && eval "$("$b" shellenv)" && break
done
export PATH="$PATH:$HOME/Library/Android/sdk/platform-tools:$HOME/Library/Android/sdk/emulator"

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/bridge"
cd "$DIR"

for cmd in node adb cloudflared; do
  command -v "$cmd" >/dev/null || { echo "'$cmd' not found on PATH — run: bash mac/doctor.sh" >&2; exit 1; }
done

# .token is gitignored (it is full remote control of the device), so a fresh clone never
# has one. Generate it here rather than sending you back through the whole installer.
if [ ! -f .token ]; then
  printf 'TOKEN=%s\n' "$(openssl rand -hex 16)" > .token
  chmod 600 .token
  echo "generated a new bridge/.token"
fi
TOKEN="$(sed 's/^TOKEN=//' .token | tr -d '\r\n')"
[ -n "$TOKEN" ] || { echo "bridge/.token is empty — delete it and re-run" >&2; exit 1; }

pkill -f 'watchdog\.mjs' 2>/dev/null || true
pkill -f 'server\.js'    2>/dev/null || true
pkill -f 'cloudflared'   2>/dev/null || true

# HEADLESS=0 means "I need to see the screen" (signing in to Google/Waze). The watchdog only
# boots the emulator when one is MISSING, so an already-running headless emulator would stay
# windowless and the flag would silently do nothing. Stop it so it gets re-created with a window.
if [ "${HEADLESS:-1}" = "0" ] && pgrep -f qemu-system >/dev/null 2>&1; then
  echo "HEADLESS=0: stopping the running headless emulator so it restarts with a window"
  pkill -9 -f qemu-system 2>/dev/null || true
  sleep 3
fi
sleep 1

# caffeinate -dimsu: never sleep, never idle-sleep — the Mac must stay up unattended
caffeinate -dimsu node watchdog.mjs > /tmp/emla-watchdog.log 2>&1 &
echo "watchdog started (headless=${HEADLESS:-1})"

# The watchdog cold boots the emulator first, so the first run here takes minutes, not seconds.
echo "waiting for the bridge (first cold boot takes a few minutes; tail -f /tmp/emla-watchdog.log to watch)..."
for _ in $(seq 1 150); do
  curl -s -o /dev/null -m 2 "http://localhost:8080/" && break
  sleep 2
done
if ! curl -s -o /dev/null -m 2 "http://localhost:8080/"; then
  echo "" >&2
  echo "bridge never came up. Diagnostics:" >&2
  echo "--- watchdog log ---" >&2
  tail -20 /tmp/emla-watchdog.log 2>/dev/null >&2 || echo "(no log)" >&2
  echo "--- AVDs that exist ---" >&2
  "$HOME/Library/Android/sdk/emulator/emulator" -list-avds 2>/dev/null >&2 || echo "(emulator binary not found)" >&2
  echo "--- adb devices ---" >&2
  adb devices 2>/dev/null >&2
  echo "" >&2
  echo "If no AVD is listed, run: bash mac/install.sh" >&2
  exit 1
fi
echo "bridge up"

cloudflared tunnel --url http://localhost:8080 --protocol http2 --no-autoupdate \
  > /tmp/emla-tunnel.log 2>&1 &

echo "waiting for the tunnel URL..."
URL=""
for _ in $(seq 1 45); do
  # '|| true' is required: under `set -e` with pipefail, grep finding nothing yet returns
  # non-zero and kills the script on the first pass, before the tunnel has even printed.
  URL="$(grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' /tmp/emla-tunnel.log 2>/dev/null | head -1 || true)"
  [ -n "$URL" ] && break
  sleep 2
done
if [ -z "$URL" ]; then
  echo "" >&2
  echo "no tunnel URL after 90s. cloudflared log:" >&2
  tail -20 /tmp/emla-tunnel.log 2>/dev/null >&2 || echo "  (no log)" >&2
  exit 1
fi

cat <<EOF

  Open this in the car:

    ${URL}/?token=${TOKEN}

  Before driving, with the map left STILL:
    cd bridge && node verify.mjs

  Logs: /tmp/emla-watchdog.log  /tmp/emla-tunnel.log
EOF
