import { push, query } from '../db.js';
import type { Hit, Point, Rule } from './rules.js';

/**
 * Alert service: save to the database, then push. Never touches the LLM or the job queue.
 * The unique key on (event_id, rule_id) keeps it to one alert per rule per event.
 */
export async function raiseAlert(eventId: string, frameId: string, ts: number, hit: Hit): Promise<void> {
  const rows = await query<{ id: string }>(
    `INSERT INTO alerts (event_id, rule_id, rule_name, frame_id, label, track_id, ts)
     SELECT $1, r.id, $3, $4, $5, $6, $7 FROM rules r WHERE r.id = $2
     ON CONFLICT (event_id, rule_id) DO NOTHING RETURNING id`,
    [eventId, hit.rule.id, hit.rule.name, frameId, hit.object.label, hit.object.trackId, new Date(ts)],
  );
  if (rows[0]) await push({ type: 'alert', alertId: rows[0].id });
}

export async function loadRules(): Promise<Rule[]> {
  const rows = await query<{
    id: string; name: string; enabled: boolean; source_id: string | null; label: string | null;
    zone: Point[] | null; time_from: string | null; time_to: string | null; min_stay_s: number;
  }>('SELECT * FROM rules ORDER BY created_at');
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    enabled: r.enabled,
    sourceId: r.source_id,
    label: r.label,
    zone: r.zone,
    timeFrom: r.time_from,
    timeTo: r.time_to,
    minStayS: r.min_stay_s,
  }));
}
