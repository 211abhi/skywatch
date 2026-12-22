/** Box in normalized picture coordinates (0..1), x/y at the top left. */
export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}
export interface Detection extends Box {
  label: string;
  score: number;
}
export interface Tracked extends Detection {
  trackId: number;
}

interface Track extends Detection {
  id: number;
  hits: number;
  lastSeen: number;
  vx: number;
  vy: number;
}

const FORGET_MS = 2000;
/** A track needs this many sightings before it is reported, which drops one-frame false positives. */
const CONFIRM_HITS = 2;

export function iou(a: Box, b: Box): number {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  if (w <= 0 || h <= 0) return 0;
  return (w * h) / (a.w * a.h + b.w * b.h - w * h);
}

/**
 * Keeps ids stable across frames: predict each track forward, then match greedily, best first.
 * At 5 fps a fast object may not overlap its last box, so closeness relative to size also counts.
 */
export class Tracker {
  private tracks: Track[] = [];
  private nextId = 1;

  update(ts: number, detections: Detection[]): Tracked[] {
    this.tracks = this.tracks.filter((t) => ts - t.lastSeen <= FORGET_MS);

    const pairs: { score: number; track: Track; det: Detection }[] = [];
    for (const track of this.tracks) {
      const dt = (ts - track.lastSeen) / 1000;
      const predicted = { ...track, x: track.x + track.vx * dt, y: track.y + track.vy * dt };
      for (const det of detections) {
        if (det.label !== track.label) continue;
        const dx = predicted.x + predicted.w / 2 - (det.x + det.w / 2);
        const dy = predicted.y + predicted.h / 2 - (det.y + det.h / 2);
        const nearness = 1 - Math.hypot(dx, dy) / (1.5 * Math.hypot(det.w, det.h));
        const score = Math.max(iou(predicted, det), nearness * 0.5);
        if (score > 0.1) pairs.push({ score, track, det });
      }
    }
    pairs.sort((a, b) => b.score - a.score);

    const usedTracks = new Set<Track>();
    const matched = new Map<Detection, Track>();
    for (const { track, det } of pairs) {
      if (usedTracks.has(track) || matched.has(det)) continue;
      usedTracks.add(track);
      matched.set(det, track);
      const dt = Math.max((ts - track.lastSeen) / 1000, 0.001);
      track.vx = 0.5 * track.vx + (0.5 * (det.x - track.x)) / dt;
      track.vy = 0.5 * track.vy + (0.5 * (det.y - track.y)) / dt;
      Object.assign(track, det);
      track.hits++;
      track.lastSeen = ts;
    }

    const result: Tracked[] = [];
    for (const det of detections) {
      let track = matched.get(det);
      if (!track) {
        track = { ...det, id: this.nextId++, hits: 1, lastSeen: ts, vx: 0, vy: 0 };
        this.tracks.push(track);
      }
      if (track.hits >= CONFIRM_HITS) result.push({ ...det, trackId: track.id });
    }
    return result;
  }
}
