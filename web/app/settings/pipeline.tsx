'use client';

import { useState, type FormEvent, type ReactNode } from 'react';
import { post, put, useLoad, type PipelineSettings as P, type StoragePreview, type StorageUsage } from '@/lib/api';

export type Note = { good: boolean; text: string } | null;
export const Message = ({ note }: { note: Note }) => (note ? <span role="status" className={note.good ? 'good' : 'error'}>{note.text}</span> : null);

type Set = (change: Partial<P>) => void;
interface Props { initial: P; onSaved: (p: P) => void }

/** One block of settings with its own save button. Sends only what was changed in it. */
function Block({ title, button, initial, onSaved, check, children }: Props & {
  title: string; button: string; check?: (changes: Partial<P>) => Promise<boolean>; children: (s: P, set: Set) => ReactNode;
}) {
  const [changes, setChanges] = useState<Partial<P>>({});
  const [note, setNote] = useState<Note>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      if (!check || (await check(changes))) {
        onSaved(await put<P>('/settings/pipeline', changes));
        setChanges({});
        setNote({ good: true, text: 'Saved.' });
      }
    } catch (err) {
      setNote({ good: false, text: (err as Error).message });
    }
    setBusy(false);
  };
  return (
    <form className="sheet form" onSubmit={submit}>
      <h2 style={{ margin: 0 }}>{title}</h2>
      {children({ ...initial, ...changes }, (c) => { setChanges({ ...changes, ...c }); setNote(null); })}
      <div className="row"><button className="primary" disabled={busy}>{button}</button><Message note={note} /></div>
    </form>
  );
}

function Num({ label, hint, value, min, max, step = 1, empty, onChange }: {
  label: string; hint?: string; value: number | null; min: number; max: number; step?: number | 'any';
  /** Shown while empty, which then means "no limit". Without it a number is required. */
  empty?: string; onChange: (v: number | null) => void;
}) {
  // Its own text, so that a number can be cleared and typed again.
  const [text, setText] = useState(value === null ? '' : String(value));
  return (
    <label>
      {label}
      <input
        type="number" min={min} max={max} step={step} required={!empty} placeholder={empty} value={text}
        onChange={(e) => {
          setText(e.target.value);
          if (e.target.value !== '') onChange(Number(e.target.value));
          else if (empty && !e.target.validity.badInput) onChange(null);
        }}
      />
      {hint && <span className="small muted">{hint}</span>}
    </label>
  );
}

/** Some timezones have two names; the browser settles on one. */
const canonical = (timeZone: string) => new Intl.DateTimeFormat('en', { timeZone }).resolvedOptions().timeZone;

export function Recording(props: Props) {
  const own = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return (
    <Block {...props} title="Recording" button="Save recording settings">
      {(s, set) => (
        <>
          <label>
            Sensitivity to change
            <input type="range" min={0} max={1} step={0.05} value={s.sensitivity} onChange={(e) => set({ sensitivity: Number(e.target.value) })} />
            <span className="row between small muted"><span>Large changes only</span><span>Very small changes</span></span>
          </label>
          <div className="cols">
            <Num label="Seconds kept before a change" min={0} max={30} step="any" value={s.beforeS} onChange={(v) => set({ beforeS: v! })} />
            <Num label="Quiet seconds that end an event" min={1} max={30} step="any" value={s.afterS} onChange={(v) => set({ afterS: v! })} />
            <Num label="Changed frames that start an event" hint="In a row. More means fewer false events." min={1} max={20} value={s.triggerFrames} onChange={(v) => set({ triggerFrames: v! })} />
            <Num label="Longest event in seconds" hint="If things keep moving, a new event follows." min={10} max={300} step="any" value={s.maxClipS} onChange={(v) => set({ maxClipS: v! })} />
            <Num label="Frames per second" hint="More catches faster things and needs more storage and processor time." min={1} max={10} value={s.fps} onChange={(v) => set({ fps: v! })} />
            <label>
              Picture width
              <select value={s.frameWidth} onChange={(e) => set({ frameWidth: Number(e.target.value) })}>
                {[...new Set([640, 960, 1280, 1920, s.frameWidth])].sort((a, b) => a - b).map((w) => <option key={w} value={w}>{w} pixels</option>)}
              </select>
              <span className="small muted">Wider shows more detail, such as lettering.</span>
            </label>
          </div>
          <label>
            Detector certainty needed: {Math.round(s.minScore * 100)}%
            <input type="range" min={0.1} max={0.9} step={0.05} value={s.minScore} onChange={(e) => set({ minScore: Number(e.target.value) })} />
            <span className="row between small muted"><span>Finds more, more mistakes</span><span>Only what is certain</span></span>
          </label>
          <label>
            Timezone for alert rules and times
            <select value={s.timezone} onChange={(e) => set({ timezone: e.target.value })}>
              {[...new Set(['UTC', s.timezone, ...Intl.supportedValuesOf('timeZone')])].map((z) => <option key={z}>{z}</option>)}
            </select>
          </label>
          {own !== canonical(s.timezone) && <button type="button" className="quiet" style={{ justifySelf: 'start' }} onClick={() => set({ timezone: own })}>Use this computer’s timezone ({own})</button>}
          <p className="small muted">Live sources use new settings at once; changing the frame rate or picture width reconnects them. Processed videos stay as they are until you choose “Process again”.</p>
        </>
      )}
    </Block>
  );
}

