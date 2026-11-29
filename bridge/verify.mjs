// Pre-drive check.  Run from bridge/:   node verify.mjs
//
// The important part is that you run it on a STATIC map — do not touch anything while it
// counts. A broken capture backend still delivers frames while the map is panning and
// delivers NOTHING when the screen is still, which is the worst case for navigation:
// the picture freezes exactly when you are driving straight.

import fs from 'node:fs';
import { WebSocket } from 'ws';

const PORT = process.env.PORT || 8080;
let token = process.env.BRIDGE_TOKEN;
if (!token) {
  try {
    token = fs.readFileSync(new URL('./.token', import.meta.url), 'utf8')
      .trim().replace(/^TOKEN\s*=\s*/, '');
  } catch {
    console.error('No token: set BRIDGE_TOKEN or create bridge/.token');
    process.exit(2);
  }
}

const SECONDS = 8;
const ws = new WebSocket(`ws://localhost:${PORT}/?token=${encodeURIComponent(token)}`);
let video = 0, audio = 0, last = 0;
// Opus emits ~3-byte DTX frames for digital silence. A stream that is ALL tiny packets means
// audio is being captured but carries no sound — which looks identical to "audio works" if
// you only count packets. Voice guidance would be silent in the car.
let audioLoud = 0;
const gaps = [];

ws.on('open', () => console.log(`connected — counting ${SECONDS}s, leave the map STILL...`));
ws.on('error', (e) => { console.error('connect failed:', e.message); process.exit(2); });
ws.on('message', (m) => {
  const b = new Uint8Array(m), now = Date.now();
  if (b[0] === 0xAA) { audio++; if (b.length - 1 > 20) audioLoud++; return; }
  video++;
  if (last) gaps.push(now - last);
  last = now;
});

setTimeout(() => {
  gaps.sort((a, b) => a - b);
  const fps = (video / SECONDS).toFixed(1);
  const median = gaps.length ? gaps[Math.floor(gaps.length / 2)] : 0;
  const worst = gaps.length ? gaps[gaps.length - 1] : 0;

  console.log(`\nvideo : ${video} frames  (${fps}/s)`);
  console.log(`audio : ${audio} packets`);
  console.log(`gaps  : median ${median}ms, worst ${worst}ms`);

  let bad = false;
  if (video === 0) {
    console.error('\nFAIL: no video at all. If audio is flowing the capture backend is broken —\n'
      + '      do NOT drive with this. Check USE_SCRCPY_VIDEO is unset (screenrecord is the\n'
      + '      known-good path) and that the emulator is responsive.');
    bad = true;
  } else if (video < 100) {
    console.error(`\nFAIL: only ${fps} fps on a static map (expected ~25-30).`);
    bad = true;
  } else if (worst > 1000) {
    console.error(`\nWARN: a ${worst}ms stall — the stream freezes intermittently.`);
    bad = true;
  }
  if (audio === 0) console.error('WARN: no audio packets at all — voice guidance will be silent.');
  else if (audioLoud === 0) {
    console.error(`WARN: ${audio} audio packets but ALL are silence frames.`);
    console.error('      Audio is captured but carries no sound, so voice guidance will be');
    console.error('      silent. Make Waze speak (start a route) and re-run. If it is still');
    console.error('      all-silence, the emulator cannot capture playback audio.');
  }
  else console.log(`audio  : ${audioLoud} non-silent packets — real sound is being captured.`);
  if (!bad) console.log('\nPASS: stream is healthy on a static map.');

  ws.close();
  process.exit(bad ? 1 : 0);
}, SECONDS * 1000);
