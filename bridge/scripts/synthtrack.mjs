#!/usr/bin/env node
/* synthtrack — measure how faithfully the GPS pipeline reproduces a known path.
 *
 *   node bridge/scripts/synthtrack.mjs --port 8084 --serial emulator-5558 [--noise 3] [--outlier 10]
 *
 * WHY THIS EXISTS. The owner reports the Waze arrow leaving the route mid-drive. The theory is that
 * a small GPS wobble is amplified by our own maths: heading is derived from the chord between two
 * ~1s fixes, so at 90km/h a 10m lateral excursion swings the bearing ~22 degrees, and emitMotion
 * then projects a confident off-route trajectory that Waze map-matches onto a parallel road. That
 * is a THEORY. This harness turns it into a number, and — just as importantly — must REPRODUCE the
 * failure on unpatched code before any patch is allowed to land. A fix that lands without a
 * baseline reproduction is a guess wearing a lab coat.
 *
 * WHAT IT MEASURES. Cross-track error (XTE): the perpendicular distance from each position the
 * GUEST ACTUALLY RECEIVED to the true synthetic path. That isolates the part we control — our own
 * injection fidelity — and needs no map data, no routing engine and no Waze cooperation. Map-match
 * departures need real road geometry and come later; XTE is the term that moves when the heading
 * maths is wrong, so it is the one worth measuring first.
 *
 * HOW IT DRIVES. Fixes go through the bridge's own `POST /gps` (server.js), the exact path a car
 * uses, with speed=null and heading=null because the Tesla browser reports both as null — that is
 * what forces the derived-heading code under test. Positions the guest received are read back from
 * `dumpsys location`, so we measure what ARRIVED, never what we hoped we sent.
 *
 * SAFETY. Refuses to run against a device with a connected customer. Never touches prod config.
 */
import http from 'node:http';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const PORT     = Number(arg('port', 8084));
const SERIAL   = arg('serial', 'emulator-5558');
const SPEED    = Number(arg('speed', 25));        // m/s (~90 km/h)
const NOISE_M  = Number(arg('noise', 3));         // per-fix Gaussian sigma
const OUTLIER  = Number(arg('outlier', 10));      // deterministic lateral excursion, metres
const OUT_EVERY= Number(arg('outlierEvery', 15)); // seconds between outliers
const SEED     = Number(arg('seed', 42));
const LABEL    = arg('label', 'run');

// A real area so the guest's fixes are geographically sane; the SHAPE is what matters, and XTE is
// measured against our own truth, so no map data is required.
const LAT0 = 32.0100, LON0 = 34.8900;
const R_EARTH = 6371000;

// Deterministic PRNG — a run must be repeatable or an A/B means nothing.
let _s = SEED >>> 0;
const rnd = () => (_s = (_s * 1664525 + 1013904223) >>> 0) / 4294967296;
const gauss = () => { const u = Math.max(rnd(), 1e-9), v = rnd(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); };

const toRad = (d) => d * Math.PI / 180;
const mToLat = (m) => m / R_EARTH * 180 / Math.PI;
const mToLon = (m, lat) => m / (R_EARTH * Math.cos(toRad(lat))) * 180 / Math.PI;

/* TRUTH PATH: straight → 90° curve → straight. The curve is where a naive forward projection
   leaves the road, so the interesting error lives in the middle segment. Returned in local metres
   (east, north) which keeps the geometry exact and the maths readable. */
function truthAt(d) {                    // d = distance travelled along the path, metres
  const STRAIGHT = 600, RADIUS = 250;    // 250m radius at 25m/s ≈ 5.7 deg/s — a real motorway curve
  const ARC = Math.PI / 2 * RADIUS;
  if (d <= STRAIGHT) return { e: 0, n: d, hdg: 0 };
  if (d <= STRAIGHT + ARC) {
    const a = (d - STRAIGHT) / RADIUS;   // radians turned
    return { e: RADIUS * (1 - Math.cos(a)), n: STRAIGHT + RADIUS * Math.sin(a), hdg: a * 180 / Math.PI };
  }
  const rest = d - STRAIGHT - ARC;
  return { e: RADIUS + rest, n: STRAIGHT + RADIUS, hdg: 90 };
}
const TOTAL = 600 + Math.PI / 2 * 250 + 600;

