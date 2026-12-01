import 'server-only';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { cookies, headers } from 'next/headers';

type Action = 'login' | 'password-reset' | 'checkout' | 'order-lookup';
const SESSION_ACTIONS = new Set<Action>(['checkout', 'order-lookup']);
const SUBJECT_ACTIONS = new Set<Action>(['login', 'password-reset']);
const COOKIE = '__Host-vpr_limiter';
const TTL = 24 * 60 * 60;
const unavailable = 'This action is temporarily unavailable. Please try again later.';

/** Server Actions only. No credentials, identifiers, or upstream response bodies are logged. */
export async function storefrontLimit(action: Action, email?: string): Promise<string | null> {
  if (process.env.STOREFRONT_LIMITER_ENABLED !== 'true') return null;
  try {
    const token = process.env.STOREFRONT_LIMITER_TOKEN;
    if (process.env.VERCEL !== '1' || !token || token.length < 32) throw Error('configuration');
    const endpoint = new URL(process.env.STOREFRONT_LIMITER_URL || '');
    if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash || endpoint.pathname !== '/') throw Error('configuration');
    const h = await headers();
    // Vercel supplies this header. Never fall back to caller-controlled CF/forwarded headers.
    const rawIP = h.get('x-vercel-forwarded-for')?.trim();
    if (!rawIP || !isIP(rawIP)) throw Error('identity');
    const ip = isIP(rawIP) === 6 ? new URL('http://[' + rawIP + ']').hostname.toLowerCase() : rawIP;
    const digest = (dimension: string, value: string) => createHmac('sha256', token).update(dimension + ':' + value).digest('hex');
    const identifiers: Record<string, string> = { ip: digest('ip', ip) };
    if (SUBJECT_ACTIONS.has(action)) {
      const subject = email?.trim().toLowerCase();
      if (!subject || subject.length > 254) throw Error('identity');
      identifiers.subject = digest('subject', subject);
    }
    if (SESSION_ACTIONS.has(action)) {
      const jar = await cookies();
      const value = jar.get(COOKIE)?.value || '';
      const [id, expires, signature] = value.split('.');
      const payload = id + '.' + expires;
      const expected = digest('cookie', payload);
      const now = Math.floor(Date.now() / 1000);
      const valid = /^[a-f0-9]{64}$/.test(id || '') && /^\d{10}$/.test(expires || '') &&
        Number(expires) > now && Number(expires) <= now + TTL && /^[a-f0-9]{64}$/.test(signature || '') &&
        timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
      let session = id;
      if (!valid) {
        session = randomBytes(32).toString('hex');
        const fresh = session + '.' + (now + TTL);
        jar.set(COOKIE, fresh + '.' + digest('cookie', fresh), { httpOnly: true, secure: true, sameSite: 'lax', path: '/', maxAge: TTL });
      }
      identifiers.session = digest('session', session);
    }
    const response = await fetch(new URL('/v1/limits/consume', endpoint), {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ action, identifiers }), cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(2500),
    });
    if (![200, 429].includes(response.status)) throw Error('upstream');
    const data = await response.json();
    if (data.allowed !== (response.status === 200) || !Number.isInteger(data.remaining) || data.remaining < 0 ||
      !Number.isInteger(data.retryAfterSeconds) || data.retryAfterSeconds < 0 || data.retryAfterSeconds > 3600 ||
      (!data.allowed && data.retryAfterSeconds < 1)) throw Error('response');
    return data.allowed ? null : 'Too many attempts. Please try again in ' + data.retryAfterSeconds + ' seconds.';
  } catch {
    return unavailable;
  }
}
