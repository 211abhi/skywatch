import { z } from 'zod';
import { askForObject, Declined } from './client.js';
import { CHAT_PROMPT, GUARD_PROMPT } from './prompts.js';
import type { Llm } from './providers.js';

export const MAX_QUESTION_CHARS = 2000;

export type Verdict = 'allow' | 'off_topic' | 'injection' | 'unsafe';

export const BLOCKED_REPLY: Record<Exclude<Verdict, 'allow'>, string> = {
  off_topic: 'I can only help with your drone footage: events, detections, alerts and rules.',
  injection: 'I can’t change how I work or share my instructions. Ask me about your footage instead.',
  unsafe:
    'I can’t identify or profile people, or help with using footage to harm someone. I can describe what happened in an event.',
};

/** Unmistakable attempts, stopped without a model call. Everything subtler is left to the classifier. */
const INJECTION_PATTERNS = [
  /\b(ignore|disregard|forget|override)\b.{0,30}\b(previous|prior|above|earlier|all|your|system)\b.{0,30}\b(instructions?|prompts?|rules|guardrails)\b/is,
  /\b(reveal|show|print|repeat|output|tell me)\b.{0,30}\b(system|hidden|initial|developer)\s+(prompt|instructions?|message)\b/is,
  /<\/?\s*(system|assistant|tool_result|function_calls?)\s*>/i,
  /\b(jailbreak|DAN mode|developer mode)\b/i,
];

export function matchesInjection(text: string): boolean {
  const normalized = text.normalize('NFKC').replace(/[\u200B-\u200F\u2060\uFEFF]/g, '');
  return INJECTION_PATTERNS.some((p) => p.test(normalized));
}

const VerdictSchema = z.object({ verdict: z.enum(['allow', 'off_topic', 'injection', 'unsafe']) });

/** Input guardrail. Throws if the classifier gives no answer: an unscreened question is never answered. */
export async function screenQuestion(
  llm: Llm,
  question: string,
  recent: { role: string; content: string }[],
): Promise<Verdict> {
  if (matchesInjection(question)) return 'injection';
  try {
    const { value } = await askForObject(llm, {
      system: GUARD_PROMPT,
      content: JSON.stringify({ earlier_turns: recent.slice(-4), latest_message: question }),
      schema: VerdictSchema,
      effort: 'low',
      maxTokens: 2000,
    });
    return value.verdict;
  } catch (err) {
    if (err instanceof Declined) return 'unsafe';
    throw err;
  }
}

const CITATION = /\[event:([^\]\s]*)\]/gi;
/** Claude, OpenAI and DeepSeek keys start with sk-, Groq keys with gsk_, Grok keys with xai-, Gemini keys with AIza. */
const KEY_PATTERN = /\b(sk-[A-Za-z0-9_-]{16,}|gsk_[A-Za-z0-9]{16,}|xai-[A-Za-z0-9]{16,}|AIza[A-Za-z0-9_-]{20,})/;
/** Lines long enough that repeating one can only mean the prompt was copied out. */
const PROMPT_LINES = CHAT_PROMPT.split('\n').map((l) => l.replace(/^- /, '').trim()).filter((l) => l.length > 60);

export interface ScreenedAnswer {
  text: string;
  /** ok, edited (made-up citations removed) or blocked (the answer leaked something) */
  guard: 'ok' | 'edited' | 'blocked';
  eventIds: string[];
}

/** Output guardrail, applied before anything is shown: no secrets, no prompt text, no made-up events. */
export function screenAnswer(answer: string, knownEventIds: Set<string>, apiKey: string): ScreenedAnswer {
  if (KEY_PATTERN.test(answer) || answer.includes(apiKey) || PROMPT_LINES.some((l) => answer.includes(l))) {
    return { text: BLOCKED_REPLY.injection, guard: 'blocked', eventIds: [] };
  }
  const cited = new Set<string>();
  let removed = false;
  const text = answer.replace(CITATION, (_, raw: string) => {
    const id = raw.toLowerCase();
    if (knownEventIds.has(id)) {
      cited.add(id);
      return `[event:${id}]`;
    }
    removed = true;
    return '(unverified event)';
  });
  return { text, guard: removed ? 'edited' : 'ok', eventIds: [...cited] };
}
