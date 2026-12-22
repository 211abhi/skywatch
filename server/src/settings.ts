import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { z } from 'zod';
import { config } from './config.js';
import { query, transaction } from './db.js';
import { asProvider, DEFAULT_PROVIDER, defaultModel, guardModel, isAvailable, PROVIDER_IDS, PROVIDERS, type Llm, type ProviderId } from './llm/providers.js';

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

interface Row {
  options: Partial<PipelineSettings>;
  llm_provider: string | null;
  llm_model: string | null;
}

let cachedKey: Buffer | undefined;
function encryptionKey(): Buffer {
  if (config.appSecret.length < 16) {
    throw new Error('APP_SECRET must be set (16+ characters) to save an API key from the webapp');
  }
  return (cachedKey ??= scryptSync(config.appSecret, 'skywatch-llm-key', 32));
}

export function encrypt(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv);
  const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
}

export function decrypt(encoded: string): string {
  const raw = Buffer.from(encoded, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', encryptionKey(), raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
}

async function row(): Promise<Row> {
  return (await query<Row>('SELECT * FROM settings'))[0]!;
}

export async function getPipelineSettings(): Promise<PipelineSettings> {
  return { ...DEFAULTS, ...(await row()).options };
}

export async function savePipelineSettings(changes: Partial<PipelineSettings>): Promise<void> {
  await query('UPDATE settings SET options = options || $1::jsonb', [JSON.stringify(changes)]);
}

/** The provider and model in use: the ones chosen in the webapp, otherwise the deployed ones. */
async function selection(): Promise<{ provider: ProviderId; model: string | null }> {
  const r = await row();
  const chosen = asProvider(r.llm_provider);
  const provider = chosen && isAvailable(chosen) ? chosen : DEFAULT_PROVIDER;
  return { provider, model: (provider === chosen ? r.llm_model : null) ?? defaultModel(provider) };
}

/** The webapp's key wins when there is one; otherwise the deployed key from the environment. */
export async function getApiKey(provider: ProviderId): Promise<string | null> {
  const [saved] = await query<{ key_enc: string }>('SELECT key_enc FROM llm_keys WHERE provider=$1', [provider]);
  return saved ? decrypt(saved.key_enc) : PROVIDERS[provider].apiKey;
}

/** Null until there is a key and a model. */
export async function getLlm(): Promise<Llm | null> {
  const { provider, model } = await selection();
  const apiKey = await getApiKey(provider);
  return apiKey && model ? { provider, apiKey, model } : null;
}

/** What the browser may see: where each key comes from and its last 4 characters, never a key. */
export async function getLlmStatus() {
  const [{ provider, model }, saved] = await Promise.all([
    selection(),
    query<{ provider: string; key_hint: string }>('SELECT provider, key_hint FROM llm_keys'),
  ]);
  const providers = PROVIDER_IDS.filter(isAvailable).map((id) => {
    const own = saved.find((k) => k.provider === id);
    const deployed = PROVIDERS[id].apiKey;
    return {
      id,
      name: PROVIDERS[id].name,
      models: [...new Set([defaultModel(id), ...PROVIDERS[id].models])].filter((m) => m !== null),
      source: own ? 'webapp' : deployed ? 'env' : 'none',
      keyHint: own?.key_hint ?? deployed?.slice(-4) ?? null,
      envKeyAvailable: deployed !== null,
      guardModel: guardModel(id, 'the selected model'),
    };
  });
  return { provider, model, ready: model !== null && providers.some((p) => p.id === provider && p.source !== 'none'), providers };
}

/** Jobs that gave up under the old key or model deserve another try under the new one. */
const RETRY_JOBS = `UPDATE jobs SET status='queued', attempts=0, run_after=now() WHERE status='failed'`;

export async function saveLlm(provider: ProviderId, model: string, newKey?: string): Promise<void> {
  const encrypted = newKey && encrypt(newKey);
  await transaction(async (c) => {
    if (encrypted) {
      await c.query(
        `INSERT INTO llm_keys (provider, key_enc, key_hint) VALUES ($1,$2,$3)
         ON CONFLICT (provider) DO UPDATE SET key_enc=$2, key_hint=$3`,
        [provider, encrypted, newKey.slice(-4)],
      );
    }
    await c.query('UPDATE settings SET llm_provider=$1, llm_model=$2', [provider, model]);
    await c.query(RETRY_JOBS);
  });
}

export async function deleteLlmKey(provider: ProviderId): Promise<void> {
  await query('DELETE FROM llm_keys WHERE provider=$1', [provider]);
}
