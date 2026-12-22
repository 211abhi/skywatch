import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import { ingestKey, isIngestKey, registerAuth } from './auth.js';
import { config, isPublic } from './config.js';
import { initDb, listen, pool, push, query } from './db.js';
import { answerQuestion, NoKeyError } from './llm/chat.js';
import { checkModel, describeError } from './llm/client.js';
import { MAX_QUESTION_CHARS } from './llm/guard.js';
import { isAvailable, listModels, llmStatus, PROVIDER_IDS, serverLlm, type Llm } from './llm/providers.js';
import { summarizeEvent } from './llm/summarize.js';
import { LABELS } from './pipeline/detector.js';
import { isLiveUrl, isOnInternet } from './pipeline/ffmpeg.js';
import { SourceManager } from './pipeline/manager.js';
import type { SourceRow } from './pipeline/source.js';
import { parseTelemetry } from './pipeline/telemetry.js';
import { cleanUp, preview, usage } from './retention.js';
import * as settings from './settings.js';
import { readVideoInfo } from './pipeline/videoinfo.js';
import { deletePrefix, downloadTo, getObject, initStorage, putStream } from './storage.js';
import { registerUploads, takeUpload } from './uploads.js';

await Promise.all([initDb(), initStorage()]);
// Questions that were being answered when the server last stopped.
await query(`UPDATE chat_messages SET guard='failed' WHERE guard='pending'`);
const manager = await SourceManager.start();

const app = Fastify({ logger: { level: 'warn' }, bodyLimit: 1024 * 1024 });

class HttpError extends Error {
  constructor(readonly statusCode: number, message: string) {
    super(message);
  }
}

app.setErrorHandler((err: Error & { statusCode?: number }, _req, reply) => {
  if (err instanceof z.ZodError) {
    const issue = err.issues[0];
    return reply.code(400).send({ error: `${issue?.path.join('.') || 'request'}: ${issue?.message}` });
  }
  const status = err.statusCode ?? 500;
  if (status >= 500) console.error(err);
  return reply.code(status).send({ error: status >= 500 ? 'Something went wrong on the server.' : err.message });
});

// CORS only stops other sites from reading replies. This stops them from sending requests at all.
app.addHook('onRequest', async (req) => {
  const { origin } = req.headers;
  if (origin && origin !== config.webOrigin) throw new HttpError(403, 'Origin not allowed');
});
await app.register(cors, { origin: config.webOrigin, methods: ['GET', 'POST', 'PUT', 'DELETE'], credentials: true });
registerAuth(app);
await app.register(multipart, { limits: { fileSize: config.maxUploadMb * 1024 * 1024, files: 2, fields: 5 } });

await registerUploads(app);

const Key = z.string().trim().min(4).max(500).regex(/^[\x21-\x7e]+$/, 'has characters that no API key has');
const OwnLlm = z.object({
  provider: z.enum(PROVIDER_IDS).refine(isAvailable, 'is not set up on this server'),
  model: z.string().trim().min(1).max(200),
  apiKey: Key,
});
/** A visitor's own key comes with each request that needs it. It is used for that request and never stored. */
function ownLlm({ headers }: FastifyRequest): Llm | null {
  if (!headers['x-llm-key']) return null;
  return OwnLlm.parse({ provider: headers['x-llm-provider'], model: headers['x-llm-model'], apiKey: headers['x-llm-key'] });
}

const idOf = (params: unknown) => z.object({ id: z.uuid() }).parse(params).id;

function openSse(reply: FastifyReply): { send: (event: string, data: unknown) => void; stream: PassThrough } {
  const stream = new PassThrough();
  reply.header('content-type', 'text/event-stream').header('cache-control', 'no-store').header('x-accel-buffering', 'no');
  void reply.send(stream);
  stream.write(': connected\n\n');
  // Proxies close connections that stay silent for a minute or so.
  const ping = setInterval(() => stream.writableEnded || stream.write(': ping\n\n'), 25_000);
  stream.on('close', () => clearInterval(ping));
  return {
    stream,
    send: (event, data) => {
      if (!stream.destroyed && !stream.writableEnded) stream.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    },
  };
}

app.get('/health', async () => {
  await query('SELECT 1');
  return { ok: true };
});
app.get('/labels', async () => LABELS);

