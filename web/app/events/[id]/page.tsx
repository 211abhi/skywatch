'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useEffect, useState } from 'react';
import { duration, formatTime, frameUrl, place, summarize, videoDetails, useLoad, useOwnLlm, usePush, type EventDetail, type Settings } from '@/lib/api';

const CLOSED: Record<string, string> = {
  quiet: 'the view went quiet', max_length: 'it reached the longest length set in Settings', source_ended: 'the source ended or was stopped',
};

export default function EventPage() {
  const { id } = useParams<{ id: string }>();
  const { data: event, error, reload } = useLoad<EventDetail>(`/events/${id}`);
  const settings = useLoad<Settings>('/settings');
  const own = useOwnLlm();
  usePush((p) => {
    if ((p.type === 'event' && p.data.eventId === id) || (p.type === 'alert' && p.data.event_id === id)) void reload();
  });

  if (error) return <p className="error">{error}</p>;
  if (!event) return <p className="muted">Loading…</p>;
  const tz = settings.data?.pipeline.timezone;
  const position = event.frames.find((f) => f.lat !== null);

  return (
    <>
      <div className="head">
        <div>
          <Link href="/events" className="small">All events</Link>
          <h1>{event.title ?? 'Event'}</h1>
          <p className="muted num">{event.source_name}, {formatTime(event.started_at, tz)}, {duration(event.started_at, event.ended_at)}</p>
        </div>
        {event.severity && <span className={`tag ${event.severity}`}>{event.severity} severity</span>}
      </div>
      <div className="detail">
        <Player event={event} timezone={tz} />
        <div className="stack">
          <section className="sheet">
            <h2>Summary</h2>
            {event.summary ? (
              <>
                <p>{event.summary}</p>
                {!!event.observations?.length && <ul style={{ paddingLeft: 18, margin: '10px 0' }}>{event.observations.map((o, i) => <li key={i}>{o}</li>)}</ul>}
                <p className="small muted">Written by {event.model}. Check it against the frames.</p>
                <Rewrite event={event} model={own?.model ?? settings.data?.llm.model ?? null} onStarted={reload} />
              </>
            ) : (
              <SummaryState event={event} shared={settings.data?.llm.ready !== false} own={!!own} onStarted={reload} />
            )}
          </section>
          <section className="sheet">
            <h2>Alerts</h2>
            {event.alerts.length === 0 && <p className="muted">No rule matched this event.</p>}
            {event.alerts.map((a) => (
              <p key={a.id}><strong>{a.rule_name}</strong><br /><span className="small muted num">{a.label}, {formatTime(a.ts, tz)}</span></p>
            ))}
          </section>
          <section className="sheet small">
            <p>{event.frames.length} frames{event.close_reason && `. Ended because ${CLOSED[event.close_reason] ?? event.close_reason}.`}</p>
            {event.video_info && <p className="details">{!position && place(event.video_info) && <span>Filmed at {place(event.video_info)}</span>}{videoDetails(event.video_info).map((d) => <span key={d}>{d}</span>)}</p>}
            {position && <p className="num">Drone at {position.lat!.toFixed(5)}, {position.lon?.toFixed(5)}{position.alt !== null && `, ${position.alt.toFixed(0)} m`}</p>}
          </section>
        </div>
      </div>
    </>
  );
}

function Rewrite({ event, model, onStarted }: { event: EventDetail; model: string | null; onStarted: () => void }) {
  const [error, setError] = useState('');
  if (event.job_status === 'queued' || event.job_status === 'running') return <p className="small muted" role="status">Writing it again… {event.job_error}</p>;
  if (!model) return null;
  const start = () => summarize(event.id).then(onStarted, (err: Error) => setError(err.message));
  return (
    <>
      <button className="quiet" onClick={start}>Write again with {model}</button>
      {event.job_status === 'failed' && <p className="error">The new summary failed. {event.job_error}</p>}
      {error && <p className="error" role="alert">{error}</p>}
    </>
  );
}

