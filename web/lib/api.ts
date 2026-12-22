'use client';

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';

export const API = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';

export interface VideoInfo {
  recordedAt?: string; width?: number; height?: number; fps?: number; codec?: string; durationS?: number; bytes?: number;
  camera?: string; lat?: number; lon?: number; alt?: number;
}
export interface Source {
  id: string; name: string; kind: 'live' | 'upload'; url: string | null; status: string; error: string | null;
  recording_start: string | null; has_video: boolean; ingest_path: string | null; video_info: VideoInfo | null; created_at: string;
}
export interface Alert {
  id: string; event_id: string; rule_name: string; frame_id: string | null; label: string; track_id: number;
  ts: string; created_at: string; source_name: string; source_id: string;
}
export type Severity = 'low' | 'medium' | 'high';
export interface EventRow {
  id: string; source_id: string; source_name: string; started_at: string; ended_at: string | null; close_reason: string | null;
  title: string | null; severity: Severity | null; category: string | null; job_status: string | null; job_error: string | null;
  labels: string[] | null; alert_count: number; cover_frame_id: string | null;
}
export interface Frame {
  id: string; ts: string; position_ms: number; has_image: boolean;
  lat: number | null; lon: number | null; alt: number | null; heading: number | null;
}
export interface Detection { frame_id: string; label: string; track_id: number; score: number; x: number; y: number; w: number; h: number }
export interface EventDetail extends EventRow {
  source_kind: string; video_info: VideoInfo | null; summary: string | null; observations: string[] | null; model: string | null;
  frames: Frame[]; detections: Detection[]; alerts: Alert[];
}
export type Point = [number, number];
export interface RuleBody {
  name: string; enabled: boolean; source_id: string | null; label: string | null; zone: Point[] | null;
  time_from: string | null; time_to: string | null; min_stay_s: number;
}
export interface Rule extends RuleBody { id: string }
export interface LlmProvider { id: string; name: string; models: string[]; guardModel: string }
/** ready, model and name describe the server's own key, which everyone without a key shares. */
export interface LlmStatus { ready: boolean; model: string | null; name: string | null; providers: LlmProvider[] }
export interface OwnLlm { provider: string; name: string; model: string; key: string }
export interface PipelineSettings {
  beforeS: number; afterS: number; sensitivity: number; timezone: string; triggerFrames: number; maxClipS: number;
  fps: number; frameWidth: number; minScore: number;
  summaries: 'all' | 'alerts' | 'manual'; summaryFrames: number; chatPerMinute: number;
  keepQuietDays: number | null; keepEventDays: number | null; keepVideoDays: number | null; keepChatDays: number | null;
  maxStorageGb: number | null;
}
export interface StorageUsage { frames: number; frameBytes: number; videos: number; videoBytes: number }
export interface StoragePreview { quietFrames: number; events: number; videos: number; chats: number; overBytes: number }
export interface Settings { pipeline: PipelineSettings; llm: LlmStatus }
export interface ChatSession { id: string; title: string; created_at: string }
export interface ChatMessage { id: number; role: 'user' | 'assistant'; content: string; guard: string; event_ids: string[] }

const signedOut = new Set<() => void>();
/** Runs when the API says the session has ended. */
export function onSignedOut(handler: () => void): () => void {
  signedOut.add(handler);
  return () => void signedOut.delete(handler);
}

/** fetch with the session cookie. */
export async function call(path: string, init?: RequestInit): Promise<Response> {
  const res = await fetch(API + path, { ...init, credentials: 'include' });
  if (res.status === 401 && path !== '/session') signedOut.forEach((f) => f());
  return res;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await call(path, init);
  } catch {
    throw new Error('Can’t reach the server.');
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error ?? `The server answered with an error (${res.status}).`);
  return data as T;
}

const withBody = (method: string) => <T>(path: string, body?: unknown, headers?: Record<string, string>) =>
  request<T>(path, {
    method,
    headers: { ...headers, ...(body !== undefined && { 'content-type': 'application/json' }) },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });

