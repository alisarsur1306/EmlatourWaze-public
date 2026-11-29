// EmlatourWaze bridge: Android emulator <-> car browser.
//   video : adb screenrecord (H.264 annex-b) -> websocket -> WebCodecs VideoDecoder
//   touch : websocket -> adb shell input
//   gps   : car's navigator.geolocation -> websocket -> adb emu geo fix
// ponytail: no WebRTC stack — tesla-iptv already proves WebCodecs decodes H.264 in this car.

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { authorizeBridgeToken } from './lease-token.mjs';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const WIN = process.platform === 'win32';
// Without this, every adb touch/GPS/scrcpy probe flashes a CMD window on Windows.
const WIN_SPAWN_OPTS = WIN ? { windowsHide: true } : {};
const adbExec = (args, cb) => execFile('adb', args, WIN_SPAWN_OPTS, cb);
const adbSpawn = (args, opts = {}) => spawn('adb', args, { ...WIN_SPAWN_OPTS, ...opts });
const PORT = Number(process.env.PORT || 8080);
/* DEVICE_ID — the pool registry id (e.g. pc1-dev1). Required on multi-device remote hosts so a
   lease minted for device A cannot open device B's bridge. Local single-Mac bridges may leave
   it unset; lease tokens then only check the HMAC + expiry. */
const DEVICE_ID = process.env.DEVICE_ID || '';
// Per-instance offset so several bridges (one per device) never collide on the local forward
// ports or scrcpy scids. `adb forward tcp:PORT` is keyed by the LOCAL port, so two devices
// sharing 27183 silently route the second one over the first — which broke dev2's touch/audio
// while dev1 worked. dev1(:8080)=0, dev2(:8082)=1, ...
const INSTANCE = Math.max(0, Math.round((PORT - 8080) / 2));
// Full remote control of a device — never expose without this.
// Order: env var, then bridge/.token (accepts "TOKEN=abc" or a bare "abc"), then the dev default.
function tokenFromFile() {
  try {
    const raw = fs.readFileSync(path.join(DIR, '.token'), 'utf8').trim();
    const m = /^(?:TOKEN\s*=\s*)?(\S+)$/m.exec(raw);
    return m && m[1];
  } catch { return null; }
}
const TOKEN = process.env.BRIDGE_TOKEN || tokenFromFile() || 'waze-local-dev';
const SERIAL = process.env.ANDROID_SERIAL || 'emulator-5554';
function authToken(tok) { return authorizeBridgeToken(TOKEN, tok, DEVICE_ID || null); }
// The stream follows the guest framebuffer. Mac AVDs are 720x450 (density 120 → same ~960dp
// layout as the old 960x600@160), so STREAM_MAX_W=720 is 1:1 — no scale on the encode path.
// History: 1280x800 painted ~2fps on Tesla canvas (decode was fine); 960x600 painted ~30fps;
// we then streamed a downscale of 960→720. Matching the AVD to 720 removes that scale step.
// ABR may still drop width under congestion (L3/L4). Override STREAM_MAX_W only after a paint
// measurement in the car.
const STREAM_MAX_W = +process.env.STREAM_MAX_W || 720;
// Driving default 2.0Mbps at 720 — leaner than 2.5 for cellular/dual-stream, still legible.
// ABR (on by default) steps up toward STREAM_BITRATE_MAX on a clean link and down under load.
// Override with STREAM_BITRATE= / STREAM_BITRATE_MAX=.
const STREAM_BITRATE = +process.env.STREAM_BITRATE || 2000000;
const STREAM_BITRATE_MAX = +process.env.STREAM_BITRATE_MAX || Math.max(STREAM_BITRATE, 3500000);
let STREAM_W = +process.env.STREAM_W || 1280, STREAM_H = +process.env.STREAM_H || 800;
const STREAM_PINNED = !!(+process.env.STREAM_W && +process.env.STREAM_H);
let curBitrate = STREAM_BITRATE;         // starts lean; ABR may boost to STREAM_BITRATE_MAX or drop under load
const SEGMENT_SECONDS = 180;             // screenrecord's hard ceiling
// Owner "back door": when true the kiosk is off and the new-lease Waze restart is suppressed,
// so the device can be driven like an ordinary Android tablet. Toggled by POST /admin/maintenance.
let MAINTENANCE = false;
// How many failed captures to tolerate while the device is present but still booting. With the
// backoff below (200ms growing to a 5s cap) 30 attempts is ~90s — far more than a park-wake
// (~5-7s) or a cold boot (~30s), while still handing a half-booted device to the watchdog.
const WAKE_MAX_FAILS = 30;

const adbArgs = (...a) => ['-s', SERIAL, ...a];
const adb = (...a) => new Promise((res) => adbExec(adbArgs(...a), (e, out) => res(e ? '' : out)));

// Is OUR device actually present? A bridge is bound to one ANDROID_SERIAL; if that emulator
// dies (killed by hand, wedged, or a snapshot restore mid-flight), every adb call fails and
// the capture loop below must NOT keep respawning — that was the orphan pile-up that spawned
// dozens of failing screenrecord processes and dragged the whole machine's fps down.
function deviceAlive() {
  return new Promise((res) => {
    const c = adbExec(adbArgs('shell', 'getprop', 'sys.boot_completed'),
      (e, out) => res(!e && String(out).trim() === '1'));
    setTimeout(() => { try { c.kill(); } catch {} res(false); }, 3000);
  });
}

// Is our device merely BOOTING rather than gone? deviceAlive() keys on sys.boot_completed=1,
// so a device restoring its golden snapshot (park-wake, ~5-7s, longer from cold) reads exactly
// like a dead one. That cost a live customer a session on 2026-07-25: the allocator woke dev1
// and handed out the lease 2s later, screenrecord hit "device offline" 4 times in ~1s, and the
// bridge exited MID-SESSION — killing the customer's socket, forcing a watchdog respawn and a
// reconnect storm. `adb devices` still lists the serial while it boots (state offline/booting),
// and lists nothing once the emulator is truly gone — which is the distinction we were missing.
function deviceKnown() {
  return new Promise((res) => {
    const c = adbExec(['devices'], (e, out) =>
      res(!e && new RegExp(`^${SERIAL}\\s`, 'm').test(String(out))));
    setTimeout(() => { try { c.kill(); } catch {} res(false); }, 3000);
  });
}

// deviceW/H start as PLACEHOLDERS and are only trustworthy once `wm size` has actually
// answered. deviceSizeKnown is that proof, and it is load-bearing: a bridge that starts while
// its device is parked gets no answer, and on 2026-07-25 ABR then scaled the stream from the
// 1080x2400 placeholder and re-encoded a 1280x800 LANDSCAPE device at 720x1600 PORTRAIT — the
// car could not render it. Nothing may resize the stream until this flag is true.
let deviceW = 1080, deviceH = 2400;
let deviceSizeKnown = false;

function probeDeviceSize() {
  adb('shell', 'wm', 'size').then((out) => {
    const m = /(\d+)x(\d+)/.exec(out);
    if (!m) return;                                  // device absent/booting — caller retries
    const w = +m[1], h = +m[2];
    if (!w || !h) return;
    const changed = w !== deviceW || h !== deviceH;
    deviceW = w; deviceH = h;
    const first = !deviceSizeKnown;
    deviceSizeKnown = true;
    if (!STREAM_PINNED && (first || changed)) {
      // Downscale to the cap, keeping the guest's aspect ratio so the car never letterboxes.
      // H.264 needs even dimensions; wm size is always even in practice, but a stray odd
      // value would make screenrecord fail outright rather than degrade.
      setStreamSize(ABR ? ABR_RUNGS[abrRung][1] : STREAM_MAX_W);
      console.log(`device ${deviceW}x${deviceH} — streaming ${STREAM_W}x${STREAM_H}`);
    }
  });
}
probeDeviceSize();
// Keep asking until the device answers. A parked device answers nothing at boot, and without
// this the placeholder dimensions would stand for the life of the process.
const sizeProbe = setInterval(() => { if (!deviceSizeKnown) probeDeviceSize(); }, 5000);
if (sizeProbe.unref) sizeProbe.unref();

/* ---------- static ---------- */
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  // GPS side-channel. The WebSocket shares one TCP stream with megabytes of video; on a
  // degraded link a fix queued behind that backlog is a fix Waze never gets in time, and a
  // half-dead socket can swallow fixes for tens of seconds before anyone notices. A separate
  // short-lived POST rides its own HTTP/2 stream through the tunnel (and its own TCP directly),
  // so the page uses it the moment the socket is down or visibly stalled. Same token as the
  // socket: this changes the device's position, it is not a public endpoint.
  if (req.method === 'POST' && url.pathname === '/gps') {
    // Accept the internal BRIDGE_TOKEN OR a short-lived lease token (direct remote stream —
    // the car beacons GPS here with the lease the allocator minted, never the master token).
    if (!authToken(url.searchParams.get('token'))) { res.writeHead(403).end(); return; }
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 4096) req.destroy(); });
    req.on('end', () => {
      try {
        const m = JSON.parse(body);
        if (m && m.type === 'gps') handleControl(m);
      } catch {}
      res.writeHead(204).end();
    });
    return;
  }
  // Audio liveness, machine-readable. The watchdog polls this every tick and carries the
  // verdict into its health file -> allocator /health -> admin page — the missing signal
  // behind 2026-07-23's silent-audio drive. Read-only operational telemetry (no positions,
  // no tokens), so it is as public as the allocator's /health.
  if (req.method === 'GET' && url.pathname === '/audio-status') {
    const now = Date.now();
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify({
      capture: activeBackend, captureMode: CAPTURE,   // 'grpc:h264_videotoolbox' vs 'screenrecord'
      source: AUDIO_SOURCE, state: audioStats.state,
      packets: audioStats.packets, voicePackets: audioStats.voicePackets, bytes: audioStats.bytes,
      lastPacketAgoMs: audioStats.lastPacketAt ? now - audioStats.lastPacketAt : null,
      lastVoiceAgoMs: audioStats.lastVoiceAt ? now - audioStats.lastVoiceAt : null,
      starts: audioStats.starts, recycles: audioStats.recycles,
      fruitlessRecycles: audioStats.fruitlessRecycles,
      listeners: audioClients.size, ts: now,
    }));
    return;
  }
  // Manual/ops lever: force one audio-chain rebuild. Token in the HEADER (never a URL — the
  // credential policy), because this injects work into the device path.
  if (req.method === 'POST' && url.pathname === '/audio/restart') {
    if (req.headers['x-bridge-token'] !== TOKEN) { res.writeHead(403).end(); return; }
    if (AUDIO_SOURCE === 'off') { res.writeHead(409).end('audio off'); return; }
    recycleAudio('restart requested via /audio/restart');
    audioStats.fruitlessRecycles = Math.max(0, audioStats.fruitlessRecycles - 1);  // manual kick is not evidence of failure
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  // Fresh-session Waze render. A Waze restored from a snapshot (golden boot or park-wake) draws a
  // DARK/blank map until the app is fully RESTARTED — refocusing it (kiosk monkey) is not enough
  // (verified 2026-07-23). The allocator POSTs here on a NEW lease ONLY — never a reconnect or a
  // background-return — so this is the "first entrance" restart the product wants. Token in the
  // HEADER (device-path work, never a URL), same policy as /audio/restart.
  if (req.method === 'POST' && url.pathname === '/waze/restart') {
    if (req.headers['x-bridge-token'] !== TOKEN) { res.writeHead(403).end(); return; }
    if (MAINTENANCE) {                             // owner is configuring the device by hand
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, skipped: 'maintenance' }));
      return;
    }
    restartWazeWhenReady('allocator new-lease');   // async; waits for boot, then force-stop+relaunch
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  // MAINTENANCE ("back door", owner only): ?on=1 drops the kiosk so the device behaves like a
  // normal Android tablet — needed for anything that lives outside Waze (Gboard languages, the
  // Hebrew keyboard, Settings). Also suppresses the new-lease Waze restart so a stray connect
  // cannot wipe what you are in the middle of configuring. Token in the HEADER, same policy as
  // the other device-path endpoints, so only the owner can reach it. ?on=0 restores normal
  // service. NOTE: this does NOT take the device out of the pool — turn it on only when the
  // device shows 0 clients, and turn it off again when you are done.
  if (req.method === 'POST' && url.pathname === '/admin/maintenance') {
    if (req.headers['x-bridge-token'] !== TOKEN) { res.writeHead(403).end(); return; }
    const on = url.searchParams.get('on') !== '0';
    MAINTENANCE = on;
    KIOSK = on ? false : KIOSK_DEFAULT;
    console.log(`maintenance ${on ? 'ON — kiosk off, device is yours' : 'OFF — kiosk restored'}`);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, maintenance: MAINTENANCE, kiosk: KIOSK }));
    return;
  }
  // GET is deliberately UNAUTHENTICATED: it returns one boolean and nothing else, and the
  // watchdog (which holds no token) must be able to read it every tick to know it should stand
  // down. Changing the state still requires the token above.
  if (req.method === 'GET' && url.pathname === '/admin/maintenance') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ maintenance: MAINTENANCE, kiosk: KIOSK }));
    return;
  }
  // Serves the SAME drive.html that Vercel hosts (repo root) — one copy, two hosts.
  // .html only: this directory also holds server.js and node_modules.
  const file = url.pathname === '/' ? 'drive.html' : url.pathname.slice(1);
  const root = path.join(DIR, '..');
  const full = path.join(root, file);
  if (!full.startsWith(root) || !file.endsWith('.html')) { res.writeHead(403).end('forbidden'); return; }
  fs.readFile(full, (err, buf) => {
    if (err) { res.writeHead(404).end('not found'); return; }
    // Never cache the drive page. The Tesla browser held a stale copy across a deploy and the
    // driver saw old behaviour while the server was already serving the fix — indistinguishable
    // from "the fix didn't work". The page is ~30KB over a local tunnel; caching buys nothing.
    res.writeHead(200, {
      'content-type': file.endsWith('.html') ? 'text/html' : 'application/octet-stream',
      'cache-control': 'no-store, no-cache, must-revalidate, max-age=0',
      pragma: 'no-cache',
      expires: '0',
    });
    res.end(buf);
  });
});

/* ---------- H.264 annex-b -> access units ----------
   screenrecord emits SPS(7) PPS(8) IDR(5) then P-slices(1), one VCL NAL per frame.
   Accumulate non-VCL NALs and flush them together with the next VCL NAL. */
function createAuAssembler(onAccessUnit) {
  let buf = Buffer.alloc(0);
  let pending = [];
  const START = Buffer.from([0, 0, 1]);

  const emitNal = (nal) => {
    if (!nal.length) return;
    const type = nal[0] & 0x1f;
    if (type === 1 || type === 5) {
      const au = Buffer.concat([...pending.map(withStartCode), withStartCode(nal)]);
      pending = [];
      onAccessUnit(au, type === 5);
    } else if (type !== 9) {           // drop access-unit delimiters
      pending.push(nal);
    }
  };
  const withStartCode = (nal) => Buffer.concat([Buffer.from([0, 0, 0, 1]), nal]);

  return (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    let start = buf.indexOf(START);
    if (start < 0) return;
    let cursor = start + 3;
    for (;;) {
      const next = buf.indexOf(START, cursor);
      if (next < 0) break;
      let end = next;
      if (end > start && buf[end - 1] === 0) end--;   // 4-byte start code
      emitNal(buf.subarray(start + 3, end));
      start = next;
      cursor = next + 3;
    }
    buf = buf.subarray(start);          // keep the trailing partial NAL
  };
}

