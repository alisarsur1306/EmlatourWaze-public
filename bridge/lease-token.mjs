/* Short-lived lease tokens for DIRECT remote streams.
   The car must never see BRIDGE_TOKEN (that is full device control). After the allocator
   leases a remote device it mints one of these; the car reconnects straight to that
   device's public bridge URL (Cloudflare → PC) with ?token=lease.v1.… — one hop, no VPN,
   no hairpin through the Mac.

   Wire format: lease.v1.<base64url(json)>.<base64url(hmac-sha256)>
   json: { d: deviceId, e: expMs, u: userToken }
   HMAC key: the shared BRIDGE_TOKEN (same secret the allocator already uses to dial bridges). */
import { createHmac, timingSafeEqual } from 'node:crypto';

const PREFIX = 'lease.v1.';

function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}
function fromB64url(s) {
  return Buffer.from(s, 'base64url');
}

export function mintLeaseToken(secret, { deviceId, userToken, ttlMs = 2 * 3600 * 1000 }) {
  if (!secret || !deviceId) throw new Error('mintLeaseToken: secret and deviceId required');
  const body = b64url(JSON.stringify({
    d: String(deviceId),
    e: Date.now() + Math.max(60_000, ttlMs),
    u: userToken ? String(userToken) : undefined,
  }));
  const sig = b64url(createHmac('sha256', secret).update(body).digest());
  return PREFIX + body + '.' + sig;
}

/** @returns {{ deviceId: string, exp: number, userToken?: string } | null} */
export function verifyLeaseToken(secret, token) {
  if (!secret || !token || typeof token !== 'string' || !token.startsWith(PREFIX)) return null;
  const rest = token.slice(PREFIX.length);
  const dot = rest.lastIndexOf('.');
  if (dot < 1) return null;
  const body = rest.slice(0, dot);
  const sig = rest.slice(dot + 1);
  let expected;
  try {
    expected = createHmac('sha256', secret).update(body).digest();
    const got = fromB64url(sig);
    if (got.length !== expected.length || !timingSafeEqual(got, expected)) return null;
  } catch { return null; }
  let payload;
  try { payload = JSON.parse(fromB64url(body).toString('utf8')); } catch { return null; }
  if (!payload || !payload.d || !Number.isFinite(payload.e)) return null;
  if (payload.e < Date.now()) return null;
  return { deviceId: String(payload.d), exp: payload.e, userToken: payload.u ? String(payload.u) : undefined };
}

/** True if tok is the raw bridge secret OR a valid (and device-matching) lease token. */
export function authorizeBridgeToken(secret, tok, deviceId) {
  if (!tok) return null;
  if (tok === secret) return { kind: 'internal' };
  const lease = verifyLeaseToken(secret, tok);
  if (!lease) return null;
  // DEVICE_ID unset = accept any lease (single-bridge host / legacy). Set it on multi-device hosts.
  if (deviceId && lease.deviceId !== deviceId) return null;
  return { kind: 'lease', ...lease };
}
