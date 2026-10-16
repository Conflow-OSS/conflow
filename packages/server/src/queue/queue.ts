import { loadEnv } from "../config/load.js";
import * as bullmqBackend from "./bullmq-backend.js";
import * as sqsValkeyBackend from "./sqs-valkey-backend.js";
import type { JobEventHandlers, JobType, JobView } from "./types.js";

export type { JobEventHandlers, JobType, JobView } from "./types.js";

/**
 * The queue port. Everything that enqueues or inspects a job goes through
 * here, so the transport underneath (BullMQ/Redis locally, SQS/Valkey on
 * AWS) can differ per `JOB_BACKEND` without touching API routes or worker
 * handlers. The actual transport code lives in `bullmq-backend.ts` /
 * `sqs-valkey-backend.ts` — this file just picks one.
 */

function backend() {
  const jobBackend = loadEnv().JOB_BACKEND;
  if (jobBackend === "bullmq") return bullmqBackend;
  return sqsValkeyBackend;
}

export async function enqueueJob(
  type: JobType,
  payload: Record<string, unknown>,
): Promise<{ jobId: string }> {
  return backend().enqueueJob(type, payload);
}

export async function readJob(jobId: string): Promise<JobView | null> {
  return backend().readJob(jobId);
}

export function subscribeToJob(jobId: string, handlers: JobEventHandlers): () => void {
  return backend().subscribeToJob(jobId, handlers);
}

/** True if the active queue backend is reachable. Used by the health check. */
export async function pingQueue(): Promise<boolean> {
  return backend().pingQueue();
}