// ---------- the visitor's own LLM key, which stays in this browser ----------
const OWN_LLM = 'skywatch.llm';
const ownChanged = new Set<() => void>();
let unsaved: string | null = null; // used when the browser does not allow storage

function readOwn(): string | null {
  try {
    return localStorage.getItem(OWN_LLM) ?? unsaved;
  } catch {
    return unsaved;
  }
}
const parseOwn = (text: string | null): OwnLlm | null => {
  try {
    return text ? (JSON.parse(text) as OwnLlm) : null;
  } catch {
    return null;
  }
};
export function saveOwnLlm(own: OwnLlm | null): void {
  unsaved = own && JSON.stringify(own);
  try {
    if (unsaved) localStorage.setItem(OWN_LLM, unsaved);
    else localStorage.removeItem(OWN_LLM);
  } catch {}
  ownChanged.forEach((f) => f());
}
export function useOwnLlm(): OwnLlm | null {
  const text = useSyncExternalStore(
    (changed) => {
      ownChanged.add(changed);
      window.addEventListener('storage', changed);
      return () => {
        ownChanged.delete(changed);
        window.removeEventListener('storage', changed);
      };
    },
    readOwn,
    () => null,
  );
  return useMemo(() => parseOwn(text), [text]);
}
/** Only for requests that ask an LLM something. */
export function llmHeaders(): Record<string, string> {
  const own = parseOwn(readOwn());
  return own ? { 'x-llm-provider': own.provider, 'x-llm-model': own.model, 'x-llm-key': own.key } : {};
}

export const get = <T>(path: string) => request<T>(path);
export const post = withBody('POST');
export const put = withBody('PUT');
export const summarize = (eventId: string) => post(`/events/${eventId}/summarize`, undefined, llmHeaders());
export const del = (path: string) => request<unknown>(path, { method: 'DELETE' });

class HttpFailure extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

/** One part, with progress, which fetch cannot report. */
function sendPart(path: string, part: Blob, onProgress: (bytes: number) => void): Promise<{ received: number }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', API + path);
    xhr.withCredentials = true;
    xhr.timeout = 300_000;
    xhr.setRequestHeader('content-type', 'application/octet-stream');
    xhr.upload.onprogress = (e) => onProgress(e.loaded);
    xhr.onerror = xhr.ontimeout = () => reject(new HttpFailure('The connection was interrupted.', 0));
    xhr.onload = () => {
      let data: { received?: number; error?: string } = {};
      try {
        data = JSON.parse(xhr.responseText);
      } catch {}
      if (xhr.status === 401) signedOut.forEach((f) => f());
      if (xhr.status < 300 && data.received !== undefined) resolve({ received: data.received });
      else reject(new HttpFailure(data.error ?? `The server answered with an error (${xhr.status}).`, xhr.status));
    };
    xhr.send(part);
  });
}

const MAX_TRIES = 8;
/** Uploads that broke off, so that trying the same file again goes on where it stopped. */
const unfinished = new WeakMap<File, { id: string; partBytes: number }>();

/** Sends a file in parts and returns the upload's id. Lost connections are retried for about two minutes. */
export async function uploadInParts(file: File, onProgress: (share: number) => void): Promise<string> {
  let upload = unfinished.get(file);
  let at = upload ? await get<{ received: number }>(`/uploads/${upload.id}`).then((u) => u.received, () => -1) : -1;
  if (!upload || at < 0) {
    upload = await post<{ id: string; partBytes: number }>('/uploads', { size: file.size });
    unfinished.set(file, upload);
    at = 0;
  }
  const path = `/uploads/${upload.id}`;
  let tries = 0;
  while (at < file.size) {
    onProgress(at / file.size);
    try {
      const from = at;
      const part = file.slice(from, from + upload.partBytes);
      at = (await sendPart(`${path}?offset=${from}`, part, (sent) => onProgress(Math.min(1, (from + sent) / file.size)))).received;
      tries = 0;
    } catch (err) {
      const { status, message } = err as HttpFailure;
      const final = status >= 400 && status < 500 && ![408, 409, 429].includes(status);
      if (final || ++tries >= MAX_TRIES) throw new Error(final ? message : `${message} Press the button again to go on from here.`);
      await new Promise((r) => setTimeout(r, Math.min(1000 * 2 ** (tries - 1), 30_000)));
      at = await get<{ received: number }>(path).then((u) => u.received, () => at);
    }
  }
  onProgress(1);
  return upload.id;
}

