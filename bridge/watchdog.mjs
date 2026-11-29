// Keeps the whole stack alive without a human. The emulator wedged or died three times in one
// session; each time the bridge stayed "up" while serving a black screen, so health has to be
// judged on the DEVICE being responsive, not on the bridge answering HTTP.
//
//   node watchdog.mjs                 normal daemon
//   node watchdog.mjs --once          one probe pass, JSON to stdout, no actions (safe anywhere)
//   node watchdog.mjs --once --canary same, plus a forced GPS-nudge canary (injects a fix!)
//   HEAL=0 node watchdog.mjs          observe-only daemon: probes + health file, no remedies
//
// WHY THIS SHAPE (both wedges measured 2026-07-22): a device can fail in every way that
// matters while passing every naive probe. Wedge A: system_server died — adb answered,
// `sys.boot_completed` stayed 1 (a boot-time fact that stays true on a corpse), the bridge
// served HTTP 200, and the Waze relaunch failed silently every 20s forever. Wedge B:
// surfaceflinger crash-looped (composer3 SIGABRT under -gpu host) — the relaunch even
// SUCCEEDED, but with no compositor nothing ever reached the screen. The customer saw black
// while /health said ok. So health is now judged on what the CUSTOMER experiences, and
// remedies climb an escalation ladder instead of retrying one fix forever.
//
//   PROBES (every 20s tick; frame probes every 3rd tick):
//     adb        `getprop sys.boot_completed` — is the transport + guest kernel there at all
//     am         `service check activity` — is system_server ALIVE NOW (flips to "not found"
//                the moment AM dies, unlike boot_completed). Catches wedge A. 36ms measured.
//     sf         `service check SurfaceFlinger` + `getprop init.svc.surfaceflinger` — a
//                crash-looping SF flaps in and out of servicemanager, but init's service
//                state reads "restarting" through the loop. Catches wedge B.
//     bridge     HTTP 200 on our port (unchanged)
//     waze       `dumpsys window` mCurrentFocus (unchanged; only judged while am is alive)
//     frame      raw `screencap` (0.31s, 4MB measured): black-frame detection (maxLuma<10 —
//                the failure the customer actually sees), plus a frozen-frame detector.
//                MEASURED CAVEAT that shapes the design: an idle Waze on a static position
//                renders NOTHING — two captures 6s apart were byte-identical and gfxinfo's
//                frame counter did not advance. So "frames identical" alone can NEVER mean
//                dead. It only counts as frozen when the GPS position moved meanwhile
//                (dumpsys location) yet the pixels did not — a customer driving through a
//                frozen screen. With nobody moving the map, stillness is legitimate.
//     canary     idle devices only (no clients attached, awake): after ~12min of identical
//                frames, inject a ~30m GPS nudge via the emulator console and require (a) the
//                fix to land in `dumpsys location` (proves console->qemud->GNSS HAL->location
//                service — the pipeline that makes this a navigation product) and (b) the
//                pixels to change (proves Waze reacts and renderer->SF->framebuffer works).
//                Position is restored right after. Never runs with a client attached — their
//                real GPS owns the position. A full lease->WS->frames synthetic canary was
//                REJECTED: it would spin up screenrecord on an idle device (the same CPU the
//                park feature exists to save) and its useful window is tiny — devices are
//                either active (real traffic is the probe) or parked (must not be woken).
//
//   ESCALATION LADDER (cheapest first, hard stop at the top):
//     R0 relaunch Waze          R1 force-stop + relaunch      R2 restart bridge
//     R3 adb reboot (guest OS)  R4 kill qemu + cold boot      R5 boot from golden (if allowed)
//     R6 QUARANTINE: stop healing, alert the owner via the health file, retry the big hammer
//        every 30min. Leaving quarantine requires 3 consecutive fully-green ticks.
//   Rungs that make no sense for the failure are skipped (R2 only for a dead bridge, R0/R1
//   only while AM is reachable, R5 only when the allocator's hints file says a golden wipe
//   cannot destroy a premium session). Every action is followed by a settle window in which
//   nothing escalates (probes keep running; a missing Waze still gets routine relaunches).
//   HYSTERESIS: a problem must persist N consecutive probes before any action (N per problem
//   below) — boot/wake races must not trigger surgery. FLAP RATCHET: trouble again within
//   20min of the last remedy starts one rung HIGHER — a device that "heals" every 3 minutes
//   is not healed, it is flapping, and it climbs to quarantine + owner alert instead of
//   hiding behind an endless relaunch loop; >=3 remedies in 30min also raises a `flapping`
//   flag the allocator turns into an owner notification. 20min of green resets the ladder.
//   Wedge-B fast path kept from the previous fix: ~2min of relaunches that change nothing
//   goes straight to cold boot (WAZE_STUCK_TICKS), whatever the ladder position.
//
//   HEALTH FILE: /tmp/emla-health-<AVD>.json, rewritten atomically every tick. The allocator
//   reads it for /health (which used to say ok:true over a dead device — the bridge answering
//   was the whole test), for the admin page, for refusing to lease dead devices, and for
//   owner notifications (its notifyOwner: log + pool/events.log + macOS banner).
//
// PARK/WAKE: unchanged, and healing NEVER fights it — a parked device is a deliberate state;
// every probe and remedy is skipped while parked/parking/waking (the trap of cold-booting a
// parked device back to life is exactly why the watchdog executes parks itself). The
// allocator's hints file also carries wipeAt: while a golden-snapshot restore (~25s, guest
// reboots) is in flight, ticks stand down instead of "detecting" the restore as a wedge.
// Protocol (checked every 1s, not 20 — a customer may be waiting on the wake):
//   {want:'park', snapshot, save}  -> (save ? console `avd snapshot save <snapshot>` : nothing),
//                                     then scoped qemu kill. File stays = parked marker.
//   {want:'wake', snapshot}        -> boot with `-snapshot <snapshot>` (measured ~5s to Waze
//                                     foreground vs ~30s cold), delete the file on success.
//   file deleted while parked      -> cold boot (manual `rm` is the human escape hatch).
// PARK=0 ignores (and clears) park files entirely — the pool degrades to always-on.

import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
// Resolved at boot time against the AVDs that actually exist — the Mac installer creates
// 'EmlaWaze' while the Windows box uses 'Medium_Phone_API_36.1', and booting a name that
// does not exist fails silently: the emulator never appears and the bridge never starts.
let AVD = process.env.AVD || '';
const PORT = Number(process.env.PORT || 8080);
const SERIAL = process.env.ANDROID_SERIAL || 'emulator-5554';
// Console port derives from the serial (emulator-5556 -> 5556). Passed to the emulator via
// -port so several instances coexist; without it every instance grabs 5554 and the second
// boot silently kills the first.
const CONSOLE_PORT = Number((/emulator-(\d+)/.exec(SERIAL) || [])[1] || 5554);
// gRPC endpoint for the host-side hardware-encode capture path (bridge pulls raw frames and
// encodes on VideoToolbox/NVENC instead of the guest software encoder). Derived from the same
// per-instance decade the bridge already reserves (control 27183+10i, audio 27184+10i, scrcpy
// 27185+10i, grpc 27186+10i) so instances never collide AND we dodge 8554+, the range Android
// Studio's embedded emulator grabs. Opened only when CAPTURE=grpc; loopback-only and
// unauthenticated (no -grpc-use-jwt — the box never exposes it). MUST equal server.js's GRPC_PORT.
const INSTANCE = Math.max(0, Math.round((PORT - 8080) / 2));    // same formula as server.js
const GRPC_PORT = Number(process.env.GRPC_PORT) || (27186 + INSTANCE * 10);
// Per-instance log names, but the historical names stay for the default instance so every
// doc reference to /tmp/emla-bridge.log keeps working.
const SUFFIX = PORT === 8080 ? '' : `-${PORT}`;
const WIN = process.platform === 'win32';
const NULL_DEV = WIN ? 'NUL' : '/dev/null';
const EMULATOR = process.env.EMULATOR_BIN || (WIN
  ? path.join(process.env.LOCALAPPDATA || '', 'Android', 'Sdk', 'emulator', 'emulator.exe')
  : path.join(process.env.HOME || '', 'Library', 'Android', 'sdk', 'emulator', 'emulator'));