export function Assistant(props: Props) {
  return (
    <Block {...props} title="Summaries and chat" button="Save summary settings">
      {(s, set) => (
        <>
          <label>
            Write summaries for
            <select value={s.summaries} onChange={(e) => set({ summaries: e.target.value as P['summaries'] })}>
              <option value="all">Every event</option>
              <option value="alerts">Only events that raised an alert</option>
              <option value="manual">Only events where I ask for one</option>
            </select>
            <span className="small muted">These use the server’s LLM key. You can always ask for one on the event’s page, which uses your own key if you entered one.</span>
          </label>
          <div className="cols">
            <Num label="Frames sent per summary" hint="More detail, higher cost. Up to 3 close-ups are added." min={1} max={16} value={s.summaryFrames} onChange={(v) => set({ summaryFrames: v! })} />
            <Num label="Chat questions per minute" hint="For everyone who uses the server’s key together, and for each own key." min={1} max={200} value={s.chatPerMinute} onChange={(v) => set({ chatPerMinute: v! })} />
          </div>
        </>
      )}
    </Block>
  );
}

const size = (bytes: number) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${(bytes / 1e6).toFixed(1)} MB`);
const some = (n: number, one: string, many: string) => (n ? [`${n.toLocaleString()} ${n === 1 ? one : many}`] : []);

async function confirmDeletion(changes: Partial<P>): Promise<boolean> {
  const p = await post<StoragePreview>('/storage/preview', changes);
  const list = [
    ...some(p.events, 'event with its clip, alerts and summary', 'events with their clips, alerts and summaries'),
    ...some(p.quietFrames, 'frame without an event', 'frames without an event'),
    ...some(p.videos, 'original video', 'original videos'),
    ...some(p.chats, 'chat', 'chats'),
    ...(p.overBytes ? [`the oldest footage, about ${size(p.overBytes)}, to get under the size limit`] : []),
  ];
  return !list.length || confirm(`Saving this deletes now, for good:\n\n${list.map((l) => `• ${l}`).join('\n')}\n\nContinue?`);
}

export function Storage(props: Props) {
  const used = useLoad<StorageUsage>('/storage');
  return (
    <Block {...props} title="Storage and deletion" button="Save storage settings" check={confirmDeletion} onSaved={(p) => { props.onSaved(p); setTimeout(used.reload, 2000); }}>
      {(s, set) => (
        <>
          {used.data && (
            <p>
              In use: <strong>{size(used.data.frameBytes + used.data.videoBytes)}</strong> in {used.data.frames.toLocaleString()} frames and {used.data.videos.toLocaleString()} original {used.data.videos === 1 ? 'video' : 'videos'}.
            </p>
          )}
          <p className="small muted">Days count from when something was stored here. Leave a field empty to keep it forever.</p>
          <div className="cols">
            <Num label="Days to keep footage without events" hint="Most of the space: every frame where nothing happened." empty="Forever" min={1} max={3650} step="any" value={s.keepQuietDays} onChange={(v) => set({ keepQuietDays: v })} />
            <Num label="Days to keep events" hint="With their clips, alerts and summaries." empty="Forever" min={1} max={3650} step="any" value={s.keepEventDays} onChange={(v) => set({ keepEventDays: v })} />
            <Num label="Days to keep original videos" hint="Their events stay, but they can’t be processed again." empty="Forever" min={1} max={3650} step="any" value={s.keepVideoDays} onChange={(v) => set({ keepVideoDays: v })} />
            <Num label="Days to keep chats" hint="After the last message." empty="Forever" min={1} max={3650} step="any" value={s.keepChatDays} onChange={(v) => set({ keepChatDays: v })} />
            <Num label="Most storage to use, in GB" hint="Above it the oldest goes first: footage without events, then original videos, then events." empty="No limit" min={1} max={1000000} step="any" value={s.maxStorageGb} onChange={(v) => set({ maxStorageGb: v })} />
          </div>
          {s.keepQuietDays === null && s.maxStorageGb === null && (
            <p className="small warn">One live source stores roughly {Math.max(1, Math.round((s.fps * 86400 * 1e5 * (s.frameWidth / 1280) ** 2) / 1e9))} GB a day. Set a limit before you connect one.</p>
          )}
        </>
      )}
    </Block>
  );
}
