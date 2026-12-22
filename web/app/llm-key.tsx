'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { post, saveOwnLlm, useOwnLlm, type LlmStatus } from '@/lib/api';

const OTHER = '(other)';

/** Lets a visitor use their own API key and model. Both stay in this browser. */
export function OwnKey({ status, onSaved }: { status: LlmStatus; onSaved?: () => void }) {
  const own = useOwnLlm();
  const [id, setId] = useState(status.providers[0]!.id);
  const provider = status.providers.find((p) => p.id === id)!;
  const [model, setModel] = useState(provider.models[0] ?? '');
  const [typing, setTyping] = useState(false);
  const [key, setKey] = useState('');
  const [found, setFound] = useState<string[]>([]);
  const [note, setNote] = useState<{ good: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!own || !status.providers.some((p) => p.id === own.provider)) return;
    setId(own.provider);
    setModel(own.model);
  }, [own, status.providers]);

  const usable = key.trim() || (own?.provider === id ? own.key : '');
  // Ask the provider what this key can use, so new models show up without an update of this app.
  useEffect(() => {
    let current = true;
    setFound([]);
    const wait = setTimeout(() => {
      if (usable.length >= 20) post<string[]>('/llm/models', { provider: id, apiKey: usable }).then((list) => current && setFound(list), () => {});
    }, 600);
    return () => {
      current = false;
      clearTimeout(wait);
    };
  }, [id, usable]);

  const others = found.filter((m) => !provider.models.includes(m));
  const listed = provider.models.includes(model) || others.includes(model);
  const typed = typing || (provider.models.length === 0 && others.length === 0);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setNote(null);
    try {
      const { vision } = await post<{ vision: boolean }>('/llm/check', { provider: id, model: model.trim(), apiKey: usable });
      saveOwnLlm({ provider: id, name: provider.name, model: model.trim(), key: usable });
      setKey('');
      setNote({ good: true, text: vision ? 'Works. Now in use in this browser.' : 'Works, and is now in use. This model can’t see images, so it relies on what the detector found.' });
      onSaved?.();
    } catch (err) {
      setNote({ good: false, text: (err as Error).message });
    }
    setBusy(false);
  };

  return (
    <form className="sheet form" onSubmit={submit}>
      <h2 style={{ margin: 0 }}>Your LLM key</h2>
      <p>
        {own ? <>Your questions use <strong>{own.model}</strong> with your own {own.name} key.</>
          : status.ready ? <>Your questions use <strong>{status.model}</strong> from {status.name}, which everyone here shares. You can use your own key instead.</>
          : 'Questions need an LLM. Choose a provider and model, and enter your API key for it.'}
      </p>
      <div className="cols">
        <label>
          Provider
          <select
            value={id}
            onChange={(e) => {
              setId(e.target.value);
              setModel(status.providers.find((p) => p.id === e.target.value)!.models[0] ?? '');
              setTyping(false);
              setKey('');
              setNote(null);
            }}
          >
            {status.providers.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>
        <label>
          Model
          {typed ? (
            <input required maxLength={200} value={model} placeholder="Model ID" onChange={(e) => setModel(e.target.value)} />
          ) : (
            <select value={model} onChange={(e) => (e.target.value === OTHER ? (setTyping(true), setModel('')) : setModel(e.target.value))}>
              {!listed && <option value={model}>{model || 'Choose a model'}</option>}
              <optgroup label="Suggested">{provider.models.map((m) => <option key={m}>{m}</option>)}</optgroup>
              {others.length > 0 && <optgroup label="Also available to this key">{others.map((m) => <option key={m}>{m}</option>)}</optgroup>}
              <option value={OTHER}>Type a model ID…</option>
            </select>
          )}
        </label>
      </div>
      <label>
        API key
        <input
          type="password" autoComplete="off" value={key} required={!usable}
          placeholder={own?.provider === id ? `Saved in this browser, ending in ${own.key.slice(-4)}` : undefined}
          onChange={(e) => setKey(e.target.value)}
        />
        <span className="small muted">
          Kept in this browser only. It is sent along with your own questions and the summaries you ask for, and the server never stores it.
          Don’t save it on a shared computer.
        </span>
      </label>
      <p className="small muted">Frames and questions go to the provider you choose. Questions are screened by {provider.guardModel}.</p>
      <div className="row">
        <button className="primary" disabled={busy || !model.trim()}>{busy ? 'Testing…' : 'Test and use'}</button>
        {own && <button type="button" disabled={busy} onClick={() => { saveOwnLlm(null); setNote({ good: true, text: 'Your key was removed from this browser.' }); }}>Remove my key</button>}
        {note && <span role="status" className={note.good ? 'good' : 'error'}>{note.text}</span>}
      </div>
    </form>
  );
}
