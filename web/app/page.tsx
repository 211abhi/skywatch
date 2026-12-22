'use client';

import Link from 'next/link';
import { useEffect, useState, type FormEvent } from 'react';
import { API, del, formatTime, frameUrl, post, postForm, uploadInParts, useLoad, usePush, place, videoDetails, type Alert, type Settings, type Source } from '@/lib/api';
import { LiveHelp, SendHelp } from './live-help';

const STATUS: Record<string, string> = {
  starting: 'Starting', running: 'Running', reconnecting: 'Reconnecting', done: 'Processed', error: 'Failed', stopped: 'Stopped',
};
const active = (s: Source) => ['starting', 'running', 'reconnecting'].includes(s.status);

export default function Monitor() {
  const sources = useLoad<Source[]>('/sources');
  const alerts = useLoad<Alert[]>('/alerts');
  const settings = useLoad<Settings>('/settings');
  const stats = useLoad<{ watching: number; events: number; alerts: number }>('/stats');
  const [adding, setAdding] = useState(false);
  const [fresh, setFresh] = useState<Set<string>>(new Set());

  usePush((p) => {
    void stats.reload();
    if (p.type === 'source' || (p.type === 'connection' && p.data)) void sources.reload();
    if (p.type === 'connection' && p.data) void alerts.reload();
    if (p.type === 'alert') {
      setFresh((f) => new Set(f).add(p.data.id));
      void alerts.reload();
    }
  });

  return (
    <>
      <div className="head">
        <h1>Every change, <em>on record</em></h1>
        <div className="row">
          <LiveHelp />
          <button className="primary" onClick={() => setAdding((a) => !a)}>{adding ? 'Close' : 'Add video source'}</button>
        </div>
      </div>
      {adding && <AddSource onDone={() => { setAdding(false); void sources.reload(); }} />}
      <dl className="stats">
        {([['watching', 'Sources being watched'], ['events', 'Events recorded'], ['alerts', 'Alerts raised']] as const).map(([key, name]) => (
          <div key={key}><dt>{name}</dt><dd>{stats.data?.[key].toLocaleString() ?? '–'}</dd></div>
        ))}
      </dl>
      <div className="monitor">
        <section>
          {sources.error && <p className="error">{sources.error}</p>}
          {sources.data?.length === 0 && !adding && (
            <p className="empty">No video yet. Add a live stream or upload a recording, and events will appear as soon as something in the view changes.</p>
          )}
          <div className="sources">
            {sources.data?.map((s) => <SourceCard key={s.id} source={s} timezone={settings.data?.pipeline.timezone} reload={sources.reload} />)}
          </div>
        </section>
        <aside className="sheet">
          <h2>Alerts</h2>
          {alerts.data?.length === 0 && (
            <p className="muted">No alerts yet. They come from your <Link href="/rules">alert rules</Link>.</p>
          )}
          <ul className="alerts">
            {alerts.data?.slice(0, 15).map((a) => (
              <li key={a.id} className={fresh.has(a.id) ? 'fresh' : undefined}>
                <Link href={`/events/${a.event_id}`}>
                  {a.frame_id ? <img src={frameUrl(a.frame_id)} alt="" loading="lazy" /> : <span className="noimg" />}
                  <span>
                    <strong>{a.rule_name}</strong>
                    <br />
                    <span className="small muted num">{a.label}, {a.source_name}<br />{formatTime(a.ts, settings.data?.pipeline.timezone)}</span>
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </aside>
      </div>
    </>
  );
}

function SourceCard({ source: s, timezone, reload }: { source: Source; timezone?: string; reload: () => void }) {
  const [tick, setTick] = useState(0);
  const [hasImage, setHasImage] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const isActive = active(s);

  useEffect(() => {
    if (!isActive) return;
    const t = setInterval(() => { setTick((n) => n + 1); setHasImage(true); }, 1000);
    return () => clearInterval(t);
  }, [isActive]);

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError('');
    try {
      await fn();
    } catch (err) {
      setError((err as Error).message);
    }
    setBusy(false);
    reload();
  };

  return (
    <article className="source">
      {hasImage ? (
        <img className="view" src={`${API}/sources/${s.id}/latest.jpg?${s.status}${tick}`} alt={`Latest frame from ${s.name}`} onError={() => setHasImage(false)} />
      ) : (
        <div className="view">No frames yet</div>
      )}
      <strong className={`badge ${isActive ? 'on' : s.status === 'error' ? 'bad' : ''}`}>{s.name}</strong>
      <div className="body">
        {s.kind === 'upload' && (
          <p className="details">
            {s.recording_start && <span>Starts {formatTime(s.recording_start, timezone)}</span>}
            {s.video_info && place(s.video_info) && <span>Filmed at {place(s.video_info)}</span>}
            {s.video_info && videoDetails(s.video_info).map((d) => <span key={d}>{d}</span>)}
          </p>
        )}
        {(s.error || error) && <p className="small error">{error || s.error}</p>}
        <div className="row">
          <span className="small muted" style={{ marginRight: 'auto' }}>{s.kind === 'live' ? 'Live' : 'Upload'}, {(STATUS[s.status] ?? s.status).toLowerCase()}</span>
          {s.ingest_path && <SendHelp path={s.ingest_path} name={s.name} />}
          {isActive ? (
            <button className="quiet" disabled={busy} onClick={() => act(() => post(`/sources/${s.id}/stop`))}>Stop</button>
          ) : (s.kind === 'live' || s.has_video) && (
            <button
              className="quiet" disabled={busy}
              onClick={() => {
                if (s.kind === 'live' || confirm('Process this video again? Its current events, alerts and summaries are replaced.')) void act(() => post(`/sources/${s.id}/restart`));
              }}
            >
              {s.kind === 'live' ? 'Start' : 'Process again'}
            </button>
          )}
          <button
            className="quiet danger" disabled={busy}
            onClick={() => confirm(`Delete “${s.name}” with all its frames, events and alerts?`) && act(() => del(`/sources/${s.id}`))}
          >
            Delete
          </button>
        </div>
      </div>
    </article>
  );
}

function AddSource({ onDone }: { onDone: () => void }) {
  const [kind, setKind] = useState<'upload' | 'live' | 'push'>('upload');
  const [start, setStart] = useState('');
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState('');

  // Leaving the page would stop the upload.
  const uploading = kind === 'upload' && progress !== null;
  useEffect(() => {
    if (!uploading) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [uploading]);

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    setError('');
    setProgress(0);
    try {
      if (kind === 'push') {
        await post('/sources/push', { name: form.get('name') });
      } else if (kind === 'live') {
        await post('/sources/live', { name: form.get('name'), url: form.get('url') });
      } else {
        const body = new FormData();
        body.set('name', form.get('name') as string);
        const video = form.get('video') as File;
        if (start) body.set('recordingStart', new Date(start).toISOString());
        body.set('fileModified', new Date(video.lastModified).toISOString());
        const telemetry = form.get('telemetry') as File;
        if (telemetry.size) body.set('telemetry', telemetry);
        body.set('uploadId', await uploadInParts(video, setProgress));
        await postForm('/sources/upload', body);
      }
      onDone();
    } catch (err) {
      setError((err as Error).message);
      setProgress(null);
    }
  };

  return (
    <form className="sheet form" style={{ marginBottom: 24 }} onSubmit={submit}>
      <div className="row">
        <label className="check"><input type="radio" checked={kind === 'upload'} onChange={() => setKind('upload')} /> Upload a recording</label>
        <label className="check"><input type="radio" checked={kind === 'live'} onChange={() => setKind('live')} /> Connect a live stream</label>
        <label className="check"><input type="radio" checked={kind === 'push'} onChange={() => setKind('push')} /> Send a live stream from my network</label>
      </div>
      <div className="cols">
        <label>Name<input name="name" required maxLength={80} placeholder="North gate" /></label>
        {kind === 'live' ? (
          <label>Stream address<input name="url" required placeholder="rtsp://192.168.1.20:554/stream" /></label>
        ) : kind === 'upload' && (
          <>
            <label>
              Video file
              <input name="video" type="file" accept="video/*,.mkv,.ts" required />
            </label>
            <label>Recording started at (optional)<input type="datetime-local" step={1} value={start} onChange={(e) => setStart(e.target.value)} /></label>
            <label>Telemetry (optional, .csv or DJI .srt)<input name="telemetry" type="file" accept=".csv,.srt" /></label>
          </>
        )}
      </div>
      <p className="small muted">
        {kind === 'upload'
          ? 'Leave the start empty to use the date stored in the video, or the date of the file if it has none. Event times are the start plus the position in the video. The camera should hold one fixed view.'
          : kind === 'push'
          ? 'For cameras this server can’t reach. A computer near the camera sends the video a few seconds at a time. Its card then shows the command to run there. The camera should hold one fixed view.'
          : 'The first frame becomes the background, so start while the view is clear. The camera should hold one fixed view.'}
      </p>
      {error && <p className="error">{error}</p>}
      <div className="row">
        <button className="primary" disabled={progress !== null}>{{ live: 'Connect', push: 'Create', upload: 'Upload and process' }[kind]}</button>
        {progress !== null && kind === 'upload' && <span className="num">{progress < 1 ? `${Math.floor(progress * 100)}% uploaded` : 'Finishing…'}</span>}
      </div>
    </form>
  );
}
