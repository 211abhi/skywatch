import { z } from 'zod';
import { push, query, transaction } from '../db.js';
import { askForObject, checkModel, UnusableAnswer } from './client.js';
import { eventImages } from './media.js';
import { NO_FRAMES_NOTE, SUMMARY_PROMPT } from './prompts.js';
import type { Llm } from './providers.js';
import { getPipelineSettings } from '../settings.js';

const SummarySchema = z.object({
  title: z.string().describe('What happened, in under 10 words'),
  summary: z.string().describe('One to three sentences'),
  severity: z.enum(['low', 'medium', 'high']),
  category: z.enum(['person', 'vehicle', 'animal', 'object', 'hazard', 'no_activity', 'other']),
  observations: z.array(z.string()).describe('Up to 5 separate, visible facts in time order; empty if nothing happened'),
});

export async function eventFacts(eventId: string) {
  const [event] = await query<{ source: string; started_at: Date; ended_at: Date | null; video_file: object | null }>(
    `SELECT s.name AS source, e.started_at, e.ended_at, s.video_info AS video_file FROM events e JOIN sources s ON s.id = e.source_id WHERE e.id = $1`,
    [eventId],
  );
  if (!event) return null;
  const [objects, alerts, telemetry] = await Promise.all([
    query(
      `SELECT label, count(DISTINCT track_id) AS track_count, round(max(score)::numeric, 2)::float AS best_score,
              min(ts) AS first_seen, max(ts) AS last_seen
       FROM detections WHERE event_id = $1 GROUP BY label ORDER BY track_count DESC`, [eventId]),
    query('SELECT rule_name AS rule, label AS object, ts FROM alerts WHERE event_id = $1 ORDER BY ts', [eventId]),
    query('SELECT lat, lon, alt, heading FROM frames WHERE event_id = $1 AND lat IS NOT NULL ORDER BY ts LIMIT 1', [eventId]),
  ]);
  return { ...event, objects, alerts, telemetry: telemetry[0] ?? null };
}

export async function summarizeEvent(eventId: string, llm: Llm): Promise<void> {
  const facts = await eventFacts(eventId);
  if (!facts) return;
  const { vision } = await checkModel(llm);
  const images = vision ? await eventImages(eventId, { count: (await getPipelineSettings()).summaryFrames, closeUps: 3 }) : [];
  if (vision && !images.length) throw new UnusableAnswer('This event has no stored images');

  const { value: s, model } = await askForObject(llm, {
    system: SUMMARY_PROMPT,
    content: [...images, { type: 'text', text: JSON.stringify(vision ? facts : { note: NO_FRAMES_NOTE, ...facts }) }],
    schema: SummarySchema,
    effort: 'medium',
    maxTokens: 16000,
  });
  // Keyed by event id: a retried job overwrites its own row and never adds a second one.
  await transaction(async (c) => {
    await c.query(
      `INSERT INTO summaries (event_id, title, summary, severity, category, observations, model)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (event_id) DO UPDATE SET title=$2, summary=$3, severity=$4, category=$5, observations=$6,
         model=$7, created_at=now()`,
      [eventId, s.title, s.summary, s.severity, s.category, JSON.stringify(s.observations), model],
    );
    await push({ type: 'event', eventId, state: 'summarized' }, c);
  });
}
