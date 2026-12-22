import { z } from 'zod';
import { query } from '../db.js';
import { getPipelineSettings } from '../settings.js';
import { askWithTools, checkModel, defineTool } from './client.js';
import { BLOCKED_REPLY, screenAnswer, screenQuestion } from './guard.js';
import { eventImages } from './media.js';
import { CHAT_PROMPT } from './prompts.js';
import { guardModel, PROVIDERS, type Llm } from './providers.js';
import { eventFacts } from './summarize.js';

const HISTORY_MESSAGES = 20;
const MAX_STEPS = 10;
const MAX_ANSWER_MS = 5 * 60_000;

export class NoKeyError extends Error {
  constructor() {
    super('This server has no LLM key. Enter your own API key and model first.');
  }
}

const time = z.string().refine((s) => !Number.isNaN(Date.parse(s)), 'must be an ISO 8601 time');
const from = time.optional().describe('Start of the period, ISO 8601 with offset');
const to = time.optional().describe('End of the period, ISO 8601 with offset');
const label = z.string().optional().describe('Detector class in lower case, e.g. person, car, truck, dog');
const eventId = z.uuid().describe('Event id returned by another tool');

/** Read-only tools. All SQL is fixed; the model supplies parameters only. */
function chatTools(known: Set<string>, vision: boolean, defaultRows: number, onStep: (text: string) => void) {
  const json = (rows: unknown) => JSON.stringify(rows);
  const tools = [
    defineTool({
      name: 'search_events',
      description:
        'List recorded events, newest first, with summary, detected labels and alert names. Filter by period, label, source name, alerts or words in the summary. Returns at most `limit` rows and the total number that match.',
      inputSchema: z.object({
        from, to, label,
        source: z.string().optional().describe('Part of the source name'),
        text: z.string().optional().describe('Word or phrase to find in the summary'),
        alerts_only: z.boolean().optional(),
        limit: z.number().int().min(1).max(50).optional().describe(`Default ${defaultRows}`),
      }),
      run: async (i) => {
        onStep('Searching events');
        const rows = await query<{ id: string; total: number }>(
          `SELECT e.id, s.name AS source, e.started_at, e.ended_at, m.title, m.summary, m.severity, m.category,
             (SELECT array_agg(DISTINCT d.label) FROM detections d WHERE d.event_id = e.id) AS labels,
             (SELECT array_agg(a.rule_name) FROM alerts a WHERE a.event_id = e.id) AS alerts,
             count(*) OVER () AS total
           FROM events e JOIN sources s ON s.id = e.source_id LEFT JOIN summaries m ON m.event_id = e.id
           WHERE ($1::timestamptz IS NULL OR coalesce(e.ended_at, now()) >= $1)
             AND ($2::timestamptz IS NULL OR e.started_at <= $2)
             AND ($3::text IS NULL OR EXISTS (SELECT 1 FROM detections d WHERE d.event_id = e.id AND d.label = lower($3)))
             AND ($4::text IS NULL OR position(lower($4) in lower(s.name)) > 0)
             AND ($5::text IS NULL OR position(lower($5) in lower(concat_ws(' ', m.title, m.summary, m.observations::text))) > 0)
             AND (NOT $6::boolean OR EXISTS (SELECT 1 FROM alerts a WHERE a.event_id = e.id))
           ORDER BY e.started_at DESC LIMIT $7`,
          [i.from ?? null, i.to ?? null, i.label ?? null, i.source ?? null, i.text ?? null, i.alerts_only ?? false, i.limit ?? defaultRows],
        );
        for (const r of rows) known.add(r.id);
        return json({ total: rows[0]?.total ?? 0, events: rows.map(({ total: _, ...r }) => r) });
      },
    }),
    defineTool({
      name: 'get_event',
      description: 'Full record of one event: tracked objects with first and last sighting, alerts, telemetry and summary.',
      inputSchema: z.object({ event_id: eventId }),
      run: async ({ event_id }) => {
        onStep('Reading an event');
        const facts = await eventFacts(event_id);
        if (!facts) return 'No event has this id.';
        known.add(event_id);
        const [summary] = await query(
          'SELECT title, summary, severity, category, observations FROM summaries WHERE event_id = $1', [event_id]);
        return json({ id: event_id, ...facts, summary: summary ?? null });
      },
    }),
    defineTool({
      name: 'view_event_frames',
      description: 'Look at still frames of one event, chosen where something moves, plus enlarged close-ups of the moving objects. Use it for appearance, colors, lettering, actions or a doubtful label.',
      inputSchema: z.object({
        event_id: eventId,
        label: z.string().optional().describe('Detector class to show close-ups of, e.g. bus. Without it, the objects that moved'),
        count: z.number().int().min(1).max(8).optional().describe('Number of full frames, default 4'),
      }),
      run: async ({ event_id, label, count }) => {
        onStep('Looking at frames');
        const images = await eventImages(event_id, { count: count ?? 4, closeUps: 3, label });
        if (!images.length) return 'No images are stored for this id.';
        known.add(event_id);
        return images;
      },
    }),
    defineTool({
      name: 'count_objects',
      description:
        'Totals over a period, per label and optionally per hour or day: number of events with that label, and track_count.',
      inputSchema: z.object({ from, to, label, group_by: z.enum(['none', 'hour', 'day']).optional() }),
      run: async (i) => {
        onStep('Counting detections');
        const { timezone } = await getPipelineSettings();
        const unit = i.group_by === 'hour' || i.group_by === 'day' ? i.group_by : null;
        return json(await query(
          `SELECT label, CASE WHEN $4::text IS NULL THEN NULL ELSE date_trunc($4, ts, $5) END AS period_start,
             count(DISTINCT event_id) AS event_count, count(DISTINCT (event_id, track_id)) AS track_count
           FROM detections
           WHERE ($1::timestamptz IS NULL OR ts >= $1) AND ($2::timestamptz IS NULL OR ts <= $2)
             AND ($3::text IS NULL OR label = lower($3))
           GROUP BY 1, 2 ORDER BY 2 DESC NULLS LAST, 4 DESC LIMIT 200`,
          [i.from ?? null, i.to ?? null, i.label ?? null, unit, timezone],
        ));
      },
    }),
    defineTool({
      name: 'list_alerts',
      description: 'Alerts raised by rules, newest first.',
      inputSchema: z.object({ from, to, limit: z.number().int().min(1).max(100).optional().describe('Default 30') }),
      run: async (i) => {
        onStep('Checking alerts');
        const rows = await query<{ event_id: string }>(
          `SELECT a.event_id, a.rule_name AS rule, a.label AS object, a.ts, s.name AS source
           FROM alerts a JOIN events e ON e.id = a.event_id JOIN sources s ON s.id = e.source_id
           WHERE ($1::timestamptz IS NULL OR a.ts >= $1) AND ($2::timestamptz IS NULL OR a.ts <= $2)
           ORDER BY a.ts DESC LIMIT $3`,
          [i.from ?? null, i.to ?? null, i.limit ?? 30],
        );
        for (const r of rows) known.add(r.event_id);
        return json(rows);
      },
    }),
    defineTool({
      name: 'list_sources_and_rules',
      description: 'The video sources with status, covered period and what the uploaded file says about itself (video_file: camera, place, size, recording date), and the alert rules that are set up.',
      inputSchema: z.object({}),
      run: async () => {
        onStep('Checking sources and rules');
        const [sources, rules] = await Promise.all([
          query(`SELECT name, kind, status, video_info AS video_file, (SELECT min(ts) FROM frames f WHERE f.source_id = s.id) AS first_frame,
                   (SELECT max(ts) FROM frames f WHERE f.source_id = s.id) AS last_frame FROM sources s ORDER BY created_at`),
          query(`SELECT r.name, enabled, s.name AS source, label, zone IS NOT NULL AS limited_to_zone, time_from, time_to,
                   min_stay_s FROM rules r LEFT JOIN sources s ON s.id = r.source_id`),
        ]);
        return json({ sources, rules });
      },
    }),
  ];
  return vision ? tools : tools.filter((t) => t.name !== 'view_event_frames');
}

