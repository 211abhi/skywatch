import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { config } from '../config.js';
import { FILE_INPUT } from './ffmpeg.js';

/** What a video file says about itself. Only what is present is included. */
export interface VideoInfo {
  recordedAt?: string;
  width?: number;
  height?: number;
  fps?: number;
  codec?: string;
  durationS?: number;
  bytes?: number;
  camera?: string;
  lat?: number;
  lon?: number;
  /** Meters above sea level. */
  alt?: number;
}

interface Probe {
  streams?: {
    codec_type?: string; codec_name?: string; width?: number; height?: number; avg_frame_rate?: string;
    tags?: Record<string, string>; side_data_list?: { rotation?: number }[];
  }[];
  format?: { duration?: string; size?: string; tags?: Record<string, string> };
}

export function parseVideoInfo(probe: Probe, now = Date.now()): VideoInfo {
  const video = probe.streams?.find((s) => s.codec_type === 'video');
  const tags = Object.fromEntries(
    Object.entries({ ...video?.tags, ...probe.format?.tags }).map(([k, v]) => [k.toLowerCase(), String(v).trim().slice(0, 200)]));
  const info: VideoInfo = {};

  // Apple's own field knows the timezone. Cameras without a clock write 1904 or 1970, so old dates are ignored.
  for (const text of [tags['com.apple.quicktime.creationdate'], tags.creation_time, tags.date]) {
    const t = text && /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d/.test(text) ? Date.parse(text.replace(/([+-]\d\d)(\d\d)$/, '$1:$2')) : NaN;
    if (t > Date.UTC(2000, 0, 1) && t <= now + 86_400_000) {
      info.recordedAt = new Date(t).toISOString();
      break;
    }
  }

  if (video?.width && video.height) {
    const turned = Math.abs(video.side_data_list?.find((d) => d.rotation !== undefined)?.rotation ?? 0) % 180 === 90;
    [info.width, info.height] = turned ? [video.height, video.width] : [video.width, video.height];
  }
  const [frames, seconds] = (video?.avg_frame_rate ?? '').split('/').map(Number);
  if (frames && seconds) info.fps = Math.round((frames / seconds) * 100) / 100;
  if (video?.codec_name) info.codec = video.codec_name;
  if (Number(probe.format?.duration) > 0) info.durationS = Number(probe.format!.duration);
  if (Number(probe.format?.size) > 0) info.bytes = Number(probe.format!.size);

  const make = tags['com.apple.quicktime.make'] ?? tags['com.android.manufacturer'] ?? tags.make ?? '';
  const model = tags['com.apple.quicktime.model'] ?? tags['com.android.model'] ?? tags.model ?? '';
  const camera = model.toLowerCase().startsWith(make.toLowerCase()) ? model : `${make} ${model}`.trim();
  if (camera) info.camera = camera;

  // ISO 6709, for example +37.2418-080.4163+641.562988/
  const place = /^([+-]\d{1,2}(?:\.\d+)?)([+-]\d{1,3}(?:\.\d+)?)([+-]\d+(?:\.\d+)?)?/.exec(
    tags['com.apple.quicktime.location.iso6709'] ?? tags.location ?? '');
  if (place) {
    const [lat, lon] = [Number(place[1]), Number(place[2])];
    if (Math.abs(lat) <= 90 && Math.abs(lon) <= 180 && (lat !== 0 || lon !== 0)) {
      Object.assign(info, { lat, lon }, place[3] && { alt: Number(place[3]) });
    }
  }
  return info;
}

/** Empty if the file cannot be read; processing it will then report why. */
export async function readVideoInfo(path: string): Promise<VideoInfo> {
  try {
    const { stdout } = await promisify(execFile)(
      config.ffprobe, ['-v', 'error', ...FILE_INPUT, '-show_format', '-show_streams', '-of', 'json', path],
      { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 },
    );
    return parseVideoInfo(JSON.parse(stdout) as Probe);
  } catch {
    return {};
  }
}
