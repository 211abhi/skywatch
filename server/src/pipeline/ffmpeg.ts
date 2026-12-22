import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { config } from '../config.js';
import type { SegmentInbox } from './inbox.js';

const LIVE_PROTOCOLS = ['rtsp:', 'rtsps:', 'rtmp:', 'rtmps:', 'http:', 'https:', 'udp:', 'srt:'];
const STALL_MS = 20_000;

/** For uploaded files. Containers only: a playlist disguised as a video could point ffmpeg at other files. */
export const FILE_INPUT = [
  '-protocol_whitelist', 'file',
  '-format_whitelist', 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,mpegts,mpeg,flv,asf',
];

/** Only network video is allowed; anything else (file:, concat:, ...) could read the server's disk. */
export function isLiveUrl(url: string): boolean {
  try {
    return LIVE_PROTOCOLS.includes(new URL(url).protocol);
  } catch {
    return false;
  }
}

/** Splits a concatenated JPEG stream. FFD9 cannot occur inside JPEG entropy data, so it ends a frame. */
export class JpegSplitter {
  private pending: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): Buffer[] {
    const scanFrom = Math.max(0, this.pending.length - 1);
    this.pending = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
    const frames: Buffer[] = [];
    let start = 0;
    let end = this.pending.indexOf('ffd9', scanFrom, 'hex');
    while (end >= 0) {
      frames.push(this.pending.subarray(start, end + 2));
      start = end + 2;
      end = this.pending.indexOf('ffd9', start, 'hex');
    }
    this.pending = Buffer.from(this.pending.subarray(start));
    return frames;
  }
}

/** Runs ffmpeg and yields JPEG frames at the given rate. Throws with ffmpeg's own message if it fails. */
export async function* readFrames(
  input: { live: true; url: string } | { live: true; inbox: SegmentInbox } | { live: false; path: string },
  size: { fps: number; frameWidth: number },
  signal: AbortSignal,
): AsyncGenerator<Buffer> {
  const source = 'inbox' in input
    ? ['-protocol_whitelist', 'pipe', '-analyzeduration', '1000000', '-f', 'mpegts', '-i', 'pipe:0']
    : input.live
    ? [
        '-protocol_whitelist', 'rtsp,rtp,udp,tcp,tls,rtmp,rtmps,http,https,httpproxy,srt,hls,crypto',
        ...(/^rtsps?:/i.test(input.url) ? ['-rtsp_transport', 'tcp'] : []),
        '-i', input.url,
      ]
    : [...FILE_INPUT, '-i', input.path];
  const child = spawn(
    config.ffmpeg,
    [
      ...('inbox' in input ? [] : ['-nostdin']), '-hide_banner', '-loglevel', 'error', ...source, '-an', '-sn', '-dn',
      '-vf', `fps=${size.fps}:start_time=0,scale='min(${size.frameWidth},iw)':-2`,
      '-c:v', 'mjpeg', '-q:v', '4', '-f', 'image2pipe', 'pipe:1',
    ],
    { stdio: ['inbox' in input ? 'pipe' : 'ignore', 'pipe', 'pipe'] },
  );
  const feeding = new AbortController();
  // Ends with an error when ffmpeg goes away, which its exit code already reports.
  if ('inbox' in input) pipeline(Readable.from(input.inbox.read(feeding.signal)), child.stdin!).catch(() => {});

  let stderr = '';
  child.stderr!.on('data', (d: Buffer) => (stderr = (stderr + d).slice(-2000)));
  const exit = new Promise<number | null>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
  });
  exit.catch(() => {});
  const kill = () => child.kill('SIGKILL');
  signal.addEventListener('abort', kill, { once: true });

  let stalled = false;
  let timer: NodeJS.Timeout | undefined;
  const arm = () => {
    if (!input.live) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      stalled = true;
      kill();
    }, STALL_MS);
  };

  const splitter = new JpegSplitter();
  try {
    arm();
    for await (const chunk of child.stdout!) {
      arm();
      yield* splitter.push(chunk as Buffer);
    }
    const code = await exit;
    if (signal.aborted) return;
    if (stalled) throw new Error('No video received for 20 seconds');
    if (code !== 0) throw new Error(stderr.trim().split('\n').at(-1) || `ffmpeg exited with code ${code}`);
  } finally {
    clearTimeout(timer);
    feeding.abort();
    signal.removeEventListener('abort', kill);
    kill();
  }
}