// Healing knobs. Env-overridable so fault-injection tests can compress the clock; the
// defaults are the production values.
const HEAL = process.env.HEAL !== '0';                 // HEAL=0: observe-only (probe + report)
const ONCE = process.argv.includes('--once');
const ONCE_CANARY = process.argv.includes('--canary');
const TICK_MS = Number(process.env.TICK_MS || 20000);
const FRAME_EVERY = Number(process.env.FRAME_EVERY || 3);          // frame probe every Nth tick
const FROZEN_PROBES = Number(process.env.FROZEN_PROBES || 5);      // identical frames (while driving) = frozen
const CANARY_AFTER_PROBES = Number(process.env.CANARY_AFTER_PROBES || 12);  // idle stillness before a canary
// 12 identical minutes also guarantees the bridge's own 10-min post-disconnect GPS re-injection
// (emitMotion's IDLE_STOP_MIN) has gone quiet, so the canary's readback cannot race it.
const CANARY_COOLDOWN_MS = Number(process.env.CANARY_COOLDOWN_MS || 10 * 60000);
const ESCALATE_WINDOW_MS = Number(process.env.ESCALATE_WINDOW_MS || 20 * 60000);
const FLAP_WINDOW_MS = Number(process.env.FLAP_WINDOW_MS || 30 * 60000);
const FLAP_ACTIONS = 3;                                // >= this many remedies in the window = flapping
const GREEN_CONFIRM = 3;                               // consecutive green ticks to call it healed
const QUAR_RETRY_MS = Number(process.env.QUAR_RETRY_MS || 30 * 60000);
const WIPE_SETTLE_MS = 60000;                          // stand down while a golden restore is in flight
const WAZE_STUCK_TICKS = Number(process.env.WAZE_STUCK_TICKS || 6);  // ~2min of no-op relaunches => cold boot
// Post-action settle (ms) per rung — long enough for the remedy to take effect, short enough
// that a failed remedy escalates within minutes. Escalation is blocked during settle; probes,
// routine Waze relaunches and pinning are not.
const SETTLE_MS = [30000, 45000, 30000, 120000, 240000, 240000, 0];

