import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat, betaZodTool } from '@anthropic-ai/sdk/helpers/beta/zod';
import {
  APICallError, generateText, isStepCount, NoObjectGeneratedError, Output, RetryError, tool, type ModelMessage, type ToolSet,
} from 'ai';
import sharp from 'sharp';
import { z } from 'zod';
import { contactSheets } from './media.js';
import { languageModel, providerOptions, PROVIDERS, reasoningEffort, type Llm } from './providers.js';

export type Block = { type: 'text'; text: string } | { type: 'image'; jpeg: Buffer };

export interface Tool<S extends z.ZodObject = z.ZodObject> {
  name: string;
  description: string;
  inputSchema: S;
  run: (input: z.infer<S>) => Promise<string | Block[]>;
}
/** Checks a tool's input type, then forgets it so that tools fit in one list. */
export const defineTool = <S extends z.ZodObject>(t: Tool<S>) => t as unknown as Tool;

type Effort = 'low' | 'medium';
type Turn = { role: 'user' | 'assistant'; content: string };
const TIMEOUT_MS = 120_000;

// It would log a line per request for differences between providers that are handled here.
globalThis.AI_SDK_LOG_WARNINGS = false;

/** The model declined. */
export class Declined extends Error {}
/** The request was answered but gave nothing usable; trying many more times will not help. */
export class UnusableAnswer extends Error {}

// ---------- Claude ----------
const claude = (apiKey: string) => new Anthropic({ apiKey, timeout: TIMEOUT_MS });

const WITH_FALLBACK = new Set(['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-fable-5-2']);
/** If a safety classifier declines a request, the API retries it on a fallback model. */
const fallbackParams = (model: string) =>
  WITH_FALLBACK.has(model) ? { betas: ['server-side-fallback-2026-07-01' as const], fallbacks: 'default' as const } : {};

const toClaude = (blocks: Block[]) =>
  blocks.map((b) =>
    b.type === 'text'
      ? b
      : ({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: b.jpeg.toString('base64') } } as const));

// ---------- the others ----------
const toParts = (blocks: Block[]) =>
  blocks.map((b) => (b.type === 'text' ? b : ({ type: 'file', mediaType: 'image/jpeg', data: b.jpeg } as const)));

const small = (llm: Llm) => PROVIDERS[llm.provider].smallRequests;
const fit = async (llm: Llm, blocks: Block[]) => (small(llm) ? contactSheets(blocks) : blocks);

const common = (llm: Llm, signal?: AbortSignal) => ({
  model: languageModel(llm),
  providerOptions: providerOptions(llm),
  maxRetries: small(llm) ? 4 : 2, // waits as long as the provider asks for
  timeout: TIMEOUT_MS,
  ...(signal && { abortSignal: signal }),
});

// ---------- calls used by the app ----------
/** One question, one answer in the shape of `schema`. */
export async function askForObject<T>(
  llm: Llm,
  o: { system: string; content: string | Block[]; schema: z.ZodType<T>; effort: Effort; maxTokens: number },
): Promise<{ value: T; model: string }> {
  if (llm.provider === 'anthropic') {
    const res = await claude(llm.apiKey).beta.messages.parse({
      model: llm.model,
      max_tokens: o.maxTokens,
      system: o.system,
      output_config: { effort: o.effort, format: betaZodOutputFormat(o.schema) },
      ...fallbackParams(llm.model),
      messages: [{ role: 'user', content: typeof o.content === 'string' ? o.content : toClaude(o.content) }],
    });
    if (res.stop_reason === 'refusal') throw new Declined('The model declined this request');
    if (res.stop_reason !== 'end_turn' || !res.parsed_output) throw new UnusableAnswer(`The model gave no usable answer (${res.stop_reason})`);
    return { value: res.parsed_output as T, model: res.model };
  }

  // Groq and plain OpenAI-compatible servers are only asked for "some JSON", so the shape has to be in the prompt.
  const system = ['custom', 'groq'].includes(llm.provider)
    ? `${o.system}\n\nAnswer with one JSON object that matches this JSON schema: ${JSON.stringify(z.toJSONSchema(o.schema))}`
    : o.system;
  try {
    const res = await generateText({
      ...common(llm),
      instructions: system,
      messages: [{ role: 'user', content: typeof o.content === 'string' ? o.content : toParts(await fit(llm, o.content)) }],
      output: Output.object({ schema: o.schema }),
      reasoning: reasoningEffort(llm, o.effort),
      maxOutputTokens: Math.min(o.maxTokens, small(llm) ?? Infinity),
    });
    if (res.finishReason === 'content-filter') throw new Declined('The model declined this request');
    return { value: res.output as T, model: llm.model };
  } catch (err) {
    if (!NoObjectGeneratedError.isInstance(err)) throw err;
    if (err.finishReason === 'content-filter') throw new Declined('The model declined this request');
    throw new UnusableAnswer(`The model gave no usable answer (${err.finishReason ?? 'wrong format'})`);
  }
}

