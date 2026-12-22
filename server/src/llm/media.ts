import sharp from 'sharp';
import { query } from '../db.js';
import { getObject } from '../storage.js';
import type { Block } from './client.js';

/** Picks `count` indexes: the ones in `must`, then the rest spread evenly from `from` to `to`. */
export function pickFrames(total: number, count: number, must: number[] = [], from = 0, to = total - 1): number[] {
  if (total <= count) return [...Array(total).keys()];
  const picked = new Set(must.filter((i) => i >= 0 && i < total).slice(0, count));
  const spread = count - picked.size;
  for (let k = 0; k < spread; k++) {
    let i = spread === 1 ? Math.floor((from + to) / 2) : Math.round(from + (k * (to - from)) / (spread - 1));
    while (picked.has(i)) i = (i + 1) % total;
    picked.add(i);
  }
  return [...picked].sort((a, b) => a - b);
}

interface Track {
  label: string;
  track_id: number;
  first: Date;
  last: Date;
  /** Where the object is seen best: large and certain. */
  frame_id: string;
  x: number; y: number; w: number; h: number;
}

/** A center that wanders less than this share of the picture is a parked object with a jittery box. */
const MOVED = 0.05;

/** Objects worth a closer look, most movement first. With `label`, every object of that kind, moving or not. */
const notableTracks = (eventId: string, label: string | null) =>
  query<Track>(
    `SELECT label, track_id, min(f.ts) AS first, max(f.ts) AS last,
       (array_agg(d.frame_id ORDER BY d.score * d.w * d.h DESC))[1] AS frame_id,
       (array_agg(d.x ORDER BY d.score * d.w * d.h DESC))[1] AS x, (array_agg(d.y ORDER BY d.score * d.w * d.h DESC))[1] AS y,
       (array_agg(d.w ORDER BY d.score * d.w * d.h DESC))[1] AS w, (array_agg(d.h ORDER BY d.score * d.w * d.h DESC))[1] AS h
     FROM detections d JOIN frames f ON f.id = d.frame_id
     WHERE d.event_id = $1 AND f.img_key IS NOT NULL AND ($2::text IS NULL OR d.label = lower($2))
     GROUP BY label, track_id
     HAVING $2::text IS NOT NULL
       OR greatest(max(d.x + d.w / 2) - min(d.x + d.w / 2), max(d.y + d.h / 2) - min(d.y + d.h / 2)) > $3
     ORDER BY greatest(max(d.x + d.w / 2) - min(d.x + d.w / 2), max(d.y + d.h / 2) - min(d.y + d.h / 2)) DESC, max(d.score) DESC
     LIMIT 6`,
    [eventId, label, MOVED],
  );

async function closeUp(jpeg: Buffer, t: Track): Promise<Buffer> {
  const image = sharp(jpeg);
  const { width, height } = await image.metadata();
  const clamp = (v: number, max: number) => Math.min(Math.max(v, 0), max);
  const margin = 0.12;
  const left = Math.floor(clamp((t.x - t.w * margin) * width, width - 2));
  const top = Math.floor(clamp((t.y - t.h * margin) * height, height - 2));
  const right = Math.ceil(clamp((t.x + t.w * (1 + margin)) * width, width));
  const bottom = Math.ceil(clamp((t.y + t.h * (1 + margin)) * height, height));
  return image
    .extract({ left, top, width: Math.max(2, right - left), height: Math.max(2, bottom - top) })
    .resize(1024, 1024, { fit: 'inside' })
    .jpeg({ quality: 85 })
    .toBuffer();
}

