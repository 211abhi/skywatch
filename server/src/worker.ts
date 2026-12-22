import { initDb, pool, query } from './db.js';
import { Declined, describeError, isBadRequest, UnusableAnswer } from './llm/client.js';
import type { Llm } from './llm/providers.js';
import { summarizeEvent } from './llm/summarize.js';
import { getLlm } from './settings.js';

const CONCURRENCY = 2;
const MAX_BAD_ANSWERS = 3;

interface Job {
  event_id: string;
  attempts: number;
}

/** Takes the next job. SKIP LOCKED lets any number of workers run without sharing a job. */
async function claim(): Promise<Job | null> {
  const rows = await query<Job>(
    `UPDATE jobs SET status='running', attempts=attempts+1, locked_at=now()
     WHERE event_id = (
       SELECT event_id FROM jobs
       WHERE (status='queued' AND run_after <= now())
          OR (status='running' AND locked_at < now() - interval '15 minutes')
       ORDER BY priority DESC, created_at LIMIT 1 FOR UPDATE SKIP LOCKED)
     RETURNING event_id, attempts`,
  );
  return rows[0] ?? null;
}

async function run(job: Job, llm: Llm): Promise<void> {
  try {
    await summarizeEvent(job.event_id, llm);
    await query(`UPDATE jobs SET status='done', error=NULL WHERE event_id=$1`, [job.event_id]);
  } catch (err) {
    const badAnswer = err instanceof UnusableAnswer || err instanceof Declined || isBadRequest(err);
    const message = describeError(err);
    // An outage or a bad key is not the event's fault, so those jobs wait and are never given up.
    const giveUp = badAnswer && job.attempts >= MAX_BAD_ANSWERS;
    const delay = Math.min(10 * 2 ** (job.attempts - 1), 600);
    await query(
      `UPDATE jobs SET status=$2, error=$3, run_after=now() + make_interval(secs => $4) WHERE event_id=$1`,
      [job.event_id, giveUp ? 'failed' : 'queued', message, delay],
    );
    console.error(`event ${job.event_id}: ${message}`, err instanceof Error ? err.message : err);
  }
}

let stopping = false;
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function loop(): Promise<void> {
  while (!stopping) {
    try {
      const llm = await getLlm();
      const job = llm && (await claim()); // without a key, jobs simply wait
      if (job) await run(job, llm);
      else await pause(1000);
    } catch (err) {
      console.error('worker:', (err as Error).message);
      await pause(5000);
    }
  }
}

for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => (stopping = true));
await initDb();
console.log('worker ready');
await Promise.all(Array.from({ length: CONCURRENCY }, loop));
await pool.end();