const toLatLon = (p) => ({ lat: LAT0 + mToLat(p.n), lon: LON0 + mToLon(p.e, LAT0) });
const toLocal  = (lat, lon) => ({
  n: (lat - LAT0) * Math.PI / 180 * R_EARTH,
  e: (lon - LON0) * Math.PI / 180 * R_EARTH * Math.cos(toRad(LAT0)),
});

// Perpendicular distance from a received point to the truth path, by dense sampling. Simple and
// exact enough at 1m resolution; the alternative (analytic per-segment) buys nothing here.
const TRUTH_SAMPLES = [];
for (let d = 0; d <= TOTAL; d += 1) TRUTH_SAMPLES.push(truthAt(d));
function xte(e, n) {
  let best = Infinity;
  for (const t of TRUTH_SAMPLES) {
    const dx = e - t.e, dy = n - t.n, dd = dx * dx + dy * dy;
    if (dd < best) best = dd;
  }
  return Math.sqrt(best);
}

const sh = (args) => new Promise((res) => execFile('adb', ['-s', SERIAL, ...args], { timeout: 8000 }, (e, o) => res(e ? '' : String(o))));
const post = (body) => new Promise((res) => {
  const data = Buffer.from(JSON.stringify(body));
  const req = http.request({ host: '127.0.0.1', port: PORT, path: `/gps?token=${encodeURIComponent(TOKEN)}`,
    method: 'POST', timeout: 3000, headers: { 'content-type': 'application/json', 'content-length': data.length } },
    (r) => { r.resume(); res(r.statusCode); });
  req.on('error', () => res(0)); req.on('timeout', () => { req.destroy(); res(0); });
  req.end(data);
});

// The bridge's token: same one the watchdog gave it, printed in its log at startup.
const logFile = PORT === 8080 ? '/tmp/emla-bridge.log' : `/tmp/emla-bridge-${PORT}.log`;
let TOKEN = process.env.BRIDGE_TOKEN || '';
if (!TOKEN) {
  try { TOKEN = (fs.readFileSync(logFile, 'utf8').match(/token=([a-f0-9]+)/g) || []).pop().split('=')[1]; } catch {}
}
if (!TOKEN) { console.error(`no bridge token — set BRIDGE_TOKEN or check ${logFile}`); process.exit(1); }