/** Lets the model call tools until it has an answer. */
export async function askWithTools(
  llm: Llm,
  o: { system: string; messages: Turn[]; tools: Tool[]; maxSteps: number; maxTokens: number; signal: AbortSignal },
): Promise<{ text: string; end: 'done' | 'declined' | 'too_many_steps' | 'cut_off' }> {
  if (llm.provider === 'anthropic') {
    const final = await claude(llm.apiKey).beta.messages.toolRunner(
      {
        model: llm.model,
        max_tokens: o.maxTokens,
        max_iterations: o.maxSteps,
        system: o.system,
        cache_control: { type: 'ephemeral' },
        output_config: { effort: 'medium' },
        tools: o.tools.map((t) =>
          betaZodTool({
            ...t,
            run: async (input) => {
              const out = await t.run(input);
              return typeof out === 'string' ? out : toClaude(out);
            },
          })),
        messages: o.messages,
        thread: false, // message threads can skip the refusal fallback
        ...fallbackParams(llm.model),
      },
      { signal: o.signal },
    );
    const text = final.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('').trim();
    const end = final.stop_reason === 'refusal' ? 'declined'
      : final.stop_reason === 'tool_use' ? 'too_many_steps'
      : final.stop_reason === 'max_tokens' ? 'cut_off' : 'done';
    return { text, end };
  }

  // Not every API accepts pictures inside a tool result, but all accept them in a user message.
  let pictures: Block[] = [];
  const tools: ToolSet = Object.fromEntries(o.tools.map((t) => [t.name, tool({
    description: t.description,
    inputSchema: t.inputSchema,
    execute: async (input) => {
      const out = await t.run(input);
      if (typeof out === 'string') return out;
      pictures.push(...(await fit(llm, out)));
      return 'The frames are in the next message.';
    },
  })]));
  const res = await generateText({
    ...common(llm, o.signal),
    timeout: { stepMs: TIMEOUT_MS },
    instructions: o.system,
    messages: o.messages satisfies ModelMessage[],
    tools,
    stopWhen: isStepCount(o.maxSteps),
    reasoning: reasoningEffort(llm, 'medium'),
    maxOutputTokens: Math.min(o.maxTokens, small(llm) ?? Infinity),
    prepareStep: ({ messages: all }) => {
      if (!pictures.length) return undefined;
      // Where few pictures fit into a request, new ones replace those seen before.
      const messages = small(llm) ? all.filter((m) => m.role !== 'user' || !Array.isArray(m.content) || m.content.every((p) => p.type === 'text')) : all;
      const content = toParts([{ type: 'text', text: 'Frames returned by view_event_frames:' }, ...pictures]);
      pictures = [];
      return { messages: [...messages, { role: 'user' as const, content }] };
    },
  });
  const end = res.finishReason === 'content-filter' ? 'declined'
    : res.finishReason === 'tool-calls' ? 'too_many_steps'
    : res.finishReason === 'length' ? 'cut_off' : 'done';
  return { text: res.text.trim(), end };
}

const redSquare = sharp({ create: { width: 256, height: 256, channels: 3, background: '#e00000' } }).jpeg().toBuffer();
const checked = new Map<string, boolean>();

/**
 * Tries the key and model, and finds out whether the model sees pictures by showing it a red square.
 * Throws if the key or model does not work. Claude is checked with a free request; the others cost a few tokens.
 */
export async function checkModel(llm: Llm, fresh = false): Promise<{ vision: boolean }> {
  if (llm.provider === 'anthropic') {
    if (fresh) await claude(llm.apiKey).models.retrieve(llm.model);
    return { vision: true };
  }
  const id = `${llm.provider} ${llm.model}`;
  const known = checked.get(id);
  if (known !== undefined && !fresh) return { vision: known };

  const ask = async (content: Block[]) =>
    (await generateText({ ...common(llm), messages: [{ role: 'user', content: toParts(content) }], maxOutputTokens: 2000 })).text;
  let vision: boolean;
  try {
    vision = /\bred\b/i.test(await ask([
      { type: 'text', text: 'What color is this picture? Answer with one word.' },
      { type: 'image', jpeg: await redSquare },
    ]));
  } catch (err) {
    const status = statusOf(err);
    const pictureRefused = status === undefined ? !isConnectionError(err) : [400, 404, 415, 422].includes(status);
    if (!pictureRefused) throw err;
    await ask([{ type: 'text', text: 'Answer with the word ok.' }]); // throws if the model does not work at all
    vision = false;
  }
  checked.set(id, vision);
  return { vision };
}

// ---------- errors ----------
const unwrap = (err: unknown) => (RetryError.isInstance(err) ? err.lastError : err);

function statusOf(raw: unknown): number | undefined {
  const err = unwrap(raw);
  if (err instanceof Anthropic.APIError) return err.status;
  return APICallError.isInstance(err) ? err.statusCode : undefined;
}

function isConnectionError(raw: unknown): boolean {
  const err = unwrap(raw);
  if (err instanceof Anthropic.APIConnectionError) return true;
  return (APICallError.isInstance(err) && err.statusCode === undefined)
    || (err instanceof Error && ['TimeoutError', 'AbortError'].includes(err.name));
}

/** The request itself was refused, so repeating it many times is pointless. */
export const isBadRequest = (err: unknown) => [400, 413, 422].includes(statusOf(err) ?? 0) && !isBadKey(err);

/** xAI and Gemini answer 400, not 401, to a wrong key. */
function isBadKey(raw: unknown): boolean {
  const err = unwrap(raw);
  const status = statusOf(err);
  return status === 401 || (status === 400 && APICallError.isInstance(err) && /api key/i.test(err.responseBody ?? ''));
}

/** A message fit for the user. Never includes the key or the raw response. */
export function describeError(err: unknown): string {
  if (err instanceof UnusableAnswer || err instanceof Declined) return `${err.message}.`;
  if (isBadKey(err)) return 'The LLM API key was rejected.';
  if (isConnectionError(err)) return 'The LLM could not be reached.';
  const status = statusOf(err);
  if (status === 402) return 'The LLM account has no credit left.';
  if (status === 403) return 'This API key is not allowed to use the selected model.';
  if (status === 404) return 'The selected model is not available to this API key.';
  if (status === 413) return 'This is more than the LLM account allows in one request. Ask about a shorter period, or use another key or model.';
  if (status === 429) return 'The LLM is rate limited, or its quota is used up. Try again shortly, or use your own key.';
  return status ? `The LLM returned an error (${status}).` : 'The LLM request failed.';
}