/* ---------- video stream ----------
   ONE capture shared by every client. Android has a single screen encoder, so a
   screenrecord per client makes them fight and all of them stall. */
const clients = new Set();
let proc = null, capturing = false, frame = 0;

/* Back-pressure. ws.send() never blocks — it queues without bound. On a degraded cellular
   link, video (the bulk of the bytes) piles up in that queue; when the link recovers, the car
   replays SECONDS of stale video before showing "now", and meanwhile the backlog keeps the
   pipe saturated against the very GPS/touch traffic that must not starve. Late video is worse
   than no video: drop frames instead of queueing them.
   H.264 P-frames reference their predecessors, so after dropping ANY frame the client must
   not be fed deltas until the next IDR — and screenrecord emits IDRs only at segment start
   (up to 180s apart), which is why dropping also *requests* one (capture restart, ~0.5s).
   NOTE: through the pool this send() is loopback to the allocator and never backs up — the
   allocator's relay applies the same policy on the real client socket. This copy matters for
   direct (?bridge=) connections, which face the tunnel themselves. */
// ~0.5s of video; beyond this, drop not queue. ABR keeps this "0.5s" honest at every rung
// (a fixed 256KB cap would be ~3.4s of latency at 0.6Mbps) — setRung recomputes it from curBitrate.
let VIDEO_MAX_BUFFERED = 256 * 1024;
let lastIdrReq = 0;
// Deliberate encoder kills (IDR request, client attach, ABR rung change) must be
// distinguishable from a capture dying on its own: spawnScreenrecord's exit handler treats a
// short-lived segment as a device failure (srFails -> growing backoff -> watchdog handover),
// and counting our own knife poisoned that ladder — a driver reconnecting twice within 5s
// paid a growing respawn backoff for nothing. All intentional kills go through killCapture.
let lastDeliberateKill = 0;
function killCapture() { lastDeliberateKill = Date.now(); proc?.kill(); }
let idrPending = null;
function requestIdr() {
  // A capture restart is a global ~0.5s hiccup — rate-limit so a stuck client cannot turn it
  // into a kill loop. But a rate-limited request must be QUEUED, not dropped: a decoder that
  // missed the previous keyframe by milliseconds (reset just after it flew past) would
  // otherwise wait for the 180s segment roll. Any keyframe on the wire cancels the queue —
  // see broadcast(), the want is satisfied by definition.
  if (!capturing) return;
  const wait = 2000 - (Date.now() - lastIdrReq);
  if (wait > 0) {
    if (!idrPending) idrPending = setTimeout(() => { idrPending = null; requestIdr(); }, wait);
    return;
  }
  lastIdrReq = Date.now();
  killCapture();
}
// Keyframe-on-attach. Every RECONNECT is an attach (through the pool too: the allocator opens
// a fresh upstream per client connection), and a joiner can only start decoding on an IDR —
// so an attach forces a capture restart, bypassing requestIdr's 2s limit: a driver returning
// from background must see the map in ~1s, not "up to 2s plus segment luck". The 700ms floor
// is the reconnect-storm guard: a restart younger than that already has the joiner's IDR in
// flight (a capture spawn BEGINS with SPS/PPS/IDR), so piling another kill on top only delays
// that keyframe — skipping is correct, not merely polite.
let lastAttachKill = 0;
function idrOnAttach() {
  if (!capturing) return;                  // addClient spawns fresh — that spawn IS the keyframe
  const now = Date.now();
  // Inside the floor, HAND THE WANT TO requestIdr instead of dropping it — the same "queued,
  // not dropped" contract requestIdr already keeps, and for the same reason. The floor assumes
  // the in-flight restart's IDR will reach this joiner, which holds when two clients attach
  // together; it does NOT hold when a zombie keeps clients.size >= 1 (a dead socket can linger
  // until HEARTBEAT_REAP tears it down — ~45s — or TCP gives up) and the reconnect therefore
  // lands here instead of on addClient's fresh-spawn path. Dropping then costs the joiner a
  // keyframe and screenrecord only emits the next one at the 180s segment roll — a frozen map
  // that a driver can only clear by reloading the page. broadcast() cancels the queued request
  // the moment any keyframe hits the wire, so the floor's optimisation is fully preserved: this
  // only converts "lost forever" into "within ~2s".
  // Measured live 2026-07-25 on dev3: 85 attaches, 8 keyframes, customer reloading to recover.
  if (now - lastAttachKill < 700) { requestIdr(); return; }
  lastAttachKill = now;
  lastIdrReq = now;    // the restart carries the keyframe — suppress redundant requestIdr kills
  killCapture();
}
let attachIdrAt = 0;   // measurement: attach -> first keyframe on the wire (logged once)

function broadcast(data, isKey) {
  if (isKey) {
    if (idrPending) { clearTimeout(idrPending); idrPending = null; }  // want satisfied
    if (attachIdrAt) { console.log(`attach->IDR ${Date.now() - attachIdrAt}ms`); attachIdrAt = 0; }
  }
  // header: 1 byte keyframe flag + 8 byte timestamp (µs), then annex-b payload
  const head = Buffer.alloc(9);
  head[0] = isKey ? 1 : 0;
  // Real monotonic µs, not frame++*1e6/30 which baked in an exact-30fps assumption (wrong the
  // moment the guest draws 60, and it made honest glass-to-glass latency unmeasurable). The
  // WebCodecs client paces on arrival, not this stamp, so switching cadence is safe. (Fable #2)
  head.writeBigUInt64BE(process.hrtime.bigint() / 1000n, 1);
  frame++;
  const msg = Buffer.concat([head, data]);
  for (const ws of clients) {
    if (ws.readyState !== ws.OPEN) continue;
    // Congested if userland queues (bufferedAmount) OR the page stopped acknowledging pings —
    // the latter catches backlog hiding in kernel/tunnel buffers that bufferedAmount cannot
    // see (measured: 30s / 2.2MB of stall queued entirely below bufferedAmount). Direct
    // clients only — through the pool this socket is loopback and the allocator applies the
    // same rule on the real link.
    if (ws.bufferedAmount > VIDEO_MAX_BUFFERED ||
        (ws._pongSeen && Date.now() - ws._lastPong > 2500)) {
      ws._vWaitKey = true;               // dropped -> deltas are undecodable until an IDR
      continue;
    }
    if (ws._vWaitKey) {
      // Room again but stuck on a missing keyframe: NOW ask for one. Asking while the buffer
      // was still stuffed only restarted the capture into a pipe that dropped the IDR too.
      if (!isKey) { requestIdr(); continue; }
      ws._vWaitKey = false;
    }
    ws.send(msg);
  }
}

/* Capture backends. Preferred: scrcpy video with raw_stream=true — its encoder is tuned
   for real-time mirroring (~50-100ms less buffering than screenrecord) and streams
   unbounded (no 180s respawn hiccup). raw_stream makes it emit plain annex-b, byte-
   compatible with screenrecord, so the assembler and every client stay unchanged.
   screenrecord remains the automatic fallback (USE_SCRCPY_VIDEO=0 forces it). */
// DEFAULT OFF. The scrcpy raw_stream path below emits no frame boundaries, so the AU
// assembler cannot release a frame until the NEXT frame's start code arrives — on a static
// map that never happens and video stops entirely (measured: 0 frames in 8s while audio kept
// flowing). Fixing it needs send_frame_meta framing, not raw_stream. Until then: screenrecord.
const USE_SCRCPY_VIDEO = process.env.USE_SCRCPY_VIDEO === '1';
const V_SCID = (0x3cdef345 + INSTANCE).toString(16);
const V_PORT = 27185 + INSTANCE * 10;
let vSock = null, vGotData = false;

/* Host-side hardware encoding (CAPTURE=grpc): pull raw frames from the emulator's gRPC
   `streamScreenshot` and encode on the HOST (VideoToolbox on macOS, NVENC on x86) instead of the
   guest's software H.264 encoder (~0.32 core/stream — the scaling bottleneck). Output is the same
   Annex-B, so createAuAssembler/broadcast and the WebCodecs client stay byte-for-byte unchanged.
   Default OFF; any failure latches back to screenrecord. See docs/RUNBOOK.md §6. */
const CAPTURE = process.env.CAPTURE || 'screenrecord';                // 'grpc' | 'screenrecord'
const GRPC_PORT = Number(process.env.GRPC_PORT) || (27186 + INSTANCE * 10);   // MUST equal watchdog.mjs
const GRPC_PROTO = process.env.GRPC_PROTO || path.join(DIR, 'proto', 'emulator_controller.proto');
const FFMPEG_BIN = process.env.FFMPEG_BIN || 'ffmpeg';
let grpcBroken = false;               // latched: a hard failure sticks to screenrecord for this process
// Consecutive gRPC connect failures. A device booting from a snapshot is not a broken host, so
// the latch is only pulled after this many tries (~2s apart) — long enough to cover a wake.
let grpcRetries = 0;
const GRPC_MAX_RETRIES = Number(process.env.GRPC_MAX_RETRIES || 6);
// Frame pump period. 33ms = 30fps was hardcoded; capacity grading passes at >=24fps, so pumping
// fewer frames trades invisible smoothness for real CPU on every instance. Env-tunable so the
// bench can A/B it; 40ms = 25fps keeps margin over the PASS line.
const GRPC_PUMP_MS = Number(process.env.GRPC_PUMP_MS || 40);
// Which backend is ACTUALLY encoding. A silent fallback to software encoding is invisible until
// someone notices fps sagging, so publish it (see /audio-status).
let activeBackend = 'none';
let grpcMod = null, protoMod = null, emuCtl = null;   // lazily imported so the default path needs no gRPC deps
let grpcClient = null, grpcCall = null, grpcDown = false;
let latestFrame = null;                     // 1-deep mailbox {buf,w,h} — newest frame only, never a queue
let pumpTimer = null, awaitingDrain = false, ffFails = 0, grpcFails = 0, videoEncoder = null;

function spawnSegment() {
  if (!capturing) return;
  if (CAPTURE === 'grpc' && !grpcBroken) { spawnGrpcCapture(); return; }
  if (USE_SCRCPY_VIDEO) { spawnScrcpyVideo(); return; }
  spawnScreenrecord();
}

let srFails = 0;                 // consecutive short-lived capture exits = failures, not the 180s cap
function spawnScreenrecord() {
  activeBackend = 'screenrecord';   // guest-side software H.264
  if (!capturing) return;
  const assemble = createAuAssembler(broadcast);
  const startedAt = Date.now();
  proc = adbSpawn(adbArgs('exec-out', 'screenrecord',
    '--output-format=h264', '--bit-rate', String(curBitrate),
    '--size', `${STREAM_W}x${STREAM_H}`, '--time-limit', String(SEGMENT_SECONDS), '-'));
  proc.stdout.on('data', assemble);
  proc.stderr.on('data', (d) => { const s = String(d).trim(); if (s) console.error('screenrecord:', s); });
  proc.on('exit', async () => {
    if (!capturing) return;
    // A deliberate kill of a YOUNG segment (attach restart, IDR request, ABR rung change) is
    // not a failing device: respawn immediately and keep srFails out of it — that ladder
    // exists for a device that is not answering, not for our own knife. Anchored to
    // startedAt so a genuinely dying device cannot hide behind a recent deliberate kill:
    // only the segment that was actually knifed gets the free pass; if the RESPAWNED one
    // exits by itself, it counts as a failure like always.
    if (lastDeliberateKill >= startedAt) { setTimeout(spawnScreenrecord, 50); return; }
    // A healthy segment runs until the 180s cap (or at least seconds). Exiting almost
    // immediately means the device isn't answering — respawning at 50ms just spins and
    // spawns orphan adb processes, which is exactly what tanked fps on 2026-07-21.
    if (Date.now() - startedAt > 5000) { srFails = 0; setTimeout(spawnScreenrecord, 50); return; }
    srFails++;
    if (srFails >= 4 && !(await deviceAlive())) {
      // Not booted — but BOOTING and GONE look identical to deviceAlive(), and exiting during a
      // park-wake kills a live customer's session (see deviceKnown). A parked device is not even
      // listed by `adb devices` until qemu registers, so absence alone does not mean "gone"
      // either. So: never exit on the first failures — wait up to WAKE_MAX_FAILS (~90s, well past
      // a park-wake or a cold boot) and only then hand over to the watchdog. The original point
      // of this exit was to stop an UNBOUNDED respawn loop (the 2026-07-21 orphan pile-up); the
      // cap plus the 5s backoff ceiling keeps that protection (~25 attempts, not thousands).
      if (srFails >= WAKE_MAX_FAILS) {
        console.error(`device ${SERIAL} still not capturing after ${srFails} attempts — exiting for watchdog recovery`);
        process.exit(0);
      }
      if (srFails === 4 || srFails % 10 === 0) {
        const where = (await deviceKnown()) ? 'present but not booted (waking)' : 'not yet in adb (waking/parked)';
        console.error(`device ${SERIAL} ${where} — waiting, attempt ${srFails}/${WAKE_MAX_FAILS}`);
      }
    }
    const backoff = Math.min(5000, 200 * srFails);     // grow the gap instead of hammering
    setTimeout(spawnScreenrecord, backoff);
  });
}

function spawnScrcpyVideo() {
  if (!capturing) return;
  adbExec(adbArgs('push', SCRCPY_JAR, '/data/local/tmp/scrcpy-server-emla.jar'), () => {
   adbExec(adbArgs('forward', `tcp:${V_PORT}`, `localabstract:scrcpy_${V_SCID}`), (e) => {
    if (e) { console.error('video forward failed — falling back to screenrecord'); spawnScreenrecord(); return; }
    // a leftover on-device server would hold the localabstract socket and break the new bind
    adbExec(adbArgs('shell', 'pkill', '-f', `scid=${V_SCID}`), () => {});
    proc = adbSpawn(adbArgs('shell',
      'CLASSPATH=/data/local/tmp/scrcpy-server-emla.jar', 'app_process', '/',
      'com.genymobile.scrcpy.Server', SCRCPY_VERSION,
      `scid=${V_SCID}`, 'log_level=info', 'video=true', 'audio=false', 'control=false',
      'video_codec=h264', `video_bit_rate=${curBitrate}`, 'raw_stream=true',
      'tunnel_forward=true'));
    proc.stdout.on('data', (d) => { const s = String(d).trim(); if (s) console.log('scrcpy-video:', s); });
    proc.stderr.on('data', (d) => { const s = String(d).trim(); if (s) console.error('scrcpy-video:', s); });
    proc.on('exit', () => {
      vSock?.destroy(); vSock = null;
      if (capturing) setTimeout(spawnScrcpyVideo, 300);   // restart-on-join reuses this
    });
    vGotData = false;
    let tries = 0;
    const connect = () => {
      if (!capturing) return;
      const s = net.connect(V_PORT, '127.0.0.1');
      s.setNoDelay(true);
      const assemble = createAuAssembler(broadcast);
      s.on('connect', () => { vSock = s; console.log('scrcpy video connected'); });
      s.on('data', (d) => { vGotData = true; assemble(d); });
      s.on('error', () => { s.destroy(); if (++tries < 16 && capturing) setTimeout(connect, 400); });
      s.on('close', () => { if (vSock === s) vSock = null; });
    };
    setTimeout(connect, 700);
    // if scrcpy video never produces bytes, revert to the proven path
    setTimeout(() => {
      if (capturing && !vGotData) {
        console.error('scrcpy video produced no data in 8s — falling back to screenrecord');
        try { proc?.removeAllListeners('exit'); proc?.kill(); } catch {}
        vSock?.destroy(); vSock = null;
        spawnScreenrecord();
      }
    }, 8000);
   });
  });
}