/** Joins labeled pictures into at most two, the stills and the close-ups, for models that take few pictures per request. */
export async function contactSheets(blocks: Block[]): Promise<Block[]> {
  const pictures: { label: string; jpeg: Buffer }[] = [];
  const rest: Block[] = [];
  blocks.forEach((b, i) => {
    const next = blocks[i + 1];
    if (b.type === 'image') return;
    if (next?.type === 'image') pictures.push({ label: b.text, jpeg: next.jpeg });
    else rest.push(b);
  });
  const isCloseUp = (p: { label: string }) => p.label.startsWith('Close-up');
  const sheets = [pictures.filter((p) => !isCloseUp(p)), pictures.filter(isCloseUp)].filter((s) => s.length);
  const joined = sheets.map(async (sheet): Promise<Block[]> => {
    if (sheet.length === 1) return [{ type: 'text', text: sheet[0]!.label }, { type: 'image', jpeg: sheet[0]!.jpeg }];
    const cols = Math.ceil(Math.sqrt(sheet.length));
    const [width, height] = [2048 / cols, Math.round(1152 / cols)].map(Math.floor) as [number, number];
    const cells = await Promise.all(sheet.map(async ({ jpeg }, i) => ({
      input: await sharp(jpeg).resize(width - 8, height - 8, { fit: 'contain', background: '#000' }).toBuffer(),
      left: (i % cols) * width + 4,
      top: Math.floor(i / cols) * height + 4,
    })));
    const jpeg = await sharp({ create: { width: width * cols, height: height * Math.ceil(sheet.length / cols), channels: 3, background: '#fff' } })
      .composite(cells).jpeg({ quality: 85 }).toBuffer();
    const list = sheet.map((p, i) => `${i + 1}. ${p.label}`).join('\n');
    return [{ type: 'text', text: `One picture with ${sheet.length} separate images, left to right, then top to bottom:\n${list}` }, { type: 'image', jpeg }];
  });
  return [...(await Promise.all(joined)).flat(), ...rest];
}

/**
 * Labeled stills of an event, ready to send: frames that raised alerts, frames that show the moving objects best,
 * more from the time they were in view, and enlarged close-ups of those objects.
 */
export async function eventImages(
  eventId: string,
  { count, closeUps, label = null }: { count: number; closeUps: number; label?: string | null },
): Promise<Block[]> {
  const [frames, tracks] = await Promise.all([
    query<{ id: string; ts: Date; img_key: string; alerted: boolean }>(
      `SELECT f.id, f.ts, f.img_key, EXISTS (SELECT 1 FROM alerts a WHERE a.frame_id = f.id) AS alerted
       FROM frames f WHERE f.event_id = $1 AND f.img_key IS NOT NULL ORDER BY f.ts`,
      [eventId],
    ),
    notableTracks(eventId, label),
  ]);
  if (!frames.length) return [];
  const start = frames[0]!.ts.getTime();
  const offset = (ts: Date) => `+${((ts.getTime() - start) / 1000).toFixed(1)}s`;
  const indexOf = new Map(frames.map((f, i) => [f.id, i]));

  const half = Math.ceil(count / 2);
  const best = tracks.map((t) => indexOf.get(t.frame_id)!).slice(0, half);
  const alerted = frames.flatMap((f, i) => (f.alerted ? [i] : [])).slice(0, half);
  const edges = count >= 6 ? [0, frames.length - 1] : []; // enough room to also show before and after
  const must = [...new Set([...best, ...edges, ...alerted])];
  const inView = (pick: (...v: number[]) => number, side: 'first' | 'last') => {
    const at = pick(...tracks.map((t) => t[side].getTime()));
    return frames.findIndex((f) => f.ts.getTime() >= at);
  };
  const picked = tracks.length
    ? pickFrames(frames.length, count, must, inView(Math.min, 'first'), inView(Math.max, 'last'))
    : pickFrames(frames.length, count, must);

  const stills = picked.map(async (i): Promise<Block[]> => {
    const frame = frames[i]!;
    const jpeg = await sharp(await getObject(frame.img_key))
      .resize(1280, 1280, { fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 80 })
      .toBuffer();
    return [
      { type: 'text', text: `Frame at ${offset(frame.ts)}${frame.alerted ? ' (an alert fired on this frame)' : ''}` },
      { type: 'image', jpeg },
    ];
  });
  const enlarged = tracks.slice(0, closeUps).map(async (t): Promise<Block[]> => {
    const frame = frames[indexOf.get(t.frame_id)!]!;
    return [
      { type: 'text', text: `Close-up from the frame at ${offset(frame.ts)}: what the detector called "${t.label}" (track ${t.track_id})` },
      { type: 'image', jpeg: await closeUp(await getObject(frame.img_key), t) },
    ];
  });
  return (await Promise.all([...stills, ...enlarged])).flat();
}
