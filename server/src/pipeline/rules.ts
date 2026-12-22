import type { Tracked } from './tracker.js';

export type Point = [number, number];

export interface Rule {
  id: string;
  name: string;
  enabled: boolean;
  /** null = every source */
  sourceId: string | null;
  /** null = any object */
  label: string | null;
  /** Polygon in normalized coordinates; null = whole picture */
  zone: Point[] | null;
  /** "HH:MM" in the configured timezone; null = all day */
  timeFrom: string | null;
  timeTo: string | null;
  minStayS: number;
}

export interface Hit {
  rule: Rule;
  object: Tracked;
}

export function inPolygon([px, py]: Point, polygon: Point[]): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [xi, yi] = polygon[i]!;
    const [xj, yj] = polygon[j]!;
    if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

const formatters = new Map<string, Intl.DateTimeFormat>();
export function clockTime(ts: number, timezone: string): string {
  let f = formatters.get(timezone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    formatters.set(timezone, f);
  }
  return f.format(ts);
}

/** From is included, to is not. A window such as 22:00-06:00 runs past midnight. */
export function inTimeWindow(clock: string, from: string | null, to: string | null): boolean {
  if (!from || !to || from === to) return true;
  return from < to ? clock >= from && clock < to : clock >= from || clock < to;
}

/** A track may drop out of view this long without losing its stay. */
const STAY_GAP_MS = 2000;

/** object + zone + time + min stay. Remembers how long each track has satisfied each rule. */
export class RuleEngine {
  private stays = new Map<string, { since: number; last: number }>();

  evaluate(ts: number, sourceId: string, objects: Tracked[], rules: Rule[], timezone: string): Hit[] {
    const hits: Hit[] = [];
    const clock = clockTime(ts, timezone);
    for (const rule of rules) {
      if (!rule.enabled || (rule.sourceId && rule.sourceId !== sourceId)) continue;
      if (!inTimeWindow(clock, rule.timeFrom, rule.timeTo)) continue;
      for (const object of objects) {
        if (rule.label && rule.label !== object.label) continue;
        // The bottom center of the box is where the object touches the ground.
        const foot: Point = [object.x + object.w / 2, object.y + object.h];
        if (rule.zone && !inPolygon(foot, rule.zone)) continue;

        const key = `${rule.id}:${object.trackId}`;
        const stay = this.stays.get(key);
        const since = stay && ts - stay.last <= STAY_GAP_MS ? stay.since : ts;
        this.stays.set(key, { since, last: ts });
        if (ts - since >= rule.minStayS * 1000) hits.push({ rule, object });
      }
    }
    for (const [key, stay] of this.stays) if (ts - stay.last > STAY_GAP_MS) this.stays.delete(key);
    return hits;
  }
}