/* ---------- host-side hardware encoding backend (CAPTURE=grpc) ----------
   streamScreenshot (raw RGBA, bottom-up, CHANGE-driven) -> 1-deep mailbox -> a fixed 30fps pump
   feeds ffmpeg (VideoToolbox/NVENC) whose Annex-B stdout drives createAuAssembler(broadcast).
   ffmpeg is held in the global `proc`, so requestIdr()/addClient()/removeClient() restart it via
   the SAME kill contract as screenrecord (a fresh encoder session begins with SPS/PPS+IDR). The
   gRPC stream OUTLIVES ffmpeg restarts, so a late-joiner's IDR costs ~an encoder re-init, not a
   full re-handshake. Any failure latches `grpcBroken` and falls back to screenrecord; a dead
   device exits(0) so the watchdog owns recovery — exactly like spawnScreenrecord. */

// A working host encoder, resolved once. `-encoders` is not proof (nvenc compiles into GPU-less
// builds and only fails at open), so functionally probe a 3-frame encode. '' = probed, none works.
function encoderWorks(enc) {
  try {
    execFileSync(FFMPEG_BIN, ['-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'color=black:size=192x128:rate=30', '-frames:v', '3',
      '-c:v', enc, '-f', 'null', '-'], { timeout: 8000, stdio: 'ignore', ...WIN_SPAWN_OPTS });
    return true;
  } catch { return false; }
}
function probeEncoder() {
  if (videoEncoder !== null) return videoEncoder || null;
  const want = process.env.VIDEO_ENCODER;
  const order = want ? [want]
    : process.platform === 'darwin' ? ['h264_videotoolbox', 'h264_nvenc']
                                    : ['h264_nvenc', 'h264_videotoolbox'];
  videoEncoder = order.find(encoderWorks) || '';
  if (videoEncoder) console.log(`grpc: host encoder = ${videoEncoder}`);
  return videoEncoder || null;
}

function ffmpegArgs(enc, w, h) {
  // Measured: this emulator build (36.x, gRPC streamScreenshot) delivers TOP-DOWN frames despite
  // the proto's "bottom up" comment, so no flip by default; GRPC_VFLIP=1 for builds that are bottom-up.
  const vf = process.env.GRPC_VFLIP === '1' ? 'vflip,format=nv12' : 'format=nv12';
  const head = ['-hide_banner', '-loglevel', 'warning', '-nostats',
    '-f', 'rawvideo', '-pix_fmt', 'rgba', '-video_size', `${w}x${h}`, '-framerate', '30',
    '-i', 'pipe:0', '-vf', vf];
  // curBitrate, NOT the boot-time constant: ABR steps rungs by changing curBitrate, and pinning
  // STREAM_BITRATE here made every congestion downshift a no-op on the grpc path — the customers
  // on bad cellular links are exactly the ones ABR exists for.
  const tail = ['-b:v', String(curBitrate), '-g', '60', '-f', 'h264', 'pipe:1'];
  if (enc === 'h264_nvenc') {
    return [...head, '-c:v', 'h264_nvenc', '-preset', 'p4', '-tune', 'ull', '-zerolatency', '1',
      '-delay', '0', '-bf', '0', '-rc', 'cbr', '-forced-idr', '1', '-profile:v', 'baseline', ...tail];
  }
  return [...head, '-c:v', enc, '-realtime', '1', '-profile:v', 'baseline', ...tail];   // videotoolbox / sw h264
}

async function spawnGrpcCapture() {
  if (!capturing) return;
  const enc = probeEncoder();
  if (!enc) { console.error('grpc: no working host encoder — falling back to screenrecord'); grpcBroken = true; return spawnScreenrecord(); }
  if (!emuCtl) {                                            // lazy-load @grpc deps once (default path needs none)
    try {
      grpcMod = (await import('@grpc/grpc-js')).default;
      protoMod = (await import('@grpc/proto-loader')).default;
      const def = protoMod.loadSync(GRPC_PROTO, { keepCase: true, longs: Number, enums: String, defaults: true });
      emuCtl = grpcMod.loadPackageDefinition(def).android.emulation.control;
    } catch (e) {
      console.error('grpc: dep/proto load failed — falling back to screenrecord:', e.message); grpcBroken = true; return spawnScreenrecord();
    }
  }
  grpcDown = false;
  grpcClient = new emuCtl.EmulatorController(`127.0.0.1:${GRPC_PORT}`, grpcMod.credentials.createInsecure());
  grpcClient.waitForReady(Date.now() + 2000, (err) => {
    if (!capturing) return;
    if (err) {
      /* RETRY, do not latch. Bridges outlive emulators here: the wake path deliberately leaves a
         live bridge alone while the guest boots from its snapshot (~5-7s, watchdog.mjs). So the
         first client to attach mid-wake would otherwise set grpcBroken for the LIFE OF THIS
         PROCESS and silently drop that device back to guest-side software encoding — permanently,
         behind one log line, costing ~0.25 core/instance. Capacity would evaporate on whichever
         device woke last and nothing would report it. A booting device deserves another try; only
         a persistent failure is worth surrendering the hardware encoder for. */
      teardownGrpc();
      if (!capturing) return;
      grpcRetries++;
      if (grpcRetries >= GRPC_MAX_RETRIES) {
        console.error(`grpc: not ready on :${GRPC_PORT} after ${grpcRetries} tries — falling back to screenrecord for this process`);
        grpcBroken = true; return spawnScreenrecord();
      }
      console.error(`grpc: not ready on :${GRPC_PORT} (try ${grpcRetries}/${GRPC_MAX_RETRIES}, device likely still booting) — retrying`);
      setTimeout(() => { if (capturing && !grpcBroken && !proc) spawnGrpcCapture(); }, 2000);
      return;
    }
    grpcRetries = 0;                      // a successful connect clears the streak
    startGrpcStream(enc);
  });
}

function startGrpcStream(enc) {
  if (!capturing) return;
  activeBackend = `grpc:${enc}`;     // host-side hardware encode is genuinely running
  latestFrame = null;
  grpcCall = grpcClient.streamScreenshot({ format: 'RGBA8888', width: STREAM_W, height: STREAM_H, display: 0 });
  grpcCall.on('data', (img) => {
    const w = (img && img.format && img.format.width) | 0;
    const h = (img && img.format && img.format.height) | 0;
    const buf = img && img.image;
    if (!w || !h || !buf || buf.length !== w * h * 4) return;   // 0x0 when display inactive; skip partials
    latestFrame = { buf, w, h };
    if (!proc) spawnGrpcFfmpeg(enc);                            // first valid frame sizes ffmpeg
  });
  grpcCall.on('error', (e) => handleGrpcGone(enc, e));
  grpcCall.on('end', () => handleGrpcGone(enc, null));
  setTimeout(() => {                                            // no frames ever -> proven path (mirrors scrcpy 8s guard)
    if (capturing && !latestFrame && !proc && !grpcDown) {
      console.error('grpc: no frames in 8s — falling back to screenrecord'); grpcBroken = true; teardownGrpc(); spawnScreenrecord();
    }
  }, 8000);
}

function spawnGrpcFfmpeg(enc) {
  if (!capturing || !latestFrame) return;
  const w = latestFrame.w, h = latestFrame.h;
  const assemble = createAuAssembler(broadcast);
  const child = spawn(FFMPEG_BIN, ffmpegArgs(enc, w, h), WIN_SPAWN_OPTS);
  proc = child;
  let produced = false;
  child.stdout.on('data', (d) => { produced = true; assemble(d); });
  child.stderr.on('data', (d) => { const s = String(d).trim(); if (s) console.error('ffmpeg:', s); });
  child.on('error', (e) => console.error('ffmpeg spawn error:', e.message));
  child.stdin.on('error', () => {});                           // EPIPE when the encoder is killed — ignore
  awaitingDrain = false;
  if (pumpTimer) clearInterval(pumpTimer);
  pumpTimer = setInterval(() => {                              // 30fps re-clock: repeat the newest frame (static-map fix)
    if (proc !== child || !latestFrame || awaitingDrain || !child.stdin.writable) return;
    if (latestFrame.w !== w || latestFrame.h !== h) { child.kill(); return; }   // dims changed mid-stream -> respawn
    if (!child.stdin.write(latestFrame.buf)) { awaitingDrain = true; child.stdin.once('drain', () => { awaitingDrain = false; }); }
  }, GRPC_PUMP_MS);
  child.on('exit', () => {
    if (proc === child) { if (pumpTimer) { clearInterval(pumpTimer); pumpTimer = null; } proc = null; }
    if (!capturing) { teardownGrpc(); return; }                // last client left / stopping
    if (grpcDown) return;                                      // the gRPC stream died — handleGrpcGone owns the retry
    if (produced) { ffFails = 0; setTimeout(() => spawnGrpcFfmpeg(enc), 50); return; }   // was live: IDR/join/dim restart
    ffFails++;                                                 // never produced -> encoder failed to start
    if (ffFails >= 4) {
      deviceAlive().then(async (alive) => {
        // Same booting-vs-gone distinction as the screenrecord path: a device restoring its
        // golden snapshot is not "unreachable", and exiting on it kills a live session.
        if (!alive && !(await deviceKnown())) {
          console.error(`device ${SERIAL} unreachable after ffmpeg failures — exiting`); process.exit(0);
        }
        if (!alive) {                                   // present but still booting — wait it out
          console.error(`device ${SERIAL} present but not booted (waking) — retrying grpc encode`);
          setTimeout(() => spawnGrpcFfmpeg(enc), Math.min(5000, 200 * ffFails));
          return;
        }
        console.error('grpc: ffmpeg failing to start — falling back to screenrecord'); grpcBroken = true; teardownGrpc(); spawnScreenrecord();
      });
      return;
    }
    setTimeout(() => spawnGrpcFfmpeg(enc), Math.min(5000, 200 * ffFails));
  });
}

function handleGrpcGone(enc, e) {
  if (!capturing || grpcDown) return;                          // our own cancel, or already handling
  grpcDown = true;
  console.error('grpc: stream ended —', e ? (e.details || e.message) : 'end');
  try { proc?.kill(); } catch {}                               // stop ffmpeg; its exit handler defers to us (grpcDown)
  try { grpcCall?.cancel(); } catch {}
  grpcCall = null; latestFrame = null;
  grpcFails++;
  if (grpcFails >= 4) {
    deviceAlive().then((alive) => {
      if (!alive) { console.error(`device ${SERIAL} unreachable — exiting`); process.exit(0); }
      console.error('grpc: stream failing repeatedly — falling back to screenrecord'); grpcBroken = true; spawnScreenrecord();
    });
    return;
  }
  setTimeout(() => { if (capturing) spawnGrpcCapture(); }, Math.min(5000, 300 * grpcFails));
}

function teardownGrpc() {
  if (pumpTimer) { clearInterval(pumpTimer); pumpTimer = null; }
  try { grpcCall?.cancel(); } catch {}
  grpcCall = null; latestFrame = null; awaitingDrain = false; grpcDown = false;
  // grpcClient + emuCtl stay cached for the next capturing episode
}

/* ---------- adaptive bitrate (ABR) — on by default (ABR=0 to disable) ----------
   Driving profile: start lean at STREAM_BITRATE (2.0Mbps / 720), climb to STREAM_BITRATE_MAX
   (3.5Mbps) on a sustained clean link, drop fast under congestion so the map keeps MOVING.
   Signal = heartbeat pings / pong staleness (works through the pool) + bufferedAmount on
   direct clients. Rung change respawns encoder via requestIdr → fresh SPS/PPS/IDR.
   Disable with ABR=0 for a fixed bitrate. */
const ABR = process.env.ABR !== '0';
// [bitrate, maxWidth]. Index 0 = sharpest. We START at L1 (driving default); L0 is the boost.
const ABR_RUNGS = [
  [STREAM_BITRATE_MAX,                 STREAM_MAX_W],                 // L0 boost — good net
  [STREAM_BITRATE,                     STREAM_MAX_W],                 // L1 driving default
  [Math.round(STREAM_BITRATE * 0.65),  STREAM_MAX_W],                 // L2 mild (~1.3Mbps)
  [900000,                             Math.min(720, STREAM_MAX_W)],  // L3 congested
  [500000,                             Math.min(540, STREAM_MAX_W)],  // L4 severe
];
const ABR_START = Math.min(1, ABR_RUNGS.length - 1);   // always begin at driving default
let abrRung = ABR_START, abrCongSec = 0, abrCleanSec = 0, abrLastChange = 0;
if (ABR) {
  curBitrate = ABR_RUNGS[abrRung][0];
  console.log(`ABR on — start L${abrRung} (${(curBitrate / 1e6).toFixed(1)}Mbps, max ${(STREAM_BITRATE_MAX / 1e6).toFixed(1)}Mbps @ ${STREAM_MAX_W}w)`);
}

function setStreamSize(maxW) {
  if (STREAM_PINNED) return;                       // an operator-pinned size wins over ABR
  // Never scale from the placeholder dimensions — that is what produced a 720x1600 PORTRAIT
  // stream on a 1280x800 LANDSCAPE device and made the car unable to render it.
  if (!deviceSizeKnown) return;
  const scale = Math.min(1, maxW / deviceW);
  STREAM_W = Math.round(deviceW * scale) & ~1;     // even dims — H.264 requires it
  STREAM_H = Math.round(deviceH * scale) & ~1;
}

function setRung(n) {
  n = Math.max(0, Math.min(ABR_RUNGS.length - 1, n));
  if (n === abrRung) return;
  abrRung = n; abrLastChange = Date.now(); abrCongSec = 0; abrCleanSec = 0;
  const [br, maxW] = ABR_RUNGS[n];
  curBitrate = br;
  setStreamSize(maxW);
  VIDEO_MAX_BUFFERED = Math.max(64 * 1024, Math.round(curBitrate / 8 * 0.5)); // keep "0.5s" honest per rung
  console.log(`ABR -> L${n} (${(br / 1e6).toFixed(1)}Mbps ${STREAM_W}x${STREAM_H})`);
  // Force the respawn (bypass requestIdr's 2s rate-limit): on a step-UP nothing else triggers a
  // respawn, so without this the rung change could be swallowed and the stream stays a rung too
  // soft until segment rollover (~180s). The 8s min-dwell above prevents this from kill-looping. (Fable B1)
  lastIdrReq = 0; requestIdr();
}

function abrTick() {
  if (!ABR || !capturing || clients.size === 0) return;
  if (!deviceSizeKnown) return;                    // no rung changes until the size is measured
  const now = Date.now();
  let congested = false;
  for (const ws of clients) {
    if (ws.readyState !== ws.OPEN) continue;
    if ((ws._pingsUnanswered || 0) >= 2) congested = true;            // heartbeat — works through the pool
    if (ws._pongSeen && now - ws._lastPong > 2500) congested = true;  // pong staleness
    if (ws.bufferedAmount > VIDEO_MAX_BUFFERED) congested = true;     // direct (?bridge=) path
  }
  if (congested) { abrCongSec++; abrCleanSec = 0; } else { abrCleanSec++; abrCongSec = 0; }
  if (now - abrLastChange < 8000) return;          // min dwell — kills oscillation, bounds respawn churn
  if (abrCongSec >= 2 && abrRung < ABR_RUNGS.length - 1) setRung(abrRung + 1);  // step DOWN fast (~2s)
  else if (abrCleanSec >= 13 && abrRung > 0)            setRung(abrRung - 1);   // step UP slow (~13s)
}
if (ABR) setInterval(abrTick, 1000);

