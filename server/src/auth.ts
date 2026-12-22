import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { config } from './config.js';

const COOKIE = 'skywatch';
const SESSION_DAYS = 7;
const MAX_FAILURES_PER_MINUTE = 20;
const OPEN_PATHS = new Set(['/health', '/session', '/ingest/:id/:key/:file']);

/** The password is part of the signature, so changing it ends every session. */
const sign = (text: string) => createHmac('sha256', `${config.appSecret}\n${config.appPassword}`).update(text).digest('base64url');
const same = (a: string, b: string) => timingSafeEqual(Buffer.from(sign(a)), Buffer.from(sign(b)));

/** Lets a sender deliver video for one source and do nothing else, so it never needs the password. */
export const ingestKey = (sourceId: string) => sign(`ingest ${sourceId}`);
export const isIngestKey = (sourceId: string, key: string) => same(key, ingestKey(sourceId));

export function createSession(now = Date.now()): string {
  const expires = String(now + SESSION_DAYS * 86_400_000);
  return `${expires}.${sign(expires)}`;
}

export function isValidSession(token: string | undefined, now = Date.now()): boolean {
  const [expires, signature] = token?.split('.') ?? [];
  return !!expires && !!signature && same(signature, sign(expires)) && Number(expires) > now;
}

/** One operator, one password. Without APP_PASSWORD (local use only) everything is open. */
export function registerAuth(app: FastifyInstance): void {
  const secure = config.webOrigin.startsWith('https:') ? '; Secure' : '';
  const setCookie = (value: string, seconds: number) =>
    `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${seconds}${secure}`;

  let failures: number[] = [];
  const isPassword = (value: string) => {
    failures = failures.filter((t) => t > Date.now() - 60_000);
    if (failures.length >= MAX_FAILURES_PER_MINUTE) return false;
    const good = same(value, config.appPassword);
    if (!good) failures.push(Date.now());
    return good;
  };
  const sessionOf = (cookies = '') => cookies.split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);

  app.addHook('onRequest', async (req, reply) => {
    // Decided by the matched route, so odd spellings of a path cannot get around it.
    if (!config.appPassword || req.method === 'OPTIONS' || OPEN_PATHS.has(req.routeOptions.url ?? '')) return;
    if (isValidSession(sessionOf(req.headers.cookie))) return;
    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1]; // for drones and scripts
    if (bearer && isPassword(bearer)) return;
    return reply.code(401).send({ error: 'Sign in first.' });
  });

  app.get('/session', async (req) => ({
    required: !!config.appPassword,
    signedIn: !config.appPassword || isValidSession(sessionOf(req.headers.cookie)),
  }));
  app.post('/session', async (req, reply) => {
    const { password } = z.object({ password: z.string().min(1).max(500) }).parse(req.body);
    if (!config.appPassword || isPassword(password)) {
      return reply.header('set-cookie', setCookie(createSession(), SESSION_DAYS * 86_400)).send({ ok: true });
    }
    return reply.code(401).send({ error: 'Wrong password, or too many tries. Wait a minute and try again.' });
  });
  app.delete('/session', async (_req, reply) => reply.header('set-cookie', setCookie('', 0)).send({ ok: true }));
}