const log = (m) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${m}`);

// execFile with a hard timeout — a wedged emulator makes adb hang forever, which is exactly
// the failure we are trying to detect, so every probe must be able to give up.
function run(cmd, args, ms = 8000) {
  return new Promise((res) => {
    const child = execFile(cmd, args, (err, stdout) => res({ ok: !err, out: String(stdout || '') }));
    setTimeout(() => { try { child.kill(); } catch {} res({ ok: false, out: '', timedOut: true }); }, ms);
  });
}
// Buffer-preserving variant for screencap — the string version mangles binary output.
function runBuf(cmd, args, ms = 15000) {
  return new Promise((res) => {
    const child = execFile(cmd, args, { encoding: 'buffer', maxBuffer: 32 * 1024 * 1024 },
      (err, stdout) => res({ ok: !err, buf: Buffer.isBuffer(stdout) ? stdout : Buffer.alloc(0) }));
    setTimeout(() => { try { child.kill(); } catch {} res({ ok: false, buf: Buffer.alloc(0), timedOut: true }); }, ms);
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const adb = (...a) => run('adb', ['-s', SERIAL, ...a]);

let booting = false;

async function deviceAlive() {
  const r = await adb('shell', 'getprop', 'sys.boot_completed');
  return r.ok && r.out.trim() === '1';
}

// Is system_server alive RIGHT NOW? servicemanager drops the binder registration the moment
// system_server dies, so this flips immediately — unlike sys.boot_completed, which is set
// once at boot and stays 1 on a corpse. This is the probe that would have caught wedge A.
// Measured 36ms.
async function amAlive() {
  const r = await adb('shell', 'service', 'check', 'activity');
  return r.ok && /:\s*found/.test(r.out);
}
// SurfaceFlinger, two ways: servicemanager registration (dies with the process) AND init's
// service state, which reads "restarting" through a crash-loop even in the moments the
// process happens to be up — that flapping is exactly what made wedge B invisible.
async function sfAlive() {
  const r = await adb('shell', 'service', 'check', 'SurfaceFlinger');
  if (!(r.ok && /:\s*found/.test(r.out))) return { ok: false, svc: 'unregistered' };
  const s = await adb('shell', 'getprop', 'init.svc.surfaceflinger');
  const svc = (s.out || '').trim() || 'unknown';
  return { ok: !s.ok || svc === 'running' || svc === 'unknown', svc };
}

// Pick an AVD that exists: the configured one if present, else the only/first one.
async function resolveAvd() {
  const r = await run(EMULATOR, ['-list-avds'], 15000);
  const avds = r.out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (!avds.length) { log('no AVDs found — run mac/install.sh'); return null; }
  if (AVD && avds.includes(AVD)) return AVD;
  if (AVD) log(`AVD "${AVD}" not found; using "${avds[0]}" (available: ${avds.join(', ')})`);
  AVD = avds[0];
  return AVD;
}

// Scoped kill: ONLY the qemu that runs THIS AVD. A bare `pkill -f qemu-system` takes down
// every device in the pool — one wedged emulator must never restart its healthy neighbours.
async function killQemu() {
  if (WIN) await run('taskkill', ['/IM', 'qemu-system-x86_64.exe', '/F'], 10000);
  else if (AVD) await run('pkill', ['-9', '-f', `qemu-system.*-avd ${AVD}( |$)`], 10000);   // pkill is POSIX ERE: literal space, not \s
  else await run('pkill', ['-9', '-f', 'qemu-system'], 10000);   // single-device fallback
}

async function qemuRunning() {
  const r = await run('pgrep', ['-f', `qemu-system.*-avd ${AVD}( |$)`], 8000);
  return r.ok && r.out.trim().length > 0;
}

const launchWaze = () => adb('shell', 'monkey', '-p', 'com.waze', '-c', 'android.intent.category.LAUNCHER', '1');

// Every-boot guest configuration, shared by cold boots, wakes and guest-OS reboots (R3).
// An emulator with no user input dims and sleeps: the screen goes black, nothing renders,
// and screenrecord emits almost no frames (measured 4.8fps with 3.5s gaps) — keep it awake
// permanently. Media volume ships at 5/15 and tts_default_synth ships null; both reset on
// every boot and both were root causes of "no voice guidance".
async function applyGuestConfig() {
  await adb('shell', 'svc', 'power', 'stayon', 'true');
  await adb('shell', 'input', 'keyevent', 'KEYCODE_WAKEUP');
  await adb('shell', 'cmd', 'media_session', 'volume', '--stream', '3', '--set', '15');
  await adb('shell', 'settings', 'put', 'secure', 'tts_default_synth', 'com.google.android.tts');
  await adb('shell', 'settings', 'put', 'secure', 'tts_enabled_plugins', 'com.google.android.tts');
}

// Boot the emulator, wait for it, apply the device setup every boot needs. Shared by the
// cold-boot recovery (snapshot=null) and the park/wake path (snapshot='golden'/'parked'):
// same boot, different starting state. Returns true when the device answered adb.
async function bootEmulator(snapshot) {
  if (booting) return false;
  booting = true;
  // Headless by default — no emulator window. `-gpu host` is NOT optional here: with
  // -no-window and the default GPU setting the emulator silently falls back to software
  // rendering and Waze drops to ~6fps with second-long stalls (measured). Set HEADLESS=0
  // when you need to see the screen, e.g. to sign in to Google or Waze.
  const avd = await resolveAvd();
  if (!avd) { booting = false; return false; }
  // -no-passive-gps kills the host's PassiveGpsUpdater: a 1Hz thread that re-emits the last
  // `geo fix` position FOREVER — with the stored velocity (usually 0) and bearing always 0 —
  // and `geo nmea` does NOT update that stored position, so during normal NMEA driving the
  // re-emit is a stale zero-speed point. Measured on a 75s drive at 50 km/h: 14.5% of the
  // fixes Waze received were that stale point (position error up to 576m) — the driver-visible
  // "speedometer blips to 0". With the flag, the guest only ever sees what the bridge injects.
  // Flag verified on emulator 36.6.11 (`emulator -help-all` lists it); an emulator too old to
  // know it would fail the boot loudly in the emulator log rather than silently degrade.
  const args = ['-avd', avd, '-port', String(CONSOLE_PORT), '-dns-server', '8.8.8.8,1.1.1.1',
                '-no-passive-gps'];
  // Host-side hardware encoding (CAPTURE=grpc) pulls frames over this gRPC port and encodes on
  // VideoToolbox/NVENC — ~10x less CPU per stream than the guest software encoder. Snapshot-safe:
  // gRPC is a runtime service, not part of the AVD hardware config the golden was saved with.
  if (process.env.CAPTURE === 'grpc') args.push('-grpc', String(GRPC_PORT));
  // Wake path boots INTO a snapshot: measured 4.7s to adb / 5.2s to Waze foreground, vs ~30s
  // for a cold boot. `-no-snapshot-save` is NOT optional — without it quickboot overwrites
  // that snapshot (golden included) with whatever state the emulator later dies in.
  if (snapshot) args.push('-snapshot', snapshot, '-no-snapshot-save');
  // Cold boots get -no-snapshot-save too: nothing ever LOADS quickboot's default_boot (cold
  // boots pass -no-snapshot-load, wakes name their snapshot explicitly), yet a graceful exit
  // would still spend ~8s writing one — 3.8GB per device of dead weight (found 7.6GB of it
  // on 2026-07-22). Park kills are SIGKILL so this mostly bites manual shutdowns, but at
  // 3.8GB a pop it is worth never writing.
  else args.push('-no-snapshot-load', '-no-snapshot-save');
  // NOT -no-audio: that disables the emulator's audio subsystem, and scrcpy captures Waze's
  // voice guidance from it. Headless only means no window.
  if (process.env.HEADLESS !== '0') args.push('-no-window', '-gpu', 'host');
  // Log the emulator too — GPU/renderer failures (black screen) only ever show up here.
  const emuLog = WIN ? `${process.env.TEMP || '.'}\\emla-emulator.log` : `/tmp/emla-emulator${SUFFIX}.log`;
  let eout = 'ignore';
  try { eout = fs.openSync(emuLog, 'a'); } catch {}
  spawn(EMULATOR, args, { detached: true, stdio: ['ignore', eout, eout] }).unref();
  log(`emulator '${avd}' starting (${snapshot ? `from snapshot '${snapshot}'` : 'cold'}, ${args.includes('-no-window') ? 'headless' : 'windowed'}) — log ${emuLog}`);
  // give it up to 4 minutes to come back before we consider booting finished
  let alive = false;
  for (let i = 0; i < 120; i++) {
    await sleep(2000);
    if (await deviceAlive()) { log('emulator back'); alive = true; break; }
  }
  await applyGuestConfig();
  booting = false;
  return alive;
}

async function coldBoot() {
  if (booting) return;
  log('killing emulator and cold booting');
  await killQemu();
  // adb kill-server is deliberately kept: it is part of the proven wedge recovery. It blips
  // every device for ~2s (they all reconnect); acceptable for a rare event. The wake path
  // does NOT do this — waking is routine, and a routine event must not blip the neighbours.
  await run('adb', ['kill-server'], 10000);
  await sleep(2000);
  await run('adb', ['start-server'], 10000);
  const ok = await bootEmulator(null);
  await restartBridge();
  // A cold boot lands on the home screen; a customer may be watching. Launch Waze now — the
  // tick would eventually, but its post-boot settle window makes "eventually" minutes away.
  if (ok) await launchWaze();
}

// R3: reboot the GUEST OS only — system_server, surfaceflinger, zygote all restart, the qemu
// process (and its host-side GPU/network state) survives. ~40s, kinder than a cold boot: adb
// stays served by the same emulator, neighbours never notice, no adb kill-server blip.
async function guestReboot() {
  if (booting) return;
  booting = true;
  try {
    log('rebooting guest OS (adb reboot)');
    await adb('reboot');
    await sleep(6000);                 // boot_completed reads 1 for a beat while adbd dies
    let alive = false;
    for (let i = 0; i < 60; i++) {
      await sleep(2000);
      if (await deviceAlive()) { alive = true; break; }
    }
    await applyGuestConfig();
    if (alive) await launchWaze();
    else log('WARN guest did not come back from adb reboot — ladder will escalate');
  } finally { booting = false; }
}

async function wazeForeground() {
  const r = await adb('shell', 'dumpsys', 'window');
  return r.ok && /mCurrentFocus=Window\{[^}]*com\.waze/.test(r.out);
}

/* Hard kiosk: Android screen pinning, applied from the shell (`am task lock <taskId>`).
   Pinned, the OS itself swallows Back/Home/Recents and the status bar, so nothing the car
   page can send leaves Waze — a passenger cannot escape the app, only drive it. The pin
   drops on reboot and whenever the task is recreated, so it is re-applied here every tick.

   True device-owner LockTask was ruled out deliberately: `dpm set-device-owner` refuses
   while any account exists on the device, and the signed-in Google account is what keeps
   Waze logged in — removing it costs more than the stronger lock is worth.

   BYPASS (from the Mac): `adb shell am task lock stop` unpins immediately; the watchdog
   will re-pin within 20s, so either stop the watchdog first (pkill -f watchdog.mjs) or
   export PIN=0 before start.sh to disable pinning entirely. HEADLESS=0 for a real window. */
// Kiosk pinning: PIN=0 disables it for this process, and the allocator can flip it at RUNTIME
// via the hints file ({kiosk:false}) — the admin page exposes that as a toggle. It exists
// because pinning is exactly wrong during setup and debugging: a pinned Waze grabs focus back
// within seconds, so you cannot reach Android's own Settings to (say) change the locale. Costing
// the owner ten minutes of fighting the screen is a worse failure than an unpinned device.
const PIN_ENV = process.env.PIN !== '0';
const kioskEnabled = () => { const h = readHints(); return PIN_ENV && !(h && h.kiosk === false); };
async function pinWaze() {
  if (!kioskEnabled()) return;
  const st = await adb('shell', 'dumpsys', 'activity', 'activities');
  if (!st.ok || /mLockTaskModeState=(PINNED|LOCKED)/.test(st.out)) return;
  const ls = await adb('shell', 'am', 'stack', 'list');
  const m = /taskId=(\d+): com\.waze\//.exec(ls.out || '');
  if (!m) return;                       // Waze has no task yet; next tick catches it
  await adb('shell', 'am', 'task', 'lock', m[1]);
  log(`Waze pinned (task ${m[1]})`);
}

async function bridgeAlive() {
  const r = await run('curl', ['-s', '-o', NULL_DEV,
    '-m', '4', '-w', '%{http_code}', `http://localhost:${PORT}/`], 6000);
  return r.out.trim() === '200';
}