function addClient(ws) {
  clients.add(ws);
  attachIdrAt = Date.now();                // stopwatch: attach -> first keyframe broadcast
  if (!capturing) {
    capturing = true; frame = 0;
    spawnSegment();
  } else {
    // A decoder can only start on a keyframe and screenrecord emits them rarely, so a late
    // joiner would sit at 0 fps for minutes. Replaying a cached IDR is not enough either —
    // the live P-frames reference frames it never saw. Restart the capture so everyone gets
    // fresh SPS/PPS/IDR; costs existing viewers a ~0.5s hiccup, only when someone joins —
    // rate-floored in idrOnAttach so a reconnect storm cannot turn this into a kill loop.
    idrOnAttach();
  }
  console.log(`clients: ${clients.size}`);
}

function removeClient(ws) {
  clients.delete(ws);
  console.log(`clients: ${clients.size}`);
  if (clients.size === 0) {
    capturing = false; proc?.kill(); proc = null;
    // Next drive starts lean again — don't inherit a boosted/congested rung from last session.
    if (ABR && abrRung !== ABR_START) {
      abrRung = ABR_START;
      curBitrate = ABR_RUNGS[abrRung][0];
      abrCongSec = 0; abrCleanSec = 0; abrLastChange = 0;
    }
  }
}

/* ---------- emulator console (persistent) ----------
   `adb emu geo fix` costs ~160ms because it spawns a process and re-auths every call, which
   made Waze lag behind the real position. Hold one socket to the console instead: sub-ms writes. */
const CONSOLE_PORT = Number(/(\d+)$/.exec(SERIAL)?.[1] || 5554);
let conSock = null, conReady = false;

function connectConsole() {
  conSock = net.connect(CONSOLE_PORT, '127.0.0.1');
  conSock.setNoDelay(true);
  conSock.on('connect', () => {
    try {
      const tok = fs.readFileSync(path.join(os.homedir(), '.emulator_console_auth_token'), 'utf8').trim();
      if (tok) conSock.write(`auth ${tok}\n`);
    } catch { /* some builds need no auth */ }
    conReady = true;
    console.log(`emulator console connected on ${CONSOLE_PORT}`);
  });
  conSock.on('data', () => {});                       // drain banner/replies
  conSock.on('error', () => { conReady = false; });
  conSock.on('close', () => {
    conReady = false; conSock = null;
    setTimeout(connectConsole, 2000);                 // emulator restart -> reconnect
  });
}
connectConsole();

// Returns false when the socket is unavailable, so the caller can fall back to adb.
// `geo fix` is not just a one-shot: the emulator host STORES it, and (unless launched with
// -no-passive-gps — see watchdog.mjs) a PassiveGpsUpdater thread re-emits that stored fix at
// 1Hz forever. The store holds position AND velocity (the optional 5th console argument, in
// knots) but NO bearing — re-emits always carry bear=0. `geo nmea` never touches the store.
// So on a flag-less emulator, whatever this function last sent is what the guest keeps
// receiving every second: pass speedMs when the car is genuinely moving so a re-emitted fix
// at least tells the truth about speed (measured: the stale store was 14.5% of all fixes
// during a 75s drive — every one of them vel=0 at a position up to 576m behind the car).
function geoFix(lon, lat, speedMs) {
  if (!conSock || !conReady || conSock.destroyed) return false;
  if (speedMs > 0.5) {
    // alt 0.0 / 10 sats are filler the console grammar requires before velocity; the HAL
    // overwrites altitude from the next GPGGA anyway and satellite count is cosmetic.
    conSock.write(`geo fix ${lon} ${lat} 0.0 10 ${(speedMs / 0.514444).toFixed(2)}\n`);
  } else {
    conSock.write(`geo fix ${lon} ${lat}\n`);
  }
  return true;
}

/* FULL FIXES — position + speed + BEARING — via `geo nmea`.

   The long-standing belief here was that bearing could not be injected at all: `geo fix` has
   no bearing argument, and `geo nmea $GPRMC` answered OK while nothing moved. That made
   velocity injection poisonous, because a fix with vel>0 and bear=0 looks like "genuinely
   heading due north" — Waze then rotated the map north while the car drove south, the
   "driving in reverse" bug. The workaround was position-only fixes: correct direction, but
   Waze's speedometer stuck at 0 forever.

   `geo nmea` is NOT a no-op. The guest side is the goldfish ranchu GNSS HAL, whose RMC parser
   is a single sscanf that requires ALL 13 fields to be non-empty — including magnetic
   variation, which every standard NMEA generator leaves blank. A blank field fails the parse
   and the sentence is dropped silently (the console still replies OK, which is what made this
   look dead). Feed it a fully-populated sentence and speed and bearing both land:

     geo nmea $GPRMC,160926,A,3914.2353,N,12309.0019,W,20.00,135.00,220726,0.0,W*47
     -> Location[gps 39.237255,-123.150032 vel=10.28888 sAcc=0.5 bear=135.0 bAcc=30.0]

   Verified on this emulator, twice. Format rules the parser enforces: 6 integer digits of
   time (no fractional seconds), lat/lon as DDMM.MMMM / DDDMM.MMMM including the decimal
   point, non-empty variation, and a date. The checksum is NOT validated (the emulator itself
   emits a hardcoded *47), so we hardcode it too.

   These are ordinary HAL fixes — isMock=false — indistinguishable from a real GPS chip, which
   is why this beats a mock-location provider (Waze degrades on mock fixes).
   GEO_NMEA=0 falls back to the old position-only behaviour. */
const USE_NMEA = process.env.GEO_NMEA !== '0';

// Degrees -> NMEA DDMM.MMMM (or DDDMM.MMMM). The parser needs the decimal point and a
// zero-padded fixed width, so build it explicitly rather than via toFixed on the whole value.
function nmeaDegMin(absDeg, width) {
  const d = Math.floor(absDeg);
  const m = (absDeg - d) * 60;
  return (d * 100 + m).toFixed(4).padStart(width, '0');
}

function gprmc(lat, lon, speedMs, bearingDeg, now = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  const t = `${p(now.getUTCHours())}${p(now.getUTCMinutes())}${p(now.getUTCSeconds())}`;
  const d = `${p(now.getUTCDate())}${p(now.getUTCMonth() + 1)}${p(now.getUTCFullYear() % 100)}`;
  const kn = Math.max(0, (speedMs || 0) / 0.514444).toFixed(2);
  const crs = ((((bearingDeg || 0) % 360) + 360) % 360).toFixed(2);
  return `$GPRMC,${t},A,${nmeaDegMin(Math.abs(lat), 9)},${lat >= 0 ? 'N' : 'S'},` +
         `${nmeaDegMin(Math.abs(lon), 10)},${lon >= 0 ? 'E' : 'W'},${kn},${crs},${d},0.0,W*47`;
}

function geoMotion(lon, lat, speedMs, bearingDeg) {
  if (!conSock || !conReady || conSock.destroyed) return false;
  // Without a known heading a bearing of 0 would again read as "due north", so fall back to
  // position-only fixes until the car has moved enough to establish one.
  if (!USE_NMEA || !Number.isFinite(bearingDeg)) return geoFix(lon, lat);
  conSock.write(`geo nmea ${gprmc(lat, lon, speedMs, bearingDeg)}\n`);
  return true;
}

/* ---------- motion ----------
   `geo fix` carries position only and browsers deliver ~1 fix/s, so the marker hopped once
   per second. Extrapolate along the last known heading at 5Hz between real fixes: Waze then
   derives speed and heading from the smoothly moving positions, like with a real phone.
   (geo nmea with explicit vel/bearing was tried first — this emulator accepts it and then
   silently ignores it, so position-only at 5Hz is the path that actually works.) */

// Move `meters` along `heading` from a point (great-circle).
function project(lat, lon, heading, meters) {
  const R = 6371000, r = Math.PI / 180;
  const br = (heading || 0) * r, la = lat * r, lo = lon * r, dr = meters / R;
  const la2 = Math.asin(Math.sin(la) * Math.cos(dr) + Math.cos(la) * Math.sin(dr) * Math.cos(br));
  const lo2 = lo + Math.atan2(Math.sin(br) * Math.sin(dr) * Math.cos(la),
                              Math.cos(dr) - Math.sin(la) * Math.sin(la2));
  return { lat: la2 / r, lon: lo2 / r };
}

