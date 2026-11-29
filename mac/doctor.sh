#!/bin/bash
# Tells you exactly what is present and what is missing:   bash mac/doctor.sh
#
# Everything prints to stdout so nothing is lost when you copy the output. Deliberately
# does NOT use `set -e` — the point is to run every check even when some fail.

for b in /opt/homebrew/bin/brew /usr/local/bin/brew; do
  [ -x "$b" ] && eval "$("$b" shellenv)" && break
done
SDK="$HOME/Library/Android/sdk"
export PATH="$PATH:$SDK/platform-tools:$SDK/emulator"

echo "=== shell / arch ==="
echo "shell : $SHELL"
echo "arch  : $(uname -m)   macOS $(sw_vers -productVersion 2>/dev/null)"
echo "PATH  : $PATH"
echo

echo "=== tools ==="
for cmd in brew node npm adb scrcpy cloudflared openssl caffeinate; do
  p="$(command -v "$cmd" 2>/dev/null)"
  if [ -n "$p" ]; then printf '  %-12s FOUND  %s\n' "$cmd" "$p"
  else                 printf '  %-12s MISSING\n' "$cmd"; fi
done
echo

echo "=== android sdk ==="
echo "SDK dir: $SDK $([ -d "$SDK" ] && echo '(exists)' || echo '(MISSING)')"
for f in emulator/emulator platform-tools/adb cmdline-tools/latest/bin/avdmanager; do
  [ -x "$SDK/$f" ] && echo "  FOUND    $f" || echo "  MISSING  $f"
done
echo
echo "system images:"
ls "$SDK/system-images" 2>/dev/null | sed 's/^/  /' || echo "  (none)"
echo

echo "=== AVDs ==="
if [ -x "$SDK/emulator/emulator" ]; then
  "$SDK/emulator/emulator" -list-avds 2>&1 | sed 's/^/  /'
  [ -z "$("$SDK/emulator/emulator" -list-avds 2>/dev/null)" ] && echo "  (none — run: bash mac/install.sh)"
else
  echo "  cannot list: emulator binary missing"
fi
echo "avd configs in ~/.android/avd:"
ls -1 "$HOME/.android/avd" 2>/dev/null | sed 's/^/  /' || echo "  (none)"
echo

echo "=== running processes ==="
for pat in qemu-system watchdog.mjs server.js cloudflared; do
  n="$(pgrep -f "$pat" 2>/dev/null | wc -l | tr -d ' ')"
  printf '  %-16s %s\n' "$pat" "$n running"
done
echo

echo "=== adb ==="
if command -v adb >/dev/null; then adb devices 2>&1 | sed 's/^/  /'; else echo "  adb MISSING"; fi
echo

echo "=== bridge ==="
D="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/bridge"
[ -f "$D/.token" ] && echo "  .token present" || echo "  .token MISSING (start.sh creates it)"
[ -d "$D/node_modules/ws" ] && echo "  node_modules/ws present" || echo "  node_modules/ws MISSING (run: cd bridge && npm install)"
curl -s -o /dev/null -m 3 -w "  http://localhost:8080 -> %{http_code}\n" http://localhost:8080/ 2>/dev/null || echo "  bridge not responding"
echo

echo "=== logs (last 15 lines each) ==="
for f in /tmp/emla-watchdog.log /tmp/emla-tunnel.log; do
  echo "--- $f ---"
  if [ -s "$f" ]; then tail -15 "$f" | sed 's/^/  /'; else echo "  (empty or absent)"; fi
done