app.get('/stats', async () => {
  const [row] = await query(
    `SELECT (SELECT count(*) FROM sources WHERE status IN ('starting', 'running', 'reconnecting')) AS watching,
       (SELECT count(*) FROM events) AS events, (SELECT count(*) FROM alerts) AS alerts`);
  return row;
});

// ---------- live push ----------
const listeners = new Set<ReturnType<typeof openSse>>();
app.get('/stream', async (_req, reply) => {
  const sse = openSse(reply);
  listeners.add(sse);
  sse.stream.on('close', () => listeners.delete(sse));
  return reply;
});

const ALERT_SQL = `SELECT a.*, s.name AS source_name, s.id AS source_id
  FROM alerts a JOIN events e ON e.id = a.event_id JOIN sources s ON s.id = e.source_id`;
listen(async (message) => {
  if (message.type === 'alert') {
    const [alert] = await query(`${ALERT_SQL} WHERE a.id = $1`, [message.alertId]).catch(() => []);
    if (alert) listeners.forEach((l) => l.send('alert', alert));
  } else {
    listeners.forEach((l) => l.send(message.type, message));
  }
});

// ---------- sources ----------
/** Camera passwords are written inside the URL, so the browser gets it without them. */
function publicSource({ url, video_key, ...s }: SourceRow) {
  let shown = url;
  if (url) {
    const u = new URL(url);
    if (u.password) u.password = '***';
    shown = u.toString();
  }
  // Where a sender delivers video for a live source that has no address of its own.
  const ingest_path = s.kind === 'live' && !url ? `/ingest/${s.id}/${ingestKey(s.id)}` : null;
  return { ...s, url: shown, has_video: video_key !== null, ingest_path };
}

async function findSource(id: string): Promise<SourceRow> {
  const [row] = await query<SourceRow>('SELECT * FROM sources WHERE id=$1', [id]);
  if (!row) throw new HttpError(404, 'Source not found');
  return row;
}

const Name = z.string().trim().min(1).max(80);

app.get('/sources', async () => (await query<SourceRow>('SELECT * FROM sources ORDER BY created_at DESC')).map(publicSource));

app.post('/sources/live', async (req) => {
  const body = z
    .object({ name: Name, url: z.string().max(1000).refine(isLiveUrl, 'must be an rtsp, rtmp, srt, udp or http(s) address') })
    .parse(req.body);
  if (isPublic && !(await isOnInternet(body.url))) {
    throw new HttpError(400, 'This address is not reachable from the internet. Use “Send a live stream from my network” instead.');
  }
  const [row] = await query<SourceRow>(`INSERT INTO sources (name, kind, url) VALUES ($1, 'live', $2) RETURNING *`, [body.name, body.url]);
  manager.launch(row!);
  return publicSource(row!);
});

/** A live source that is sent to this server, for cameras the server cannot reach. */
app.post('/sources/push', async (req) => {
  const { name } = z.object({ name: Name }).parse(req.body);
  const [row] = await query<SourceRow>(`INSERT INTO sources (name, kind) VALUES ($1, 'live') RETURNING *`, [name]);
  manager.launch(row!);
  return publicSource(row!);
});

/** Takes what ffmpeg's HLS output sends: pieces of MPEG-TS video, and playlists, which are not needed. */
await app.register(async (scope) => {
  scope.removeAllContentTypeParsers(); // whatever the sender calls it, it is read as bytes
  scope.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
  scope.put('/ingest/:id/:key/:file', { bodyLimit: 64 * 1024 * 1024 }, async (req) => {
    const { id, key, file } = z.object({ id: z.uuid(), key: z.string(), file: z.string() }).parse(req.params);
    if (!isIngestKey(id, key)) throw new HttpError(404, 'Source not found');
    if (!file.endsWith('.ts')) return { ok: true };
    if (!Buffer.isBuffer(req.body) || req.body[0] !== 0x47) throw new HttpError(400, 'Send MPEG-TS video');
    if (!manager.addSegment(id, req.body)) throw new HttpError(409, 'This source is stopped');
    return { ok: true };
  });
});

/** Runs after the reply: storing a large video can take longer than proxies wait. */
async function storeVideo(id: string, key: string, path: string): Promise<void> {
  try {
    await putStream(key, createReadStream(path));
    const [row] = await query<SourceRow>('UPDATE sources SET video_key=$2 WHERE id=$1 RETURNING *', [id, key]);
    if (!row) await deletePrefix(`videos/${id}/`); // deleted in the meantime
    else if (row.status === 'starting') manager.launch(row);
  } catch (err) {
    console.error(`source ${id}: video not stored:`, (err as Error).message);
    await query(`UPDATE sources SET status='error', error='The video could not be stored. Upload it again.' WHERE id=$1`, [id]).catch(() => {});
    await push({ type: 'source', sourceId: id }).catch(() => {});
  } finally {
    await rm(path, { force: true }).catch(() => {});
  }
}

