#!/bin/bash
# EmlatourWaze — Apple Silicon Mac setup.
#
#   bash mac/install.sh
#
# Installs the toolchain, creates a Play-certified arm64 AVD sized for the Tesla screen,
# and verifies each step. Written to FAIL LOUDLY rather than half-work: every stage is
# checked, because an unverified step here shows up later as a black screen in the car.
#
# Apple Silicon runs arm64 Android images natively through Hypervisor.framework — no CPU
# translation, unlike the x86_64 emulator on Windows. The image must still be a
# *google_apis_playstore* one: Waze calls the Play Integrity API and an uncertified image
# (plain AOSP, redroid, Nox) is what gets it blocked.

set -euo pipefail

AVD_NAME="${AVD_NAME:-EmlaWaze}"
API="${API:-35}"
IMAGE="system-images;android-${API};google_apis_playstore;arm64-v8a"
SDK="$HOME/Library/Android/sdk"
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

say()  { printf '\n\033[1;36m==> %s\033[0m\n' "$1"; }
ok()   { printf '\033[1;32m  ok\033[0m %s\n' "$1"; }
die()  { printf '\n\033[1;31mFAILED: %s\033[0m\n' "$1" >&2; exit 1; }

[ "$(uname -s)" = "Darwin" ] || die "this script is for macOS"
[ "$(uname -m)" = "arm64" ]  || die "this script targets Apple Silicon (got $(uname -m))"

# ---------------------------------------------------------------- toolchain
say "Checking Homebrew"
command -v brew >/dev/null || die "Homebrew not installed — see https://brew.sh"
ok "brew $(brew --version | head -1 | awk '{print $2}')"

say "Installing tools (node, scrcpy, cloudflared, android-platform-tools)"
for pkg in node scrcpy cloudflared; do
  brew list "$pkg" >/dev/null 2>&1 || brew install "$pkg"
done
brew list --cask android-platform-tools >/dev/null 2>&1 || brew install --cask android-platform-tools
command -v adb   >/dev/null || die "adb not on PATH after install"
command -v scrcpy>/dev/null || die "scrcpy not on PATH after install"
command -v node  >/dev/null || die "node not on PATH after install"
ok "node $(node --version), scrcpy $(scrcpy --version | head -1 | awk '{print $2}')"

# scrcpy-server is the jar pushed to the device for touch + audio; the bridge auto-detects it
SCRCPY_JAR="$(brew --prefix)/share/scrcpy/scrcpy-server"
[ -f "$SCRCPY_JAR" ] || die "scrcpy-server jar not found at $SCRCPY_JAR"
ok "scrcpy-server jar present"

say "Installing Android SDK command-line tools"
if [ ! -x "$SDK/cmdline-tools/latest/bin/sdkmanager" ]; then
  mkdir -p "$SDK/cmdline-tools"
  TMP="$(mktemp -d)"
  curl -fsSL -o "$TMP/clt.zip" \
    "https://dl.google.com/android/repository/commandlinetools-mac-11076708_latest.zip"
  unzip -q "$TMP/clt.zip" -d "$TMP"
  rm -rf "$SDK/cmdline-tools/latest"
  mv "$TMP/cmdline-tools" "$SDK/cmdline-tools/latest"
  rm -rf "$TMP"
fi
SDKMANAGER="$SDK/cmdline-tools/latest/bin/sdkmanager"
AVDMANAGER="$SDK/cmdline-tools/latest/bin/avdmanager"
[ -x "$SDKMANAGER" ] || die "sdkmanager missing at $SDKMANAGER"
ok "command-line tools ready"

say "Installing emulator + Play-certified arm64 image (this downloads ~1.5GB)"
yes | "$SDKMANAGER" --licenses >/dev/null 2>&1 || true
"$SDKMANAGER" --install "platform-tools" "emulator" "$IMAGE" >/dev/null
[ -d "$SDK/system-images/android-${API}/google_apis_playstore/arm64-v8a" ] \
  || die "Play-certified arm64 image did not install — Waze integrity check needs it"
ok "certified image installed"

# ---------------------------------------------------------------- the AVD
say "Creating AVD '$AVD_NAME' (1280x800 landscape, Tesla-shaped)"
if ! "$AVDMANAGER" list avd 2>/dev/null | grep -q "Name: $AVD_NAME"; then
  echo no | "$AVDMANAGER" create avd -n "$AVD_NAME" -k "$IMAGE" --device "pixel_tablet" >/dev/null
fi
CFG="$HOME/.android/avd/${AVD_NAME}.avd/config.ini"
[ -f "$CFG" ] || die "AVD config not found at $CFG"

