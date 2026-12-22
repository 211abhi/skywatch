import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rm } from 'node:fs/promises';
import { push, query, transaction } from '../db.js';
import { deletePrefix, downloadTo, putImage } from '../storage.js';
import type { PipelineSettings } from '../settings.js';
import { raiseAlert } from './alerts.js';
import { ChangeDetector, changeThreshold, toGrid } from './change.js';
import type { Detector } from './detector.js';
import { readFrames } from './ffmpeg.js';
import { SegmentInbox } from './inbox.js';
import { EventMachine, type CloseReason } from './machine.js';
import { RuleEngine, type Rule } from './rules.js';
import { TelemetryTrack, type TelemetryPoint } from './telemetry.js';
import { Tracker, type Tracked } from './tracker.js';
import type { VideoInfo } from './videoinfo.js';

export interface SourceRow {
  id: string;
  name: string;
  kind: 'live' | 'upload';
  url: string | null;
  video_key: string | null;
  recording_start: Date | null;
  video_info: VideoInfo | null;
  status: string;
  error: string | null;
  created_at: Date;
}

/** Shared by all sources and replaced when the user saves settings or rules. */
export interface Shared {
  detector: Detector;
  settings: PipelineSettings;
  rules: Rule[];
}

interface Frame {
  jpeg: Buffer;
  ts: number;
  positionMs: number;
}

/** Live only: past this many waiting frames, skip YOLO and catch up. Frames are still saved. */
const SKIP_DETECTION_AT = 5;
/** Live only: hard memory limit for waiting frames. */
const MAX_WAITING_SECONDS = 30;
const MAX_PENDING_UPLOADS = 25;
/** Senders deliver pieces of about this length, so their frames arrive in bursts and this much late. */
const SEGMENT_MS = 4000;

/** One pipeline per source, all state in RAM. Each new source is started with invoke(). */
export class Source {
  private readonly abort = new AbortController();
  /** Fixed for the life of a source; the manager starts live sources again when these settings change. */
  private readonly size: { fps: number; frameWidth: number };
  private readonly change: ChangeDetector;
  private readonly machine = new EventMachine<string>();
  private readonly tracker = new Tracker();
  private readonly ruleEngine = new RuleEngine();
  private readonly uploads = new Set<Promise<void>>();
  private telemetry = new TelemetryTrack();
  private event: { id: string; alerted: Set<string> } | null = null;
  private status = '';
  private finished: Promise<void> = Promise.resolve();
  latestJpeg: Buffer | null = null;
  /** For live sources without an address: video is delivered here instead of being fetched. */
  readonly inbox: SegmentInbox | null;
  private lastTs = 0;

  constructor(
    readonly row: SourceRow,
    private readonly shared: Shared,
  ) {
    this.size = { fps: shared.settings.fps, frameWidth: shared.settings.frameWidth };
    this.change = new ChangeDetector(this.size.fps);
    this.inbox = row.kind === 'live' && !row.url ? new SegmentInbox() : null;
  }

  invoke(): void {
    this.finished = (this.row.kind === 'live' ? this.runLive() : this.runUpload()).catch(async (err: Error) => {
      console.error(`source ${this.row.id}:`, err);
      await this.setStatus('error', err.message).catch(() => {});
    });
  }

  async stop(): Promise<void> {
    this.abort.abort();
    await this.finished;
  }

  addTelemetry(p: TelemetryPoint): void {
    this.telemetry.add(p);
  }

  private async runUpload(): Promise<void> {
    const { id, video_key, recording_start } = this.row;
    const start = recording_start!.getTime();
    const path = join(tmpdir(), `skywatch-${randomUUID()}`);
    try {
      await this.setStatus('running');
      // A restarted upload starts over, so first remove what an earlier run left behind.
      await query('DELETE FROM events WHERE source_id=$1', [id]);
      await query('DELETE FROM frames WHERE source_id=$1', [id]);
      await deletePrefix(`frames/${id}/`);
      await this.loadTelemetry();
      await downloadTo(video_key!, path);

      let n = 0;
      for await (const jpeg of readFrames({ live: false, path }, this.size, this.abort.signal)) {
        const positionMs = Math.round((n++ * 1000) / this.size.fps);
        await this.handle({ jpeg, positionMs, ts: start + positionMs }, false);
      }
      if (n === 0 && !this.abort.signal.aborted) throw new Error('No video frames found in this file');
      await this.finish();
      await this.setStatus(this.abort.signal.aborted ? 'stopped' : 'done');
    } catch (err) {
      await this.finish().catch(() => {});
      throw err;
    } finally {
      await rm(path, { force: true });
    }
  }

