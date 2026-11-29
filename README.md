# EmlatourWaze

> [!WARNING]
> **Disclaimer:** an educational, personal-experiment project, **not affiliated with Waze, Google or Tesla**.
> It does not include the Waze app. Streaming third-party apps may break their terms of service.
> Never set up or operate it while driving. Provided **as is, with no warranty**: the authors accept
> **no responsibility or liability** for any legal, safety, account or other issue. Use at your own risk.
> Full text: [DISCLAIMER.md](DISCLAIMER.md) · License: [MIT](LICENSE).

Run real Waze (turn-by-turn + voice) on your **own** Tesla screen, hosted on your **own** computer at home.
For personal use: one computer, one emulator, one car.

## How it works

```
Tesla browser                          Your computer at home
drive.html  ── WebSocket (tunnel) ──►  bridge/server.js  ── adb ──►  Android emulator running Waze
 shows the Waze screen + plays voice    streams screen (H.264) + voice (Opus)
 sends the car's GPS + your taps        injects GPS ("geo fix") + taps into the emulator
```

- **Video:** the emulator screen is encoded as H.264 and decoded in the car with the browser's `VideoDecoder`.
- **Voice:** Waze audio is captured with scrcpy (Opus) and played with `AudioDecoder`. Tap once to enable sound.
- **GPS:** the page reads the car's real location (`navigator.geolocation`) and the bridge feeds it to the emulator,
  so Waze navigates as if it were in the car.
- **Touch:** taps on the car screen are replayed on the emulator.
- **Access:** a free temporary Cloudflare tunnel makes your computer reachable from the car. No domain or open
  router ports needed. Access needs a random secret token that only you have (`bridge/.token`, never committed).

## Requirements

- A computer that stays on while you drive: **Windows PC** or **Apple Silicon Mac**
- Mobile data in the car (Tesla Premium Connectivity or a hotspot)

## Setup on Windows

1. Install [Node.js](https://nodejs.org) (LTS) and [Android Studio](https://developer.android.com/studio)
   (default SDK location `%LOCALAPPDATA%\Android\Sdk`). Make sure virtualization is enabled in the BIOS
   so the emulator runs fast.
2. In Android Studio → Device Manager, create a virtual device with a **Google Play** system image
   (x86_64). A Play image is needed: Waze is blocked on uncertified images.
3. Install the tools and make sure `adb` (in `%LOCALAPPDATA%\Android\Sdk\platform-tools`) is on your PATH:
   ```powershell
   winget install Genymobile.scrcpy
   winget install Cloudflare.cloudflared
   ```
4. Install and create your secret token:
   ```powershell
   cd bridge
   npm install
   node -e "console.log('TOKEN='+require('crypto').randomBytes(16).toString('hex'))" | Out-File -Encoding ascii .token
   ```
5. Start it. The watchdog boots the emulator and starts the bridge. Use a visible window the first time
   to install and set up Waze yourself:
   ```powershell
   $env:HEADLESS="0"; node watchdog.mjs
   ```
   Later runs: `node watchdog.mjs`.
6. In a second window, open the tunnel:
   ```powershell
   cloudflared tunnel --url http://localhost:8080
   ```
   It prints `https://<random>.trycloudflare.com`. Open `https://<random>.trycloudflare.com/?token=<your-token>`
   in the Tesla browser while parked (the token is the value in `bridge\.token`) and tap once to enable voice.

## Setup on Mac (Apple Silicon)

Needs [Homebrew](https://brew.sh).

```bash
bash mac/install.sh      # installs node, scrcpy, cloudflared, adb, the Android emulator, and creates the device
bash mac/doctor.sh       # checks that everything is in place
cd bridge && npm install && cd ..
HEADLESS=0 bash mac/start.sh   # first run with a visible window
```

On the first run, install Waze on the emulator yourself (from the Play Store, with your own account or as a guest)
and set it up. After that, run it without the window:

```bash
bash mac/start.sh
```

It prints a link like `https://<random>.trycloudflare.com/?token=<your-token>`. Open it in the Tesla browser
while parked and tap once to enable voice.

**On both:** keep the link private: it gives full control of your emulator. The temporary tunnel address changes every
time you restart. `mac/com.emlatourwaze.plist` is an optional launchd template to start it automatically
(replace `REPLACE_ME` with your macOS username).

`index.html` is a quick smoke test: open it in the car to check that GPS, video and audio work in your car's browser.

## Check before driving

```bash
cd bridge && node verify.mjs
```