// Is the owner configuring this device by hand? server.js exposes maintenance mode; while it is
// on, Waze is deliberately NOT in front (you are in Settings, Gboard, wherever), and the
// waze-gone ladder must not fire. Without this the watchdog escalated to rung 3 and rebooted
// the guest OS mid-configuration on 2026-07-25 — which silently undid the work and knocked adb
// offline. Unauthenticated GET: a bridge too old to know the endpoint answers 403/HTML, which
// fails the JSON parse and yields false, i.e. today's behaviour.
async function inMaintenance() {
  const r = await run('curl', ['-s', '-m', '3', `http://localhost:${PORT}/admin/maintenance`], 5000);
  if (!r.ok || !r.out.trim()) return false;
  try { return !!JSON.parse(r.out).maintenance; } catch { return false; }
}

// The bridge's own audio-liveness verdict (server.js audioHealthTick). An old bridge without
// the endpoint answers 403/HTML -> JSON.parse fails -> null -> no judgement, so a mixed-code
// fleet degrades gracefully.
async function audioStatus() {
  const r = await run('curl', ['-s', '-m', '3', `http://localhost:${PORT}/audio-status`], 5000);
  if (!r.ok || !r.out.trim()) return null;
  try { const j = JSON.parse(r.out); return j && typeof j === 'object' ? j : null; } catch { return null; }
}

async function restartBridge() {
  log('restarting bridge');
  counters.bridgeRestarts++;
  if (WIN) {
    await run('powershell', ['-NoProfile', '-Command',
      `Get-CimInstance Win32_Process -Filter "name='node.exe'" | Where-Object { $_.CommandLine -like '*server.js*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`], 10000);
  } else {
    // Kill ONLY the bridge that owns OUR port. `pkill -f server.js` looks right and is a
    // proven footgun: it killed every bridge in the pool twice on 2026-07-21 — the listener
    // on the port is the one unambiguous identity a bridge has.
    const r = await run('lsof', ['-nP', `-iTCP:${PORT}`, '-sTCP:LISTEN', '-t'], 8000);
    for (const pid of r.out.split(/\s+/).filter(Boolean)) {
      await run('kill', ['-9', pid], 4000);
    }
  }
  await sleep(1500);
  // Log the bridge's own output. With stdio:'ignore' a crash-loop is invisible: the watchdog
  // just says "restarting bridge" forever while the real error (a missing module, a port in
  // use) is thrown away.
  const logPath = WIN ? `${process.env.TEMP || '.'}\\emla-bridge.log` : `/tmp/emla-bridge${SUFFIX}.log`;
  let out = 'ignore';
  try { out = fs.openSync(logPath, 'a'); } catch {}
  const child = spawn(process.execPath, [path.join(DIR, 'server.js')],
    { detached: true, stdio: ['ignore', out, out], cwd: DIR });
  child.unref();
  log(`bridge spawned (pid ${child.pid}) — output in ${logPath}`);
}

/* ---------- park / wake (see header) ---------- */
// Parking is unsupported on Windows (no pgrep/scoped-pkill semantics there, and the pool
// runs on the Mac); PARK=0 is the operator's kill switch everywhere.
const PARK_ENABLED = process.env.PARK !== '0' && !WIN;
let parked = false, parking = false;
// Consecutive ticks where a supposedly-PARKED device needed its bridge restarted. A genuine
// park keeps its bridge up trivially; repeated failure means the park claim is wrong.
let parkedBridgeFails = 0;
const PARKED_BRIDGE_MAX = 3;
const parkFilePath = () => (AVD ? `/tmp/emla-park-${AVD}.json` : null);
function readParkFile() {
  const p = parkFilePath();
  if (!p) return null;
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); }
  catch (e) {
    // Missing file is the normal case; a CORRUPT file would wedge the state machine forever,
    // so clear it and let the allocator re-request.
    if (e.code !== 'ENOENT') { try { fs.unlinkSync(p); log('WARN corrupt park file cleared'); } catch {} }
    return null;
  }
}
const snapshotOnDisk = (name) =>
  fs.existsSync(path.join(os.homedir(), '.android', 'avd', `${AVD}.avd`, 'snapshots', name));

// One-shot console session: auth, run one command, collect until the final OK/KO. The bridge
// holds a persistent console socket for GPS; this one runs rarely (snapshot save at park, the
// GPS canary), so a throwaway socket beats sharing state with anything.
function consoleCmd(cmd, ms = 90000) {
  return new Promise((resolve) => {
    let tok = '';
    try { tok = fs.readFileSync(path.join(os.homedir(), '.emulator_console_auth_token'), 'utf8').trim(); } catch {}
    let out = '';
    const s = net.connect(CONSOLE_PORT, '127.0.0.1');
    const finish = (ok) => { try { s.destroy(); } catch {} resolve({ ok, out }); };
    const t = setTimeout(() => finish(false), ms);
    // banner OK (+ auth OK) + command OK — done when the LAST expected OK lands; KO = failed.
    const need = tok ? 3 : 2;
    s.on('connect', () => s.write(`${tok ? `auth ${tok}\n` : ''}${cmd}\n`));
    s.on('data', (d) => {
      out += d;
      if (/^KO/m.test(out)) { clearTimeout(t); finish(false); }
      else if ((out.match(/^OK$/gm) || []).length >= need) { clearTimeout(t); finish(true); }
    });
    s.on('error', () => { clearTimeout(t); finish(false); });
  });
}

async function doPark(pf) {
  parking = true;
  try {
    // Never park an unhealthy device — that would hide a wedge behind a "parked" marker.
    // Leave the request in place; the normal tick heals the device, then the next pass parks.
    if (!(await deviceAlive())) return;
    if (pf.save && pf.snapshot) {
      // Premium hold: the customer's live session must survive the park. Measured 8.2s and
      // ~3.8GB on disk per snapshot; a failed save aborts the park (stay hot, tell nobody
      // half-truths — an unparked device costs CPU, a lost session costs a customer).
      const r = await consoleCmd(`avd snapshot save ${pf.snapshot}`);
      if (!r.ok) {
        try { fs.unlinkSync(parkFilePath()); } catch {}
        log(`WARN park aborted — snapshot save '${pf.snapshot}' failed; device stays hot`);
        return;
      }
    }
    // A wake may have raced in while the snapshot was saving — honour it, abort the kill.
    const now = readParkFile();
    if (!now || now.want !== 'park') return;
    await killQemu();
    parked = true;
    log(`parked (${pf.save ? `session saved to '${pf.snapshot}'` : `no save — '${pf.snapshot || 'cold'}' is the wake state`})`);
  } finally { parking = false; }
}

