import { query } from '../db.js';
import { getPipelineSettings } from '../settings.js';
import { deletePrefix } from '../storage.js';
import { loadRules } from './alerts.js';
import { Detector } from './detector.js';
import { closeEvent, Source, type Shared, type SourceRow } from './source.js';
import type { TelemetryPoint } from './telemetry.js';

/** Owns the running sources. */
export class SourceManager {
  private readonly running = new Map<string, Source>();

  private constructor(private readonly shared: Shared) {}

  static async start(): Promise<SourceManager> {
    const [detector, settings, rules] = await Promise.all([Detector.load(), getPipelineSettings(), loadRules()]);
    const manager = new SourceManager({ detector, settings, rules });
    await manager.recover();
    return manager;
  }

  /** After a crash or restart: close events left open, resume live sources, flag cut-off uploads. */
  private async recover(): Promise<void> {
    const open = await query<{ id: string; ended: Date | null }>(
      `SELECT e.id, (SELECT max(ts) FROM frames f WHERE f.event_id = e.id) AS ended FROM events e WHERE ended_at IS NULL`,
    );
    for (const e of open) await closeEvent(e.id, e.ended ?? new Date(), 'source_ended');
    await query(
      `UPDATE sources SET status='error', error=CASE WHEN video_key IS NULL
         THEN 'Interrupted by a server restart. Upload the video again.'
         ELSE 'Interrupted by a server restart. Process the video again.' END
       WHERE kind='upload' AND status IN ('starting', 'running')`,
    );
    const live = await query<SourceRow>(`SELECT * FROM sources WHERE kind='live' AND status <> 'stopped'`);
    for (const row of live) this.launch(row);
  }

  launch(row: SourceRow): void {
    const newSource = new Source(row, this.shared);
    this.running.set(row.id, newSource);
    newSource.invoke();
  }

  async stop(id: string): Promise<void> {
    await this.running.get(id)?.stop();
    this.running.delete(id);
  }

  async restart(row: SourceRow): Promise<void> {
    await this.stop(row.id);
    // Before anyone is told, so that an earlier "done" is not taken for this run's.
    await query("UPDATE sources SET status='starting', error=NULL WHERE id=$1", [row.id]);
    this.launch(row);
  }

  /** Removes the source with its frames, events, alerts and stored images. */
  async remove(id: string): Promise<void> {
    await this.stop(id);
    await Promise.all([deletePrefix(`frames/${id}/`), deletePrefix(`videos/${id}/`)]);
    await query('DELETE FROM sources WHERE id=$1', [id]);
    await this.reloadRules();
  }

  latestJpeg(id: string): Buffer | null {
    return this.running.get(id)?.latestJpeg ?? null;
  }

  /** False if the source is not running or does not take delivered video. */
  addSegment(id: string, segment: Buffer): boolean {
    const inbox = this.running.get(id)?.inbox;
    inbox?.push(segment);
    return !!inbox;
  }

  addTelemetry(id: string, p: TelemetryPoint): void {
    this.running.get(id)?.addTelemetry(p);
  }

  async reloadRules(): Promise<void> {
    this.shared.rules = await loadRules();
  }

  async reloadSettings(): Promise<void> {
    const before = this.shared.settings;
    const now = (this.shared.settings = await getPipelineSettings());
    if (now.fps === before.fps && now.frameWidth === before.frameWidth) return;
    // These two are part of the video reader. Uploads being processed keep the old values, so one video is not cut in two.
    const live = [...this.running.values()].filter((s) => s.row.kind === 'live');
    await Promise.all(live.map((s) => this.restart(s.row)));
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.running.values()].map((s) => s.stop()));
  }
}
