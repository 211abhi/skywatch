import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { open, readdir, rm, statfs } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import { config } from './config.js';

/** Far below the 100 MB that Cloudflare allows per request, and small enough for slow lines. */
const PART_BYTES = 8 * 1024 * 1024;
const MAX_OPEN = 10;
const FORGET_MS = 24 * 3600_000;
const PREFIX = 'skywatch-parts-';

interface Upload {
  path: string;
  size: number;
  /** Bytes safely written. A part that breaks off does not count and is sent again. */
  received: number;
  busy: boolean;
  touched: number;
}
const uploads = new Map<string, Upload>();

const fail = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });

async function forget(id: string): Promise<void> {
  const upload = uploads.get(id);
  uploads.delete(id);
  if (upload) await rm(upload.path, { force: true });
}

/** Hands over a finished upload. The caller owns the file from then on. */
export function takeUpload(id: string): string {
  const upload = uploads.get(id);
  if (!upload) throw fail(404, 'This upload has expired. Upload the video again.');
  if (upload.busy || upload.received !== upload.size) throw fail(409, 'The upload is not complete');
  uploads.delete(id);
  return upload.path;
}

/** Large files arrive in parts, so no single request is large and a broken connection costs one part at most. */
export async function registerUploads(app: FastifyInstance): Promise<void> {
  // Uploads are only known in memory, so files from before a restart are of no use.
  for (const name of await readdir(tmpdir())) if (name.startsWith(PREFIX)) await rm(join(tmpdir(), name), { force: true });
  setInterval(() => {
    for (const [id, u] of uploads) if (!u.busy && u.touched < Date.now() - FORGET_MS) void forget(id).catch(() => {});
  }, 600_000).unref();

  await app.register(async (scope) => {
    scope.addContentTypeParser('application/octet-stream', (_req, body, done) => done(null, body));

    scope.post('/uploads', async (req) => {
      const { size } = z.object({ size: z.number().int().min(1) }).parse(req.body);
      if (size > config.maxUploadMb * 1024 * 1024) throw fail(413, `The video is larger than ${config.maxUploadMb} MB`);
      if (uploads.size >= MAX_OPEN) throw fail(429, 'Too many unfinished uploads');
      // Needed for a moment: this file, the stored copy, and the copy being processed.
      const disk = await statfs(tmpdir());
      if (disk.bavail * disk.bsize < size * 3) throw fail(507, 'Not enough free disk space on the server for this video');
      const id = randomUUID();
      const path = join(tmpdir(), PREFIX + id);
      await (await open(path, 'w')).close();
      uploads.set(id, { path, size, received: 0, busy: false, touched: Date.now() });
      return { id, partBytes: PART_BYTES, received: 0 };
    });

    const find = (params: unknown) => {
      const upload = uploads.get(z.object({ id: z.uuid() }).parse(params).id);
      if (!upload) throw fail(404, 'This upload has expired. Upload the video again.');
      return upload;
    };
    scope.get('/uploads/:id', async (req) => ({ received: find(req.params).received }));
    scope.delete('/uploads/:id', async (req) => {
      if (find(req.params).busy) throw fail(409, 'A part is still arriving');
      await forget(z.object({ id: z.uuid() }).parse(req.params).id);
      return { ok: true };
    });

    scope.put('/uploads/:id', { bodyLimit: PART_BYTES }, async (req, reply) => {
      const upload = find(req.params);
      const { offset } = z.object({ offset: z.coerce.number().int().min(0) }).parse(req.query);
      if (upload.busy || offset !== upload.received) return reply.code(409).send({ error: 'Not the next part', received: upload.received });
      upload.busy = true;
      try {
        const room = Math.min(PART_BYTES, upload.size - offset);
        let bytes = 0;
        const limit = new Transform({
          transform(chunk: Buffer, _enc, done) {
            bytes += chunk.length;
            done(bytes > room ? fail(413, 'This part is too large') : null, chunk);
          },
        });
        await pipeline(req.body as Readable, limit, createWriteStream(upload.path, { flags: 'r+', start: offset }));
        upload.received = offset + bytes;
        upload.touched = Date.now();
        return { received: upload.received };
      } finally {
        upload.busy = false;
      }
    });
  });
}
