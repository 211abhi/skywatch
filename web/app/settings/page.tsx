'use client';

import { useEffect, useState } from 'react';
import { del, get, put, useLoad, type LlmStatus, type PipelineSettings, type Settings } from '@/lib/api';
import { Assistant, Message, Recording, Storage, type Note } from './pipeline';

export default function SettingsPage() {
  const { data, error, setData } = useLoad<Settings>('/settings');
  if (error) return <p className="error">{error}</p>;
  if (!data) return <p className="muted">Loading…</p>;
  const pipeline = { initial: data.pipeline, onSaved: (p: PipelineSettings) => setData({ ...data, pipeline: p }) };
  return (
    <>
      <div className="head"><h1>Settings</h1></div>
      <div className="stack" style={{ maxWidth: 720 }}>
        <Recording {...pipeline} />
        <Storage {...pipeline} />
        <Llm status={data.llm} onSaved={(llm) => setData({ ...data, llm })} />
        <Assistant {...pipeline} />
      </div>
    </>
  );
}

const OTHER = '(other)';

function Llm({ status, onSaved }: { status: LlmStatus; onSaved: (s: LlmStatus) => void }) {
  const [id, setId] = useState(status.provider);
  const provider = status.providers.find((p) => p.id === id)!;
  const [model, setModel] = useState(status.model ?? '');
  const [typing, setTyping] = useState(false);
  const [key, setKey] = useState('');
  const [found, setFound] = useState<string[]>([]);
  const [note, setNote] = useState<Note>(null);
  const [busy, setBusy] = useState(false);
  const active = status.providers.find((p) => p.id === status.provider)!;

  // Ask the provider what this key can use, so new models show up without an update of this app.
  useEffect(() => {
    let current = true;
    setFound([]);
    if (provider.source !== 'none') {
      get<string[]>(`/settings/llm/models/${id}`).then((list) => current && setFound(list), () => {});
    }
    return () => void (current = false);
  }, [id, provider.source, provider.keyHint]);

  const suggested = [...new Set([...(id === status.provider && status.model ? [status.model] : []), ...provider.models])];
  const others = found.filter((m) => !suggested.includes(m));
  const listed = suggested.includes(model) || others.includes(model);
  const typed = typing || (suggested.length === 0 && others.length === 0);

  const choose = (next: string) => {
    setId(next);
    setModel(next === status.provider ? status.model ?? '' : status.providers.find((p) => p.id === next)!.models[0] ?? '');
    setTyping(false);
    setKey('');
    setNote(null);
  };
  const run = async (fn: () => Promise<LlmStatus>, done: (s: LlmStatus & { vision?: boolean }) => string) => {
    setBusy(true);
    setNote(null);
    try {
      const saved = await fn();
      onSaved(saved);
      setKey('');
      setNote({ good: true, text: done(saved) });
    } catch (err) {
      setNote({ good: false, text: (err as Error).message });
    }
    setBusy(false);
  };

  return (
    <form
      className="sheet form"
      onSubmit={(e) => {
        e.preventDefault();
        void run(
          () => put('/settings/llm', { provider: id, model: model.trim(), ...(key.trim() && { apiKey: key.trim() }) }),
          (s) => s.vision === false
            ? 'Saved and in use. This model can’t see images, so summaries and answers rely on what the detector found.'
            : 'Saved and in use.',
        );
      }}
    >
      <h2 style={{ margin: 0 }}>LLM</h2>
      <p>
        {status.ready
          ? <>In use: <strong>{status.model}</strong> from {active.name}.</>
          : 'No LLM is ready. Recording and alerts work without one; summaries and chat need it.'}
      </p>
      <div className="cols">
        <label>
          Provider
          <select value={id} onChange={(e) => choose(e.target.value)}>
            {status.providers.map((p) => <option key={p.id} value={p.id}>{p.name}{p.source === 'none' ? '' : ' (key set)'}</option>)}
          </select>
        </label>
        <label>
          Model for summaries and chat
          {typed ? (
            <input required maxLength={200} value={model} placeholder="Model ID" onChange={(e) => setModel(e.target.value)} />
          ) : (
            <select value={model} onChange={(e) => (e.target.value === OTHER ? (setTyping(true), setModel('')) : setModel(e.target.value))}>
              {!listed && <option value={model}>{model || 'Choose a model'}</option>}
              <optgroup label="Suggested">{suggested.map((m) => <option key={m}>{m}</option>)}</optgroup>
              {others.length > 0 && <optgroup label="Also available to this key">{others.map((m) => <option key={m}>{m}</option>)}</optgroup>}
              <option value={OTHER}>Type a model ID…</option>
            </select>
          )}
        </label>
      </div>
      <label>
        {provider.source === 'none' ? 'API key' : 'Replace the API key (optional)'}
        <input type="password" autoComplete="off" value={key} required={provider.source === 'none'} onChange={(e) => setKey(e.target.value)} />
        <span className="small muted">
          {provider.source === 'env' && `Using the deployed key ending in ${provider.keyHint}.`}
          {provider.source === 'webapp' && `Using the key saved here, ending in ${provider.keyHint}.`}
          {provider.source === 'none' && 'Tested first, then stored encrypted. It is never shown again.'}
        </span>
      </label>
      <p className="small muted">Frames and questions are sent to the provider you choose. Chat questions are screened by {provider.guardModel}.</p>
      <div className="row">
        <button className="primary" disabled={busy || !model.trim()}>{busy ? 'Testing…' : 'Test and use'}</button>
        {provider.source === 'webapp' && (
          <button type="button" disabled={busy} onClick={() => run(() => del(`/settings/llm/key/${id}`) as Promise<LlmStatus>, () => 'Saved key removed.')}>
            {provider.envKeyAvailable ? 'Go back to the deployed key' : 'Remove key'}
          </button>
        )}
        <Message note={note} />
      </div>
    </form>
  );
}
