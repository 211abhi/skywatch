import pg from 'pg';
import { config } from './config.js';

// Return bigint counts as JS numbers; nothing here gets near 2^53.
pg.types.setTypeParser(20, Number);

export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 12 });
pool.on('error', (err) => console.error('postgres pool error:', err.message));

export type Queryable = Pick<pg.PoolClient, 'query'>;

export async function query<T extends pg.QueryResultRow>(sql: string, params: unknown[] = []): Promise<T[]> {
  return (await pool.query<T>(sql, params)).rows;
}

export async function transaction<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sources (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('live', 'upload')),
  url text,
  video_key text,
  recording_start timestamptz,
  status text NOT NULL DEFAULT 'starting',
  error text,
  created_at timestamptz NOT NULL DEFAULT now()
);
-- What the uploaded file says about itself; null until it has been read.
ALTER TABLE sources ADD COLUMN IF NOT EXISTS video_info jsonb;

CREATE TABLE IF NOT EXISTS telemetry (
  source_id uuid NOT NULL REFERENCES sources ON DELETE CASCADE,
  ts timestamptz NOT NULL,
  lat double precision,
  lon double precision,
  alt double precision,
  heading double precision,
  PRIMARY KEY (source_id, ts)
);

CREATE TABLE IF NOT EXISTS events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id uuid NOT NULL REFERENCES sources ON DELETE CASCADE,
  started_at timestamptz NOT NULL,
  ended_at timestamptz,
  close_reason text
);
CREATE INDEX IF NOT EXISTS events_started ON events (started_at DESC);
CREATE INDEX IF NOT EXISTS events_source ON events (source_id, started_at DESC);

CREATE TABLE IF NOT EXISTS frames (
  id uuid PRIMARY KEY,
  source_id uuid NOT NULL REFERENCES sources ON DELETE CASCADE,
  event_id uuid REFERENCES events ON DELETE SET NULL,
  ts timestamptz NOT NULL,
  position_ms bigint NOT NULL,
  img_key text,
  change real NOT NULL DEFAULT 0,
  lat double precision,
  lon double precision,
  alt double precision,
  heading double precision
);
CREATE INDEX IF NOT EXISTS frames_ts ON frames (ts DESC);
CREATE INDEX IF NOT EXISTS frames_source_ts ON frames (source_id, ts DESC);
CREATE INDEX IF NOT EXISTS frames_event ON frames (event_id, ts) WHERE event_id IS NOT NULL;

-- When it was stored here, which for uploads is not when it was filmed. Old rows count from this upgrade, at a typical size.
ALTER TABLE events ADD COLUMN IF NOT EXISTS stored_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE frames ADD COLUMN IF NOT EXISTS stored_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE frames ADD COLUMN IF NOT EXISTS bytes integer NOT NULL DEFAULT 120000;
CREATE INDEX IF NOT EXISTS frames_quiet ON frames (stored_at) WHERE event_id IS NULL;

CREATE TABLE IF NOT EXISTS detections (
  id bigserial PRIMARY KEY,
  frame_id uuid NOT NULL REFERENCES frames ON DELETE CASCADE,
  event_id uuid NOT NULL REFERENCES events ON DELETE CASCADE,
  ts timestamptz NOT NULL,
  label text NOT NULL,
  track_id integer NOT NULL,
  score real NOT NULL,
  x real NOT NULL, y real NOT NULL, w real NOT NULL, h real NOT NULL
);
CREATE INDEX IF NOT EXISTS detections_label_ts ON detections (label, ts DESC);
CREATE INDEX IF NOT EXISTS detections_event ON detections (event_id, label);
CREATE INDEX IF NOT EXISTS detections_frame ON detections (frame_id);

CREATE TABLE IF NOT EXISTS rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  source_id uuid REFERENCES sources ON DELETE CASCADE,
  label text,
  zone jsonb,
  time_from text,
  time_to text,
  min_stay_s real NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- One alert per rule per event is enforced here, not only in code.
CREATE TABLE IF NOT EXISTS alerts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL REFERENCES events ON DELETE CASCADE,
  rule_id uuid REFERENCES rules ON DELETE SET NULL,
  rule_name text NOT NULL,
  frame_id uuid REFERENCES frames ON DELETE SET NULL,
  label text NOT NULL,
  track_id integer NOT NULL,
  ts timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (event_id, rule_id)
);
CREATE INDEX IF NOT EXISTS alerts_ts ON alerts (ts DESC);
CREATE INDEX IF NOT EXISTS alerts_frame ON alerts (frame_id);