const lastFixOf = (dump) => {
  const m = /last location=Location\[gps (-?\d+\.\d+),(-?\d+\.\d+)/.exec(dump);
  return m ? { lat: Number(m[1]), lon: Number(m[2]) } : null;
};

async function main() {
  // SAFETY: never run this against a device someone is driving.
  const admin = (() => { try { return fs.readFileSync(path.join(os.homedir(), 'EmlatourWaze/pool/.admin-token'), 'utf8').trim(); } catch { return ''; } })();
  if (admin) {
    const st = await new Promise((res) => http.get(`http://127.0.0.1:9000/admin/api/status?admin=${admin}`,
      (r) => { let b = ''; r.on('data', (c) => b += c); r.on('end', () => res(b)); }).on('error', () => res('')));
    try {
      const dev = JSON.parse(st).devices.find((d) => Number(d.bridge) === PORT);
      if (dev && dev.clients > 0) { console.error(`REFUSING: ${dev.id} has ${dev.clients} connected client(s)`); process.exit(1); }
      if (dev) console.log(`target: ${dev.id} (${dev.avd}) — ${dev.clients} clients, state=${dev.state}`);
    } catch {}
  }

  const dt = 1.0;                                    // the car delivers ~1 fix/s
  const steps = Math.floor(TOTAL / (SPEED * dt));
  console.log(`${LABEL}: ${steps} fixes @${SPEED}m/s, noise σ=${NOISE_M}m, outlier ${OUTLIER}m every ${OUT_EVERY}s, seed ${SEED}`);

  const received = [];
  let polling = true;
  (async () => {                                     // read back what the GUEST got, at ~2Hz
    let prev = '';
    while (polling) {
      const d = await sh(['shell', 'dumpsys', 'location']);
      const f = lastFixOf(d);
      if (f) { const k = `${f.lat},${f.lon}`; if (k !== prev) { prev = k; received.push({ t: Date.now(), ...f }); } }
      await new Promise((r) => setTimeout(r, 500));
    }
  })();

  const t0 = Date.now();
  for (let i = 0; i <= steps; i++) {
    const d = i * SPEED * dt;
    const truth = truthAt(Math.min(d, TOTAL));
    // Noise: per-fix Gaussian, plus a deterministic LATERAL excursion — the multipath spike that
    // the theory says gets amplified into an off-route swerve.
    const isOut = OUT_EVERY > 0 && i > 0 && i % OUT_EVERY === 0;
    const lat_off = gauss() * NOISE_M + (isOut ? OUTLIER : 0);
    const lon_off = gauss() * NOISE_M;
    const hr = toRad(truth.hdg);
    const e = truth.e + lat_off * Math.cos(hr) + lon_off * Math.sin(hr);   // lateral ⟂ to heading
    const n = truth.n - lat_off * Math.sin(hr) + lon_off * Math.cos(hr);
    const ll = toLatLon({ e, n });
    // speed/heading NULL on purpose: that is what the Tesla browser sends, and it forces the
    // derived-heading path that is under test.
    await post({ type: 'gps', lat: ll.lat, lon: ll.lon, speed: null, heading: null,
                 acc: 5 + Math.abs(gauss()) * 2, ts: t0 + i * 1000, now: Date.now() });
    await new Promise((r) => setTimeout(r, dt * 1000));
  }
  await new Promise((r) => setTimeout(r, 2500));
  polling = false;

  // Keep each error WITH where it happened: a single large excursion on an otherwise perfect
  // track is a structural bug at a specific point (curve entry, first fix, end of feed), and the
  // along-track distance is what identifies it. A bare max tells you something is wrong; this
  // tells you where to look.
  const perPoint = received.map((p) => {
    const l = toLocal(p.lat, p.lon);
    let best = Infinity, bestD = 0;
    for (let d = 0; d < TRUTH_SAMPLES.length; d++) {
      const t = TRUTH_SAMPLES[d], dx = l.e - t.e, dy = l.n - t.n, dd = dx * dx + dy * dy;
      if (dd < best) { best = dd; bestD = d; }
    }
    return { err: Math.sqrt(best), alongM: bestD, tRel: ((p.t - t0) / 1000).toFixed(1) };
  });
  const worst = perPoint.slice().sort((a, b) => b.err - a.err).slice(0, 5);
  console.log('  worst 5:', worst.map((w) => `${w.err.toFixed(1)}m @${w.alongM}m t+${w.tRel}s`).join(' | '));
  const errs = perPoint.map((x) => x.err).sort((a, b) => a - b);
  if (!errs.length) { console.error('no fixes read back from the guest — is the device awake?'); process.exit(1); }
  const q = (f) => errs[Math.min(errs.length - 1, Math.floor(errs.length * f))];
  const out = { label: LABEL, seed: SEED, noise: NOISE_M, outlier: OUTLIER, fixesSent: steps + 1,
                fixesSeen: errs.length, medianXTE: +q(0.5).toFixed(2), p95XTE: +q(0.95).toFixed(2),
                maxXTE: +errs[errs.length - 1].toFixed(2) };
  console.log(JSON.stringify(out));
  fs.appendFileSync('/tmp/synthtrack-results.jsonl', JSON.stringify(out) + '\n');
}
main().catch((e) => { console.error(e.message); process.exit(1); });
