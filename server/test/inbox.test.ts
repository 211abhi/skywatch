import { expect, it } from 'vitest';
import { SegmentInbox } from '../src/pipeline/inbox.js';

it('hands pieces over in order, and a stopped reader takes nothing with it', async () => {
  const inbox = new SegmentInbox();
  inbox.push(Buffer.from('a'));
  const first = new AbortController();
  const reader = inbox.read(first.signal);
  expect((await reader.next()).value).toEqual(Buffer.from('a'));
  const waiting = reader.next();
  first.abort();
  expect((await waiting).done).toBe(true);

  inbox.push(Buffer.from('b'));
  inbox.push(Buffer.from('c'));
  const second = inbox.read(new AbortController().signal);
  expect((await second.next()).value).toEqual(Buffer.from('b'));
  expect((await second.next()).value).toEqual(Buffer.from('c'));
});
