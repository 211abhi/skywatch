'use client';

import { useState, type FormEvent, type MouseEvent } from 'react';
import { API, del, post, put, useLoad, type Point, type Rule, type RuleBody, type Source } from '@/lib/api';

const EMPTY: RuleBody = { name: '', enabled: true, source_id: null, label: 'person', zone: null, time_from: null, time_to: null, min_stay_s: 0 };

function describe(r: Rule, sources: Source[]): string {
  const source = r.source_id ? (sources.find((s) => s.id === r.source_id)?.name ?? 'a source') : 'any source';
  return [
    `${r.label ?? 'Any object'} at ${source}`,
    r.zone && 'inside the drawn zone',
    r.time_from && `between ${r.time_from} and ${r.time_to}`,
    r.min_stay_s > 0 && `staying ${r.min_stay_s} s or longer`,
  ].filter(Boolean).join(', ');
}

export default function Rules() {
  const rules = useLoad<Rule[]>('/rules');
  const sources = useLoad<Source[]>('/sources');
  const labels = useLoad<string[]>('/labels');
  const [editing, setEditing] = useState<Rule | RuleBody | null>(null);
  const [error, setError] = useState('');

  const act = async (fn: () => Promise<unknown>) => {
    setError('');
    try {
      await fn();
      await rules.reload();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  return (
    <>
      <div className="head">
        <h1>Alert rules</h1>
        {!editing && <button className="primary" onClick={() => setEditing(EMPTY)}>New rule</button>}
      </div>
      {(error || rules.error) && <p className="error">{error || rules.error}</p>}
      {editing && (
        <RuleForm
          key={'id' in editing ? editing.id : 'new'} initial={editing} sources={sources.data ?? []} labels={labels.data ?? []}
          onClose={() => setEditing(null)} onSaved={() => { setEditing(null); void rules.reload(); }}
        />
      )}
      {rules.data?.length === 0 && !editing && (
        <p className="empty">Without rules, events are still recorded but nobody is alerted. A rule can look for an object, in a zone, at certain hours, for a minimum time.</p>
      )}
      <div className="stack">
        {rules.data?.map((r) => (
          <div className="sheet row between" key={r.id}>
            <div>
              <strong>{r.name}</strong>
              <p className="muted">{describe(r, sources.data ?? [])}</p>
            </div>
            <div className="row">
              <label className="check">
                <input type="checkbox" checked={r.enabled} onChange={(e) => { const { id, ...body } = r; void act(() => put(`/rules/${id}`, { ...body, enabled: e.target.checked })); }} />
                On
              </label>
              <button className="quiet" onClick={() => setEditing(r)}>Edit</button>
              <button className="quiet danger" onClick={() => confirm(`Delete the rule “${r.name}”? Past alerts are kept.`) && act(() => del(`/rules/${r.id}`))}>Delete</button>
            </div>
          </div>
        ))}
      </div>
    </>
  );
}

function RuleForm({ initial, sources, labels, onClose, onSaved }: {
  initial: Rule | RuleBody; sources: Source[]; labels: string[]; onClose: () => void; onSaved: () => void;
}) {
  const [r, setR] = useState<RuleBody>(initial);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const set = (change: Partial<RuleBody>) => setR((old) => ({ ...old, ...change }));

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (r.zone && r.zone.length < 3) return setError('A zone needs at least 3 points. Add more or clear it.');
    setBusy(true);
    try {
      if ('id' in initial) await put(`/rules/${initial.id}`, r);
      else await post('/rules', r);
      onSaved();
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };

  return (
    <form className="sheet form" style={{ marginBottom: 20 }} onSubmit={submit}>
      <div className="cols">
        <label>Name<input required maxLength={80} value={r.name} placeholder="Person at the gate at night" onChange={(e) => set({ name: e.target.value })} /></label>
        <label>
          Object
          <select value={r.label ?? ''} onChange={(e) => set({ label: e.target.value || null })}>
            <option value="">Any object</option>
            {labels.map((l) => <option key={l}>{l}</option>)}
          </select>
        </label>
        <label>
          Source
          <select value={r.source_id ?? ''} onChange={(e) => set({ source_id: e.target.value || null, zone: null })}>
            <option value="">Any source</option>
            {sources.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
        </label>
        <label>Minimum stay in seconds<input type="number" min={0} max={3600} step="any" value={r.min_stay_s} onChange={(e) => set({ min_stay_s: Number(e.target.value) })} /></label>
      </div>
      <div className="row">
        <label className="check">
          <input type="checkbox" checked={r.time_from !== null} onChange={(e) => set(e.target.checked ? { time_from: '22:00', time_to: '06:00' } : { time_from: null, time_to: null })} />
          Only at certain hours
        </label>
        {r.time_from !== null && (
          <>
            <input type="time" aria-label="From" required value={r.time_from} onChange={(e) => set({ time_from: e.target.value })} />
            to
            <input type="time" aria-label="To" required value={r.time_to ?? ''} onChange={(e) => set({ time_to: e.target.value })} />
          </>
        )}
      </div>
      {r.source_id ? (
        <ZoneEditor sourceId={r.source_id} zone={r.zone} onChange={(zone) => set({ zone })} />
      ) : (
        <p className="small muted">Choose a source to limit the rule to a zone of its picture.</p>
      )}
      {error && <p className="error">{error}</p>}
      <div className="row">
        <button className="primary" disabled={busy}>Save rule</button>
        <button type="button" onClick={onClose}>Cancel</button>
      </div>
    </form>
  );
}

function ZoneEditor({ sourceId, zone, onChange }: { sourceId: string; zone: Point[] | null; onChange: (z: Point[] | null) => void }) {
  const [missing, setMissing] = useState(false);
  const [src] = useState(() => `${API}/sources/${sourceId}/latest.jpg?${Date.now()}`);
  const points = zone ?? [];
  const add = (e: MouseEvent<HTMLDivElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    onChange([...points, [(e.clientX - box.left) / box.width, (e.clientY - box.top) / box.height]]);
  };
  if (missing) return <p className="small muted">A zone can be drawn once this source has a frame.</p>;
  return (
    <div className="field">
      <span>Zone: {points.length ? `${points.length} points` : 'whole picture. Click the corners of an area to limit it.'}</span>
      <div className="zone" onClick={add} style={{ maxWidth: 720 }}>
        <img src={src} alt="Latest frame, click to add zone corners" onError={() => setMissing(true)} />
        <svg viewBox="0 0 1 1" preserveAspectRatio="none" aria-hidden><polygon points={points.map((p) => p.join(',')).join(' ')} /></svg>
        {points.map(([x, y], i) => <i key={i} style={{ left: `${x * 100}%`, top: `${y * 100}%` }} />)}
      </div>
      {points.length > 0 && (
        <div className="row">
          <button type="button" className="quiet" onClick={() => onChange(points.length > 1 ? points.slice(0, -1) : null)}>Undo last point</button>
          <button type="button" className="quiet" onClick={() => onChange(null)}>Clear zone</button>
        </div>
      )}
      <span className="small muted">An object is in the zone when the bottom center of its box is.</span>
    </div>
  );
}
