import { GetQueueAttributesCommand, SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import { Redis } from "ioredis";
import { loadEnv, requireSqsQueueUrl } from "../config/load.js";
import { getJob, insertJob } from "../store/jobs.js";
import type { JobEventHandlers, JobType, JobView } from "./types.js";

/**
 * The AWS backend: SQS carries the job messages, Valkey (plain Redis
 * protocol) carries progress/completion pub/sub, and the `jobs` table is the
 * status store `readJob` reads from — SQS itself has no job-lookup-by-id API.
 * `worker/index-sqs.ts` is this backend's consumer.
 */

let sqsClient: SQSClient | null = null;
function getSqsClient(): SQSClient {
  if (!sqsClient) sqsClient = new SQSClient({});
  return sqsClient;
}

export async function enqueueJob(
  type: JobType,
  payload: Record<string, unknown>,
): Promise<{ jobId: string }> {
  const job = await insertJob(type, payload);
  await getSqsClient().send(
    new SendMessageCommand({
      QueueUrl: requireSqsQueueUrl(loadEnv()),
      MessageBody: JSON.stringify({ jobId: job.id, type, payload }),
    }),
  );
  return { jobId: job.id };
}

export async function readJob(jobId: string): Promise<JobView | null> {
  const row = await getJob(jobId);
  if (!row) return null;

  return {
    id: row.id,
    type: row.type,
    state: row.status,
    progress: row.progress_json ? JSON.parse(row.progress_json) : null,
    result: row.result_json ? JSON.parse(row.result_json) : null,
    error: row.error,
    createdAt: new Date(row.created_at).getTime(),
    finishedAt: row.finished_at ? new Date(row.finished_at).getTime() : null,
  };
}

const JOB_EVENTS_CHANNEL = "job-events";

interface JobEventMessage {
  jobId: string;
  event: "progress" | "completed" | "failed";
  data?: unknown;
  error?: string;
}

let publisher: Redis | null = null;
function getPublisher(): Redis {
  if (!publisher) publisher = new Redis(loadEnv().REDIS_URL);
  return publisher;
}

/** Called by worker/index-sqs.ts to relay progress/completion/failure —
 *  the SQS-backend equivalent of BullMQ's built-in job events. */
export async function publishJobEvent(message: JobEventMessage): Promise<void> {
  await getPublisher().publish(JOB_EVENTS_CHANNEL, JSON.stringify(message));
}

let subscriber: Redis | null = null;
const listeners = new Set<(message: JobEventMessage) => void>();

/**
 * One shared Valkey subscription for the whole process — same reasoning as
 * bullmq-backend.ts's getQueueEvents(): one Redis subscription serves every
 * SSE connection on this replica, each just adding/removing its own filtered
 * listener.
 */
function getSubscriber(): Redis {
  if (!subscriber) {
    subscriber = new Redis(loadEnv().REDIS_URL);
    subscriber.subscribe(JOB_EVENTS_CHANNEL);
    subscriber.on("message", (_channel, raw) => {
      let message: JobEventMessage;
      try {
        message = JSON.parse(raw);
      } catch {
        return;
      }
      for (const listener of listeners) listener(message);
    });
  }
  return subscriber;
}

export function subscribeToJob(jobId: string, handlers: JobEventHandlers): () => void {
  getSubscriber();

  const listener = (message: JobEventMessage) => {
    if (message.jobId !== jobId) return;
    if (message.event === "progress") handlers.onProgress?.(message.data);
    if (message.event === "completed") handlers.onCompleted?.(message.data);
    if (message.event === "failed") handlers.onFailed?.(message.error ?? "job failed");
  };
  listeners.add(listener);

  return () => listeners.delete(listener);
}

/** True if SQS answers within a second. Used by the health check. */
export async function pingQueue(): Promise<boolean> {
  try {
    await Promise.race([
      getSqsClient().send(
        new GetQueueAttributesCommand({
          QueueUrl: requireSqsQueueUrl(loadEnv()),
          AttributeNames: ["QueueArn"],
        }),
      ),
      new Promise((_resolve, reject) => setTimeout(() => reject(new Error("sqs ping timed out")), 1000)),
    ]);
    return true;
  } catch {
    return false;
  }
}