function SummaryState({ event, shared, own, onStarted }: { event: EventDetail; shared: boolean; own: boolean; onStarted: () => void }) {
  const [error, setError] = useState('');
  const write = (text: string) => (
    <button className="quiet" onClick={() => summarize(event.id).then(onStarted, (err: Error) => setError(err.message))}>{text}</button>
  );
  if (!event.ended_at) return <p className="muted">Written once the event ends.</p>;
  if (event.job_status === 'running') return <p className="muted">Being written…</p>;
  if (!shared && !own) return <p className="muted">Summaries need an LLM. <Link href="/settings">Enter your API key and model</Link>.</p>;
  if (error) return <p className="error" role="alert">{error}</p>;
  if (!event.job_status) return <><p className="muted">Not written, because of your settings.</p>{write('Write a summary')}</>;
  if (event.job_status === 'failed') return <><p className="error">No summary. {event.job_error}</p>{write('Try again')}</>;
  if (event.job_error || !shared) return <><p className="muted">Not written yet{shared && ', it will be tried again'}. {event.job_error}</p>{own && write('Write it with my key')}</>;
  return <p className="muted">Being written…</p>;
}

function Player({ event, timezone }: { event: EventDetail; timezone?: string }) {
  const frames = event.frames.filter((f) => f.has_image);
  const firstAlert = Math.max(0, frames.findIndex((f) => f.id === event.alerts[0]?.frame_id));
  const [index, setIndex] = useState(firstAlert);
  const [playing, setPlaying] = useState(false);
  const count = frames.length;

  // Only advance when the next picture has loaded, so a slow connection plays slowly instead of blank.
  useEffect(() => {
    if (!playing) return;
    if (index >= count - 1) return setPlaying(false);
    let live = true;
    const started = Date.now();
    const step = Math.min(1000, Date.parse(frames[index + 1]!.ts) - Date.parse(frames[index]!.ts));
    const next = new Image();
    next.onload = next.onerror = () => setTimeout(() => live && setIndex(index + 1), Math.max(0, step - (Date.now() - started)));
    next.src = frameUrl(frames[index + 1]!.id);
    return () => { live = false; };
  }, [playing, index, count]); // eslint-disable-line react-hooks/exhaustive-deps

  const frame = frames[Math.min(index, count - 1)];
  if (!frame) return <div className="view">No stored frames</div>;
  const boxes = event.detections.filter((d) => d.frame_id === frame.id);
  const toggle = () => {
    if (!playing && index >= count - 1) setIndex(0);
    setPlaying((p) => !p);
  };

  return (
    <div>
      <div className="player">
        <img src={frameUrl(frame.id)} alt={`Frame ${index + 1} of ${count}`} />
        <svg className="boxes" viewBox="0 0 1 1" preserveAspectRatio="none" aria-hidden>
          {boxes.map((b) => <rect key={b.track_id} x={b.x} y={b.y} width={b.w} height={b.h} />)}
        </svg>
        {boxes.map((b) => (
          <span key={b.track_id} className="boxlabel" style={{ left: `${b.x * 100}%`, top: `${Math.max(b.y, 0.04) * 100}%` }}>
            {b.label} {b.track_id}
          </span>
        ))}
      </div>
      <div className="controls">
        <button onClick={toggle} style={{ width: 76 }}>{playing ? 'Pause' : 'Play'}</button>
        <div className="timeline">
          <input
            type="range" min={0} max={count - 1} value={index} aria-label="Position in clip"
            onChange={(e) => { setPlaying(false); setIndex(Number(e.target.value)); }}
          />
          {event.alerts.map((a) => {
            const at = frames.findIndex((f) => f.id === a.frame_id);
            return at < 0 ? null : (
              <button
                key={a.id} className="mark" title={a.rule_name} aria-label={`Go to alert ${a.rule_name}`}
                style={{ left: `${(at / Math.max(1, count - 1)) * 100}%` }}
                onClick={() => { setPlaying(false); setIndex(at); }}
              />
            );
          })}
        </div>
        <span className="small muted num">{formatTime(frame.ts, timezone)}</span>
      </div>
    </div>
  );
}
