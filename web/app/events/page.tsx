'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { duration, formatTime, frameUrl, get, useLoad, usePush, type EventRow, type Settings, type Source } from '@/lib/api';

export function eventTitle(e: EventRow): string {
  if (e.title) return e.title;
  if (!e.ended_at) return 'Recording now';
  if (e.labels?.length) return `${e.labels.join(', ')} detected`;
  return 'Something changed';
}

export default function Events() {
  const [source, setSource] = useState('');
  const [label, setLabel] = useState('');
  const [alertsOnly, setAlertsOnly] = useState(false);
  const filter = new URLSearchParams({ ...(source && { source }), ...(label && { label }), ...(alertsOnly && { alerts: '1' }) }).toString();

  const events = useLoad<EventRow[]>(`/events?${filter}`);
  const sources = useLoad<Source[]>('/sources');
  const labels = useLoad<string[]>('/labels');
  const settings = useLoad<Settings>('/settings');
  const [older, setOlder] = useState<EventRow[]>([]);
  const [end, setEnd] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    setOlder([]);
    setEnd(false);
  }, [filter]);
  usePush((p) => {
    if (p.type === 'event' || (p.type === 'connection' && p.data)) void events.reload();
  });

  const newest = events.data ?? [];
  const seen = new Set(newest.map((e) => e.id));
  const rows = [...newest, ...older.filter((e) => !seen.has(e.id))];

  const loadOlder = async () => {
    try {
      const page = await get<EventRow[]>(`/events?${filter}&before=${encodeURIComponent(rows.at(-1)!.started_at)}`);
      setOlder((o) => [...o, ...page]);
      setEnd(page.length < 50);
      setError('');
    } catch (err) {
      setError((err as Error).message);
    }
  };

  return (
    <>
      <div className="head">
        <h1>Events</h1>
        <div className="row">
          <select aria-label="Source" value={source} onChange={(e) => setSource(e.target.value)}>
            <option value="">All sources</option>
            {sources.data?.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
          <select aria-label="Object" value={label} onChange={(e) => setLabel(e.target.value)}>
            <option value="">Any object</option>
            {labels.data?.map((l) => <option key={l}>{l}</option>)}
          </select>
          <label className="check"><input type="checkbox" checked={alertsOnly} onChange={(e) => setAlertsOnly(e.target.checked)} /> With alerts</label>
        </div>
      </div>
      {(events.error || error) && <p className="error">{events.error || error}</p>}
      {events.data && rows.length === 0 && (
        <p className="empty">{filter ? 'No events match these filters.' : 'No events yet. One is recorded each time the view of a source changes.'}</p>
      )}
      {rows.length > 0 && (
        <div className="tablewrap"><table className="events">
          <thead><tr><th aria-label="Picture" /><th>Event</th><th>Source</th><th>Objects</th><th>Started</th><th>Length</th></tr></thead>
          <tbody>
            {rows.map((e) => (
              <tr key={e.id}>
                <td>{e.cover_frame_id ? <img src={frameUrl(e.cover_frame_id)} alt="" loading="lazy" /> : <div className="noimg" />}</td>
                <td>
                  <Link href={`/events/${e.id}`}>{eventTitle(e)}</Link>
                  <div className="row" style={{ marginTop: 4 }}>
                    {e.alert_count > 0 && <span className="tag alert">{e.alert_count === 1 ? '1 alert' : `${e.alert_count} alerts`}</span>}
                    {e.severity && <span className={`tag ${e.severity}`}>{e.severity} severity</span>}
                  </div>
                </td>
                <td>{e.source_name}</td>
                <td>{e.labels?.join(', ') ?? <span className="muted">none</span>}</td>
                <td className="num">{formatTime(e.started_at, settings.data?.pipeline.timezone)}</td>
                <td className="num">{duration(e.started_at, e.ended_at)}</td>
              </tr>
            ))}
          </tbody>
        </table></div>
      )}
      {rows.length >= 50 && !end && <button style={{ marginTop: 16 }} onClick={loadOlder}>Show older events</button>}
    </>
  );
}
