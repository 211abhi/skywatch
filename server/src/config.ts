function num(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`${name} must be a number, got "${raw}"`);
  return value;
}

export const config = {
  port: num('PORT', 4000),
  host: process.env.HOST ?? '0.0.0.0',
  webOrigin: process.env.WEB_ORIGIN ?? 'http://localhost:3000',
  databaseUrl: process.env.DATABASE_URL ?? 'postgres://skywatch:skywatch@localhost:5432/skywatch',
  s3: {
    endpoint: process.env.S3_ENDPOINT ?? 'http://localhost:8333',
    region: process.env.S3_REGION ?? 'us-east-1',
    bucket: process.env.S3_BUCKET ?? 'skywatch',
    accessKeyId: process.env.S3_ACCESS_KEY ?? '',
    secretAccessKey: process.env.S3_SECRET_KEY ?? '',
  },
  /** Signs login sessions and the addresses that live streams are sent to. */
  appSecret: process.env.APP_SECRET ?? '',
  /** Asked for by the webapp when set. Empty: anyone who can reach WEB_ORIGIN can use everything. */
  appPassword: process.env.APP_PASSWORD ?? '',
  ffmpeg: process.env.FFMPEG_PATH || 'ffmpeg',
  ffprobe: process.env.FFPROBE_PATH || 'ffprobe',
  modelPath: process.env.YOLO_MODEL_PATH ?? 'models/yolo.onnx',
  maxUploadMb: num('MAX_UPLOAD_MB', 2048),
};

const local = ['localhost', '127.0.0.1'].includes(new URL(config.webOrigin).hostname);
/** Strangers can use this server. */
export const isPublic = !local && !config.appPassword;

if (config.appPassword && config.appPassword.length < 12) throw new Error('APP_PASSWORD must have at least 12 characters');
if ((config.appPassword || !local) && config.appSecret.length < 16) throw new Error('Set APP_SECRET (16+ characters)');