  private async runLive(): Promise<void> {
    const startedAt = Date.now();
    await this.loadTelemetry();
    let wait = 1000;
    while (!this.abort.signal.aborted) {
      try {
        await this.readLive(startedAt, () => (wait = 1000));
        throw new Error('Stream ended');
      } catch (err) {
        await this.finish().catch(() => {});
        if (this.abort.signal.aborted) break;
        // The message can echo the URL, which may hold the camera's password.
        const message = this.row.url ? (err as Error).message.replaceAll(this.row.url, 'stream') : (err as Error).message;
        await this.setStatus('reconnecting', message).catch(() => {});
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            this.abort.signal.removeEventListener('abort', done);
            resolve();
          };
          const timer = setTimeout(done, this.inbox ? 1000 : wait);
          this.abort.signal.addEventListener('abort', done);
        });
        wait = Math.min(wait * 2, 30_000);
      }
    }
    await this.setStatus('stopped');
  }

  /** Reading and processing run side by side, so slow detection never stalls the camera. */
  private async readLive(startedAt: number, onFrame: () => void): Promise<void> {
    const { inbox } = this;
    if (inbox) {
      if (this.status !== 'reconnecting') await this.setStatus('reconnecting', 'Waiting for video from the sender');
      await inbox.arrival(this.abort.signal);
      if (this.abort.signal.aborted) return;
    }
    const step = 1000 / this.size.fps;
    let next = inbox ? Math.max(inbox.oldestAt - SEGMENT_MS, this.lastTs + step) : 0;
    /** Fetched video arrives as it happens. Delivered video comes in bursts, so its frames are counted instead. */
    const timeOfFrame = () => {
      const now = Date.now();
      if (!inbox) return now;
      if (next < now - 5 * SEGMENT_MS) next = now - SEGMENT_MS; // pieces were lost on the way
      this.lastTs = next;
      next += step;
      return Math.round(this.lastTs);
    };
    const skipAt = inbox ? (3 * SEGMENT_MS) / step : SKIP_DETECTION_AT;
    const waiting: Frame[] = [];
    let ended = false;
    let failure: unknown;
    let wake = () => {};
    const connection = new AbortController();
    const signal = AbortSignal.any([this.abort.signal, connection.signal]);
    const reading = (async () => {
      try {
        for await (const jpeg of readFrames(inbox ? { live: true, inbox } : { live: true, url: this.row.url! }, this.size, signal)) {
          const ts = timeOfFrame();
          if (waiting.length >= MAX_WAITING_SECONDS * this.size.fps) {
            waiting.shift();
            console.warn(`source ${this.row.id}: more than 30s behind, dropped a frame`);
          }
          waiting.push({ jpeg, ts, positionMs: ts - startedAt });
          onFrame();
          wake();
        }
      } catch (err) {
        failure = err;
      } finally {
        ended = true;
        wake();
      }
    })();

    try {
      for (;;) {
        const frame = waiting.shift();
        if (frame) {
          if (this.status !== 'running') await this.setStatus('running');
          await this.handle(frame, waiting.length >= skipAt);
        } else if (ended) {
          break;
        } else {
          await new Promise<void>((resolve) => (wake = resolve));
        }
      }
    } finally {
      connection.abort();
      await reading;
    }
    if (failure) throw failure;
  }

  private async handle(frame: Frame, skipDetection: boolean): Promise<void> {
    const { settings, rules, detector } = this.shared;
    const { ts, jpeg } = frame;
    const frameId = randomUUID();
    this.latestJpeg = jpeg;

    const changed = this.change.measure(await toGrid(jpeg));
    const step = this.machine.step(ts, frameId, changed >= changeThreshold(settings.sensitivity), settings);
    if (step.opened) await this.openEvent(step.opened.startedAt, step.opened.before);

    const stored = putImage(this.imageKey(frameId), jpeg).then(
      () => true,
      (err: Error) => {
        console.error(`frame ${frameId} image not stored:`, err.message);
        return false;
      },
    );
    const eventId = step.recording ? this.event!.id : null;
    let objects: Tracked[] = [];
    if (eventId && !skipDetection) objects = this.tracker.update(ts, await detector.detect(jpeg, settings.minScore));
    await this.saveFrame(frameId, eventId, frame, changed, objects);

    if (eventId && objects.length) {
      for (const hit of this.ruleEngine.evaluate(ts, this.row.id, objects, rules, settings.timezone)) {
        if (this.event!.alerted.has(hit.rule.id)) continue;
        this.event!.alerted.add(hit.rule.id);
        await raiseAlert(eventId, frameId, ts, hit);
      }
    }
    if (step.closed) await this.closeEvent(ts, step.closed);
    await this.track(frameId, stored);
  }

  /** Finishes in the background: slow or failing storage must not hold up detection and alerts. */
  private async track(frameId: string, stored: Promise<boolean>): Promise<void> {
    const upload = stored
      .then(async (ok) => {
        if (!ok) await query('UPDATE frames SET img_key=NULL WHERE id=$1', [frameId]);
      })
      .catch((err: Error) => console.error(`frame ${frameId}:`, err.message))
      .finally(() => this.uploads.delete(upload));
    this.uploads.add(upload);
    if (this.uploads.size >= MAX_PENDING_UPLOADS) await Promise.race(this.uploads);
  }
  private imageKey(frameId: string): string {
    return `frames/${this.row.id}/${frameId}.jpg`;
  }

  private async saveFrame(id: string, eventId: string | null, f: Frame, change: number, objects: Tracked[]) {
    const t = this.telemetry.nearest(f.ts);
    {
      await transaction(async (c) => {
        await c.query(
          `INSERT INTO frames (id, source_id, event_id, ts, position_ms, img_key, change, lat, lon, alt, heading, bytes)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
          [id, this.row.id, eventId, new Date(f.ts), f.positionMs, this.imageKey(id), change,
            t?.lat ?? null, t?.lon ?? null, t?.alt ?? null, t?.heading ?? null, f.jpeg.length],
        );
        for (const o of objects) {
          await c.query(
            `INSERT INTO detections (frame_id, event_id, ts, label, track_id, score, x, y, w, h)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
            [id, eventId, new Date(f.ts), o.label, o.trackId, o.score, o.x, o.y, o.w, o.h],
          );
        }
      });
    }
  }

  private async openEvent(startedAt: number, before: string[]): Promise<void> {
    const eventId = randomUUID();
    await transaction(async (c) => {
      await c.query('INSERT INTO events (id, source_id, started_at) VALUES ($1,$2,$3)', [
        eventId, this.row.id, new Date(startedAt),
      ]);
      await c.query('UPDATE frames SET event_id=$1 WHERE id = ANY($2)', [eventId, before]);
      await push({ type: 'event', eventId, state: 'recording' }, c);
    });
    this.event = { id: eventId, alerted: new Set() };
  }

  private async closeEvent(ts: number, reason: CloseReason): Promise<void> {
    const event = this.event;
    if (!event) return;
    this.event = null;
    await closeEvent(event.id, new Date(ts), reason);
  }

  /** The source stopped: close an open event and let pending images finish. */
  private async finish(): Promise<void> {
    this.machine.reset();
    if (this.event) {
      const last = await query<{ ts: Date | null }>('SELECT max(ts) AS ts FROM frames WHERE event_id=$1', [this.event.id]);
      await this.closeEvent(last[0]?.ts?.getTime() ?? Date.now(), 'source_ended');
    }
    await Promise.all(this.uploads);
  }

  private async loadTelemetry(): Promise<void> {
    const rows = await query<{ ts: Date } & Omit<TelemetryPoint, 'ts'>>(
      'SELECT ts, lat, lon, alt, heading FROM telemetry WHERE source_id=$1 ORDER BY ts DESC LIMIT 50000', [this.row.id]);
    this.telemetry = new TelemetryTrack(rows.map((r) => ({ ...r, ts: r.ts.getTime() })));
  }

  private async setStatus(status: string, error: string | null = null): Promise<void> {
    this.status = status;
    await query('UPDATE sources SET status=$2, error=$3 WHERE id=$1', [this.row.id, status, error]);
    await push({ type: 'source', sourceId: this.row.id });
  }
}

/**
 * Closes an event and queues its one LLM job in the same transaction, unless the settings leave that to the user.
 * Events that raised an alert go to the front of the queue.
 */
export async function closeEvent(eventId: string, endedAt: Date, reason: CloseReason): Promise<void> {
  await transaction(async (c) => {
    await c.query('UPDATE events SET ended_at=$2, close_reason=$3 WHERE id=$1', [eventId, endedAt, reason]);
    await c.query(
      `INSERT INTO jobs (event_id, priority)
       SELECT $1, CASE WHEN alerted THEN 1 ELSE 0 END
       FROM (SELECT EXISTS (SELECT 1 FROM alerts WHERE event_id=$1) AS alerted,
                    coalesce(options->>'summaries', 'all') AS mode FROM settings) s
       WHERE mode = 'all' OR (mode = 'alerts' AND alerted)
       ON CONFLICT (event_id) DO NOTHING`,
      [eventId],
    );
    await push({ type: 'event', eventId, state: 'closed' }, c);
  });
}
