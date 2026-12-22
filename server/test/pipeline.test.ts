import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { ChangeDetector, changeThreshold, GRID_H, GRID_W } from '../src/pipeline/change.js';
import { isLiveUrl, JpegSplitter } from '../src/pipeline/ffmpeg.js';
import { EventMachine } from '../src/pipeline/machine.js';
import { inPolygon, inTimeWindow, RuleEngine, type Rule } from '../src/pipeline/rules.js';
import { parseTelemetry, TelemetryTrack } from '../src/pipeline/telemetry.js';
import { Tracker, type Detection } from '../src/pipeline/tracker.js';

const STEP = 200; // 5 fps
const S = { beforeS: 2, afterS: 3, triggerFrames: 3, maxClipS: 60 };

describe('event machine', () => {
  const run = (m: EventMachine<number>, from: number, flags: boolean[], s = S) =>
    flags.map((changed, i) => m.step((from + i) * STEP, from + i, changed, s));

  it('needs 3 changed frames in a row', () => {
    const m = new EventMachine<number>();
    run(m, 0, [true, true, false, true, true]);
    expect(m.isRecording).toBe(false);
    expect(run(m, 5, [true])[0]!.opened).not.toBeNull();
  });

  it('hands over exactly the last beforeS seconds', () => {
    const m = new EventMachine<number>();
    run(m, 0, Array(30).fill(false));
    const opened = run(m, 30, [true, true, true])[2]!.opened!;
    expect(opened.before).toEqual([22, 23, 24, 25, 26, 27, 28, 29, 30, 31]);
    expect(opened.startedAt).toBe(22 * STEP);
  });

  it('keeps the triggering frames when beforeS is 0', () => {
    const m = new EventMachine<number>();
    const s = { ...S, beforeS: 0 };
    run(m, 0, Array(10).fill(false), s);
    expect(run(m, 10, [true, true, true], s)[2]!.opened!.before).toEqual([10, 11]);
  });

  it('closes after afterS of quiet, and a change restarts the wait', () => {
    const m = new EventMachine<number>();
    run(m, 0, [true, true, true]);
    expect(run(m, 3, Array(14).fill(false)).every((r) => !r.closed)).toBe(true);
    run(m, 17, [true]);
    const tail = run(m, 18, Array(15).fill(false));
    expect(tail.findIndex((r) => r.closed)).toBe(14);
    expect(tail[14]!.closed).toBe('quiet');
    expect(m.isRecording).toBe(false);
  });

  it('follows the trigger and length settings', () => {
    const m = new EventMachine<number>();
    const steps = run(m, 0, Array(80).fill(true), { ...S, beforeS: 0, triggerFrames: 1, maxClipS: 10 });
    expect(steps[0]!.opened).toEqual({ before: [], startedAt: 0 });
    expect(steps.findIndex((r) => r.closed) * STEP).toBe(10_000);
  });

  it('caps a clip at 60 seconds and shares no frames with the next one', () => {
    const m = new EventMachine<number>();
    const steps = run(m, 0, Array(400).fill(true));
    const end = steps.findIndex((r) => r.closed);
    expect(steps[end]!.closed).toBe('max_length');
    expect(end * STEP).toBe(60_000);
    const next = steps.slice(end + 1).find((r) => r.opened)!;
    expect(next.opened!.before[0]).toBe(end + 1);
  });
});

describe('change detection', () => {
  const flat = (v: number) => new Uint8Array(GRID_W * GRID_H).fill(v);
  const withBlock = (v: number, block: number, side: number) => {
    const g = flat(v);
    for (let y = 50; y < 50 + side; y++) for (let x = 50; x < 50 + side; x++) g[y * GRID_W + x] = block;
    return g;
  };

  it('sees a new object and ignores a uniform brightness shift', () => {
    const d = new ChangeDetector(5);
    d.measure(flat(100));
    expect(d.measure(flat(150))).toBe(0);
    expect(d.measure(withBlock(100, 200, 20))).toBeCloseTo(400 / (GRID_W * GRID_H), 5);
  });

  it('absorbs a lasting change into the background', () => {
    const d = new ChangeDetector(5);
    d.measure(flat(100));
    const parked = withBlock(100, 200, 20);
    expect(d.measure(parked)).toBeGreaterThan(changeThreshold(0.5));
    for (let i = 0; i < 5 * 120; i++) d.measure(parked);
    expect(d.measure(parked)).toBe(0);
  });
});

describe('tracker', () => {
  const at = (x: number, label = 'person'): Detection => ({ label, score: 0.9, x, y: 0.5, w: 0.05, h: 0.1 });

  it('keeps ids apart and stable while two objects move', () => {
    const t = new Tracker();
    const ids = new Set<string>();
    for (let i = 0; i < 20; i++) {
      for (const o of t.update(i * STEP, [at(0.1 + i * 0.02), at(0.9 - i * 0.02, 'car')])) ids.add(`${o.label}${o.trackId}`);
    }
    expect(ids.size).toBe(2);
  });

  it('survives a short miss, drops one-frame blips, and forgets after a long gap', () => {
    const t = new Tracker();
    expect(t.update(0, [at(0.5)])).toEqual([]);
    const id = t.update(200, [at(0.5)])[0]!.trackId;
    t.update(400, []);
    expect(t.update(600, [at(0.5)])[0]!.trackId).toBe(id);
    t.update(5000, [at(0.5)]);
    expect(t.update(5200, [at(0.5)])[0]!.trackId).not.toBe(id);
  });
});