-- The job queue. event_id is the key, so an event can never be queued twice.
CREATE TABLE IF NOT EXISTS jobs (
  event_id uuid PRIMARY KEY REFERENCES events ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'failed')),
  priority integer NOT NULL DEFAULT 0,
  attempts integer NOT NULL DEFAULT 0,
  run_after timestamptz NOT NULL DEFAULT now(),
  locked_at timestamptz,
  error text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS jobs_ready ON jobs (priority DESC, run_after) WHERE status = 'queued';

CREATE TABLE IF NOT EXISTS summaries (
  event_id uuid PRIMARY KEY REFERENCES events ON DELETE CASCADE,
  title text NOT NULL,
  summary text NOT NULL,
  severity text NOT NULL,
  category text NOT NULL,
  observations jsonb NOT NULL,
  model text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS settings (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  options jsonb NOT NULL DEFAULT '{}',
  llm_provider text,
  llm_model text
);
INSERT INTO settings DEFAULT VALUES ON CONFLICT DO NOTHING;
ALTER TABLE settings ADD COLUMN IF NOT EXISTS llm_provider text;
-- What the user changed; the defaults are in settings.ts. Earlier versions had a column per setting.
ALTER TABLE settings ADD COLUMN IF NOT EXISTS options jsonb NOT NULL DEFAULT '{}';
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = current_schema() AND table_name = 'settings' AND column_name = 'before_s') THEN
    UPDATE settings SET options = jsonb_build_object(
      'beforeS', before_s, 'afterS', after_s, 'sensitivity', sensitivity, 'timezone', timezone) || options;
    ALTER TABLE settings DROP COLUMN before_s, DROP COLUMN after_s, DROP COLUMN sensitivity, DROP COLUMN timezone;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS llm_keys (
  provider text PRIMARY KEY,
  key_enc text NOT NULL,
  key_hint text NOT NULL
);
-- The first version kept one Claude key inside settings.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = current_schema() AND table_name = 'settings' AND column_name = 'llm_key_enc') THEN
    INSERT INTO llm_keys (provider, key_enc, key_hint)
      SELECT 'anthropic', llm_key_enc, coalesce(llm_key_hint, '') FROM settings WHERE llm_key_enc IS NOT NULL
      ON CONFLICT DO NOTHING;
    UPDATE settings SET llm_provider = 'anthropic' WHERE llm_key_enc IS NOT NULL OR llm_model IS NOT NULL;
    ALTER TABLE settings DROP COLUMN llm_key_enc, DROP COLUMN llm_key_hint;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS chat_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title text NOT NULL DEFAULT 'New chat',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS chat_messages (
  id bigserial PRIMARY KEY,
  session_id uuid NOT NULL REFERENCES chat_sessions ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('user', 'assistant')),
  content text NOT NULL,
  guard text NOT NULL DEFAULT 'ok',
  event_ids uuid[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS chat_messages_session ON chat_messages (session_id, id);
`;

/** Retries while Postgres starts, then applies the schema. Safe to run from several processes. */
export async function initDb(): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await transaction(async (c) => {
        await c.query('SELECT pg_advisory_xact_lock(727001)');
        await c.query(SCHEMA);
      });
      return;
    } catch (err) {
      const code = (err as { code?: string }).code;
      const starting = code === 'ECONNREFUSED' || code === '57P03' || code === 'ENOTFOUND';
      if (!starting || attempt >= 30) throw err;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

/** Messages pushed to browsers. Sent through Postgres so the api and worker share one channel. */
export type PushMessage =
  | { type: 'alert'; alertId: string }
  | { type: 'event'; eventId: string; state: 'recording' | 'closed' | 'summarized' }
  | { type: 'source'; sourceId: string };

export async function push(message: PushMessage, client: Queryable = pool): Promise<void> {
  await client.query(`SELECT pg_notify('push', $1)`, [JSON.stringify(message)]);
}

/** Subscribes to push messages, reconnecting if the connection drops. */
export function listen(onMessage: (m: PushMessage) => void): void {
  const connect = async () => {
    const client = new pg.Client({ connectionString: config.databaseUrl });
    let retried = false;
    const retry = () => {
      if (retried) return;
      retried = true;
      client.end().catch(() => {});
      setTimeout(connect, 2000);
    };
    client.on('error', retry);
    client.on('end', retry);
    client.on('notification', (n) => {
      if (n.payload) onMessage(JSON.parse(n.payload) as PushMessage);
    });
    try {
      await client.connect();
      await client.query('LISTEN push');
    } catch {
      retry();
    }
  };
  void connect();
}