/** The video itself, or the id of one sent in parts through /uploads, plus its details. */
app.post('/sources/upload', async (req) => {
  const id = randomUUID();
  let handedOver = false;
  let videoPath = join(tmpdir(), `skywatch-upload-${id}`);
  const fields: Record<string, string> = {};
  let hasVideo = false;
  let telemetryText = '';
  try {
    for await (const part of req.parts()) {
      if (part.type === 'field') {
        fields[part.fieldname] = String(part.value);
      } else if (part.fieldname === 'video') {
        await pipeline(part.file, createWriteStream(videoPath));
        if (part.file.truncated) throw new HttpError(413, `The video is larger than ${config.maxUploadMb} MB`);
        hasVideo = true;
      } else if (part.fieldname === 'telemetry') {
        telemetryText = (await part.toBuffer()).toString('utf8');
      } else {
        part.file.resume();
      }
    }
    const When = z.iso.datetime({ offset: true }).optional();
    const body = z.object({ name: Name, recordingStart: When, fileModified: When, uploadId: z.uuid().optional() }).parse(fields);
    if (!hasVideo && !body.uploadId) throw new HttpError(400, 'Choose a video file');
    if (!hasVideo) videoPath = takeUpload(body.uploadId!);
    // What the user typed, else the date inside the video, else the date of the file.
    const info = { ...(await readVideoInfo(videoPath)), bytes: (await stat(videoPath)).size };
    const start = Date.parse(body.recordingStart ?? info.recordedAt ?? body.fileModified ?? new Date().toISOString());
    let points: ReturnType<typeof parseTelemetry> = [];
    if (telemetryText.trim()) {
      try {
        points = parseTelemetry(telemetryText, start);
      } catch (err) {
        throw new HttpError(400, (err as Error).message);
      }
      if (!points.length) throw new HttpError(400, 'No telemetry readings found in that file');
    }

    const key = `videos/${id}/original`;
    const [row] = await query<SourceRow>(
      `INSERT INTO sources (id, name, kind, recording_start, video_info) VALUES ($1,$2,'upload',$3,$4) RETURNING *`,
      [id, body.name, new Date(start), JSON.stringify(info)],
    );
    if (points.length) {
      await query(
        `INSERT INTO telemetry (source_id, ts, lat, lon, alt, heading)
         SELECT $1, to_timestamp(t / 1000.0), lat, lon, alt, heading
         FROM unnest($2::float8[], $3::float8[], $4::float8[], $5::float8[], $6::float8[]) AS p(t, lat, lon, alt, heading)
         ON CONFLICT DO NOTHING`,
        [id, points.map((p) => p.ts), points.map((p) => p.lat), points.map((p) => p.lon), points.map((p) => p.alt), points.map((p) => p.heading)],
      );
    }
    handedOver = true;
    void storeVideo(id, key, videoPath);
    return publicSource(row!);
  } finally {
    if (!handedOver) await rm(videoPath, { force: true });
  }
});

app.post('/sources/:id/stop', async (req) => {
  const row = await findSource(idOf(req.params));
  await manager.stop(row.id);
  await query(`UPDATE sources SET status='stopped', error=NULL WHERE id=$1 AND status <> 'done'`, [row.id]);
  return { ok: true };
});

app.post('/sources/:id/restart', async (req) => {
  const row = await findSource(idOf(req.params));
  if (row.kind === 'upload' && !row.video_key) throw new HttpError(409, 'The original video is not stored here any more. Upload it again.');
  await manager.restart(row);
  return { ok: true };
});

app.delete('/sources/:id', async (req) => {
  const row = await findSource(idOf(req.params));
  await manager.remove(row.id);
  return { ok: true };
});