describe('rules', () => {
  const rule = (r: Partial<Rule>): Rule => ({
    id: 'r', name: 'r', enabled: true, sourceId: null, label: null, zone: null, timeFrom: null, timeTo: null, minStayS: 0, ...r,
  });
  const obj = { label: 'person', score: 0.9, x: 0.4, y: 0.4, w: 0.1, h: 0.1, trackId: 1 };
  const hits = (e: RuleEngine, ts: number, r: Rule, o = obj) => e.evaluate(ts, 's1', [o], [r], 'UTC').length;

  it('checks label, source, enabled and zone', () => {
    const e = new RuleEngine();
    const left: Rule['zone'] = [[0, 0], [0.3, 0], [0.3, 1], [0, 1]];
    expect(hits(e, 0, rule({ label: 'person' }))).toBe(1);
    expect(hits(e, 0, rule({ label: 'car' }))).toBe(0);
    expect(hits(e, 0, rule({ sourceId: 'other' }))).toBe(0);
    expect(hits(e, 0, rule({ enabled: false }))).toBe(0);
    expect(hits(e, 0, rule({ zone: left }))).toBe(0);
    expect(hits(e, 0, rule({ zone: left }), { ...obj, x: 0.1 })).toBe(1);
  });

  it('fires only after an unbroken minimum stay', () => {
    const e = new RuleEngine();
    const r = rule({ minStayS: 5 });
    for (let t = 0; t < 5000; t += STEP) expect(hits(e, t, r)).toBe(0);
    expect(hits(e, 5000, r)).toBe(1);
    expect(hits(e, 9000, r)).toBe(0); // 4s gap: the stay starts again
  });

  it('handles windows past midnight and the configured timezone', () => {
    expect(inTimeWindow('23:30', '22:00', '06:00')).toBe(true);
    expect(inTimeWindow('05:59', '22:00', '06:00')).toBe(true);
    expect(inTimeWindow('06:00', '22:00', '06:00')).toBe(false);
    const noonUtc = Date.parse('2026-01-01T12:00:00Z');
    const r = rule({ timeFrom: '17:00', timeTo: '18:00' });
    expect(new RuleEngine().evaluate(noonUtc, 's1', [obj], [r], 'Asia/Kolkata')).toHaveLength(1);
    expect(new RuleEngine().evaluate(noonUtc, 's1', [obj], [r], 'UTC')).toHaveLength(0);
  });

  it('tests points against a concave polygon', () => {
    const l: [number, number][] = [[0, 0], [1, 0], [1, 0.4], [0.4, 0.4], [0.4, 1], [0, 1]];
    expect(inPolygon([0.2, 0.9], l)).toBe(true);
    expect(inPolygon([0.8, 0.8], l)).toBe(false);
  });
});

describe('telemetry', () => {
  it('joins by nearest time, within reach', () => {
    const p = (ts: number) => ({ ts, lat: ts, lon: 0, alt: 0, heading: 0 });
    const t = new TelemetryTrack([p(3000), p(1000)]);
    expect(t.nearest(1900)!.ts).toBe(1000);
    expect(t.nearest(2100)!.ts).toBe(3000);
    expect(t.nearest(20_000)).toBeNull();
    t.add(p(2000));
    expect(t.nearest(2100)!.ts).toBe(2000);
  });

  it('reads CSV and DJI SRT', () => {
    const csv = parseTelemetry('t,lat,lon,alt\n0,1.5,2.5,30\n1.5,1.6,,31\nbad,1,1,1\n', 1000);
    expect(csv).toEqual([
      { ts: 1000, lat: 1.5, lon: 2.5, alt: 30, heading: null },
      { ts: 2500, lat: 1.6, lon: null, alt: 31, heading: null },
    ]);
    const srt = parseTelemetry(
      '1\n00:00:01,033 --> 00:00:01,066\n[latitude: 22.5] [longitude: -113.9] [rel_alt: 41.2 abs_alt: 80.0]\n\n', 0);
    expect(srt).toEqual([{ ts: 1033, lat: 22.5, lon: -113.9, alt: 41.2, heading: null }]);
  });
});

describe('ffmpeg input', () => {
  it('splits frames wherever the chunks break', async () => {
    const make = (r: number) => sharp({ create: { width: 64, height: 48, channels: 3, background: { r, g: 90, b: 10 } } }).jpeg().toBuffer();
    const frames = [await make(0), await make(120), await make(255)];
    const all = Buffer.concat(frames);
    for (const size of [1, 7, 333, all.length]) {
      const s = new JpegSplitter();
      const out: Buffer[] = [];
      for (let i = 0; i < all.length; i += size) out.push(...s.push(all.subarray(i, i + size)));
      expect(out.map((b) => b.length)).toEqual(frames.map((b) => b.length));
      expect(Buffer.concat(out).equals(all)).toBe(true);
    }
  });

  it('accepts network video only', () => {
    expect(isLiveUrl('rtsp://user:pw@10.0.0.4/stream')).toBe(true);
    for (const bad of ['file:///etc/passwd', '/etc/passwd', 'concat:a|b', '-i', 'data:video/mp4,x']) expect(isLiveUrl(bad)).toBe(false);
  });
});
