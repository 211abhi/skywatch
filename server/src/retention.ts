import { query } from './db.js';
import type { PipelineSettings } from './settings.js';
import { deleteKeys } from './storage.js';

/** How long things are kept, in days, and how much room they may take. Null means no limit. */
export type Limits = Pick<PipelineSettings, 'keepQuietDays' | 'keepEventDays' | 'keepVideoDays' | 'keepChatDays' | 'maxStorageGb'>;

// Age counts from when something was stored, not from when it was filmed: an old recording uploaded today is new here.
// Each takes the number of days as $1 and matches nothing when that is null.
const OLD = (column: string) => `${column} < now() - make_interval(secs => $1::float8 * 86400)`;
const QUIET = `FROM frames WHERE event_id IS NULL AND ${OLD('stored_at')}`;
const EVENTS = `FROM events WHERE ended_at IS NOT NULL AND ${OLD('stored_at')}`;
const FINISHED_VIDEO = `FROM sources WHERE video_key IS NOT NULL AND status IN ('done', 'stopped', 'error')`;
const VIDEOS = `${FINISHED_VIDEO} AND ${OLD('created_at')}`;
const CHATS = `FROM chat_sessions s WHERE ${OLD(`coalesce((SELECT max(created_at) FROM chat_messages WHERE session_id = s.id), s.created_at)`)}`;

const VIDEO_BYTES = `coalesce((video_info->>'bytes')::float8, 0)`;
const BATCH = 1000;

export async function usage() {
  const [row] = await query<{ frames: number; frameBytes: number; videos: number; videoBytes: number }>(
    `SELECT f.*, v.* FROM
       (SELECT count(*) AS frames, coalesce(sum(bytes), 0)::float8 AS "frameBytes" FROM frames) f,
       (SELECT count(*) AS videos, coalesce(sum(${VIDEO_BYTES}), 0)::float8 AS "videoBytes" FROM sources WHERE video_key IS NOT NULL) v`);
  return row!;
}

/** What these limits would delete right now. */
export async function preview(l: Limits) {
  const count = async (from: string, days: number | null) => (await query<{ n: number }>(`SELECT count(*) AS n ${from}`, [days]))[0]!.n;
  const [quietFrames, events, videos, chats, used] = await Promise.all([
    count(QUIET, l.keepQuietDays), count(EVENTS, l.keepEventDays), count(VIDEOS, l.keepVideoDays), count(CHATS, l.keepChatDays), usage(),
  ]);
  const over = l.maxStorageGb === null ? 0 : used.frameBytes + used.videoBytes - l.maxStorageGb * 1e9;
  return { quietFrames, events, videos, chats, overBytes: Math.max(0, over) };
}

interface FrameRow { id: string; img_key: string | null; bytes: number }

// Images go before their rows. If this is cut off in between, the rows are still there and the next run finishes the job.
async function dropFrames(rows: FrameRow[]): Promise<void> {
  await deleteKeys(rows.flatMap((r) => r.img_key ?? []));
  await query('DELETE FROM frames WHERE id = ANY($1)', [rows.map((r) => r.id)]);
}

async function dropEvent(id: string): Promise<number> {
  let freed = 0;
  for (;;) {
    const rows = await query<FrameRow>(`SELECT id, img_key, bytes FROM frames WHERE event_id=$1 LIMIT ${BATCH}`, [id]);
    if (!rows.length) break;
    await dropFrames(rows);
    freed += rows.reduce((sum, r) => sum + r.bytes, 0);
  }
  await query('DELETE FROM events WHERE id=$1', [id]); // its alerts, summary and detections go with it
  return freed;
}

async function dropVideo(v: { id: string; video_key: string }): Promise<void> {
  await deleteKeys([v.video_key]);
  await query('UPDATE sources SET video_key=NULL WHERE id=$1', [v.id]);
}

export async function applyLimits(l: Limits): Promise<void> {
  for (;;) {
    const rows = await query<FrameRow>(`SELECT id, img_key, bytes ${QUIET} LIMIT ${BATCH}`, [l.keepQuietDays]);
    if (!rows.length) break;
    await dropFrames(rows);
  }
  for (const e of await query<{ id: string }>(`SELECT id ${EVENTS}`, [l.keepEventDays])) await dropEvent(e.id);
  for (const v of await query<{ id: string; video_key: string }>(`SELECT id, video_key ${VIDEOS}`, [l.keepVideoDays])) await dropVideo(v);
  await query(`DELETE ${CHATS}`, [l.keepChatDays]);
  if (l.maxStorageGb !== null) await shrinkTo(l.maxStorageGb * 1e9);
}

/** Over the limit: free a little extra, oldest first, and give up events last. */
async function shrinkTo(max: number): Promise<void> {
  const used = await usage();
  let excess = used.frameBytes + used.videoBytes;
  if (excess <= max) return;
  excess -= max * 0.95;

  while (excess > 0) {
    // The newest few minutes may still become the start of an event.
    const rows = await query<FrameRow>(
      `SELECT id, img_key, bytes FROM frames WHERE event_id IS NULL AND stored_at < now() - interval '5 minutes' ORDER BY stored_at LIMIT ${BATCH}`);
    const drop: FrameRow[] = [];
    for (const row of rows) {
      if (excess <= 0) break;
      drop.push(row);
      excess -= row.bytes;
    }
    if (!drop.length) break;
    await dropFrames(drop);
  }
  for (const v of await query<{ id: string; video_key: string; bytes: number }>(
    `SELECT id, video_key, ${VIDEO_BYTES} AS bytes ${FINISHED_VIDEO} ORDER BY created_at`)) {
    if (excess <= 0) return;
    await dropVideo(v);
    excess -= v.bytes;
  }
  while (excess > 0) {
    const [oldest] = await query<{ id: string }>('SELECT id FROM events WHERE ended_at IS NOT NULL ORDER BY stored_at LIMIT 1');
    if (!oldest) return;
    excess -= await dropEvent(oldest.id);
  }
}

let running: Promise<void> | null = null;
let again = false;
/** One run at a time. A call during a run starts another one after it, with the settings of that moment. */
export function cleanUp(getLimits: () => Promise<Limits>): Promise<void> {
  if (running) {
    again = true;
    return running;
  }
  running = (async () => {
    do {
      again = false;
      await applyLimits(await getLimits());
    } while (again);
  })()
    .catch((err: Error) => console.error('cleanup, will try again:', err.message))
    .finally(() => (running = null));
  return running;
}
