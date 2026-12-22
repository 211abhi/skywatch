import { describe, expect, it, vi } from 'vitest';

vi.stubEnv('APP_PASSWORD', 'correct horse battery');
vi.stubEnv('APP_SECRET', 'test-secret-test-secret');
vi.stubEnv('WEB_ORIGIN', 'https://sky.example.com');
const { createSession, isValidSession, registerAuth } = await import('../src/auth.js');
const { default: Fastify } = await import('fastify');

const app = Fastify();
registerAuth(app);
app.get('/events', async () => []);
app.get('/health', async () => ({ ok: true }));

describe('sessions', () => {
  it('accepts its own tokens until they expire, and nothing else', () => {
    const token = createSession(0);
    expect(isValidSession(token, 1000)).toBe(true);
    expect(isValidSession(token, 8 * 86_400_000)).toBe(false);
    const [expires, signature] = token.split('.');
    for (const bad of [undefined, '', '.', expires, `${Number(expires) + 1}.${signature}`, `${expires}.`, `${expires}.x`]) {
      expect(isValidSession(bad, 1000), String(bad)).toBe(false);
    }
  });
});

describe('access', () => {
  it('refuses every route but health and session without a session', async () => {
    for (const url of ['/events', '//events', '/events?x=/health', '/health/../events', '/nothing']) {
      expect((await app.inject({ url })).statusCode, url).not.toBe(200);
    }
    expect((await app.inject({ url: '/events' })).statusCode).toBe(401);
    expect((await app.inject({ url: '/health' })).statusCode).toBe(200);
  });

  it('signs in with the password only, then limits guesses', async () => {
    const signIn = (password: string) => app.inject({ method: 'POST', url: '/session', payload: { password } });
    const good = await signIn('correct horse battery');
    const cookie = String(good.headers['set-cookie']);
    expect(cookie).toMatch(/HttpOnly; SameSite=Strict; Max-Age=\d+; Secure$/);
    expect((await app.inject({ url: '/events', headers: { cookie: cookie.split(';')[0]! } })).statusCode).toBe(200);
    expect((await app.inject({ url: '/events', headers: { authorization: 'Bearer correct horse battery' } })).statusCode).toBe(200);
    for (let i = 0; i < 20; i++) expect((await signIn('wrong')).statusCode).toBe(401);
    expect((await signIn('correct horse battery')).statusCode).toBe(401);
    expect((await app.inject({ url: '/events', headers: { cookie: cookie.split(';')[0]! } })).statusCode).toBe(200);
  });
});