/** Telemetry for live sources, sent by the drone or its ground station. */
app.post('/sources/:id/telemetry', async (req) => {
  const row = await findSource(idOf(req.params));
  const n = z.number().nullish().transform((v) => v ?? null);
  const p = z
    .object({ ts: z.iso.datetime({ offset: true }).optional(), lat: n, lon: n, alt: n, heading: n })
    .parse(req.body);
  const ts = p.ts ? new Date(p.ts) : new Date();
  await query('INSERT INTO telemetry (source_id, ts, lat, lon, alt, heading) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING', [
    row.id, ts, p.lat, p.lon, p.alt, p.heading,
  ]);
  manager.addTelemetry(row.id, { ...p, ts: ts.getTime() });
  return { ok: true };
});

app.get('/sources/:id/latest.jpg', async (req, reply) => {
  const id = idOf(req.params);
  let jpeg = manager.latestJpeg(id);
  if (!jpeg) {
    const [frame] = await query<{ img_key: string }>(
      'SELECT img_key FROM frames WHERE source_id=$1 AND img_key IS NOT NULL ORDER BY ts DESC LIMIT 1', [id]);
    if (!frame) throw new HttpError(404, 'No frames yet');
    jpeg = await getObject(frame.img_key);
  }
  return reply.type('image/jpeg').header('cache-control', 'no-store').send(jpeg);
});

// ---------- events, frames, alerts ----------
app.get('/events', async (req) => {
  const q = z
    .object({
      source: z.uuid().optional(),
      label: z.enum(LABELS).optional(),
      alerts: z.enum(['1']).optional(),
      before: z.iso.datetime({ offset: true }).optional(),
    })
    .parse(req.query);
  return query(
    `SELECT e.*, s.name AS source_name, m.title, m.severity, m.category, j.status AS job_status, j.error AS job_error,
       (SELECT array_agg(DISTINCT label) FROM detections d WHERE d.event_id = e.id) AS labels,
       (SELECT count(*) FROM alerts a WHERE a.event_id = e.id) AS alert_count,
       coalesce(
         (SELECT a.frame_id FROM alerts a WHERE a.event_id = e.id AND a.frame_id IS NOT NULL ORDER BY a.ts LIMIT 1),
         (SELECT d.frame_id FROM detections d WHERE d.event_id = e.id ORDER BY d.score DESC LIMIT 1),
         (SELECT f.id FROM frames f WHERE f.event_id = e.id ORDER BY f.change DESC LIMIT 1)) AS cover_frame_id
     FROM events e JOIN sources s ON s.id = e.source_id
       LEFT JOIN summaries m ON m.event_id = e.id LEFT JOIN jobs j ON j.event_id = e.id
     WHERE ($1::uuid IS NULL OR e.source_id = $1)
       AND ($2::text IS NULL OR EXISTS (SELECT 1 FROM detections d WHERE d.event_id = e.id AND d.label = $2))
       AND (NOT $3::boolean OR EXISTS (SELECT 1 FROM alerts a WHERE a.event_id = e.id))
       AND ($4::timestamptz IS NULL OR e.started_at < $4)
     ORDER BY e.started_at DESC LIMIT 50`,
    [q.source ?? null, q.label ?? null, q.alerts === '1', q.before ?? null],
  );
});

app.get('/events/:id', async (req) => {
  const id = idOf(req.params);
  const [event] = await query(
    `SELECT e.*, s.name AS source_name, s.kind AS source_kind, s.video_info, j.status AS job_status, j.error AS job_error,
       m.title, m.summary, m.severity, m.category, m.observations, m.model
     FROM events e JOIN sources s ON s.id = e.source_id
       LEFT JOIN summaries m ON m.event_id = e.id LEFT JOIN jobs j ON j.event_id = e.id WHERE e.id=$1`,
    [id],
  );
  if (!event) throw new HttpError(404, 'Event not found');
  const [frames, detections, alerts] = await Promise.all([
    query('SELECT id, ts, position_ms, img_key IS NOT NULL AS has_image, lat, lon, alt, heading FROM frames WHERE event_id=$1 ORDER BY ts', [id]),
    query('SELECT frame_id, label, track_id, score, x, y, w, h FROM detections WHERE event_id=$1', [id]),
    query('SELECT * FROM alerts WHERE event_id=$1 ORDER BY ts', [id]),
  ]);
  return { ...event, frames, detections, alerts };
});