// Great-circle distance (metres) between two fixes.
function haversine(lat1, lon1, lat2, lon2) {
  const R = 6371000, r = Math.PI / 180;
  const dLa = (lat2 - lat1) * r, dLo = (lon2 - lon1) * r;
  const a = Math.sin(dLa / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(dLo / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

// Initial bearing (deg, 0..360) from point 1 to point 2 — the direction of travel.
function bearingTo(lat1, lon1, lat2, lon2) {
  const r = Math.PI / 180;
  const y = Math.sin((lon2 - lon1) * r) * Math.cos(lat2 * r);
  const x = Math.cos(lat1 * r) * Math.sin(lat2 * r) -
            Math.sin(lat1 * r) * Math.cos(lat2 * r) * Math.cos((lon2 - lon1) * r);
  return (Math.atan2(y, x) / r + 360) % 360;
}

let track = null;   // last real fix: { lat, lon, speed, heading, turnRate, t, motionReady }
// Where (and when) the heading was last established, NOT the previous fix — heading derivation
// measures displacement from this anchor. See the heading block in handleControl for why.
let headingRef = null;   // { lat, lon, t }
/* MOTION READY — measured 2026-07-26 via synthtrack on perfect input: median XTE 0.30m after
   the feed is warm, but max ~25m in the first ~2s (and again after every reconnect). Cause: the
   first derived heading is taken whole and emitMotion immediately predicts up to 1.2s along it
   at full speed, before a second sample can confirm the bearing. On a flaky link that restarts
   the feed many times per drive, that transient is re-injected at hAcc=5 each time Waze is
   re-locking the road. Gate prediction (and velocity NMEA) on motionReady: true only after a
   confirmed heading (2nd update, or a browser-supplied compass), and clear it across feed gaps
   so a sticky pre-gap bearing cannot project off-route from the post-gap position. */
// Trailing window of raw fix positions (~5s) for the stopped/moving decision. A single fix
// pair cannot make that call: |parked jitter| / dt is a magnitude, so it is biased upward and
// reads as a sustained 4-10 km/h that no deadband can remove without also killing a genuine
// crawl. NET displacement over the window separates them cleanly — jitter does not accumulate
// (a parked car stays within ~2-4m of itself no matter how long the window) while even a
// walking-pace crawl covers 10m+. Longer window = wider separation, and it costs nothing on
// pull-away because there the distance is dominated by actual progress, not window length.
let recentFixes = [];    // [{ lat, lon, t }]
// Background-driving measurement: how many fixes arrived while the page reported itself hidden.
let gpsVis = { visible: 0, hidden: 0 };
// Rolling window of the car's OWN reported accuracy (metres), summarised every 60 fixes.
const accSamples = [];
let gpsLastHidden = null;

// Predict forward only a bounded horizon. Extrapolation error grows with speed × time and
// veers off-road on curves, so at 100km/h an unbounded 3s guess lands ~83m away on the wrong
// street. Capping the horizon keeps worst-case error near one fix interval at any speed;
// past HOLD_AFTER we stop predicting and hold the last real fix (feed delayed/backgrounded).
const PREDICT_HORIZON = 1.2;   // seconds of forward prediction, max
const HOLD_AFTER = 2.0;        // seconds; beyond this, show the last real fix, never a guess
// A time cap alone scales badly with speed (1.2s = 33m at 100km/h but 67m at 200), so also
// bound the *distance*: worst-case error stays ~40m at any speed. At 200km/h a 1Hz feed
// moves 55m/fix; prediction bridges 40m of it and the rest arrives with the next real fix.
const MAX_PREDICT_M = 40;

/* GAP POLICY — what to inject while the car's feed is gone (tunnel, dead zone, page killed).

   Continuing to dead-reckon through a 30s outage was rejected: at 50km/h it walks 400m+ down
   the last known heading, lands on the wrong road, and Waze then navigates a fiction.
   "Tell Waze we're unsure" (inflate the reported accuracy) was investigated and is IMPOSSIBLE
   here: the goldfish HAL hardcodes hAcc=5.0 — $GPGGA with a big HDOP changes nothing
   (measured: hAcc stayed 5.0 for HDOP 1/25/50, and GGA-only sentences produce no fix at all).

   So: freeze honestly. Hold the last real fix, decay the reported speed to 0 over a few
   seconds (a frozen dot still "doing 90" announces turns for a road the car already left; a
   dot that braked to a stop is coherent and quiet), and jump when the feed returns — measured
   on this emulator, Waze accepts a 400m teleport and reroutes within ~5s, so no catch-up
   replay of the missed track is needed (replaying would walk Waze through stale history and
   announce turns the car passed long ago).

   Two emulator quirks make the details non-obvious (both measured, 2026-07-22):
   - The emulator HOST re-emits the last `geo fix` position at 1Hz forever, and `geo nmea`
     does NOT update that stored position. The old `clients.size === 0` gate stopped injection
     during an outage, so that 1Hz re-emit WON and Waze teleported back to wherever `geo fix`
     last ran — the drive's START, hundreds of meters behind the last known position (111/233
     dumpsys samples in a 72s baseline run were that stale point). Countered twice below:
     keep injecting through client gaps, and re-sync `geo fix` to the held position.
     KILLED AT THE SOURCE since 2026-07-22: watchdog.mjs now boots emulators with
     -no-passive-gps, which removes the re-emitter entirely (verified: one `geo fix` = exactly
     one guest fix; a 75s 50km/h drive went from 14.5% stale zero-speed fixes to 0%). The
     counters below stay for emulators booted WITHOUT the flag — old watchdogs, manual
     `emulator -avd` launches, and any box whose watchdog predates the flag.
   - After a long gap, the first 200ms tick used to re-inject the PRE-GAP fix at full speed
     and bearing, timestamped fresh (track was stale but its speed/heading survived). The
     decay below makes a stale track incapable of claiming motion. */
const SPEED_DECAY_S = 3;       // seconds to ramp reported speed to 0 once holding
const IDLE_STOP_MIN = 10;      // minutes without a feed; beyond this, stop injecting entirely
let lastHoldSync = 0;          // last `geo fix` re-sync while holding (rate-limited)
/* DRIVE-TIME RE-AIM — for emulators still running the passive re-emitter (no -no-passive-gps).
   While driving, the stored `geo fix` is wherever the warmup last put it, so the 1Hz re-emit
   is a zero-speed fix that falls ever further behind the car (measured: 14.5% of a 75s
   drive's fixes, up to 576m off — Waze's speedometer visibly blipped to 0 in 6 of 21
   screenshots). Re-aiming the store once a second WITH the current velocity turns those
   re-emits into current-position, current-speed fixes; only their bearing stays 0.
   Measured on a flag-less emulator, same 75s drive: zero-speed fixes 53 -> 0, stale fixes
   53 -> 1 (34m worst, was 576m), Waze's speedometer steady at 50 in every screenshot.
   The candid cost, measured on a -no-passive-gps emulator (where this is pure overhead):
   each re-aim itself injects one bear=0 fix — ~1 in 6 deliveries — though it is superseded
   by the full-bearing NMEA fix milliseconds later (written right after it, same tick).
   Waze held a steady speedometer and map heading through it on BOTH hosts — bearing-less
   fixes at the RIGHT position and speed are something Waze's filter rides out, unlike the
   vel>0/bear=0-at-a-STALE-position mix that caused the original "faces north" bug. Still,
   a flagged emulator is strictly cleaner without it, so the watchdog could pass
   GEO_FIX_SYNC=0 once every production host is confirmed flagged. */
const FIX_SYNC = process.env.GEO_FIX_SYNC !== '0';
const FIX_SYNC_MS = 1000;      // match the re-emitter's own 1Hz — syncing faster buys nothing
let lastDriveSync = 0;         // last drive-time `geo fix` re-aim

function emitMotion() {
  if (!track) return;
  const dt = (Date.now() - track.t) / 1000;
  // Keep injecting when the car page is GONE — that is precisely the outage this exists for —
  // but not forever: an idle pool device must not pin a stale position against a future lease.
  if (clients.size === 0 && dt > IDLE_STOP_MIN * 60) return;
  // Warm-up / post-reconnect: hold the last real fix with no velocity claim until heading is
  // confirmed. Predicting along a first-sample bearing was the ~25m synthtrack startup spike.
  if (!track.motionReady) {
    geoFix(track.lon, track.lat);
    return;
  }
  const holding = dt > HOLD_AFTER;
  // Held position + moving speed is a lie with consequences; ramp the speed out.
  const decay = holding ? Math.max(0, 1 - (dt - HOLD_AFTER) / SPEED_DECAY_S) : 1;
  const speed = (track.speed || 0) * decay;
  const moving = Number.isFinite(track.heading) && speed > 0.5;
  const predictT = moving && !holding ? Math.min(dt, PREDICT_HORIZON) : 0;
  const dist = Math.min(speed * predictT, MAX_PREDICT_M);
  // Midpoint heading ≈ the chord of the arc the car is actually driving — on a bend this
  // keeps the prediction on the road instead of on the tangent (~2-5m better mid-curve).
  const hdg = track.heading + (track.turnRate || 0) * predictT / 2;
  const p = dist > 0 ? project(track.lat, track.lon, hdg, dist) : track;

  if (holding && Date.now() - lastHoldSync > 5000) {
    // Re-aim the host's 1Hz re-emitter at the held position (see the gap-policy note above).
    // Position-only is correct here: held speed is ~0 by now.
    lastHoldSync = Date.now();
    geoFix(p.lon, p.lat);
  } else if (FIX_SYNC && USE_NMEA && !holding && moving &&
             Date.now() - lastDriveSync > FIX_SYNC_MS) {
    // Drive-time re-aim (see FIX_SYNC above). Before the NMEA write, so the newest fix the
    // guest holds after each tick is the full one with a real bearing. Gated on `moving`
    // with a known heading: during warmup/stand-still the plain geoFix paths already keep
    // the store current, and a vel>0 store with the car parked would be a lie the re-emitter
    // repeats forever. With GEO_NMEA=0 every injection IS a geo fix — nothing to re-aim.
    lastDriveSync = Date.now();
    geoFix(p.lon, p.lat, speed);
  }
  if (!geoMotion(p.lon, p.lat, speed, hdg)) {
    adbExec(adbArgs('emu', 'geo', 'fix', String(p.lon), String(p.lat)), () => {});
  }
}
/* 10 Hz (was 5 Hz). Browser GPS arrives ~1 Hz; between samples we dead-reckon along heading.
   Doubling the tick halves the chord length of each predicted step, so the Waze arrow glides
   instead of hopping — especially visible mid-curve. Cost is one console write per tick
   (~cheap vs screenrecord encode). Override with EMIT_MOTION_MS= if a host ever needs less. */
const EMIT_MOTION_MS = Math.max(50, +process.env.EMIT_MOTION_MS || 100);
setInterval(emitMotion, EMIT_MOTION_MS);

/* ---------- scrcpy control: millisecond touch injection ----------
   `adb shell input tap` spawns an adb process AND a Java process per tap (~0.5-0.7s).
   scrcpy-server injects through InputManager in ~1ms and accepts a live down/move/up
   stream, so dragging the map follows the finger. Video stays screenrecord for now;
   this same server gains audio later. adb `input` remains the fallback. */
// Located per platform so the same file runs on Windows and macOS. SCRCPY_JAR overrides.
const SCRCPY_JAR = process.env.SCRCPY_JAR || (() => {
  const candidates = [
    'C:/Users/REPLACE_ME/AppData/Local/scrcpy-4.1/scrcpy-win64-v4.1/scrcpy-server', // Android 16-capable
    '/opt/homebrew/share/scrcpy/scrcpy-server',                       // macOS, Apple Silicon
    '/usr/local/share/scrcpy/scrcpy-server',                          // macOS, Intel
    '/usr/share/scrcpy/scrcpy-server',                                // Linux
    'C:/Users/REPLACE_ME/AppData/Local/Microsoft/WinGet/Packages/Genymobile.scrcpy_Microsoft.Winget.Source_8wekyb3d8bbwe/scrcpy-win64-v4.0/scrcpy-server',
  ];
  for (const c of candidates) { try { if (fs.existsSync(c)) return c; } catch {} }
  console.error('scrcpy-server not found — set SCRCPY_JAR. Touch falls back to adb input.');
  return candidates[0];
})();
// Must match the jar exactly — scrcpy-server rejects a mismatched version string
// ("The server version (4.1) does not match the client (4.0)"). Homebrew and WinGet ship
// different versions, so ask the installed binary rather than hardcoding.
const SCRCPY_VERSION = process.env.SCRCPY_VERSION || (() => {
  // Prefer the jar we actually load: WinGet may still ship 4.0 on PATH while we use 4.1's server.
  if (/scrcpy-4\.1|v4\.1/i.test(SCRCPY_JAR)) return '4.1';
  try {
    const out = execFileSync('scrcpy', ['--version'], { encoding: 'utf8', timeout: 5000, ...WIN_SPAWN_OPTS });
    const m = /scrcpy\s+v?(\d+\.\d+(?:\.\d+)?)/i.exec(out);
    if (m) return m[1];
  } catch {}
  return '4.0';
})();
// Android 16 emulator: scrcpy 4.0 control crashed (InputManagerGlobal NPE) → touch fell to adb
// and died under GPS load while driving. Prefer scrcpy 4.1; set TOUCH_ADB=1 to force adb path.
const TOUCH_ADB = process.env.TOUCH_ADB === '1';
// scid must be a hex integer (scrcpy parses it as such). A crashed/dying server keeps its OLD
// localabstract socket for a moment, so REUSING one scid races the new server into "Address
// already in use" (exit 255) and leaves touch dead in the gap — the exact failure seen after a
// bridge restart. Instead use a FRESH scid every start (device-unique base + generation), so the
// new server always binds a clean socket regardless of the zombie, which pkill reaps separately.
const SC_BASE = 0x1abcde12 + INSTANCE * 0x10000;
const SC_PORT = 27183 + INSTANCE * 10;
let scSock = null, scReady = false, scProc = null, scGen = 0;

/* Respawn gate for the scrcpy control/audio loops. Every retry path here used to reschedule
   unconditionally every 3-4s forever; on a parked or dead device (no qemu, every adb call
   fails instantly) that is an all-night storm of pkill/push/app_process attempts and log
   spam. Mirror spawnScreenrecord's rule: probe deviceAlive() first — alive keeps the exact
   quick retry it always had (the working self-heal paths are untouched), absent backs off to
   30s and says so once per outage. The loops stay standing by, so the next wake is picked up
   within ~30s with no watchdog involvement; unlike the capture loop we do NOT exit the
   process — control/audio are passengers of the bridge, not its owner. */
const RESPAWN_ABSENT_MS = 30000;
let scrcpyAbsentLogged = false;   // one line per absence streak, shared: absence is device-level
function retryScrcpy(label, quickMs, fn) {
  deviceAlive().then((alive) => {
    if (alive) {
      scrcpyAbsentLogged = false;
      console.log(`${label} — retrying in ${Math.round(quickMs / 1000)}s`);
      setTimeout(fn, quickMs);
      return;
    }
    if (!scrcpyAbsentLogged) {
      scrcpyAbsentLogged = true;
      console.log(`${label} — device absent, backing off to ${RESPAWN_ABSENT_MS / 1000}s retries (quiet until it returns)`);
    }
    setTimeout(fn, RESPAWN_ABSENT_MS);
  });
}

function startScrcpyControl() {
  const scid = (SC_BASE + (scGen++ & 0xffff)).toString(16);
  // `control=true` is unique to the CONTROL server (audio uses audio=true, video video=true), so
  // this reaps every prior control server on THIS device — any generation — without touching the
  // audio/video servers. adb -s already scopes it to this device. Then drop the stale forward so
  // we can never connect to a dying zombie through a mis-pointed one.
  adbExec(adbArgs('shell', 'pkill', '-f', 'control=true'), () => {
   adbExec(adbArgs('forward', '--remove', `tcp:${SC_PORT}`), () => {
    adbExec(adbArgs('push', SCRCPY_JAR, '/data/local/tmp/scrcpy-server-emla.jar'), (e) => {
     if (e) { retryScrcpy(`scrcpy push failed (${e.message})`, 3000, startScrcpyControl); return; }
     adbExec(adbArgs('forward', `tcp:${SC_PORT}`, `localabstract:scrcpy_${scid}`), (e2) => {
      if (e2) { retryScrcpy(`scrcpy forward failed (${e2.message})`, 3000, startScrcpyControl); return; }
      scProc = adbSpawn(adbArgs('shell',
        'CLASSPATH=/data/local/tmp/scrcpy-server-emla.jar', 'app_process', '/',
        'com.genymobile.scrcpy.Server', SCRCPY_VERSION,
        `scid=${scid}`, 'log_level=info', 'video=false', 'audio=false', 'control=true',
        'tunnel_forward=true', 'send_device_meta=false', 'send_dummy_byte=false'));
      const thisProc = scProc;                       // pin THIS generation; guards stale callbacks
      scProc.stdout.on('data', (d) => { const s = String(d).trim(); if (s) console.log('scrcpy:', s); });
      scProc.stderr.on('data', (d) => { const s = String(d).trim(); if (s) console.error('scrcpy:', s); });
      scProc.on('exit', (code) => {
        scReady = false; scSock?.destroy(); scSock = null;
        if (scProc === thisProc) scProc = null;
        retryScrcpy(`scrcpy control exited (${code})`, 3000, startScrcpyControl);
      });
      // the server needs a moment to listen; retry the connect a few times
      let tries = 0;
      const connect = () => {
        if (scProc !== thisProc) return;             // a newer start superseded this one
        const s = net.connect(SC_PORT, '127.0.0.1');
        s.setNoDelay(true);
        s.on('connect', () => { scSock = s; scReady = true; console.log('scrcpy control connected'); });
        s.on('data', () => {});                      // clipboard/ack traffic — ignore
        s.on('error', () => {
          s.destroy();
          if (scProc !== thisProc) return;
          if (++tries < 30) setTimeout(connect, 400);
          else { console.error('scrcpy control unreachable — recycling server'); thisProc.kill(); }
        });
        // Self-heal: if the socket drops but the server process is still alive, RECONNECT instead
        // of leaving touch dead until a full bridge restart. If the server actually exited, its
        // exit handler restarts it and the `scProc !== thisProc` guard makes this reconnect a no-op.
        s.on('close', () => {
          if (scSock === s) { scReady = false; scSock = null; }
          if (scProc === thisProc && !thisProc.killed) setTimeout(connect, 400);
        });
      };
      setTimeout(connect, 800);
     });
    });
   });
  });
}
if (!TOUCH_ADB) startScrcpyControl();
else console.log('TOUCH_ADB=1 — scrcpy control disabled; touch via adb input');

/* ---------- scrcpy audio (isolated) — voice guidance ----------
   A SEPARATE audio-only scrcpy server (own scid/port/socket) so the proven control path
   is untouched; if audio framing is wrong, video/control/GPS keep working. scrcpy default
   audio codec is Opus @ 48kHz stereo. With send_frame_meta the audio socket is:
     [codec meta: 4B fourcc][ then per packet: 12B header (u64 pts, u32 size) + Opus data ]
   The very first packet is the codec-config packet (pts high bit set) — WebCodecs Opus needs
   no description, so we just skip config packets and forward the rest. */
// Fresh scid per generation, like control: a dying audio server keeps its localabstract
// socket for a moment, so reusing one scid races the replacement into "Address already in
// use" (exit 255) — observed as a connect/exit-255 loop in this very log. The stale server
// is reaped by pkill separately ('audio=true' appears only in audio-server argv: video
// spawns with audio=false, control with audio=false).
const A_BASE = 0x2bcdef23 + INSTANCE * 0x10000;
const A_PORT = 27184 + INSTANCE * 10;
let aProc = null, aSock = null, aGen = 0;
const audioClients = new Set();

/* AUDIO LIVENESS — the signal that was missing on 2026-07-23, when the capture was dead
   through a live drive while every other subsystem read healthy and the customer was the
   monitoring. With AUDIO_SOURCE=output the capture emits ~50 Opus packets/s CONTINUOUSLY —
   3-byte DTX during silence — so "a packet arrived recently" is a structural liveness fact
   that is true on the quietest drive and false the moment the server/socket/forward chain
   breaks. "No packets for 15s" therefore never cries wolf, unlike anything keyed on voice.
   lastVoiceAt (packets big enough to be real encoded audio, not DTX) is exposed as
   INFORMATION only — ten silent minutes is a normal drive with no turns, so no verdict may
   ever rest on it. */
const audioStats = {
  packets: 0, voicePackets: 0, bytes: 0,
  lastPacketAt: 0, lastVoiceAt: 0,
  starts: 0, recycles: 0, fruitlessRecycles: 0,
  lastKickAt: 0,          // last deliberate (re)build of the chain — initial start or recycle.
                          // NOT refreshed by the routine exit->respawn loop, or a crash-looping
                          // server would postpone the stall verdict forever, 4s at a time.
  state: 'starting',      // starting|ok|stalled|recycling|failed|no-device|off
};

function broadcastAudio(opus) {
  for (const ws of audioClients) if (ws.readyState === ws.OPEN) {
    // Same back-pressure rule as video, looser bound: audio is ~100B/pkt so it rarely
    // matters, but queueing it behind a megabyte of stuck video helps nobody.
    if (ws.bufferedAmount > 1024 * 1024) continue;
    const head = Buffer.from([0xAA]);                  // 1-byte tag marks an audio packet
    ws.send(Buffer.concat([head, opus]));
  }
}

// Parse scrcpy audio socket: strip 4B codec meta once, then 12B frame headers.
function makeAudioParser() {
  let buf = Buffer.alloc(0), gotMeta = false;
  return (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    if (!gotMeta) { if (buf.length < 4) return; console.log('scrcpy audio codec:', buf.subarray(0, 4).toString()); buf = buf.subarray(4); gotMeta = true; }
    for (;;) {
      if (buf.length < 12) return;
      const pts = buf.readBigUInt64BE(0);
      const size = buf.readUInt32BE(8);
      if (buf.length < 12 + size) return;
      const pkt = buf.subarray(12, 12 + size);
      buf = buf.subarray(12 + size);
      const isConfig = (pts & (1n << 63n)) !== 0n;     // scrcpy config-packet flag
      if (!isConfig && size > 0) {
        // Liveness bookkeeping. Any packet (DTX included) proves the whole capture chain;
        // >10 bytes is real encoded audio (DTX runs 1-3 bytes, speech 60-200+) — kept as
        // information for the admin page, never as a health verdict.
        audioStats.packets++; audioStats.bytes += size;
        audioStats.lastPacketAt = Date.now();
        if (size > 10) { audioStats.voicePackets++; audioStats.lastVoiceAt = audioStats.lastPacketAt; }
        if (audioStats.state !== 'ok') {
          if (audioStats.fruitlessRecycles > 0 || audioStats.state === 'failed') {
            console.log(`audio capture recovered (state was ${audioStats.state}, ${audioStats.recycles} recycles total)`);
          }
          audioStats.state = 'ok';
          audioStats.fruitlessRecycles = 0;
        }
        broadcastAudio(pkt);
      }
    }
  };
}

/* 'output' = REMOTE_SUBMIX capture, and it WORKS on the headless emulator — proven 2026-07-22
   on emulator-5556 with an app_process AudioTrack tone: captured at full amplitude (-6.1 dBFS),
   including the worst case usage=ASSISTANCE_NAVIGATION_GUIDANCE + ALLOW_CAPTURE_BY_NONE
   (submix is a routing change inside audioserver; apps can only opt out of 'playback'
   [MediaProjection], never 'output'). The historical "pure DTX silence" had TWO stacked causes,
   both guest-side, neither scrcpy's fault:
     1. tts_default_synth was null → Waze asked Android to speak and no engine existed,
        so nothing was ever synthesized (tracks started, wrote nothing).
     2. STREAM_MUSIC volume on the remote_submix DEVICE was 6/15 (~-28 dB) — the speaker
        volume index does not apply once capture re-routes playback to the submix.
   ensureAudioReady() below fixes both, idempotently, before every audio-server spawn.
   During silence 'output' emits 3-byte Opus DTX packets (~100 B/s) — near-free on the wire.
   Side effect of active submix capture: the emulator's own speaker goes quiet (irrelevant —
   nobody listens to the Mac). */
const AUDIO_SOURCE = process.env.AUDIO_SOURCE || 'output';

// Guest-side prerequisites for audible capture. Idempotent, ~3 fast adb calls:
//  - default TTS engine must exist (fresh AVDs ship with tts_default_synth=null);
//  - STREAM_MUSIC (3) volume index on the remote_submix device (native type 0x8000=32768)
//    must be maxed — it has its own index, separate from the speaker's, and defaults low.
async function ensureAudioReady() {
  await adb('shell', 'settings', 'put', 'secure', 'tts_default_synth', 'com.google.android.tts');
  await adb('shell', 'settings', 'put', 'secure', 'tts_enabled_plugins', 'com.google.android.tts');
  await adb('shell', 'cmd', 'audio', 'set-device-volume', '3', '15', '32768');
}

// Every timer and callback in the chain is guarded on its GENERATION (aGen): a recycle bumps
// the generation and every orphaned timer from the previous attempt becomes a no-op, so two
// build attempts can never interleave — the failure mode that turns "restart the audio" into
// two servers fighting over one forward.
async function startScrcpyAudio(kick) {
  const gen = ++aGen;
  const scid = (A_BASE + (gen & 0xffff)).toString(16);
  audioStats.starts++;
  if (kick) audioStats.lastKickAt = Date.now();
  await ensureAudioReady();
  if (gen !== aGen) return;                            // superseded while awaiting adb
  // Reap stale audio servers from ANY generation, then rebuild the forward from scratch —
  // a mis-pointed or half-dead forward must never survive into the new chain.
  adbExec(adbArgs('shell', 'pkill', '-f', 'audio=true'), () => {
   adbExec(adbArgs('forward', '--remove', `tcp:${A_PORT}`), () => {
    // Push the jar ourselves too — it can vanish (emulator reset / tmp wipe) and then every
    // app_process aborts with ClassNotFoundException. Idempotent and fast (~20ms).
    adbExec(adbArgs('push', SCRCPY_JAR, '/data/local/tmp/scrcpy-server-emla.jar'), () => {
     if (gen !== aGen) return;
     adbExec(adbArgs('forward', `tcp:${A_PORT}`, `localabstract:scrcpy_${scid}`), (e) => {
      if (gen !== aGen) return;
      // Retry, do NOT give up. The control path already retries this exact failure; audio
      // returned instead — so ONE transient conflict on the forward port (another scrcpy, a
      // capacity test, a half-dead previous instance) killed voice guidance permanently for
      // the life of the bridge, with nothing in the UI to say so. Measured 2026-07-23: audio
      // was silently dead through a live drive while every other subsystem read healthy, and
      // the port had been free again for many minutes.
      if (e) { retryScrcpy(`audio forward failed (${e.message})`, 3000, () => { if (gen === aGen) startScrcpyAudio(false); }); return; }
      aProc = adbSpawn(adbArgs('shell',
        'CLASSPATH=/data/local/tmp/scrcpy-server-emla.jar', 'app_process', '/',
        'com.genymobile.scrcpy.Server', SCRCPY_VERSION,
        `scid=${scid}`, 'log_level=info', 'video=false', 'audio=true', 'control=false',
        `audio_source=${AUDIO_SOURCE}`, ...(AUDIO_SOURCE === 'playback' ? ['audio_dup=true'] : []),
        'audio_codec=opus', 'tunnel_forward=true', 'send_device_meta=false', 'send_dummy_byte=false'));
      aProc.stdout.on('data', (d) => { const s = String(d).trim(); if (s) console.log('scrcpy-audio:', s); });
      aProc.stderr.on('data', (d) => { const s = String(d).trim(); if (s) console.error('scrcpy-audio:', s); });
      aProc.on('exit', (code) => {
        if (gen !== aGen) return;                      // a recycle already replaced this chain
        aSock?.destroy(); aSock = null;
        // Routine respawn — NOT a kick: the stall clock keeps aging, so a server that dies
        // over and over still trips the recycle (fresh scid + pkill) instead of hiding in
        // this loop forever.
        retryScrcpy(`scrcpy audio exited (${code})`, 4000, () => { if (gen === aGen) startScrcpyAudio(false); });
      });
      let tries = 0;
      const connect = () => {
        if (gen !== aGen) return;
        const s = net.connect(A_PORT, '127.0.0.1');
        s.setNoDelay(true);
        const parse = makeAudioParser();
        s.on('connect', () => { aSock = s; console.log('scrcpy audio connected'); });
        s.on('data', parse);
        s.on('error', () => { s.destroy(); if (++tries < 20 && gen === aGen) setTimeout(connect, 500); });
        s.on('close', () => { if (aSock === s) aSock = null; });
      };
      setTimeout(connect, 1000);
     });
    });
   });
  });
}

/* AUDIO SELF-HEAL — sits BELOW the watchdog's escalation ladder, deliberately. Rebuilding the
   capture chain is far cheaper than anything the ladder does (nothing outside audio is
   touched: video, control and GPS never blink), so it runs here, in-process, and audio
   trouble NEVER escalates into bridge restarts or device reboots — silence is annoying, a
   cold boot mid-drive is dangerous.

   Trigger: no packet for AUDIO_STALL_MS while the device answers adb. DTX flows ~50 pkt/s
   whenever capture is up, so 15s of nothing is structural death, not a quiet drive.
   Hysteresis: a normal blip (server exits, respawns in 4s, packets back within ~8s) stays
   far inside the stall window and never triggers a recycle. Each recycle then gets
   AUDIO_RECYCLE_GRACE_MS to produce a packet before it counts as fruitless.
   Cap: after AUDIO_MAX_FRUITLESS fruitless recycles the state goes 'failed' — the flag the
   watchdog reports and the allocator turns into an owner notification — and retries slow to
   one per AUDIO_SLOW_RETRY_MS, forever (like quarantine: never give up, never spin). Any
   received packet resets the whole verdict. */
const AUDIO_STALL_MS = Number(process.env.AUDIO_STALL_MS || 15000);
const AUDIO_RECYCLE_GRACE_MS = Number(process.env.AUDIO_RECYCLE_GRACE_MS || 25000);
const AUDIO_MAX_FRUITLESS = 3;
const AUDIO_SLOW_RETRY_MS = Number(process.env.AUDIO_SLOW_RETRY_MS || 5 * 60000);
let audioTickBusy = false;

function recycleAudio(why) {
  audioStats.recycles++;
  audioStats.fruitlessRecycles++;
  audioStats.state = 'recycling';
  console.error(`audio ${why} — recycling capture chain (attempt ${audioStats.fruitlessRecycles})`);
  try { aProc?.removeAllListeners('exit'); aProc?.kill(); } catch {}
  aProc = null;
  try { aSock?.destroy(); } catch {}
  aSock = null;
  startScrcpyAudio(true);                              // bumps aGen -> orphan timers die
}

async function audioHealthTick() {
  if (AUDIO_SOURCE === 'off' || audioTickBusy) return;
  const now = Date.now();
  if (audioStats.lastPacketAt && now - audioStats.lastPacketAt < AUDIO_STALL_MS) return;  // healthy ('ok' set by the parser)
  // No packets recently. Give the last deliberate (re)build its grace before judging.
  if (now - audioStats.lastKickAt < AUDIO_RECYCLE_GRACE_MS) return;
  audioTickBusy = true;
  try {
    if (!(await deviceAlive())) { audioStats.state = 'no-device'; return; }  // parked/rebooting — nothing to heal
    if (audioStats.fruitlessRecycles >= AUDIO_MAX_FRUITLESS) {
      audioStats.state = 'failed';
      if (now - audioStats.lastKickAt < AUDIO_SLOW_RETRY_MS) return;
      recycleAudio(`still dead after ${audioStats.fruitlessRecycles} recycles — slow retry`);
      return;
    }
    audioStats.state = 'stalled';
    const ago = audioStats.lastPacketAt ? `${Math.round((now - audioStats.lastPacketAt) / 1000)}s ago` : 'never';
    recycleAudio(`stalled (last packet ${ago})`);
  } finally { audioTickBusy = false; }
}
if (AUDIO_SOURCE !== 'off') setInterval(() => { audioHealthTick().catch(() => {}); }, 5000);
/* AUDIO_SOURCE=off remains available as an escape hatch (AUDIO_SOURCE=off node server.js) if
   audio ever measurably hurts video latency. Note: the old "constant opus flow" concern was
   measured wrong — with 'output', silence is Opus DTX (3-byte packets, ~100 B/s); the earlier
   video lag coincided with the capture producing literal silence for guest-side reasons that
   ensureAudioReady() now fixes (see comment above AUDIO_SOURCE). */
if (AUDIO_SOURCE === 'off') {
  console.log('audio capture disabled (AUDIO_SOURCE=off) — video gets the whole pipe');
  audioStats.state = 'off';
} else {
  setTimeout(() => startScrcpyAudio(true), 2500);       // after the control server's push lands
}

// scrcpy INJECT_TOUCH_EVENT: type u8=2, action u8, pointerId u64, x i32, y i32,
// w u16, h u16, pressure u16, actionButton u32, buttons u32  (32 bytes)
//
// MULTI-TOUCH: the action stays the RAW 0=down 1=up 2=move even for a second finger. The
// server keeps its own PointersState keyed on our 64-bit pointer id and rewrites a secondary
// finger's down/up into ACTION_POINTER_DOWN/UP | (pointerIndex << 8) BY ITSELF — verified by
// disassembling the installed v4.1 jar (Controller.injectTouch: `shl v10,#8; or #5/#6` on the
// pointerCount>1 path); the desktop scrcpy client sends plain DOWN/UP per finger the same way.
// Sending 5/6 from here would double-encode and break. Our entire job is to keep the ids
// DISTINCT per concurrent finger — one hardcoded id 0 is exactly why pinch never existed.
// (The jar also forces buttons=0 for touchscreen-source pointers, so the actionButton/buttons
// bytes below only matter to the mouse path we never use.)
function scrcpyTouch(action, nx, ny, pid) {
  if (TOUCH_ADB || !scReady || !scSock) return false;
  const b = Buffer.alloc(32);
  b[0] = 2; b[1] = action;                            // 0=down 1=up 2=move
  b.writeBigUInt64BE(BigInt(pid || 0), 2);            // finger slot from the page (0..9)
  b.writeInt32BE(Math.round(nx * deviceW), 10);
  b.writeInt32BE(Math.round(ny * deviceH), 14);
  b.writeUInt16BE(deviceW, 18);
  b.writeUInt16BE(deviceH, 20);
  b.writeUInt16BE(action === 1 ? 0 : 0xffff, 22);     // pressure
  b.writeUInt32BE(action === 2 ? 0 : 1, 24);          // actionButton: PRIMARY on down/up
  b.writeUInt32BE(action === 1 ? 0 : 1, 28);          // buttons held
  scSock.write(b);
  return true;
}

// scrcpy SET_CLIPBOARD: type u8=9, sequence u64, paste u8, length u32, then UTF-8 text.
// `adb input text` is ASCII-only, and the old handler stripped anything outside [\w @.,'-] —
// so every Hebrew and Arabic character was silently deleted and a destination typed from the
// car arrived empty. scrcpy's INJECT_TEXT is no better: it goes through KeyCharacterMap, which
// has no mapping for these scripts. Setting the device clipboard and pasting carries any
// UTF-8, RTL included.
function scrcpyPasteText(text) {
  if (!scReady || !scSock) return false;
  const t = Buffer.from(text, 'utf8');
  const b = Buffer.alloc(14 + t.length);
  b[0] = 9;
  b.writeBigUInt64BE(0n, 1);      // sequence 0 — we do not want an ack back
  b[9] = 1;                       // paste into whatever field has focus
  b.writeUInt32BE(t.length, 10);  // length in BYTES, not characters
  t.copy(b, 14);
  scSock.write(b);
  return true;
}

/* ---------- kiosk: keep Waze in front ----------
   No root and no device-owner setup: just notice when something else takes focus and bring
   Waze back. Self-healing, so a stray tap or a Play Store popup can't strand the car page. */
// `let`, not const: MAINTENANCE mode (POST /admin/maintenance) flips this at runtime so the
// owner can drive the device like an ordinary Android tablet — change Gboard languages, add a
// Hebrew keyboard, poke Settings — without the kiosk yanking Waze back every 3s. Configuring a
// device used to mean rolling its bridge with KIOSK=0; now it is one authenticated request.
let KIOSK = process.env.KIOSK !== '0';
const KIOSK_DEFAULT = KIOSK;
const APP = 'com.waze';
const launchApp = () => adbExec(adbArgs('shell', 'monkey', '-p', APP,
  '-c', 'android.intent.category.LAUNCHER', '1'), () => {});
// The car page's Waze button is a RESTART, not a foreground: when a driver reaches for it,
// Waze is stuck or half-rendered, and bringing the same wedged process forward fixes nothing.
// Kiosk keeps using launchApp() — refocusing must never kill a live navigation.
const restartApp = () => adbExec(adbArgs('shell', 'am', 'force-stop', APP), () => {
  setTimeout(launchApp, 1200);
});

// Fresh-session restart used by POST /waze/restart (allocator new-lease). Unlike restartApp,
// this WAITS for the device to finish its snapshot boot first — a new lease may arrive while the
// emulator is still waking (the park-file wake is async, handled by the watchdog), and force-stop
// against a half-booted device does nothing. Re-applies the per-app Hebrew locale before relaunch
// because a force-stop can drop it. Single-flight: a burst of connects yields one restart.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let wazeRestartPending = false;
/* After a fresh launch, assert KM/Hebrew without trusting golden. Fast path (--assert) no-ops
   when the map already shows קמ"ש; only opens Settings when מייל לשעה is visible. Measured
   2026-07-27: goldens restored with miles until this ran. */
function ensureWazeProfileAssert() {
  const script = path.join(DIR, '..', 'mac', 'ensure-waze-profile.sh');
  return new Promise((res) => {
    const c = spawn('bash', [script, SERIAL, '--assert'], {
      env: { ...process.env, ANDROID_ADB_SERVER_PORT: process.env.ANDROID_ADB_SERVER_PORT || '5038' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    c.stdout.on('data', (d) => { out += d; });
    c.stderr.on('data', (d) => { out += d; });
    const t = setTimeout(() => { try { c.kill(); } catch {} res(); }, 90000);
    c.on('close', (code) => {
      clearTimeout(t);
      const tail = out.trim().split('\n').filter(Boolean).slice(-2).join(' | ');
      console.log(`waze profile assert ${code === 0 ? 'ok' : `exit ${code}`}${tail ? `: ${tail}` : ''}`);
      res();
    });
    c.on('error', (e) => { clearTimeout(t); console.log(`waze profile assert failed: ${e.message}`); res(); });
  });
}
async function restartWazeWhenReady(reason) {
  if (wazeRestartPending) return;                      // one restart at a time
  wazeRestartPending = true;
  try {
    const deadline = Date.now() + 30000;               // parked -> snapshot boot is ~5-7s, allow slack
    while (Date.now() < deadline) {
      if ((await adb('shell', 'getprop', 'sys.boot_completed')).trim() === '1') break;
      await sleep(1500);
    }
    await adb('shell', 'cmd', 'locale', 'set-app-locales', APP, '--locales', 'he-IL');
    await adb('shell', 'am', 'force-stop', APP);
    await sleep(1000);
    await adb('shell', 'monkey', '-p', APP, '-c', 'android.intent.category.LAUNCHER', '1');
    console.log(`waze restarted for fresh session (${reason})`);
    await sleep(2500);                                 // let map chrome (speedUnits) paint
    await ensureWazeProfileAssert();
  } catch (e) {
    console.log(`waze fresh-session restart failed: ${e && e.message}`);
  } finally {
    wazeRestartPending = false;
  }
}

async function kioskTick() {
  if (!KIOSK || clients.size === 0) return;          // only police it while someone is watching
  const out = await adb('shell', 'dumpsys', 'window');
  const m = /mCurrentFocus=Window\{[^}]*\s(\S+)\/(\S+?)\}/.exec(out);
  const pkg = m && m[1];
  // Leave the on-screen KEYBOARD alone: when a driver taps search to type a destination, Gboard
  // (com.google.android.inputmethod.latin) becomes the focused window. Relaunching Waze here
  // dismissed the keyboard mid-type, making destination entry impossible — it read as "lag".
  // The keyboard is an overlay on Waze (not an escape), and lock-task pinning already blocks
  // real app-switching, so ignoring it is safe.
  if (pkg && pkg !== APP && !/^(com\.android\.systemui|null)$/.test(pkg) && !/inputmethod|keyboard/i.test(pkg)) {
    console.log(`kiosk: ${pkg} took focus — returning to Waze`);
    launchApp();
  }
}
setInterval(() => { kioskTick().catch(() => {}); }, 3000);

/* ---------- control ---------- */
let fbDown = null;   // fallback state when scrcpy control is unavailable
/* ADB touch injector (TOUCH_ADB / scrcpy-down). Spawning `adb shell input …` per move was the
   "touch dies while driving" failure: ~60 move events/s × ~500ms per adb spawn queued behind
   GPS/Waze, so taps landed seconds late or never. One in-flight adb call, coalesce moves, and
   prefer `input motionevent` (Android 12+) for a real down/move/up stream. */
let adbTouchBusy = false;
let adbTouchQueued = null;   // latest pending {kind,x,y} — moves overwrite; up always flushes
function adbTouchInject(kind, nx, ny) {
  const x = Math.round(clamp01(nx) * deviceW), y = Math.round(clamp01(ny) * deviceH);
  adbTouchQueued = { kind, x, y };
  flushAdbTouch();
}
function flushAdbTouch() {
  if (adbTouchBusy || !adbTouchQueued) return;
  const cmd = adbTouchQueued;
  adbTouchQueued = null;
  adbTouchBusy = true;
  // motionevent: live pointer. Falls back to tap/swipe if the guest rejects the verb.
  const args = cmd.kind === 'DOWN' || cmd.kind === 'MOVE' || cmd.kind === 'UP'
    ? adbArgs('shell', 'input', 'motionevent', cmd.kind, String(cmd.x), String(cmd.y))
    : cmd.kind === 'TAP'
      ? adbArgs('shell', 'input', 'tap', String(cmd.x), String(cmd.y))
      : adbArgs('shell', 'input', 'swipe', String(cmd.x0), String(cmd.y0), String(cmd.x), String(cmd.y), '80');
  adbExec(args, (err) => {
    // First motionevent failure on a guest that lacks it: degrade this session to tap/swipe.
    if (err && /motionevent/i.test(args.join(' ')) && !flushAdbTouch._noMotion) {
      flushAdbTouch._noMotion = true;
      console.log('input motionevent unsupported — adb touch using tap/swipe');
    }
    adbTouchBusy = false;
    if (adbTouchQueued) flushAdbTouch();
  });
}

// Clock-skew estimate between the car browser and this PC, so a fix's GPS timestamp can be
// trusted. Each sample = (our clock - their clock) + transit; the minimum over a window
// approaches the pure offset (NTP-lite, one-way). ±20-30ms residual → <1m at highway speed.
const skewSamples = [];

function handleControl(msg, ws) {   // ws: the sending client, when there is one (HTTP /gps has none)
  if (msg.type === 'gps' && Number.isFinite(msg.lat) && Number.isFinite(msg.lon)) {
    // BACKGROUND-DRIVING MEASUREMENT (2026-07-25). Open question: when a driver switches away
    // from the browser, does the car keep feeding us GPS? A hidden TAB demonstrably keeps its
    // socket (the "sound runs twice" bug proves a background tab kept decoding audio), but a
    // Tesla suspending the whole browser APP is a different thing and would stop everything.
    // The answer decides whether guidance can safely keep playing in the background — today
    // drive.html mutes audio on document.hidden, which is our own choice, not a platform limit.
    // So: the page stamps each fix with its visibility and we count. One drive settles it.
    if (msg.hidden === true || msg.hidden === false) {
      const h = msg.hidden;
      gpsVis[h ? 'hidden' : 'visible']++;
      if (h !== gpsLastHidden) {
        gpsLastHidden = h;
        console.log(`page ${h ? 'HIDDEN' : 'visible'} — gps fixes so far: ` +
                    `${gpsVis.visible} visible / ${gpsVis.hidden} hidden`);
      } else if (h && gpsVis.hidden % 20 === 0) {
        // Proof of life while backgrounded: fixes are STILL arriving, so the car is not frozen.
        console.log(`still receiving gps while hidden (${gpsVis.hidden} fixes)`);
      }
    }
    /* ACCURACY TELEMETRY. The HAL hardcodes hAcc=5.0, so Waze is told every fix is 5 m accurate
       no matter what — which means we have never known how good the car's fix actually is. The
       page now forwards its real reported accuracy; summarise it so the answer is in the logs.
       A steady ~5 m is the Tesla's GNSS doing its job and there is nothing to win at the source.
       A median of 30-100 m would mean coarse network/Wi-Fi positioning, which is a permission or
       device-setting problem — worth far more than any filtering we could write. */
    if (Number.isFinite(msg.acc)) {
      accSamples.push(msg.acc);
      if (accSamples.length >= 60) {
        const s = accSamples.slice().sort((a, b) => a - b);
        const at = (q) => s[Math.min(s.length - 1, Math.floor(s.length * q))];
        console.log(`gps accuracy over ${s.length} fixes: min ${s[0].toFixed(1)}m ` +
                    `median ${at(0.5).toFixed(1)}m p90 ${at(0.9).toFixed(1)}m max ${s[s.length - 1].toFixed(1)}m`);
        accSamples.length = 0;
      }
    }
    if (Number.isFinite(msg.now)) {
      skewSamples.push(Date.now() - msg.now);
      if (skewSamples.length > 30) skewSamples.shift();
    }
    // Backdate the fix to when the GPS actually measured it (transit + queueing age).
    // emitMotion's dt then covers that age automatically — the marker stops trailing
    // reality by the transport delay (~1.5-4m at 100km/h).
    let fixAge = 0;
    if (Number.isFinite(msg.ts) && skewSamples.length) {
      const offset = Math.min(...skewSamples);
      fixAge = Math.min(2000, Math.max(0, Date.now() - offset - msg.ts));
    }
    const tFix = Date.now() - fixAge;      // when the GPS actually measured this fix
    const dtFix = track ? (tFix - track.t) / 1000 : 0;

    // The Tesla browser delivers coords.speed and coords.heading as null, so trusting them
    // leaves the fix with speed=0 / heading=unknown: Waze reads 0 km/h and, with no heading,
    // hops between parallel roads. Derive both from movement instead (browser-supplied values
    // still win when actually present). GEO_NMEA=0 still reduces all of this to position-only
    // `geo fix`, so the "faces north" bug stays dead either way.
    let heading = Number.isFinite(msg.heading) ? msg.heading : NaN;
    let speed = Number.isFinite(msg.speed) && msg.speed >= 0 ? msg.speed : NaN;

    // Net displacement over the trailing ~5s (see recentFixes). Unknown for the first seconds
    // after start/gap — then the raw pair estimate below stands alone, same as it always did.
    if (dtFix >= 5) recentFixes.length = 0;   // feed gap = possible teleport; window is garbage
    while (recentFixes.length && tFix - recentFixes[0].t > 5500) recentFixes.shift();
    const winRef = recentFixes.length && tFix - recentFixes[0].t >= 3500 ? recentFixes[0] : null;
    const win = winRef ? { dist: haversine(winRef.lat, winRef.lon, msg.lat, msg.lon),
                          dt: (tFix - winRef.t) / 1000 } : null;

    if (track && dtFix > 0.2 && dtFix < 5) {
      const moved = haversine(track.lat, track.lon, msg.lat, msg.lon);   // metres since last fix
      if (!Number.isFinite(speed)) {
        speed = moved / dtFix;                                           // raw, noisy, biased-up
        // Stopped/moving is decided with hysteresis on the window, not on this one pair —
        // thresholds a pair-length apart flap on every noisy fix, and each flap was a
        // speedometer flicker:
        //   stopped -> moving needs ~5m of net travel (parked wander stays under ~3-4m);
        //   moving is capped by net travel whenever the window shows <4m of it, which both
        //   parks the state within a fix or two of a genuine stop and shuts the door again
        //   after a rare false wake.
        // The cost is honest and small: pulling away shows 0 for the ~2s it takes to cover
        // 5m (the same wake-up the old per-pair-4m rule gave a normal launch), and a full
        // stop decays to 0 over ~3-5s — the window must first forget the last metres of
        // braking before net travel reads as zero.
        if (win) {
          if (track.speed === 0) {
            // 5m of net travel wakes it alone; 4m wakes it when the latest pair agrees the
            // car is moving — two weaker signals agreeing beat one strong one, and that
            // second tier is what keeps a slow pull-away from reading 0 for an extra fix.
            // min() trims the first post-launch pair, which can carry a jitter spike.
            const wake = win.dist >= 5 || (win.dist >= 4 && speed >= 1.5);
            speed = wake ? Math.min(speed, win.dist / win.dt) : 0;
          } else if (win.dist < 4) {
            // no ground covered for ~5s: whatever this pair claims, we are stopping/stopped
            speed = Math.min(speed, win.dist / win.dt);
          } else if (speed < 1) {
            // pair glitch (noise cancelled real movement) while the window clearly moves —
            // exactly the 1-fix dip that read as a flicker; carry the last known speed
            speed = track.speed;
          }
        }
        // Deadband: below ~1m/s is indistinguishable from noise, call it stopped. (Also keeps
        // `moving` in emitMotion honest, so no dead-reckoning along parked jitter.)
        if (speed < 1) speed = 0;
      }
    } else if (track && !Number.isFinite(speed) && dtFix <= 0.2) {
      // Queued fixes flushed in a burst — the pair is too short to measure anything. Zeroing
      // here put a 0 on the speedometer at highway speed on every transport hiccup — carry
      // the last known speed and let the next properly-spaced pair correct it (~1s of a
      // frozen needle beats a drop to 0). A >=5s gap deliberately falls through to speed=0
      // instead: the gap policy in emitMotion has already decayed the held speed to nothing,
      // and resurrecting the pre-gap speed for one fix after a teleport helps nobody.
      speed = track.speed;
    }
    if (!Number.isFinite(speed) || speed < 0) speed = 0;
    recentFixes.push({ lat: msg.lat, lon: msg.lon, t: tFix });

    // HEADING IS STICKY within a continuous feed. The old rule — derive it only when THIS pair
    // moved >=4m, else NaN — threw away a perfectly good heading on every slow fix: at 1Hz,
    // <4m/fix is anything under 14.4 km/h, so all of city traffic. NaN heading made geoMotion
    // fall back to position-only fixes and Waze's speedometer read 0 until the car sped up
    // again — the driver-visible "speed flickers to 0" bug. A car's heading does not evaporate
    // when it slows down: keep the last one until movement says otherwise.
    //
    // Across a FEED GAP (>=5s) sticky is wrong: the pre-gap bearing projected from the post-gap
    // position is what threw ~25m of off-route error on every reconnect (synthtrack 2026-07-26).
    // Drop it and re-earn motionReady from scratch.
    //
    // Derivation is anchored at the point where the heading was LAST UPDATED (headingRef), not
    // at the previous fix: a walking-pace turn advances 2-3m per fix — under any per-pair
    // threshold forever, so the old code was blind through the whole turn — but crosses 4m of
    // net displacement every couple of fixes, so the anchored bearing keeps tracking it. 4m
    // also stays above parked jitter (~1-2m here); the rare spike past it still fakes a
    // bearing, which is why updates are blended below rather than taken whole.
    const feedGap = dtFix >= 5;
    if (feedGap) headingRef = null;        // chord across a gap is garbage
    if (!headingRef) headingRef = { lat: msg.lat, lon: msg.lon, t: tFix };
    let motionReady = !feedGap && !!(track && track.motionReady);
    if (Number.isFinite(heading)) {
      headingRef = { lat: msg.lat, lon: msg.lon, t: tFix };   // browser gave a real one — re-anchor
      motionReady = true;                                     // compass: no need to confirm
    } else {
      const refDist = haversine(headingRef.lat, headingRef.lon, msg.lat, msg.lon);
      // No sticky across a gap — prev heading from another place on the map must not survive.
      const prev = (track && !feedGap) ? track.heading : NaN;
      // Gated on two moving fixes in a row: a parked jitter spike can clear 4m, and swinging
      // the map by a random bearing at a red light is worse than a heading arriving one fix
      // late on pull-away (where the sticky heading is the parked one — usually right anyway).
      if (refDist >= 4 && speed > 0 && track && track.speed > 0) {
        const raw = bearingTo(headingRef.lat, headingRef.lon, msg.lat, msg.lon);
        if (Number.isFinite(prev)) {
          // Low-pass: over a 4m baseline, 1-2m of position noise is up to ~30 deg of bearing
          // noise. Weight by baseline length, so a crawl converges within a fix or two while
          // at driving speed (>=6m/fix) the fresh bearing lands unfiltered, lag-free. /6, not
          // /10: replaying a walking-pace 90-deg turn showed /10 trailing the true course by
          // ~30 deg at the apex; /6 keeps it under ~20 while still halving parked-spike noise.
          let dh = raw - prev;
          if (dh > 180) dh -= 360;
          if (dh < -180) dh += 360;
          heading = (prev + Math.min(1, refDist / 6) * dh + 360) % 360;
          motionReady = true;             // second sample confirmed — safe to predict
        } else {
          heading = raw;                  // first heading ever — take it whole, do NOT predict yet
          motionReady = false;
        }
        headingRef = { lat: msg.lat, lon: msg.lon, t: tFix };
      } else {
        heading = prev;                   // sticky: stopped/crawling in place (continuous feed only)
      }
    }

    // Turn rate (deg/s) from the previous heading — lets prediction follow the road's arc
    // instead of the tangent. Clamped: GPS heading is noisy at low speed.
    let turnRate = 0;
    if (track && Number.isFinite(track.heading) && Number.isFinite(heading) && dtFix > 0.2 && dtFix < 3) {
      let dh = heading - track.heading;
      if (dh > 180) dh -= 360;
      if (dh < -180) dh += 360;
      turnRate = Math.max(-30, Math.min(30, dh / dtFix));
    }
    // Only record it — emitMotion() drives the emulator at a steady 5Hz from this.
    track = {
      lat: msg.lat, lon: msg.lon,
      speed, heading, turnRate,
      t: tFix,
      motionReady,
    };
  } else if (msg.type === 'touch') {
    // live pointer stream from the page: a 0=down 1=up 2=move, normalized coords, p = finger
    // slot (0..9). Distinct slots per concurrent finger are what make pinch-zoom possible;
    // older cached pages send no p, which lands on slot 0 = the old single-finger behaviour.
    const a = msg.a, nx = clamp01(msg.x), ny = clamp01(msg.y);
    if (![0, 1, 2].includes(a)) return;
    const pid = (Number.isInteger(msg.p) && msg.p >= 0 && msg.p <= 9) ? msg.p : 0;
    if (scrcpyTouch(a, nx, ny, pid)) {
      // Stuck-finger insurance: remember what THIS socket is holding down (moves refresh the
      // coords so a mid-drag death lifts the finger where it last was). A phantom held finger
      // is worse than a lost gesture — Android would read every LATER one-finger drag as a
      // pinch against it, breaking all touch until someone happens to reuse that slot.
      if (ws) {
        if (a === 1) { if (ws._downPtrs) ws._downPtrs.delete(pid); }
        else (ws._downPtrs || (ws._downPtrs = new Map())).set(pid, { x: nx, y: ny });
      }
    } else {
      // fallback: adb input when scrcpy control is down (Android 16) or unavailable.
      // Single-finger only — adb cannot express a second pointer. Coalesced: see adbTouchInject.
      if (pid !== 0) return;
      if (a === 0) {
        fbDown = { x: nx, y: ny };
        if (flushAdbTouch._noMotion) return;          // tap/swipe path waits for up
        adbTouchInject('DOWN', nx, ny);
      } else if (a === 2 && fbDown) {
        if (flushAdbTouch._noMotion) { fbDown = { x: nx, y: ny }; return; }
        adbTouchInject('MOVE', nx, ny);
        fbDown = { x: nx, y: ny };
      } else if (a === 1 && fbDown) {
        if (flushAdbTouch._noMotion) {
          const moved = Math.hypot(nx - fbDown.x, ny - fbDown.y) > 0.02;
          if (moved) {
            adbTouchQueued = { kind: 'SWIPE', x0: Math.round(fbDown.x * deviceW),
              y0: Math.round(fbDown.y * deviceH), x: Math.round(nx * deviceW), y: Math.round(ny * deviceH) };
            flushAdbTouch();
          } else adbTouchInject('TAP', nx, ny);
        } else adbTouchInject('UP', nx, ny);
        fbDown = null;
      }
    }
  } else if (msg.type === 'tap') {
    const x = Math.round(clamp01(msg.x) * deviceW), y = Math.round(clamp01(msg.y) * deviceH);
    adbExec(adbArgs('shell', 'input', 'tap', String(x), String(y)), () => {});
  } else if (msg.type === 'swipe') {
    const a = [clamp01(msg.x1) * deviceW, clamp01(msg.y1) * deviceH,
               clamp01(msg.x2) * deviceW, clamp01(msg.y2) * deviceH].map(Math.round);
    adbExec(adbArgs('shell', 'input', 'swipe', ...a.map(String), '120'), () => {});
  } else if (msg.type === 'app') {
    restartApp();                                    // the button is "fix Waze": force-stop + relaunch
  } else if (msg.type === 'key') {
    if (/^[A-Z_0-9]+$/.test(msg.code || '')) adbExec(adbArgs('shell', 'input', 'keyevent', msg.code), () => {});
  } else if (msg.type === 'text') {
    const t = String(msg.text || '').slice(0, 120);
    // Clipboard paste first — it is the only path that survives Hebrew/Arabic. The ASCII
    // `input text` stays as the fallback for when scrcpy control is down.
    if (!scrcpyPasteText(t)) {
      adbExec(adbArgs('shell', 'input', 'text', t.replace(/[^\w @.,'-]/g, '').replace(/ /g, '%s')), () => {});
    }
  } else if (msg.type === 'navigate') {
    // Send-destination-from-phone: fire Waze's deep link and it searches + starts navigating on
    // its own — no in-car typing, no UI tapping. encodeURIComponent leaves no shell-special
    // chars in q, and the single quotes protect ?& from the DEVICE shell (adb shell re-joins
    // args and runs them through /bin/sh on Android).
    const q = String(msg.q || '').trim().slice(0, 150);
    if (!q) return;
    const uri = `'waze://?q=${encodeURIComponent(q)}&navigate=yes'`;
    adbExec(adbArgs('shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', uri), () => {});
    console.log(`navigate -> ${q}`);
  } else if (msg.type === 'hello') {
    // Protocol announcement. proto>=2 pages understand the 0xBB heartbeat and answer it with
    // pongs — only they get pinged (an old page's worker would feed 0xBB into its VIDEO
    // decoder and wedge until the next IDR) and only they are reaped on silence.
    if (ws) ws._proto = Number(msg.proto) || 1;
  } else if (msg.type === 'pong') {
    // Heartbeat answer. Receipt already refreshed ws._lastHeard in the message handler; also
    // note it for broadcast()'s congestion gate — a pong is end-to-end proof the downlink to
    // this client is draining (bufferedAmount only sees userland, not kernel/tunnel buffers).
    if (ws) { ws._lastPong = Date.now(); ws._pongSeen = true; }
  } else if (msg.type === 'displayprobe') {
    /* The car's real screen geometry versus what we stream into it. scale = devW/streamW: an
       exact 2.00 upscales crisply, 1.67 resamples every map line and every glyph edge. If the
       factor is awkward, changing the stream size to divide the display cleanly buys sharpness
       for free — same bitrate, same CPU. Logged only; nothing acts on it yet. */
    const sc = (msg.devW && msg.streamW) ? (msg.devW / msg.streamW) : null;
    console.log(`display probe: canvas ${msg.cssW}x${msg.cssH} css @dpr${msg.dpr} = ` +
                `${msg.devW}x${msg.devH} device px | streaming ${msg.streamW}x${msg.streamH} | ` +
                `upscale ${sc ? sc.toFixed(3) + 'x' : '?'}${sc && Math.abs(sc - Math.round(sc)) < 0.02 ? ' (integer — good)' : ' (NON-INTEGER — resampling)'}`);
  } else if (msg.type === 'orientprobe') {
    /* One-shot answer to "does this car expose a real compass?" — see the probe in drive.html.
       events=0 means the platform never wired the sensor to the browser (the expected outcome);
       events>0 with absoluteFlag=false means RELATIVE orientation only, which carries no magnetic
       reference and is useless as a heading. A hit is events>0, absoluteFlag=true, and alphaSpread
       tracking the turns actually driven. Logged only — nothing consumes it yet. */
    console.log('orientation probe: ' + JSON.stringify(msg));
  } else if (msg.type === 'idr') {
    // Downstream (allocator relay or a direct client) dropped video frames for back-pressure
    // and needs a fresh keyframe to resume decoding. Rate-limited inside.
    requestIdr();
  }
}
const clamp01 = (n) => Math.min(1, Math.max(0, Number(n) || 0));

/* ---------- wiring ---------- */
const wss = new WebSocketServer({ server });
wss.on('connection', (ws, req) => {
  const url = new URL(req.url, 'http://x');
  const auth = authToken(url.searchParams.get('token'));
  if (!auth) { ws.close(1008, 'bad token'); return; }
  // DIRECT remote leases: the car talks to THIS bridge without the allocator proxy, so the
  // allocator cannot send 4001. Last lease socket wins — same-token reconnect / second screen
  // supersedes here. Internal TOKEN clients (allocator proxy, health tools) are left alone so
  // a proxied local drive never fights a lease client on a hybrid host.
  if (auth.kind === 'lease') {
    for (const old of [...clients]) {
      if (old._lease && old !== ws && old.readyState === old.OPEN) {
        try { old.close(4001, 'superseded'); } catch {}
      }
    }
    ws._lease = true;
    ws._leaseUser = auth.userToken || null;
  }
  // NOTE: for internal/proxied clients there is still no bridge-side replace-on-connect — the
  // allocator is the sole supersede authority on that path (see 2026-07-24 incident).
  addClient(ws);
  audioClients.add(ws);
  ws._lastHeard = Date.now();
  ws._pingsUnanswered = 0;
  ws.on('message', (raw) => {
    ws._lastHeard = Date.now();
    ws._pingsUnanswered = 0;   // ANY inbound message is proof of life — pong, gps, touch alike
    try { handleControl(JSON.parse(raw), ws); } catch {}
  });
  ws.on('close', () => {
    removeClient(ws); audioClients.delete(ws);
    // A socket that dies mid-gesture (tab killed, tunnel cut, page reloaded) must not leave
    // its fingers planted on the glass — lift whatever it still holds down, at the last
    // coordinates it reported. See the matching note in the 'touch' handler.
    if (ws._downPtrs) {
      for (const [pid, pt] of ws._downPtrs) scrcpyTouch(1, pt.x, pt.y, pid);
      ws._downPtrs = undefined;
    }
  });
});

/* ---------- liveness: application heartbeat ----------
   TCP close can take minutes to surface on a dead cellular link, and with AUDIO_SOURCE=off a
   parked car generates NO downstream bytes (screenrecord emits nothing on a still map) — so
   the page's 4s "no traffic" watchdog used to reconnect a perfectly healthy link over and
   over, restarting the capture each time. The 1Hz 0xBB ping below is downstream traffic that
   exists regardless of what is on screen; proto2 pages answer {type:'pong'}, which is the
   upstream half: a page that ignores many consecutive pings is a zombie (page killed, tunnel
   died without FIN) and gets terminated so the capture stops and, through the pool, the lease
   can enter grace. Old pages (no hello) are never pinged and never reaped — exactly the old
   behaviour, so a stale cached drive.html keeps working through a new bridge.

   Reap on UNANSWERED PINGS, not on wall-clock silence. The old 12s wall-clock rule reaped
   LIVE clients: (a) a client whose pings were suppressed by the bufferedAmount gate below was
   judged silent for OUR silence, and (b) a parked page behind the Cloudflare tunnel sees
   multi-second one-way QUIC stalls about once a minute (bridge-side loopback measured flawless
   at the same moment: 30fps + 50 audio pkt/s + 1Hz pings), so 12s of missing upstream did not
   prove death. Each false reap tore down the lease, forced a reconnect, and lit the driver's
   "no signal" banner while parked and healthy — the exact complaint this replaces. Counting
   only pings actually SENT, reset by ANY inbound message (pong, gps fix, touch), cannot fire
   either way falsely; ignored pings bound a true zombie tightly enough for the pool's 5min
   lease grace. */
const HEARTBEAT_MS = 1000;
/* Default ON since 2026-07-26 (kill switch: HEARTBEAT_REAP=0), reversing the 2026-07-24
   default-OFF. What changed is not the appetite for risk, it is that the client now rescues
   ITSELF first: drive.html recycles its socket as soon as byte 9 of the ping reports >8
   unanswered (~9s). That shipped after the incident which set the default OFF — that incident
   was reaping CONGESTED-but-live clients every ~25s, and those are precisely the clients that
   now recycle at 9s under their own power. So by the time a socket reaches the threshold here,
   either the client's downlink is dead too (it never saw the counter climb) or the page is
   gone; nothing live is left to protect.

   And leaving those zombies costs a driver the drive. Observed 2026-07-26 (Diaa): a flapping
   cellular link left the bridge holding a socket it still believed was a customer, GPS frozen
   on one stale fix, the arrow parked far off route for minutes while TCP declined to notice.

   45, not 25: 25 is only 3x the client's own 9s recycle, and the cost of waiting is small
   (5min of grace to spend, one frozen socket) while the cost of being wrong is a mid-drive
   teardown. 45s clears every tunnel stall observed to date by a wide margin and still ends a
   zombie in well under a minute. Note the counter only advances on pings we actually SENT (see
   the bufferedAmount gate below), so a backlogged client cannot be reaped for our own congestion. */
const HEARTBEAT_REAP_PINGS = 45;   // consecutive ignored pings = zombie; any inbound resets
const HEARTBEAT_REAP = process.env.HEARTBEAT_REAP !== '0';
setInterval(() => {
  const now = BigInt(Date.now());
  for (const ws of clients) {
    if (ws.readyState !== ws.OPEN || (ws._proto || 1) < 2) continue;
    if ((ws._pingsUnanswered || 0) >= HEARTBEAT_REAP_PINGS) {
      if (!HEARTBEAT_REAP) {
        if (!ws._zombieLogged) {
          ws._zombieLogged = true;
          console.log(`client looks dead (${ws._pingsUnanswered} pings unanswered, last heard ` +
            `${Math.round((Date.now() - ws._lastHeard) / 1000)}s ago, ${clients.size} clients) — ` +
            `reaping disabled (HEARTBEAT_REAP=0), leaving it to TCP`);
        }
        continue;
      }
      console.log(`client silent — terminating zombie socket (${ws._pingsUnanswered} pings ` +
        `unanswered, last heard ${Math.round((Date.now() - ws._lastHeard) / 1000)}s ago, ` +
        `${clients.size} clients)`);
      ws.terminate();                     // fires 'close' -> removeClient -> capture stops
      continue;
    }
    // Pings must not queue behind a video backlog they are meant to outlive; if even 1MB is
    // stuck, let the ping drop — the page's own no-traffic watchdog then does its job. An
    // unsent ping is NOT counted: a client we could not ping must never be reaped as silent.
    if (ws.bufferedAmount < 1024 * 1024) {
      ws._pingsUnanswered = (ws._pingsUnanswered || 0) + 1;
      // Ping wire format: [0xBB][u64 ts][u8 pingsUnanswered]. Byte 9 tells the CLIENT what
      // WE see: how many pings we sent it without hearing anything back (this one included).
      // That is the only signal that can break the one-way-stall freeze — when the client's
      // UPLINK dies but its downlink still works, the client keeps receiving pings (its
      // lastRx watchdog never fires) and keeps answering them (it believes it is healthy),
      // while the pool's pong-gate has silently stopped feeding it video. A climbing counter
      // arriving over the working downlink is proof the pongs are NOT landing, and the page
      // recycles its socket (see drive.html). Old pages read byte 0 only — extra byte inert;
      // new pages against an old 9-byte bridge see no counter and fall back to the lastRx
      // rule — skew-safe both ways. Fresh buffer per client: socket.write may retain the
      // buffer until flushed, so mutating a shared one could corrupt an earlier client's
      // queued frame. Saturate at 255 — with reaping off the count is unbounded.
      const ping = Buffer.alloc(10);
      ping[0] = 0xBB;
      ping.writeBigUInt64BE(now, 1);
      ping[9] = Math.min(255, ws._pingsUnanswered);
      ws.send(ping);
    }
  }
}, HEARTBEAT_MS);

server.listen(PORT, () => {
  console.log(`bridge on http://localhost:${PORT}/?token=${TOKEN}`);
});