async function doWake(pf) {
  parked = false;
  const snap = pf && pf.snapshot && snapshotOnDisk(pf.snapshot) ? pf.snapshot : null;
  const ok = await bootEmulator(snap);
  // Delete the file even on failure: the marker must never outlive the attempt, or the tick
  // would keep treating a genuinely-broken device as "parked" and never recover it.
  try { fs.unlinkSync(parkFilePath()); } catch {}
  if (!ok) log('WARN wake boot did not come up — normal tick takes over (cold boot)');
  // A LIVE bridge is left alone: it self-heals (console reconnects every 2s, scrcpy retries)
  // and the customer's WebSocket may already be attached — restarting would cut the very
  // connection the wake is for (measured: streaming resumed at ~29fps with the bridge
  // untouched). But a client that connected DURING the boot can have suicided the bridge
  // (server.js exits after 4 failed captures against an absent device) — in that case the
  // customer is already disconnected and waiting, so respawn now instead of leaving them to
  // the 20s tick.
  if (!(await bridgeAlive())) await restartBridge();
  // Same urgency for Waze: a golden snapshot saved on the home screen wakes without Waze in
  // front (observed — dev2's golden), and a customer is probably watching. Launch it now,
  // not at the next tick; the tick still pins it once it is in front.
  if (ok && !(await wazeForeground())) {
    log('wake: Waze not in front — relaunching now');
    await launchWaze();
  }
  // A freshly woken guest needs a moment before probes judge it (Waze cold-starting, GPS
  // warmup) — block ESCALATION briefly; routine relaunch/pinning still run.
  settleUntil = Math.max(settleUntil, Date.now() + 90000);
  resetFrameState();
}

async function fastLoop() {
  if (!AVD || parking || booting) return;
  const pf = readParkFile();
  if (!PARK_ENABLED) {
    if (pf) { try { fs.unlinkSync(parkFilePath()); } catch {} log('PARK=0 — park request ignored and cleared'); }
    return;
  }
  if (!pf) {
    // Marker gone while parked: a human `rm` is the documented escape hatch — boot cold.
    if (parked) { log('park file removed — waking (cold)'); await doWake(null); }
    return;
  }
  if (pf.want === 'park' && !parked) await doPark(pf);
  else if (pf.want === 'wake') {
    if (parked) await doWake(pf);
    else { try { fs.unlinkSync(parkFilePath()); } catch {} }   // already awake — wake is a no-op
  }
}

/* ---------- probes ---------- */

// Raw framebuffer capture: 16-byte header (w,h,format,colorspace) + RGBA. Measured 0.31s /
// 4MB on this host — cheap at one per minute. maxLuma over a ~1/97 pixel sample separates a
// black frame (SF dead, GPU wedge — maxLuma 0) from any real Waze frame (measured 234 in day
// mode; night mode keeps white road labels well above 10). md5 over the full pixel buffer
// detects change: an idle Waze is BYTE-identical between captures (measured), so ANY redraw
// flips the hash.
async function frameProbe() {
  const r = await runBuf('adb', ['-s', SERIAL, 'exec-out', 'screencap'], 15000);
  if (!r.ok || r.buf.length < 1040) return null;
  const b = r.buf, w = b.readUInt32LE(0), h = b.readUInt32LE(4);
  if (!w || !h || w > 8192 || h > 8192 || b.length < 16 + w * h * 4) return null;
  let max = 0;
  for (let i = 16; i < b.length - 3; i += 4 * 97) {
    const l = 0.299 * b[i] + 0.587 * b[i + 1] + 0.114 * b[i + 2];
    if (l > max) max = l;
  }
  return { md5: createHash('md5').update(b.subarray(16)).digest('hex'), maxLuma: Math.round(max), w, h };
}