# 4GB: at 2GB the guest thrashes swap under Waze (measured on the Windows box: 58MB free,
# swap 99% used). 1280x800 @213dpi puts Waze in its landscape tablet layout, which fills the
# Model 3/Y browser instead of letterboxing a portrait phone.
# avdmanager writes "key = value" WITH spaces; matching only "^key=" fails to find those and
# appends a duplicate, leaving two conflicting lines and undefined behaviour. Delete every
# form of the key first, then append exactly one.
set_cfg() {
  sed -i '' "/^[[:space:]]*$(printf '%s' "$1" | sed 's/\./\\./g')[[:space:]]*=/d" "$CFG"
  printf '%s=%s\n' "$1" "$2" >> "$CFG"
}
set_cfg hw.lcd.width 1280
set_cfg hw.lcd.height 800
set_cfg hw.lcd.density 213
set_cfg hw.ramSize 4096
set_cfg hw.cpu.ncore 6
set_cfg hw.gpu.enabled yes
set_cfg hw.gpu.mode host
set_cfg hw.keyboard yes
# THE critical one. The pixel_tablet profile ships hw.gps=no, and without GPS hardware the
# emulator console accepts 'geo fix', answers OK, and silently discards it — Waze then has no
# position, draws no map, and you get a black map under a working UI. Phone profiles default
# to yes, which is why the Windows AVD never showed this. Measured on the Mac: 0 location
# reports over 3.5 minutes while Waze was actively listening (ProviderRequest HIGH_ACCURACY,
# mStarted=true); after enabling it, 856 reports and a valid fix.
set_cfg hw.gps yes
# Waze reads orientation/compass for heading; harmless to enable, unhelpful to omit.
set_cfg hw.sensors.orientation yes
set_cfg hw.sensors.magnetic_field yes
ok "AVD configured (1280x800, 4GB, host GPU, GPS on)"

# ---------------------------------------------------------------- bridge deps
say "Installing bridge dependencies"
cd "$REPO_DIR/bridge" && npm install --silent
[ -d node_modules/ws ] || die "npm install did not produce node_modules/ws"
ok "bridge deps installed"

if [ ! -f "$REPO_DIR/bridge/.token" ]; then
  TOKEN="$(openssl rand -hex 16)"
  printf 'TOKEN=%s\n' "$TOKEN" > "$REPO_DIR/bridge/.token"
  ok "generated a bridge token (bridge/.token)"
fi

# ---------------------------------------------------------------- boot + verify
say "Booting the emulator (first cold boot takes a few minutes)"
"$SDK/emulator/emulator" -avd "$AVD_NAME" -dns-server 8.8.8.8,1.1.1.1 -no-snapshot-load \
  >/tmp/emla-emulator.log 2>&1 &
adb wait-for-device
for _ in $(seq 1 150); do
  [ "$(adb shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = "1" ] && break
  sleep 2
done
[ "$(adb shell getprop sys.boot_completed | tr -d '\r')" = "1" ] || die "emulator did not finish booting"
ok "emulator booted: $(adb shell wm size | tr -d '\r')"

# ---------------------------------------------------------------- optional APK sideload
# Drop a Waze APK next to this script (mac/waze.apk) to skip the Play Store install.
# TRADE-OFF, read before using: Waze calls the Play Integrity API, and a sideloaded build
# can fail the app-integrity half of the verdict (it is not "recognised" as Play-distributed)
# even though the device itself is certified. Installing from the Play Store is the safe
# path; this is here for convenience if you accept the risk.
APK="$REPO_DIR/mac/waze.apk"
if [ -f "$APK" ]; then
  say "Sideloading $(basename "$APK")"
  adb install -r "$APK" >/dev/null && ok "Waze installed from APK" \
    || die "adb install failed — install from the Play Store instead"
  adb shell pm list packages | grep -q com.waze || die "com.waze not present after install"
  # Pre-granting location saves a dialog; Waze still runs its own onboarding.
  adb shell pm grant com.waze android.permission.ACCESS_FINE_LOCATION 2>/dev/null || true
  adb shell pm grant com.waze android.permission.ACCESS_COARSE_LOCATION 2>/dev/null || true
  ok "location permissions pre-granted"
fi

say "Next steps you must do by hand (they need your accounts — I can't do them for you)"
cat <<'MANUAL'
  1. In the emulator window, sign in to Google (Settings > Accounts) so Play Store works.
  2. Open Play Store, install Waze.
  3. Launch Waze, grant PRECISE location "While using the app", and sign in to Waze.
     (Waze's own onboarding will not complete without this.)

  Then start everything:
     cd bridge && node server.js          # the bridge
     node watchdog.mjs                    # auto-recovery (separate terminal)
     cloudflared tunnel --url http://localhost:8080 --protocol http2

  Keep the Mac awake so it survives unattended:
     caffeinate -dimsu &
MANUAL

say "Verification you should run once Waze is on screen"
cat <<'VERIFY'
  This is the check that actually matters — a STATIC map. An earlier video backend looked
  fine while panning but delivered ZERO frames on a still screen, which is the worst case
  for navigation. From bridge/:

    cd bridge && node verify.mjs

  Expect ~200+ video frames in 8s and "PASS". If video is 0 while audio flows, the
  capture backend is broken - do not drive with it.
VERIFY

ok "setup complete"