/** Sends a form, such as the details that go with an upload. */
export const postForm = <T>(path: string, body: FormData) => request<T>(path, { method: 'POST', body });

/** Loads a path, and loads it again on reload() or when the path changes. */
export function useLoad<T>(path: string) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(0);
  const reload = useCallback(async () => {
    const turn = ++latest.current;
    try {
      const result = await get<T>(path);
      if (turn === latest.current) {
        setData(result);
        setError(null);
      }
    } catch (err) {
      if (turn === latest.current) setError((err as Error).message);
    }
  }, [path]);
  useEffect(() => {
    void reload();
    return () => void latest.current++;
  }, [reload]);
  return { data, error, reload, setData };
}

export type Push =
  | { type: 'alert'; data: Alert }
  | { type: 'event'; data: { eventId: string; state: string } }
  | { type: 'source'; data: { sourceId: string } }
  | { type: 'connection'; data: boolean };

const handlers = new Set<(p: Push) => void>();
let stream: EventSource | null = null;

/** One shared connection for the whole app; EventSource reconnects by itself. */
export function usePush(handler: (p: Push) => void) {
  const ref = useRef(handler);
  useEffect(() => {
    ref.current = handler;
  });
  useEffect(() => {
    const h = (p: Push) => ref.current(p);
    handlers.add(h);
    if (!stream) {
      stream = new EventSource(`${API}/stream`, { withCredentials: true });
      const emit = (p: Push) => handlers.forEach((f) => f(p));
      stream.onopen = () => emit({ type: 'connection', data: true });
      stream.onerror = () => emit({ type: 'connection', data: false });
      for (const type of ['alert', 'event', 'source'] as const) {
        stream.addEventListener(type, (e) => emit({ type, data: JSON.parse((e as MessageEvent).data) } as Push));
      }
    }
    return () => {
      handlers.delete(h);
      if (handlers.size === 0) {
        stream?.close();
        stream = null;
      }
    };
  }, []);
}

export const frameUrl = (id: string) => `${API}/frames/${id}/image`;

export function formatTime(iso: string, timeZone?: string): string {
  return new Date(iso).toLocaleString(undefined, { timeZone, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit' });
}
export function duration(from: string, to: string | null): string {
  if (!to) return 'recording';
  const s = Math.round((Date.parse(to) - Date.parse(from)) / 1000);
  return s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`;
}

const CODECS: Record<string, string> = { h264: 'H.264', hevc: 'H.265', av1: 'AV1', vp9: 'VP9', mpeg4: 'MPEG-4', mjpeg: 'MJPEG', prores: 'ProRes' };

export const place = (v: VideoInfo): string | null =>
  v.lat === undefined || v.lon === undefined ? null : `${v.lat.toFixed(4)}, ${v.lon.toFixed(4)}`;

/** The parts of a video's own details that it has, ready to show. */
export function videoDetails(v: VideoInfo): string[] {
  const s = Math.round(v.durationS ?? 0);
  const size = v.bytes && (v.bytes >= 1e9 ? `${(v.bytes / 1e9).toFixed(1)} GB` : `${(v.bytes / 1e6).toFixed(1)} MB`);
  return [
    v.width && `${v.width}×${v.height}`,
    v.fps && `${v.fps} fps`,
    v.codec && (CODECS[v.codec] ?? v.codec),
    v.durationS && `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')} long`,
    size,
    v.camera,
  ].filter((x): x is string => !!x);
}
