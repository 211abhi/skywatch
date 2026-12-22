import type { PipelineSettings } from '../settings.js';

export type CloseReason = 'quiet' | 'max_length' | 'source_ended';

export interface Step<T> {
  /** Set on the frame that opens an event: the buffered frames from before it. */
  opened: { before: T[]; startedAt: number } | null;
  /** This frame belongs to the clip. */
  recording: boolean;
  /** Set when this frame is the last of the clip. */
  closed: CloseReason | null;
}

/**
 * IDLE      keeps the last beforeS seconds; triggerFrames changed frames in a row open an event.
 * RECORDING keeps every frame until it has been quiet for afterS, or the clip reaches maxClipS.
 * CLOSED    is momentary: the caller queues one job and the machine is IDLE again.
 */
export class EventMachine<T> {
  private ring: { ts: number; item: T }[] = [];
  private streak = 0;
  private startedAt: number | null = null;
  private lastChange = 0;

  get isRecording(): boolean {
    return this.startedAt !== null;
  }

  step(ts: number, item: T, changed: boolean, s: Pick<PipelineSettings, 'beforeS' | 'afterS' | 'triggerFrames' | 'maxClipS'>): Step<T> {
    if (this.startedAt === null) {
      this.streak = changed ? this.streak + 1 : 0;
      // Even with beforeS = 0 the clip keeps the changed frames that led to the trigger.
      while (this.ring.length >= s.triggerFrames && this.ring[0]!.ts < ts - s.beforeS * 1000 - 1) this.ring.shift();

      if (this.streak < s.triggerFrames) {
        this.ring.push({ ts, item });
        return { opened: null, recording: false, closed: null };
      }
      this.startedAt = this.ring[0]?.ts ?? ts;
      this.lastChange = ts;
      const before = this.ring.map((r) => r.item);
      this.ring = [];
      return { opened: { before, startedAt: this.startedAt }, recording: true, closed: null };
    }

    if (changed) this.lastChange = ts;
    let closed: CloseReason | null = null;
    if (ts - this.lastChange >= s.afterS * 1000) closed = 'quiet';
    else if (ts - this.startedAt >= s.maxClipS * 1000) closed = 'max_length';
    if (closed) this.reset();
    return { opened: null, recording: true, closed };
  }

  reset(): void {
    this.startedAt = null;
    this.streak = 0;
    this.ring = [];
  }
}