/** Writes the summary, or writes it again, for example after choosing another model. The old one stays until then. */
app.post('/events/:id/summarize', async (req) => {
  const id = idOf(req.params);
  const own = ownLlm(req);
  const rows = await query(
    `INSERT INTO jobs (event_id, status, locked_at) SELECT id, $2, now() FROM events WHERE id=$1 AND ended_at IS NOT NULL
     ON CONFLICT (event_id) DO UPDATE SET status=$2, locked_at=now(), attempts=0, error=NULL, run_after=now() WHERE jobs.status <> 'running'
     RETURNING event_id`,
    [id, own ? 'running' : 'queued'],
  );
  if (!rows.length) throw new HttpError(409, 'This event has not ended, or its summary is being written now');
  if (own) void summarizeWith(own, id); // here and not in the worker, so that the key is never written down
  return { ok: true };
});

async function summarizeWith(llm: Llm, eventId: string): Promise<void> {
  const finish = (status: string, error: string | null) => query('UPDATE jobs SET status=$2, error=$3 WHERE event_id=$1', [eventId, status, error]);
  try {
    await summarizeEvent(eventId, llm);
    await finish('done', null);
  } catch (err) {
    await finish('failed', describeError(err)).catch(() => {});
    await push({ type: 'event', eventId, state: 'summary_failed' }).catch(() => {});
  }
}

app.get('/frames/:id/image', async (req, reply) => {
  const [frame] = await query<{ img_key: string | null }>('SELECT img_key FROM frames WHERE id=$1', [idOf(req.params)]);
  if (!frame?.img_key) throw new HttpError(404, 'No image');
  const jpeg = await getObject(frame.img_key).catch(() => null);
  if (!jpeg) throw new HttpError(404, 'No image'); // may still be uploading, so do not cache this
  return reply.type('image/jpeg').header('cache-control', 'private, max-age=86400, immutable').send(jpeg);
});

app.get('/alerts', async () => query(`${ALERT_SQL} ORDER BY a.ts DESC LIMIT 50`));

// ---------- rules ----------
const Clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'must be HH:MM').nullable();
const Unit = z.number().min(0).max(1);
const RuleBody = z
  .object({
    name: Name,
    enabled: z.boolean(),
    source_id: z.uuid().nullable(),
    label: z.enum(LABELS).nullable(),
    zone: z.array(z.tuple([Unit, Unit])).min(3).max(50).nullable(),
    time_from: Clock,
    time_to: Clock,
    min_stay_s: z.number().min(0).max(3600),
  })
  .refine((r) => (r.time_from === null) === (r.time_to === null), 'set both start and end time, or neither')
  .refine((r) => !r.zone || r.source_id, 'a zone belongs to one source, so choose the source');
const ruleParams = (r: z.infer<typeof RuleBody>) => [
  r.name, r.enabled, r.source_id, r.label, r.zone ? JSON.stringify(r.zone) : null, r.time_from, r.time_to, r.min_stay_s,
];

