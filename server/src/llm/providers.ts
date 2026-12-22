import { createDeepSeek } from '@ai-sdk/deepseek';
import { createGoogle } from '@ai-sdk/google';
import { createGroq } from '@ai-sdk/groq';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { createXai } from '@ai-sdk/xai';
import type { LanguageModel } from 'ai';

export const PROVIDER_IDS = ['groq', 'anthropic', 'openai', 'deepseek', 'xai', 'google', 'custom'] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];

/** Everything needed to make a call. */
export interface Llm {
  provider: ProviderId;
  apiKey: string;
  model: string;
}

interface Provider {
  name: string;
  /** The server's key, used for everyone who does not bring their own, and the address. Both only ever come from the deployment. */
  apiKey: string | null;
  baseUrl: string;
  /** The first one is the default. The webapp also lists every other model a visitor's key can use. */
  models: string[];
  /** Small model that screens chat questions; null means the selected model does it. */
  guardModel: string | null;
  /**
   * For accounts that allow little per request and minute: the longest answer in tokens. Pictures are then joined
   * into contact sheets, and lookups return less.
   */
  smallRequests?: number;
}

const env = (name: string) => process.env[name]?.trim() || null;
const url = (name: string, fallback: string) => (env(name) ?? fallback).replace(/\/+$/, '');

export const PROVIDERS: Record<ProviderId, Provider> = {
  groq: {
    name: 'Groq',
    apiKey: env('GROQ_API_KEY'),
    baseUrl: url('GROQ_BASE_URL', 'https://api.groq.com/openai/v1'),
    models: ['qwen/qwen3.8-27b', 'openai/gpt-oss-120b', 'openai/gpt-oss-20b'], // only qwen sees images
    guardModel: 'openai/gpt-oss-20b',
    smallRequests: 2048, // the free plan allows 8,000 tokens a minute, and each picture counts as 2,048
  },
  anthropic: {
    name: 'Claude (Anthropic)',
    apiKey: env('ANTHROPIC_API_KEY'),
    baseUrl: url('ANTHROPIC_BASE_URL', 'https://api.anthropic.com'),
    models: ['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-5-5', 'claude-fable-5-2'],
    guardModel: 'claude-haiku-5-5',
  },
  openai: {
    name: 'OpenAI',
    apiKey: env('OPENAI_API_KEY'),
    baseUrl: url('OPENAI_BASE_URL', 'https://api.openai.com/v1'),
    models: ['gpt-6.2-sol', 'gpt-6.3-astra', 'gpt-6.1-terra', 'gpt-6-luna'],
    guardModel: 'gpt-6-luna',
  },
  deepseek: {
    name: 'DeepSeek',
    apiKey: env('DEEPSEEK_API_KEY'),
    baseUrl: url('DEEPSEEK_BASE_URL', 'https://api.deepseek.com'),
    models: ['deepseek-flash', 'deepseek-v4-pro'], // only flash sees images
    guardModel: 'deepseek-flash',
  },
  xai: {
    name: 'Grok (xAI)',
    apiKey: env('XAI_API_KEY'),
    baseUrl: url('XAI_BASE_URL', 'https://api.x.ai/v1'),
    models: ['grok-4.7', 'grok-4.6', 'grok-4.5', 'grok-4.3'],
    guardModel: 'grok-4.3',
  },
  google: {
    name: 'Gemini (Google)',
    apiKey: env('GEMINI_API_KEY'),
    baseUrl: url('GEMINI_BASE_URL', 'https://generativelanguage.googleapis.com/v1beta'),
    models: ['gemini-3.8-flash', 'gemini-4-carbon', 'gemini-3.5-flash-lite'],
    guardModel: 'gemini-3.5-flash-lite',
  },
  custom: {
    name: env('CUSTOM_LLM_NAME') ?? 'OpenAI-compatible server',
    apiKey: env('CUSTOM_LLM_API_KEY'),
    baseUrl: url('CUSTOM_LLM_BASE_URL', ''),
    models: [],
    guardModel: null,
  },
};

/** The custom provider exists only when the deployment gives it an address. */
export const isAvailable = (id: ProviderId) => PROVIDERS[id].baseUrl !== '';

export const asProvider = (value: string | null | undefined): ProviderId | null =>
  PROVIDER_IDS.find((id) => id === value) ?? null;

