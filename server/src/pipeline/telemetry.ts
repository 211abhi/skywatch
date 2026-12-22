export interface TelemetryPoint {
  ts: number;
  lat: number | null;
  lon: number | null;
  alt: number | null;
  heading: number | null;
}

/** A reading further away than this says nothing about the frame. */
const MAX_GAP_MS = 5000;

/** Telemetry sorted by time, joined to frames by nearest time. */
export class TelemetryTrack {
  private points: TelemetryPoint[];

  constructor(points: TelemetryPoint[] = []) {
    this.points = [...points].sort((a, b) => a.ts - b.ts);
  }

  add(p: TelemetryPoint): void {
    this.points.splice(this.firstAtOrAfter(p.ts), 0, p);
    if (this.points.length > 50_000) this.points.splice(0, 10_000);
  }

  nearest(ts: number): TelemetryPoint | null {
    const i = this.firstAtOrAfter(ts);
    const before = this.points[i - 1];
    const after = this.points[i];
    const best = !before ? after : !after ? before : ts - before.ts <= after.ts - ts ? before : after;
    return best && Math.abs(best.ts - ts) <= MAX_GAP_MS ? best : null;
  }

  private firstAtOrAfter(ts: number): number {
    let lo = 0;
    let hi = this.points.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.points[mid]!.ts < ts) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
}

function number(value: string | undefined): number | null {
  if (value === undefined || value.trim() === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * Reads a telemetry file: DJI .SRT subtitles, or CSV with a header row.
 * CSV time column: `t` (seconds into the video) or `ts` (ISO time). Others: lat, lon, alt, heading.
 */
export function parseTelemetry(text: string, recordingStart: number): TelemetryPoint[] {
  return text.includes('-->') ? parseSrt(text, recordingStart) : parseCsv(text, recordingStart);
}

function parseSrt(text: string, start: number): TelemetryPoint[] {
  const points: TelemetryPoint[] = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    const time = /(\d+):(\d+):(\d+)[,.](\d+)\s*-->/.exec(block);
    if (!time) continue;
    const field = (name: string) => number(new RegExp(`\\b${name}\\s*:\\s*(-?[\\d.]+)`, 'i').exec(block)?.[1]);
    points.push({
      ts: start + (+time[1]! * 3600 + +time[2]! * 60 + +time[3]!) * 1000 + +time[4]!.padEnd(3, '0').slice(0, 3),
      lat: field('latitude'),
      lon: field('longitude') ?? field('longtitude'), // some DJI firmware misspells it
      alt: field('rel_alt') ?? field('altitude'),
      heading: field('gb_yaw') ?? field('heading'),
    });
  }
  return points;
}

function parseCsv(text: string, start: number): TelemetryPoint[] {
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  const header = (lines[0] ?? '').toLowerCase().split(',').map((h) => h.trim());
  const col = (name: string) => header.indexOf(name);
  const t = col('t');
  const tsCol = col('ts');
  if (t < 0 && tsCol < 0) throw new Error('Telemetry CSV needs a "t" (seconds) or "ts" (ISO time) column');
  const points: TelemetryPoint[] = [];
  for (const line of lines.slice(1)) {
    const cells = line.split(',');
    const seconds = number(cells[t]);
    const ts = t >= 0 ? (seconds === null ? NaN : start + seconds * 1000) : Date.parse(cells[tsCol] ?? '');
    if (!Number.isFinite(ts)) continue;
    points.push({
      ts,
      lat: number(cells[col('lat')]),
      lon: number(cells[col('lon')]),
      alt: number(cells[col('alt')]),
      heading: number(cells[col('heading')]),
    });
  }
  return points;
}
