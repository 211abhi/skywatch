import sharp from 'sharp';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Block } from '../src/llm/client.js';
import { contactSheets } from '../src/llm/media.js';
import { isOnInternet } from '../src/pipeline/ffmpeg.js';

describe('without a password', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.unstubAllEnvs();
    vi.stubEnv('WEB_ORIGIN', 'https://sky.example.com');
    vi.stubEnv('APP_PASSWORD', '');
  });

  it('lets everyone in, but still needs its own secret', async () => {
    vi.stubEnv('APP_SECRET', '');
    await expect(import('../src/config.js')).rejects.toThrow('APP_SECRET');
    vi.resetModules();
    vi.stubEnv('APP_SECRET', 'test-secret-test-secret');
    const { isPublic } = await import('../src/config.js');
    const { registerAuth } = await import('../src/auth.js');
    const { default: Fastify } = await import('fastify');
    const app = Fastify();
    registerAuth(app);
    app.get('/events', async () => []);
    expect(isPublic).toBe(true);
    expect((await app.inject({ url: '/events' })).statusCode).toBe(200);
    expect((await app.inject({ url: '/session' })).json()).toEqual({ required: false, signedIn: true });
  });

  it('is only public when reachable by others', async () => {
    vi.stubEnv('WEB_ORIGIN', 'http://localhost:3000');
    expect((await import('../src/config.js')).isPublic).toBe(false);
  });

  it('uses the Groq key and says nothing about it', async () => {
    vi.stubEnv('GROQ_API_KEY', 'gsk_test1234567890abcdef');
    for (const n of ['LLM_PROVIDER', 'LLM_MODEL', 'GUARD_MODEL']) vi.stubEnv(n, '');
    const { llmStatus, serverLlm } = await import('../src/llm/providers.js');
    expect(serverLlm()).toEqual({ provider: 'groq', model: 'qwen/qwen3.8-27b', apiKey: 'gsk_test1234567890abcdef' });
    expect(llmStatus()).toMatchObject({ ready: true, name: 'Groq' });
    expect(JSON.stringify(llmStatus())).not.toMatch(/gsk_|cdef/);
  });
});

it('keeps strangers away from private addresses', async () => {
  for (const host of ['127.0.0.1', '10.1.2.3', '172.18.0.2', '192.168.1.5', '169.254.169.254', '0.0.0.0', '[::1]', '[::ffff:127.0.0.1]', '[fd00::1]', '224.0.0.1', 'localhost', '2130706433']) {
    expect(await isOnInternet(`http://${host}:9000/x`), host).toBe(false);
  }
  for (const host of ['8.8.8.8', '[2606:4700::1111]']) expect(await isOnInternet(`rtsp://user:pw@${host}/live`), host).toBe(true);
  expect(await isOnInternet('udp:///1234')).toBe(false);
});

it('joins stills and close-ups into two pictures and keeps every label', async () => {
  const jpeg = await sharp({ create: { width: 640, height: 360, channels: 3, background: '#0a0' } }).jpeg().toBuffer();
  const blocks: Block[] = [...Array(8).keys()].flatMap((i): Block[] => [{ type: 'text', text: `Frame at +${i}s` }, { type: 'image', jpeg }]);
  blocks.push({ type: 'text', text: 'Close-up of a bus' }, { type: 'image', jpeg }, { type: 'text', text: '{"facts":1}' });
  const out = await contactSheets(blocks);
  expect(out.map((b) => b.type)).toEqual(['text', 'image', 'text', 'image', 'text']);
  const text = out.flatMap((b) => (b.type === 'text' ? [b.text] : []));
  expect(text[0]).toContain('8. Frame at +7s');
  expect(text.slice(1)).toEqual(['Close-up of a bus', '{"facts":1}']);
  const { width, height } = await sharp((out[1] as { jpeg: Buffer }).jpeg).metadata();
  expect(width).toBeLessThanOrEqual(2048);
  expect(height).toBeLessThanOrEqual(1152);
});
