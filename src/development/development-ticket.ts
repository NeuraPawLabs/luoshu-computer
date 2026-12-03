import {createPublicKey, verify, type KeyObject} from 'node:crypto';
import {z} from 'zod';
import {nativeDevelopmentOriginSchema, type NativeDevelopmentDescriptor} from '../protocol/native-development.js';

const TICKET_LIFETIME_MS = 60_000;
const CLOCK_SKEW_MS = 5_000;
const PUBLIC_KEY_CACHE_MS = 30_000;
const MAX_KEY_RESPONSE_BYTES = 4_096;

const claimsSchema = z.object({
  iss: nativeDevelopmentOriginSchema,
  sub: z.string().min(1).max(512),
  device_id: z.uuid(),
  binding_id: z.uuid(),
  aud: nativeDevelopmentOriginSchema,
  iat: z.number().int().nonnegative(),
  exp: z.number().int().nonnegative(),
  jti: z.uuid(),
}).strict();

export class DevelopmentKeyUnavailable extends Error {}

export type DevelopmentTicketClaims = z.infer<typeof claimsSchema>;
export type DevelopmentBinding = NativeDevelopmentDescriptor & {subject: string; generation: string};

export function matchesDevelopmentTicket(claims: DevelopmentTicketClaims, binding: DevelopmentBinding, now: number): boolean {
  return claims.iss === binding.issuer && claims.sub === binding.subject && claims.device_id === binding.device_id &&
    claims.binding_id === binding.binding_id && claims.aud === binding.origin && claims.iat <= now + CLOCK_SKEW_MS &&
    claims.exp > now && claims.exp > claims.iat && claims.exp - claims.iat <= TICKET_LIFETIME_MS;
}

async function readSigningKey(issuer: string): Promise<KeyObject> {
  const response = await fetch(`${issuer}/api/device-development/key`, {
    headers: {accept: 'application/json'},
    redirect: 'error',
    signal: AbortSignal.timeout(3_000),
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error('Development signing key unavailable');
  }
  const chunks: Buffer[] = [];
  const reader = response.body.getReader();
  let size = 0;
  try {
    for (;;) {
      const {value, done} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_KEY_RESPONSE_BYTES) throw new Error('Development signing key response is too large');
      chunks.push(Buffer.from(value));
    }
  } finally {
    await reader.cancel();
  }
  const body = JSON.parse(Buffer.concat(chunks, size).toString('utf8')) as {public_key?: unknown};
  if (typeof body?.public_key !== 'string' || !body.public_key.startsWith('-----BEGIN PUBLIC KEY-----')) {
    throw new Error('Invalid development signing key');
  }
  const key = createPublicKey(body.public_key);
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('Invalid development signing key type');
  return key;
}

export class DevelopmentTicketVerifier {
  private cached?: {issuer: string; key: KeyObject; until: number};
  private pending?: {issuer: string; request: Promise<KeyObject>};

  async verify(ticket: string, binding: DevelopmentBinding): Promise<DevelopmentTicketClaims> {
    const match = /^([A-Za-z0-9_-]{1,4096})\.([A-Za-z0-9_-]{86})$/.exec(ticket);
    if (!match) throw new Error('Invalid development ticket');
    const [, payload, encodedSignature] = match;
    const claims = claimsSchema.parse(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')));
    if (!matchesDevelopmentTicket(claims, binding, Date.now())) throw new Error('Invalid development ticket claims');
    let key: KeyObject;
    try { key = await this.key(binding.issuer); }
    catch { throw new DevelopmentKeyUnavailable('Development signing key unavailable'); }
    const data = Buffer.from(`luoshu:owner-development:v1:${payload}`);
    if (!verify(null, data, key, Buffer.from(encodedSignature, 'base64url'))) throw new Error('Invalid development ticket signature');
    return claims;
  }

  private async key(issuer: string): Promise<KeyObject> {
    if (this.cached?.issuer === issuer && this.cached.until > Date.now()) return this.cached.key;
    if (this.pending?.issuer === issuer) return this.pending.request;
    const request = readSigningKey(issuer);
    this.pending = {issuer, request};
    try {
      const key = await request;
      if (this.pending?.request === request) this.cached = {issuer, key, until: Date.now() + PUBLIC_KEY_CACHE_MS};
      return key;
    } finally {
      if (this.pending?.request === request) this.pending = undefined;
    }
  }
}
