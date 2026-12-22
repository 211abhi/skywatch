import {
  CreateBucketCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadBucketCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';
import { config } from './config.js';

const s3 = new S3Client({
  endpoint: config.s3.endpoint,
  region: config.s3.region,
  forcePathStyle: true,
  credentials: { accessKeyId: config.s3.accessKeyId, secretAccessKey: config.s3.secretAccessKey },
  requestChecksumCalculation: 'WHEN_REQUIRED',
  responseChecksumValidation: 'WHEN_REQUIRED',
});
const Bucket = config.s3.bucket;

export async function initStorage(): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await s3.send(new HeadBucketCommand({ Bucket }));
      return;
    } catch {
      try {
        await s3.send(new CreateBucketCommand({ Bucket }));
        return;
      } catch (err) {
        if ((err as Error).name === 'BucketAlreadyOwnedByYou') return;
        if (attempt >= 30) throw err;
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  }
}

export async function putImage(Key: string, Body: Buffer): Promise<void> {
  await s3.send(new PutObjectCommand({ Bucket, Key, Body, ContentType: 'image/jpeg' }), {
    abortSignal: AbortSignal.timeout(5000),
  });
}

export async function putStream(Key: string, Body: Readable): Promise<void> {
  await new Upload({ client: s3, params: { Bucket, Key, Body } }).done();
}

export async function getObject(Key: string): Promise<Buffer> {
  const res = await s3.send(new GetObjectCommand({ Bucket, Key }));
  return Buffer.from(await res.Body!.transformToByteArray());
}

export async function downloadTo(Key: string, path: string): Promise<void> {
  const res = await s3.send(new GetObjectCommand({ Bucket, Key }));
  await pipeline(res.Body as Readable, createWriteStream(path));
}

export async function deleteKeys(keys: string[]): Promise<void> {
  for (let i = 0; i < keys.length; i += 1000) {
    const Objects = keys.slice(i, i + 1000).map((Key) => ({ Key }));
    const res = await s3.send(new DeleteObjectsCommand({ Bucket, Delete: { Objects, Quiet: true } }));
    if (res.Errors?.length) throw new Error(`could not delete ${res.Errors.length} objects`);
  }
}

export async function deletePrefix(Prefix: string): Promise<void> {
  if (!Prefix.endsWith('/')) throw new Error('deletePrefix needs a trailing slash');
  for (;;) {
    const page = await s3.send(new ListObjectsV2Command({ Bucket, Prefix, MaxKeys: 1000 }));
    if (!page.Contents?.length) return;
    await deleteKeys(page.Contents.map((o) => o.Key!));
  }
}
