import { hostname } from 'node:os';
import { env } from './config/env.js';
import { logger } from './config/logger.js';
import { closeDatabase } from './infra/database.js';
import { claimJob, recoverJobs, runClaimedJob } from './workers/pipeline.js';

const workerId = env.WORKER_ID?.trim() || `${hostname()}:${process.pid}`;
let stopping = false;
const active = new Set<Promise<void>>();

const sleep = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));

const run = async (): Promise<void> => {
  const recovered = await recoverJobs();
  logger.info({ workerId, recovered }, 'AI Factory worker started');
  while (!stopping) {
    while (!stopping && active.size < env.WORKER_CONCURRENCY) {
      const job = await claimJob(workerId);
      if (!job) break;
      const task = runClaimedJob(job, workerId)
        .catch((error: unknown) => {
          logger.error({ err: error, jobId: job.id }, 'Worker could not persist job failure state');
        })
        .finally(() => active.delete(task));
      active.add(task);
    }
    await sleep(env.JOB_POLL_INTERVAL_MS);
  }
  await Promise.allSettled(active);
};

const shutdown = async (signal: string): Promise<void> => {
  logger.info({ signal, activeJobs: active.size }, 'Stopping AI Factory worker');
  stopping = true;
};

process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));

run()
  .then(closeDatabase)
  .catch(async (error: unknown) => {
    logger.fatal({ err: error }, 'Worker terminated unexpectedly');
    await closeDatabase();
    process.exit(1);
  });