// Last GPS fix the guest's location service actually delivered — reading it back is the only
// proof injection LANDS (console 'OK' is not: qemud/HAL can drop sentences silently).
async function readGpsLoc() {
  const r = await adb('shell', 'dumpsys', 'location');
  if (!r.ok) return null;
  const m = /last location=Location\[gps (-?\d+\.\d+),(-?\d+\.\d+)/.exec(r.out);
  return m ? { lat: +m[1], lon: +m[2] } : null;
}

// Anybody attached to our bridge? Covers pool customers (allocator upstream) AND direct
// clients (verify.mjs, an engineer's browser) — same lsof rule the allocator's park logic
// uses. With a client attached the canary must not touch the GPS.
async function clientsAttached() {
  const r = await run('lsof', ['-nP', `-iTCP:${PORT}`, '-sTCP:ESTABLISHED', '-t'], 8000);
  return r.ok && r.out.trim().length > 0;
}

// Great-circle metres between two fixes (for "did the position move while pixels froze").
function haversine(lat1, lon1, lat2, lon2) {
  const R = 6371000, r = Math.PI / 180;
  const dLa = (lat2 - lat1) * r, dLo = (lon2 - lon1) * r;
  const a = Math.sin(dLa / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(dLo / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

/* The idle canary: most of the product pipeline in one probe. Inject a ~30m GPS nudge through
   the emulator console and require (a) `dumpsys location` to show the fix DELIVERED and
   (b) the pixels to change — Waze redraws on position change (verified: it renders nothing
   otherwise), so a changed hash proves Waze -> renderer -> SurfaceFlinger -> framebuffer.
   The original position is restored immediately. Only ever called with zero clients attached:
   a customer's real GPS owns the position, and their moving map already IS the liveness
   signal (the frozen detector handles that case without injecting anything).

   INJECTION IS `geo nmea` WITH A FULLY-POPULATED RMC — the same path the bridge drives —
   NOT `geo fix`. Measured on this -no-passive-gps emulator (dev1, 2026-07-22 post-boot):
   `geo fix` answered OK and delivered NOTHING to the guest for 2+ minutes, while a full RMC
   sentence landed in `dumpsys location` within 2s. A canary must exercise the pipeline the
   product actually uses, and geo fix is not it. RMC format rules (ranchu HAL sscanf, see
   server.js): 6-digit time, DDMM.MMMM with zero-padded width, non-empty variation, hardcoded
   *47 checksum (not validated). */
function nmeaDegMin(absDeg, width) {
  const d = Math.floor(absDeg);
  const m = (absDeg - d) * 60;
  return (d * 100 + m).toFixed(4).padStart(width, '0');
}
function gprmcFor(lat, lon, now = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  const t = `${p(now.getUTCHours())}${p(now.getUTCMinutes())}${p(now.getUTCSeconds())}`;
  const d = `${p(now.getUTCDate())}${p(now.getUTCMonth() + 1)}${p(now.getUTCFullYear() % 100)}`;
  return `$GPRMC,${t},A,${nmeaDegMin(Math.abs(lat), 9)},${lat >= 0 ? 'N' : 'S'},` +
         `${nmeaDegMin(Math.abs(lon), 10)},${lon >= 0 ? 'E' : 'W'},0.00,0.00,${d},0.0,W*47`;
}
async function runCanary() {
  counters.canaries++;
  lastCanaryAt = Date.now();
  const loc = await readGpsLoc();
  if (!loc) return { skip: 'no gps fix on record — nothing safe to verify against' };
  const before = await frameProbe();
  if (!before) return { skip: 'screencap failed' };
  const nudged = +(loc.lat + 30 / 111320).toFixed(6);
  const inj = await consoleCmd(`geo nmea ${gprmcFor(nudged, loc.lon)}`, 8000);
  if (!inj.ok) return { consoleDead: true };
  await sleep(2500);
  const back = await readGpsLoc();
  const after = await frameProbe();
  await consoleCmd(`geo nmea ${gprmcFor(loc.lat, loc.lon)}`, 8000);   // put the dot back
  return {
    landed: !!(back && Math.abs(back.lat - nudged) < 2e-4),  // ~22m tolerance
    changed: !!(after && after.md5 !== before.md5),
  };
}

/* ---------- health model + escalation ladder ---------- */

// problem -> { rung: cheapest remedy that can fix it, confirm: consecutive observations
// before acting }. am/sf-dead map straight to R4: both 2026-07-22 wedges were only ever
// cured by a cold boot (the crash was host-side GPU state — a guest reboot inherits the
// same qemu). confirm=2 keeps boot/wake races from triggering surgery.
const PROBLEMS = {
  'waze-gone':   { rung: 1, confirm: 4 },   // routine relaunch runs every tick anyway; the
                                            // ladder enters after 4 relaunches changed nothing
  'frozen':      { rung: 1, confirm: 1 },   // its own 5-probe window is the confirmation
  'render-dead': { rung: 3, confirm: 2 },   // canary: fix landed, pixels never changed
  'gps-dead':    { rung: 3, confirm: 2 },   // canary: injection did not land / console dead
  'black':       { rung: 3, confirm: 2 },   // black frames = GPU/renderer trouble
  'bridge-dead': { rung: 2, confirm: 1 },
  'am-dead':     { rung: 4, confirm: 2 },
  'sf-dead':     { rung: 4, confirm: 2 },
  'adb-dead':    { rung: 4, confirm: 1 },
};
const RUNG_NAMES = ['relaunch-waze', 'forcestop-waze', 'restart-bridge', 'guest-reboot',
                    'cold-boot', 'golden-boot', 'quarantine'];

// AUDIO is judged OUTSIDE the ladder, on purpose. The signal (from the bridge's
// /audio-status) is structural: with AUDIO_SOURCE=output the capture emits ~50 Opus
// packets/s even during total silence (DTX), so "no packets" is chain-dead, never a quiet
// drive — the probe cannot cry wolf on a drive with no turns. The bridge heals its own
// audio (recycling the capture chain is cheaper than every ladder rung and touches nothing
// else); this side only REPORTS, so audio trouble can never escalate into bridge restarts
// or device reboots — silence is annoying, a cold boot mid-drive is dangerous.
// AUDIO_CONFIRM ticks (~60s) of dead reads before the health file says so: the bridge's
// first recycle completes well inside that, so a self-healed blip is never reported at all.
const AUDIO_CONFIRM = Number(process.env.AUDIO_CONFIRM || 3);
let audioDeadStreak = 0, lastAudioProbe = null;
const audioDeadConfirmed = () => audioDeadStreak >= AUDIO_CONFIRM;

let tickN = 0;
const streaks = {};                    // problem -> consecutive ticks observed
let lastMd5 = null, frozenProbes = 0, freezeGps = null, lastLuma = -1;
let canaryFails = 0, lastCanaryAt = 0, lastCanaryProblem = null;
let lastActionRung = -1, lastActionAt = 0;
let settleUntil = 0;
let greenTicks = 0, healNoted = true;
let quarantined = false, lastQuarRetry = 0;
const healEvents = [];                 // [{t, rung}] — flap detection window
const counters = { relaunches: 0, forceStops: 0, bridgeRestarts: 0, guestReboots: 0,
                   coldBoots: 0, goldenBoots: 0, canaries: 0, heals: 0 };
const notes = [];                      // ring buffer, shipped in the health file
function note(msg) {
  log(msg);
  notes.push({ t: new Date().toISOString(), msg });
  while (notes.length > 30) notes.shift();
}
function resetFrameState() { lastMd5 = null; frozenProbes = 0; freezeGps = null; }
// Rebooting remedies (R3+) reset every streak — it is a fresh world. App-level remedies keep
// the waze-gone streak: that count is what drives the wedge-B fast path to cold boot.
function resetStreaks(keepWaze) {
  for (const k of Object.keys(streaks)) if (!(keepWaze && k === 'waze-gone')) streaks[k] = 0;
  canaryFails = 0;
}

// Allocator-written hints: {wipeOk, golden, wipeAt}. wipeOk gates the golden-boot rung (a
// golden restore would destroy a premium customer's session — only the allocator knows the
// tiers); wipeAt is stamped when a grace-reclaim golden restore starts (~25s in which the
// guest reboots) so probes stand down instead of "detecting" the restore. No hints file =
// no golden rung, which is the safe default.
const hintsPath = () => (AVD ? `/tmp/emla-hints-${AVD}.json` : null);
function readHints() {
  try { return JSON.parse(fs.readFileSync(hintsPath(), 'utf8')); } catch { return null; }
}
function goldenAllowed() {
  const h = readHints();
  return !!(h && h.wipeOk && h.golden && snapshotOnDisk(h.golden));
}

function flapping() {
  const cut = Date.now() - FLAP_WINDOW_MS;
  while (healEvents.length && healEvents[0].t < cut) healEvents.shift();
  return healEvents.length >= FLAP_ACTIONS;
}

function currentState(confirmed) {
  if (parked || parking) return 'parked';
  // A boot that is part of an unfinished heal cycle is still an outage ('healing', red in
  // /health); a routine wake/park boot is a healthy transition ('booting', green).
  if (booting) return quarantined ? 'dead' : (!healNoted && lastActionRung >= 3 ? 'healing' : 'booting');
  if (quarantined) return 'dead';
  if (confirmed && confirmed.length) return 'healing';
  if (Object.values(streaks).some((v) => v > 0) || canaryFails > 0) return 'suspect';
  if (Date.now() < settleUntil) return 'settling';
  return 'ok';
}

const healthPath = () => (AVD ? `/tmp/emla-health-${AVD}.json` : null);
function writeHealth(confirmed, probes) {
  const p = healthPath();
  if (!p || ONCE) return;
  // Audio degrades the reported state but never the ladder: 'degraded' tells the allocator
  // (and /health, and the admin page) that the customer has no voice guidance, while the
  // device keeps leasing — a working map without voice beats "pool full". Deeper states
  // (parked/healing/dead/booting) keep their name; audio is moot while they hold.
  const ladderState = currentState(confirmed || []);
  const audioBad = audioDeadConfirmed();
  const doc = {
    ts: Date.now(), avd: AVD, port: PORT, serial: SERIAL, pid: process.pid, heal: HEAL,
    state: audioBad && ['ok', 'suspect', 'settling'].includes(ladderState) ? 'degraded' : ladderState,
    problems: audioBad ? [...(confirmed || []), 'audio-dead'] : (confirmed || []),
    audio: (parked || parking) ? null : lastAudioProbe,
    streaks: Object.fromEntries(Object.entries(streaks).filter(([, v]) => v > 0)),
    probes: probes || null,
    frame: { frozenProbes, lastLuma },
    ladder: { rung: lastActionRung, action: lastActionRung >= 0 ? RUNG_NAMES[lastActionRung] : null,
              lastActionAt: lastActionAt || null },
    quarantined, flapping: flapping(), canaryFails,
    counters, notes: notes.slice(-10),
  };
  try {
    fs.writeFileSync(p + '.tmp', JSON.stringify(doc));
    fs.renameSync(p + '.tmp', p);
  } catch {}
}

// One full probe pass. Ordered so lower layers gate higher ones: a dead adb makes every
// guest probe meaningless, a dead AM makes `dumpsys window` untrustworthy, a missing Waze
// makes frame content uninteresting.
async function runProbes() {
  const observed = new Set();
  const probes = { tick: tickN };
  probes.adb = await deviceAlive();
  if (!probes.adb) {
    observed.add('adb-dead');
    probes.bridge = await bridgeAlive();
    if (!probes.bridge) observed.add('bridge-dead');
    return { observed, probes };
  }
  probes.am = await amAlive();
  const sf = await sfAlive();
  probes.sf = sf.ok;
  probes.sfSvc = sf.svc;
  if (!probes.am) observed.add('am-dead');
  if (!sf.ok) observed.add('sf-dead');
  probes.bridge = await bridgeAlive();
  if (!probes.bridge) observed.add('bridge-dead');
  if (probes.am) {
    probes.waze = await wazeForeground();
    // In maintenance the owner is deliberately somewhere other than Waze — never treat that as
    // a fault, or the ladder climbs to a guest reboot and destroys what they are configuring.
    if (!probes.waze && !(await inMaintenance())) observed.add('waze-gone');
  }

  // Audio liveness (2026-07-23: capture silently dead through a live drive while every probe
  // here read green — the customer was the monitoring). Carried into the health file, NOT
  // into `observed`: see the AUDIO_CONFIRM note — this must never reach the ladder.
  if (probes.bridge) {
    const a = await audioStatus();
    lastAudioProbe = a;
    if (a) probes.audio = { state: a.state, lastPacketAgoMs: a.lastPacketAgoMs,
                            lastVoiceAgoMs: a.lastVoiceAgoMs, recycles: a.recycles };
    // 'off' is an operator choice, 'no-device' is the bridge seeing what our adb probe just
    // contradicted (a race mid-boot) — neither is evidence. Dead = the bridge gave up
    // ('failed') or packets stopped long past the bridge's own stall+recycle window.
    const dead = !!a && a.state !== 'off' && a.state !== 'no-device' &&
      (a.state === 'failed' || a.lastPacketAgoMs == null || a.lastPacketAgoMs > 30000);
    audioDeadStreak = dead ? audioDeadStreak + 1 : 0;
    if (dead && audioDeadStreak === AUDIO_CONFIRM) {
      note(`audio dead (${a.state}, last packet ${a.lastPacketAgoMs == null ? 'never' : Math.round(a.lastPacketAgoMs / 1000) + 's ago'}, ` +
        `${a.recycles} recycles) — bridge self-heal has not recovered it; reporting degraded`);
    }
  } else { audioDeadStreak = 0; lastAudioProbe = null; }

  // Frame + GPS probes: every FRAME_EVERY-th tick, only while the guest can plausibly render.
  if (probes.am && probes.sf && probes.waze && tickN % FRAME_EVERY === 0 && Date.now() >= settleUntil) {
    const f = await frameProbe();
    if (f) {
      probes.frame = { maxLuma: f.maxLuma };
      lastLuma = f.maxLuma;
      if (f.maxLuma < 10) observed.add('black');
      const gps = await readGpsLoc();
      if (f.md5 === lastMd5) {
        frozenProbes++;
        // Frozen only counts when the world moved and the pixels did not: the GPS position
        // advanced >80m across the freeze window (a customer driving) while the frame stayed
        // identical. Without movement, stillness is what an idle Waze legitimately does.
        if (gps && freezeGps && haversine(freezeGps.lat, freezeGps.lon, gps.lat, gps.lon) > 80
            && frozenProbes >= FROZEN_PROBES) {
          observed.add('frozen');
        }
      } else {
        frozenProbes = 0;
        freezeGps = gps;
        canaryFails = 0;               // pixels moving = renderer alive; forget old suspicion
        lastCanaryProblem = null;
      }
      lastMd5 = f.md5;

      // Idle canary: long stillness with nobody attached — verify the pipeline actively.
      if (frozenProbes >= CANARY_AFTER_PROBES && Date.now() - lastCanaryAt > CANARY_COOLDOWN_MS
          && !readParkFile() && !(await clientsAttached())) {
        if (HEAL) {
          const c = await runCanary();
          probes.canary = c;
          if (c.skip) { /* nothing provable this pass */ }
          else if (c.consoleDead || !c.landed) {
            canaryFails++; lastCanaryProblem = 'gps-dead';
            note(`canary FAIL (${canaryFails}): GPS injection ${c.consoleDead ? 'console unreachable' : 'did not land in dumpsys location'}`);
          } else if (!c.changed) {
            canaryFails++; lastCanaryProblem = 'render-dead';
            note(`canary FAIL (${canaryFails}): fix landed but pixels never changed — renderer suspected dead`);
          } else {
            canaryFails = 0; lastCanaryProblem = null;
            frozenProbes = 0;          // proven alive; restart the stillness window
            note('canary ok — GPS landed and frame changed');
          }
        }
      }
    }
  }
  if (canaryFails >= 2 && lastCanaryProblem) observed.add(lastCanaryProblem);
  return { observed, probes };
}

function confirmedProblems(observed) {
  for (const k of Object.keys(PROBLEMS)) {
    streaks[k] = observed.has(k) ? (streaks[k] || 0) + 1 : 0;
  }
  return Object.keys(PROBLEMS).filter((k) => (streaks[k] || 0) >= PROBLEMS[k].confirm);
}

// Skip rungs that cannot apply to the confirmed failure set.
function nextApplicable(r, confirmed) {
  const has = (p) => confirmed.includes(p);
  for (let x = Math.max(0, r); x <= 6; x++) {
    if ((x === 0 || x === 1) && (has('am-dead') || has('adb-dead'))) continue;  // no AM to talk to
    if (x === 2 && !has('bridge-dead')) continue;                              // bridge is fine
    if (x === 3 && has('adb-dead')) continue;                                  // can't reach adbd
    if (x === 5 && !goldenAllowed()) continue;                                 // would eat a premium session
    return x;
  }
  return 6;
}

async function execRung(r, confirmed) {
  lastActionAt = Date.now();
  lastActionRung = r;
  healNoted = false;
  greenTicks = 0;
  healEvents.push({ t: Date.now(), rung: r });
  note(`HEAL rung ${r} (${RUNG_NAMES[r]}) for [${confirmed.join(', ')}]${flapping() ? ' — FLAPPING' : ''}`);
  switch (r) {
    case 0: {
      counters.relaunches++;
      const m = await launchWaze();
      if (/Unable to connect to activity manager|is the system running/i.test(m.out || '')) {
        note('relaunch failed: activity manager unreachable — system wedged (probes will confirm)');
      }
      break;
    }
    case 1:
      counters.forceStops++;
      await adb('shell', 'am', 'force-stop', 'com.waze');
      await sleep(1500);
      await launchWaze();
      break;
    case 2: await restartBridge(); break;
    case 3: counters.guestReboots++; await guestReboot(); break;
    case 4: counters.coldBoots++; await coldBoot(); break;
    case 5: {
      counters.goldenBoots++;
      const g = (readHints() || {}).golden;
      note(`golden boot — wiping to snapshot '${g}' (allocator hints say no session is at risk)`);
      await killQemu();
      await run('adb', ['kill-server'], 10000);
      await sleep(2000);
      await run('adb', ['start-server'], 10000);
      const ok = await bootEmulator(g);
      if (!(await bridgeAlive())) await restartBridge();
      if (ok && !(await wazeForeground())) await launchWaze();
      break;
    }
    case 6:
      quarantined = true;
      lastQuarRetry = Date.now();
      note(`QUARANTINE — every remedy failed for [${confirmed.join(', ')}]; retrying ${goldenAllowed() ? 'golden boot' : 'cold boot'} every ${Math.round(QUAR_RETRY_MS / 60000)}min; owner alerted via health file`);
      break;
  }
  settleUntil = Date.now() + SETTLE_MS[r];
  resetStreaks(r < 3);                 // remedies reset the evidence; failures must re-confirm
  if (r >= 3) resetFrameState();
}

function greenTick() {
  greenTicks++;
  if (greenTicks >= GREEN_CONFIRM && lastActionRung >= 0 && !healNoted) {
    healNoted = true;
    counters.heals++;
    note(`healed — green for ${greenTicks} ticks after ${RUNG_NAMES[lastActionRung]}`);
  }
  // The ladder decays only after a sustained quiet period; failing again sooner starts one
  // rung higher (that is the flap ratchet).
  if (lastActionAt && Date.now() - lastActionAt > ESCALATE_WINDOW_MS) lastActionRung = -1;
}

let tickBusy = false;
let lastConfirmed = [];
async function tick() {
  // Re-entrancy guard: a tick awaiting a long remedy (cold boot ≈ minutes) must not overlap
  // the next interval tick — overlapping probes against a mid-remedy device would "detect"
  // the remedy itself and double-fire it. Still refresh the health file, or a multi-minute
  // remedy would age it into 'unknown' exactly while the allocator most needs the truth.
  if (tickBusy) { writeHealth(lastConfirmed, null); return; }
  tickBusy = true;
  try { await tickInner(); } finally { tickBusy = false; }
}
async function tickInner() {
  tickN++;
  if (booting) { writeHealth([], null); return; }
  // Parked on purpose: the device is DOWN and that is fine — probing adb would "detect" a
  // wedge and cold-boot the savings away. Keep the bridge alive though: /health judges the
  // pool by bridges, and a parked device must not read as an outage.
  if (parked || parking) {
    /* A park marker is a CLAIM, not proof — and an orphaned one is the most dangerous state in
       this file, because it makes a genuinely DEAD device look deliberately down: every probe
       and every rung below is skipped, so the ladder never runs and nothing ever escalates.
       Measured 2026-07-23 on dev2: a stale marker outlived a crash and this watchdog sat
       restarting the bridge every 20s for minutes (a bridge with no emulator behind it dies
       instantly, forever) while the device stayed dead. Only a human broke the loop — exactly
       the outcome self-healing exists to prevent.

       Two independent ways out, because "parked" must never be somewhere a wedge can hide:
         1. A parked device is supposed to have NO emulator. If qemu is running or adb answers,
            the claim is false on its face — drop it and diagnose reality.
         2. Otherwise it may be genuinely parked, so keep its bridge alive (/health judges the
            pool by bridges, and a parked device must not read as an outage) — but a bridge
            that will not STAY up is not a healthy park either. Bounded. */
    if (parked && !parking && ((await qemuRunning()) || (await deviceAlive()))) {
      note('park marker stale — device is actually up; dropping it and resuming checks');
      try { fs.unlinkSync(parkFilePath()); } catch {}
      parked = false;
    } else {
      if (!parking && !(await bridgeAlive())) {
        parkedBridgeFails++;
        await restartBridge();
        if (parkedBridgeFails >= PARKED_BRIDGE_MAX) {
          parkedBridgeFails = 0;
          note('bridge will not stay up while parked — park is broken; resuming checks');
          try { fs.unlinkSync(parkFilePath()); } catch {}
          parked = false;
        }
      } else if (!parking) { parkedBridgeFails = 0; }
      if (parked || parking) { writeHealth([], null); return; }
    }
  }
  // A golden restore (grace wipe) reboots the guest for ~25s — stand down rather than
  // diagnosing the restore as a wedge (the allocator stamps wipeAt when it starts one).
  const hints = readHints();
  if (hints && hints.wipeAt && Date.now() - hints.wipeAt < WIPE_SETTLE_MS) {
    writeHealth([], { wiping: true });
    return;
  }

  const { observed, probes } = await runProbes();
  const confirmed = confirmedProblems(observed);

  if (!confirmed.length) {
    // Green means NOTHING observed — an unconfirmed blip resets the green count too, so a
    // problem flapping just under its confirmation threshold can neither be declared healed
    // nor sneak a device out of quarantine.
    if (observed.size === 0) greenTick(); else greenTicks = 0;
    if (quarantined && greenTicks >= GREEN_CONFIRM) {
      quarantined = false;
      lastActionRung = -1;
      note('RECOVERED — probes green, leaving quarantine');
    }
    if (probes.waze) await pinWaze();
    writeHealth(confirmed, probes);
    return;
  }

  greenTicks = 0;
  if (!HEAL) { writeHealth(confirmed, probes); return; }   // observe-only: report, never touch

  // Routine, non-escalating: Waze missing gets a relaunch attempt EVERY tick (the pre-ladder
  // behaviour), even during settle windows — a launch kick is idempotent and free. The ladder
  // additionally engages once relaunches keep changing nothing (confirm=4) or something
  // deeper is confirmed.
  if (observed.has('waze-gone') && !observed.has('am-dead')) {
    counters.relaunches++;
    log(`Waze not in front — relaunching (streak ${streaks['waze-gone']})`);
    await launchWaze();
  }

  if (quarantined) {
    // Healing gave up; the owner owns this device now. Keep probing (so a manual fix is
    // noticed and celebrated), retry the big hammer on a slow clock, and otherwise stay out.
    if (Date.now() - lastQuarRetry > QUAR_RETRY_MS) {
      lastQuarRetry = Date.now();
      note('quarantine retry');
      await execRung(nextApplicable(goldenAllowed() ? 5 : 4, confirmed), confirmed);
    }
    writeHealth(confirmed, probes);
    return;
  }

  if (Date.now() >= settleUntil) {
    let base = Math.max(...confirmed.map((p) => PROBLEMS[p].rung));
    // Wedge-B fast path (kept from the previous fix): ~2min of relaunches that change
    // nothing means something below Waze is broken even if every component probe reads
    // green — go straight for the proven remedy instead of climbing through app-level rungs.
    if ((streaks['waze-gone'] || 0) >= WAZE_STUCK_TICKS) base = Math.max(base, 4);
    let rung = base;
    // Flap ratchet: trouble again within the escalation window climbs one rung past the last
    // remedy, whatever the nominal mapping says — repeating a remedy that did not stick is
    // how the old watchdog relaunched Waze into a corpse forever.
    if (lastActionRung >= 0 && lastActionAt && Date.now() - lastActionAt < ESCALATE_WINDOW_MS) {
      rung = Math.max(base, lastActionRung + 1);
    }
    await execRung(nextApplicable(Math.min(rung, 6), confirmed), confirmed);
  }
  writeHealth(confirmed, probes);
}

/* ---------- entry ---------- */

if (ONCE) {
  // One probe pass, JSON to stdout, no daemon, no health file. --canary adds a forced
  // GPS-nudge canary (refused if anyone is attached to the bridge).
  (async () => {
    if (!AVD) AVD = (await resolveAvd()) || AVD;
    const pf = readParkFile();
    if (pf && !(await qemuRunning())) {
      console.log(JSON.stringify({ avd: AVD, state: 'parked', park: pf }, null, 2));
      process.exit(0);
    }
    const { observed, probes } = await runProbes();
    let canary = null;
    if (ONCE_CANARY) {
      canary = (await clientsAttached()) ? { skip: 'clients attached — canary refused' } : await runCanary();
    }
    console.log(JSON.stringify({
      avd: AVD, serial: SERIAL, port: PORT,
      probes, observed: [...observed], canary,
      clientsAttached: await clientsAttached(),
    }, null, 2));
    process.exit(0);
  })();
} else {
  log(`watchdog started (avd=${AVD || 'auto-detect'} port=${PORT} headless=${process.env.HEADLESS !== '0'} park=${PARK_ENABLED} heal=${HEAL})`);
  (async () => {
    // Adopt state before the first tick, or a watchdog restart would cold-boot a parked device.
    if (!AVD) AVD = (await resolveAvd()) || AVD;
    const pf = PARK_ENABLED ? readParkFile() : null;
    if (pf && !(await qemuRunning())) {
      if (pf.want === 'park') { parked = true; log('adopting parked state from a previous run'); }
      else if (pf.want === 'wake') { parked = true; await doWake(pf); }
    }
    writeHealth([], null);
    setInterval(() => { tick().catch((e) => log('tick error: ' + e.message)); }, TICK_MS);
    setInterval(() => { fastLoop().catch((e) => log('park loop error: ' + e.message)); }, 1000);
    tick().catch(() => {});
  })();
}