/** The provider of the server's own key: LLM_PROVIDER, or the first one that has a key. */
export const DEFAULT_PROVIDER: ProviderId = (() => {
  const named = env('LLM_PROVIDER');
  if (!named) return PROVIDER_IDS.find((id) => PROVIDERS[id].apiKey && isAvailable(id)) ?? 'anthropic';
  const id = asProvider(named);
  if (!id || !isAvailable(id)) throw new Error(`LLM_PROVIDER "${named}" is not one of ${PROVIDER_IDS.filter(isAvailable).join(', ')}`);
  return id;
})();

/** LLM_MODEL and GUARD_MODEL belong to the default provider. */
export const defaultModel = (id: ProviderId): string | null =>
  (id === DEFAULT_PROVIDER ? env('LLM_MODEL') : null) ?? PROVIDERS[id].models[0] ?? null;

export const guardModel = (id: ProviderId, model: string): string =>
  (id === DEFAULT_PROVIDER ? env('GUARD_MODEL') : null) ?? PROVIDERS[id].guardModel ?? model;

/** Every provider except Claude, which goes through its own SDK. */
export function languageModel({ provider, apiKey, model }: Llm): LanguageModel {
  const options = { apiKey, baseURL: PROVIDERS[provider].baseUrl };
  switch (provider) {
    case 'groq': return createGroq(options)(model);
    case 'openai': return createOpenAI(options)(model);
    case 'deepseek': return createDeepSeek(options)(model);
    case 'xai': return createXai(options)(model);
    case 'google': return createGoogle(options)(model);
    case 'custom': return createOpenAICompatible({ ...options, name: 'custom' })(model);
    case 'anthropic': throw new Error('Claude is called through its own SDK');
  }
}

/** The LLM used for everyone who does not bring a key. Null until the deployment has a key and a model. */
export function serverLlm(): Llm | null {
  const provider = DEFAULT_PROVIDER;
  const { apiKey } = PROVIDERS[provider];
  const model = defaultModel(provider);
  return apiKey && model ? { provider, apiKey, model } : null;
}

/** What anyone may see. Nothing about the server's key except whether there is one. */
export function llmStatus() {
  const own = serverLlm();
  return {
    ready: own !== null,
    model: own?.model ?? null,
    name: own && PROVIDERS[own.provider].name,
    providers: PROVIDER_IDS.filter(isAvailable).map((id) => ({
      id,
      name: PROVIDERS[id].name,
      models: PROVIDERS[id].models,
      guardModel: guardModel(id, 'the selected model'),
    })),
  };
}

/** Footage is sensitive, so providers that keep requests unless told otherwise are told not to. */
export const providerOptions = ({ provider, model }: Llm) => ({
  openai: { store: false },
  xai: { store: false },
  // Groq documents pictures with plain JSON mode only, and gpt-oss refuses the reasoning format option.
  ...(provider === 'groq' && { groq: { structuredOutputs: false, ...(/qwen3/.test(model) && { reasoningFormat: 'parsed' as const }) } }),
});

/** Groq refuses a reasoning effort for models that do not reason. */
export const reasoningEffort = <E extends string>({ provider, model }: Llm, effort: E): E | 'low' | undefined =>
  provider !== 'groq' ? effort : /qwen3|gpt-oss/.test(model) ? 'low' : undefined;

const NOT_FOR_CHAT = /embed|tts|orpheus|guard|whisper|image|imagine|audio|realtime|moderation|dall-e|sora|veo|imagen|lyria|transcribe|live|video|aqa/i;

/** The models this key can use, straight from the provider. */
export async function listModels(provider: ProviderId, apiKey: string): Promise<string[]> {
  const { baseUrl } = PROVIDERS[provider];
  const [address, headers]: [string, Record<string, string>] =
    provider === 'anthropic' ? [`${baseUrl}/v1/models?limit=1000`, { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }]
    : provider === 'google' ? [`${baseUrl}/models?pageSize=1000`, { 'x-goog-api-key': apiKey }]
    : [`${baseUrl}/models`, { authorization: `Bearer ${apiKey}` }];
  const res = await fetch(address, { headers, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`The model list could not be read (${res.status}).`);
  const body = (await res.json()) as {
    data?: { id: string }[];
    models?: { name: string; supportedGenerationMethods?: string[] }[];
  };
  const ids = body.models
    ? body.models.filter((m) => m.supportedGenerationMethods?.includes('generateContent') ?? true).map((m) => m.name.replace(/^models\//, ''))
    : (body.data ?? []).map((m) => m.id);
  return ids.filter((id) => !NOT_FOR_CHAT.test(id)).sort();
}
