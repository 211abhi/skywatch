import { z } from 'zod';
import { query } from './db.js';

const Days = z.number().min(1).max(3650).nullable();
const isTimezone = (tz: string) => {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};

/** Everything that can be changed in the webapp besides the LLM. No defaults here, so that partial() stays partial. */
export const PipelineSchema = z.strictObject({
  beforeS: z.number().min(0).max(30),
  afterS: z.number().min(1).max(30),
  /** 0 = only large changes trigger, 1 = very small changes trigger. */
  sensitivity: z.number().min(0).max(1),
  timezone: z.string().refine(isTimezone, 'unknown timezone'),
  /** Changed frames in a row that open an event. */
  triggerFrames: z.number().int().min(1).max(20),
  maxClipS: z.number().min(10).max(300),
  fps: z.number().int().min(1).max(10),
  frameWidth: z.number().int().min(320).max(1920),
  /** The detector's lowest accepted score. */
  minScore: z.number().min(0.1).max(0.9),
  /** Which events get a summary without being asked. */
  summaries: z.enum(['all', 'alerts', 'manual']),
  summaryFrames: z.number().int().min(1).max(16),
  chatPerMinute: z.number().int().min(1).max(200),
  keepQuietDays: Days,
  keepEventDays: Days,
  keepVideoDays: Days,
  keepChatDays: Days,
  maxStorageGb: z.number().min(1).max(1_000_000).nullable(),
});
export type PipelineSettings = z.infer<typeof PipelineSchema>;

/** Nothing is deleted until the user sets a limit. */
export const DEFAULTS: PipelineSettings = {
  beforeS: 5, afterS: 5, sensitivity: 0.5, timezone: 'UTC', triggerFrames: 3, maxClipS: 60, fps: 5, frameWidth: 1280, minScore: 0.4,
  summaries: 'all', summaryFrames: 8, chatPerMinute: 12,
  keepQuietDays: null, keepEventDays: null, keepVideoDays: null, keepChatDays: null, maxStorageGb: null,
};

export async function getPipelineSettings(): Promise<PipelineSettings> {
  const [row] = await query<{ options: Partial<PipelineSettings> }>('SELECT options FROM settings');
  return { ...DEFAULTS, ...row!.options };
}

export async function savePipelineSettings(changes: Partial<PipelineSettings>): Promise<void> {
  await query('UPDATE settings SET options = options || $1::jsonb', [JSON.stringify(changes)]);
}