app.get('/rules', async () => query('SELECT * FROM rules ORDER BY created_at'));
app.post('/rules', async (req) => {
  const [row] = await query(
    `INSERT INTO rules (name, enabled, source_id, label, zone, time_from, time_to, min_stay_s)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
    ruleParams(RuleBody.parse(req.body)),
  );
  await manager.reloadRules();
  return row;
});
app.put('/rules/:id', async (req) => {
  const [row] = await query(
    `UPDATE rules SET name=$1, enabled=$2, source_id=$3, label=$4, zone=$5, time_from=$6, time_to=$7, min_stay_s=$8
     WHERE id=$9 RETURNING *`,
    [...ruleParams(RuleBody.parse(req.body)), idOf(req.params)],
  );
  if (!row) throw new HttpError(404, 'Rule not found');
  await manager.reloadRules();
  return row;
});
app.delete('/rules/:id', async (req) => {
  await query('DELETE FROM rules WHERE id=$1', [idOf(req.params)]);
  await manager.reloadRules();
  return { ok: true };
});

// ---------- settings ----------
app.get('/settings', async () => ({ pipeline: await settings.getPipelineSettings(), llm: llmStatus() }));

app.put('/settings/pipeline', async (req) => {
  const changes = settings.PipelineSchema.partial().parse(req.body);
  await settings.savePipelineSettings(changes);
  await manager.reloadSettings();
  void cleanUp(settings.getPipelineSettings);
  return settings.getPipelineSettings();
});

app.get('/storage', usage);
/** Tells the user what new limits would delete before they are saved. */
app.post('/storage/preview', async (req) =>
  preview({ ...(await settings.getPipelineSettings()), ...settings.PipelineSchema.partial().parse(req.body) }));

// ---------- a visitor's own LLM key ----------
/** Every model the key can use. The browser shows the built-in suggestions if this fails. */
app.post('/llm/models', async (req) => {
  const { provider, apiKey } = OwnLlm.pick({ provider: true, apiKey: true }).parse(req.body);
  return listModels(provider, apiKey).catch((err: Error) => {
    throw new HttpError(502, err.message);
  });
});

/** Tries a key and model, so that the browser only keeps what works. */
app.post('/llm/check', async (req) =>
  checkModel(OwnLlm.parse(req.body), true).catch((err) => {
    throw new HttpError(400, `Not saved. ${describeError(err)}`);
  }));

// ---------- chat ----------
app.get('/chat/sessions', async () => query('SELECT * FROM chat_sessions ORDER BY created_at DESC LIMIT 100'));
app.post('/chat/sessions', async () => (await query('INSERT INTO chat_sessions DEFAULT VALUES RETURNING *'))[0]);
app.delete('/chat/sessions/:id', async (req) => {
  await query('DELETE FROM chat_sessions WHERE id=$1', [idOf(req.params)]);
  return { ok: true };
});
app.get('/chat/sessions/:id/messages', async (req) =>
  query('SELECT id, role, content, guard, event_ids, created_at FROM chat_messages WHERE session_id=$1 ORDER BY id', [idOf(req.params)]));

const answering = new Set<string>();
let recentQuestions: { at: number; payer: string }[] = [];

app.post('/chat/sessions/:id/messages', async (req, reply) => {
  const id = idOf(req.params);
  const { question } = z.object({ question: z.string().trim().min(1).max(MAX_QUESTION_CHARS) }).parse(req.body);
  const [session] = await query<{ title: string }>('SELECT title FROM chat_sessions WHERE id=$1', [id]);
  if (!session) throw new HttpError(404, 'Chat not found');
  if (answering.has(id)) throw new HttpError(409, 'Still answering the previous question');
  recentQuestions = recentQuestions.filter((q) => q.at > Date.now() - 60_000);
  // Everyone without a key shares the server's. Questions with a visitor's key do not count against that.
  const own = ownLlm(req);
  const payer = own?.apiKey ?? '';
  if (recentQuestions.filter((q) => q.payer === payer).length >= (await settings.getPipelineSettings()).chatPerMinute) {
    throw new HttpError(429, own ? 'Too many questions. Wait a minute.' : 'Too many questions right now. Wait a minute, or use your own API key.');
  }
  recentQuestions.push({ at: Date.now(), payer });

  answering.add(id);
  const sse = openSse(reply);
  try {
    if (session.title === 'New chat') await query('UPDATE chat_sessions SET title=$2 WHERE id=$1', [id, question.slice(0, 60)]);
    // Goes on if the user leaves the page: the answer is saved and will be there when they come back.
    const answer = await answerQuestion(own ?? serverLlm(), id, question, (text) => sse.send('step', { text }));
    sse.send('answer', answer);
  } catch (err) {
    if (!(err instanceof NoKeyError)) console.error('chat:', (err as Error).message);
    sse.send('error', { error: err instanceof NoKeyError ? err.message : describeError(err) });
  } finally {
    answering.delete(id);
    sse.stream.end();
  }
  return reply;
});

let closing = false;
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, async () => {
    if (closing) return;
    closing = true;
    listeners.forEach((l) => l.stream.end());
    await manager.stopAll().catch((err) => console.error(err));
    await app.close();
    await pool.end();
    process.exit(0);
  });
}

/** Reads the details of videos that were uploaded before this was recorded. Their event times stay as they are. */
async function fillVideoInfo(): Promise<void> {
  for (const s of await query<{ id: string; video_key: string }>(`SELECT id, video_key FROM sources WHERE video_key IS NOT NULL AND video_info IS NULL`)) {
    const path = join(tmpdir(), `skywatch-info-${s.id}`);
    try {
      await downloadTo(s.video_key, path);
      await query('UPDATE sources SET video_info=$2 WHERE id=$1', [s.id, JSON.stringify(await readVideoInfo(path))]);
    } finally {
      await rm(path, { force: true });
    }
  }
}
setInterval(() => void cleanUp(settings.getPipelineSettings), 5 * 60_000).unref();
void cleanUp(settings.getPipelineSettings);
void fillVideoInfo().catch((err) => console.error('video details:', (err as Error).message));

await app.listen({ port: config.port, host: config.host });
console.log(`api ready on :${config.port}`);