export interface ChatAnswer {
  id: number;
  role: 'assistant';
  content: string;
  guard: string;
  event_ids: string[];
}

async function save(sessionId: string, role: string, content: string, guard: string, eventIds: string[] = []) {
  const [row] = await query<{ id: number }>(
    'INSERT INTO chat_messages (session_id, role, content, guard, event_ids) VALUES ($1,$2,$3,$4,$5) RETURNING id',
    [sessionId, role, content, guard, eventIds],
  );
  return row!.id;
}

const setGuard = (id: number, guard: string) => query('UPDATE chat_messages SET guard=$2 WHERE id=$1', [id, guard]);

/** Saves the question at once, so it is still there if the user leaves or something fails. */
export async function answerQuestion(llm: Llm | null, sessionId: string, question: string, onStep: (text: string) => void): Promise<ChatAnswer> {
  if (!llm) throw new NoKeyError();
  const questionId = await save(sessionId, 'user', question, 'pending');
  try {
    return await answer(llm, sessionId, questionId, question, onStep);
  } catch (err) {
    await setGuard(questionId, 'failed').catch(() => {});
    throw err;
  }
}

/** question -> input guardrail -> tools and model -> output guardrail -> answer */
async function answer(
  llm: Llm, sessionId: string, questionId: number, question: string, onStep: (text: string) => void,
): Promise<ChatAnswer> {

  // Blocked and unanswered questions stay visible to the user but are never shown to the model again.
  const history = (
    await query<{ role: 'user' | 'assistant'; content: string; event_ids: string[] }>(
      `SELECT role, content, event_ids FROM chat_messages
       WHERE session_id=$1 AND guard IN ('ok', 'edited') ORDER BY id DESC LIMIT $2`,
      [sessionId, HISTORY_MESSAGES],
    )
  ).reverse();
  while (history[0]?.role === 'assistant') history.shift();

  onStep('Checking the question');
  const verdict = await screenQuestion({ ...llm, model: guardModel(llm.provider, llm.model) }, question, history);
  if (verdict !== 'allow') {
    const content = BLOCKED_REPLY[verdict];
    const id = await save(sessionId, 'assistant', content, verdict);
    await setGuard(questionId, verdict);
    return { id, role: 'assistant', content, guard: verdict, event_ids: [] };
  }

  const [{ timezone }, { vision }] = await Promise.all([getPipelineSettings(), checkModel(llm)]);
  const now = new Date();
  const localNow = now.toLocaleString('en-GB', { timeZone: timezone, dateStyle: 'full', timeStyle: 'long' });
  const known = new Set(history.flatMap((m) => m.event_ids));
  const context = [
    `Now: ${now.toISOString()}, which is ${localNow} for the operator (${timezone}).`,
    ...(vision ? [] : ['You cannot look at frames in this conversation. Say so when an answer depends on what something looks like.']),
  ].join(' ');

  const result = await askWithTools(llm, {
    system: CHAT_PROMPT,
    messages: [
      ...history.map(({ role, content }) => ({ role, content })),
      { role: 'user', content: `<context>${context}</context>\n\n${question}` },
    ],
    tools: chatTools(known, vision, PROVIDERS[llm.provider].smallRequests ? 8 : 20, onStep),
    maxSteps: MAX_STEPS,
    maxTokens: 16000,
    signal: AbortSignal.timeout(MAX_ANSWER_MS),
  });

  let { text } = result;
  if (result.end === 'declined') text = 'I can’t help with that question.';
  else if (result.end === 'too_many_steps') text = 'That took too many lookups to finish. Try a shorter period or a narrower question.';
  else if (result.end === 'cut_off' && text) text += '\n\n(The answer was cut off because it got too long.)';
  if (!text) throw new Error(`empty answer: ${result.end}`);

  onStep('Checking the answer');
  const checked = screenAnswer(text, known, llm.apiKey);
  const id = await save(sessionId, 'assistant', checked.text, checked.guard, checked.eventIds);
  await setGuard(questionId, 'ok');
  return { id, role: 'assistant', content: checked.text, guard: checked.guard, event_ids: checked.eventIds };
}
