'use client';

import { useLoad, type PipelineSettings, type Settings } from '@/lib/api';
import { OwnKey } from '../llm-key';
import { Assistant, Recording, Storage } from './pipeline';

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
        <OwnKey status={data.llm} />
        <Assistant {...pipeline} />
      </div>
    </>
  );
}

