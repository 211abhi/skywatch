'use client';

import Link from 'next/link';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { call, del, get, llmHeaders, post, useLoad, useOwnLlm, type ChatMessage, type ChatSession, type Settings } from '@/lib/api';
import { OwnKey } from '../llm-key';
import { Answer } from './answer';

const EXAMPLES = ['What happened in the last 24 hours?', 'Which events had a person in them?', 'Which alerts fired most often this week?'];
const NOTES: Record<string, string> = {
  edited: 'A reference to an event that does not exist was removed. Check this answer against the events.',
  blocked: 'The original answer was withheld by a safety check.',
};

/** The chat to come back to after visiting another page or reloading. */
const LAST = 'skywatch.chat';
const remember = (id: string | null) => {
  try {
    if (id) localStorage.setItem(LAST, id);
    else localStorage.removeItem(LAST);
  } catch {} // storage can be switched off; then the newest chat is not reopened
};
const remembered = () => {
  try {
    return localStorage.getItem(LAST);
  } catch {
    return null;
  }
};

export default function Chat() {
  const sessions = useLoad<ChatSession[]>('/chat/sessions');
  const settings = useLoad<Settings>('/settings');
  const own = useOwnLlm();
  const [current, setCurrent] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [draft, setDraft] = useState('');
  const [step, setStep] = useState<string | null>(null);
  const [error, setError] = useState('');
  const bottom = useRef<HTMLDivElement>(null);
  const shown = useRef<string | null>(null);
  const running = useRef<AbortController | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  useEffect(() => {
    void bottom.current?.scrollIntoView({ block: 'nearest' }); // returns a promise in newer browsers
  }, [messages, step]);

  /** Shows a chat as the server has it, and keeps looking while an answer is being written there. */
  const show = async (id: string): Promise<ChatMessage[]> => {
    clearTimeout(timer.current);
    const loaded = await get<ChatMessage[]>(`/chat/sessions/${id}/messages`);
    if (shown.current !== id) return loaded;
    setMessages(loaded);
    const pending = loaded.some((m) => m.guard === 'pending');
    setStep(pending ? 'Still working on the answer' : null);
    if (pending) timer.current = setTimeout(() => show(id).catch((err: Error) => setError(err.message)), 2000);
    return loaded;
  };

  const open = async (id: string | null) => {
    running.current?.abort(); // stops listening only; the server finishes the answer
    clearTimeout(timer.current);
    shown.current = id;
    remember(id);
    setCurrent(id);
    setMessages([]);
    setError('');
    setStep(null);
    if (!id) return;
    try {
      await show(id);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const restored = useRef(false);
  useEffect(() => {
    if (restored.current || !sessions.data) return;
    restored.current = true;
    const last = remembered();
    if (last && !shown.current && sessions.data.some((s) => s.id === last)) void open(last);
  }, [sessions.data]);
  useEffect(() => () => {
    shown.current = null;
    running.current?.abort();
    clearTimeout(timer.current);
  }, []);

  const ask = async (question: string) => {
    if (!question.trim() || step) return;
    const abort = new AbortController();
    running.current = abort;
    setError('');
    setStep('Sending');
    setDraft('');
    const pending: ChatMessage = { id: -Date.now(), role: 'user', content: question, guard: 'ok', event_ids: [] };
    setMessages((m) => [...m, pending]);
    let id = current;
    try {
      if (!id) {
        id = (await post<ChatSession>('/chat/sessions')).id;
        if (abort.signal.aborted) return;
        shown.current = id;
        remember(id);
        setCurrent(id);
      }
      const res = await call(`/chat/sessions/${id}/messages`, {
        method: 'POST', headers: { 'content-type': 'application/json', ...llmHeaders() }, body: JSON.stringify({ question }), signal: abort.signal,
      });
      if (!res.ok || !res.body) throw new Error((await res.json().catch(() => null))?.error ?? 'The question could not be sent.');
      void sessions.reload();
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = '';
      let answered = false;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += value;
        let cut: number;
        while ((cut = buffer.indexOf('\n\n')) >= 0) {
          const match = /^event: (.+)\ndata: (.+)$/.exec(buffer.slice(0, cut));
          buffer = buffer.slice(cut + 2);
          if (!match) continue;
          const data = JSON.parse(match[2]!);
          if (match[1] === 'step') setStep(data.text);
          if (match[1] === 'error') throw new Error(data.error);
          if (match[1] === 'answer') {
            answered = true;
            setMessages((m) => [...m, data]);
          }
        }
      }
      if (!answered) throw new Error('The connection closed before the answer arrived.');
      setStep(null);
    } catch (err) {
      if (abort.signal.aborted) return;
      setStep(null);
      setError((err as Error).message);
      // Usually the server has the question. If it never got there, give the text back.
      const stored = id ? await show(id).catch(() => null) : null;
      if (stored?.findLast((m) => m.role === 'user')?.content !== question.trim()) {
        setMessages((m) => m.filter((x) => x !== pending));
        setDraft(question);
      }
    }
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    void ask(draft);
  };
  const llm = settings.data?.llm;
  const noKey = !own && llm?.ready === false;

  return (
    <div className="chat">
      <div className="sessions">
        <button onClick={() => open(null)} style={{ marginBottom: 8 }}>New chat</button>
        {sessions.data?.map((s) => (
          <div key={s.id}>
            <button className="open" aria-current={s.id === current || undefined} onClick={() => open(s.id)}>{s.title}</button>
            <button
              className="quiet danger" aria-label={`Delete chat ${s.title}`}
              onClick={async () => {
                if (!confirm(`Delete the chat “${s.title}”?`)) return;
                await del(`/chat/sessions/${s.id}`).catch((err: Error) => setError(err.message));
                if (s.id === current) void open(null);
                void sessions.reload();
              }}
            >
              ×
            </button>
          </div>
        ))}
      </div>
      <div className="talk">
        <div className="messages">
          {messages.length === 0 && (
            <>
              <h1>Ask about your <em>footage</em></h1>
              {!noKey && (
                <div className="examples">{EXAMPLES.map((q) => <button key={q} onClick={() => ask(q)}>{q}</button>)}</div>
              )}
            </>
          )}
          {noKey && llm && <OwnKey status={llm} />}
          {messages.map((m) => (
            <div key={m.id} className={`msg ${m.role}`}>
              {m.role === 'assistant' ? <Answer text={m.content} /> : m.content}
              {m.role === 'assistant' && NOTES[m.guard] && <span className="note">{NOTES[m.guard]}</span>}
              {m.guard === 'failed' && (
                <span className="note">Not answered. <button className="quiet" disabled={!!step} onClick={() => ask(m.content)}>Ask again</button></span>
              )}
            </div>
          ))}
          {step && <p className="muted" role="status">{step}…</p>}
          {error && <p className="error" role="alert">{error}</p>}
          <div ref={bottom} />
        </div>
        <form className="ask" onSubmit={submit}>
          <textarea
            aria-label="Question" maxLength={2000} value={draft} placeholder="Was anyone at the gate after midnight?"
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void ask(draft);
              }
            }}
          />
          <button className="primary" disabled={!draft.trim() || !!step || noKey}>Ask</button>
        </form>
        {(own || llm?.ready) && (
          <p className="small muted">
            Answered by {own?.model ?? llm?.model} with {own ? 'your own key' : 'the key everyone here shares'}. <Link href="/settings">{own ? 'Change' : 'Use your own key'}</Link>
          </p>
        )}
      </div>
    </div>
  );
}
