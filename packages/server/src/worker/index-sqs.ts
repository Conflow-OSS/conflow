import {
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand,
  type Message,
  ReceiveMessageCommand,
  SQSClient,
} from "@aws-sdk/client-sqs";
import { loadEnv, requireSqsQueueUrl } from "../config/load.js";
import { publishJobEvent } from "../queue/sqs-valkey-backend.js";
import { closeDb } from "../store/db.js";
import { setJobActive, setJobCompleted, setJobFailed, setJobProgress } from "../store/jobs.js";
import { logger } from "../util/logger.js";
import { handleJob, type JobLike } from "./handlers.js";

const env = loadEnv();
const queueUrl = requireSqsQueueUrl(env);
const sqs = new SQSClient({});

// Mirrors worker/index.ts's LOCK_DURATION_MS reasoning: generation jobs run
// for many minutes, so the in-flight message's visibility needs renewing
// well before it expires, or another replica could receive the same
// message while this one is still actively working it.
const VISIBILITY_TIMEOUT_SECONDS = 10 * 60;
const VISIBILITY_RENEW_MS = 60 * 1000;

let shuttingDown = false;

async function renewVisibility(receiptHandle: string): Promise<void> {
  try {
    await sqs.send(
      new ChangeMessageVisibilityCommand({
        QueueUrl: queueUrl,
        ReceiptHandle: receiptHandle,
        VisibilityTimeout: VISIBILITY_TIMEOUT_SECONDS,
      }),
    );
  } catch (error) {
    logger.warn("failed to renew SQS message visibility", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function processMessage(message: Message): Promise<void> {
  if (!message.Body || !message.ReceiptHandle) {
    logger.warn("dropping malformed SQS message", { messageId: message.MessageId });
    return;
  }
  const receiptHandle = message.ReceiptHandle;

  const { jobId, type, payload } = JSON.parse(message.Body) as {
    jobId: string;
    type: string;
    payload: Record<string, unknown>;
  };

  logger.info("job started", { type, id: jobId });
  await setJobActive(jobId);

  const renewInterval = setInterval(() => void renewVisibility(receiptHandle), VISIBILITY_RENEW_MS);

  const job: JobLike = {
    name: type,
    data: payload,
    async updateProgress(progress: unknown) {
      await setJobProgress(jobId, progress);
      await publishJobEvent({ jobId, event: "progress", data: progress });
    },
  };

  try {
    const result = await handleJob(job);
    await setJobCompleted(jobId, result);
    await publishJobEvent({ jobId, event: "completed", data: result });
    logger.info("job completed", { id: jobId, type });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    await setJobFailed(jobId, reason);
    await publishJobEvent({ jobId, event: "failed", error: reason });
    logger.error("job failed", { id: jobId, type, error: reason });
  } finally {
    clearInterval(renewInterval);
  }

  // Deleted regardless of success/failure — matches the bullmq backend's
  // default (no `attempts` option set on enqueue, so a thrown error fails
  // the job once, no automatic retry). A message only survives to be
  // redelivered if the process itself dies mid-job, same as BullMQ's
  // stalled-job detection redelivering to another worker.
  await sqs.send(new DeleteMessageCommand({ QueueUrl: queueUrl, ReceiptHandle: receiptHandle }));
}

async function pollLoop(): Promise<void> {
  while (!shuttingDown) {
    try {
      const { Messages } = await sqs.send(
        new ReceiveMessageCommand({
          QueueUrl: queueUrl,
          MaxNumberOfMessages: 1,
          WaitTimeSeconds: 20,
          VisibilityTimeout: VISIBILITY_TIMEOUT_SECONDS,
        }),
      );
      for (const message of Messages ?? []) {
        await processMessage(message);
      }
    } catch (error) {
      logger.error("SQS poll failed", { error: error instanceof Error ? error.message : String(error) });
    }
  }
}

const loops = Array.from({ length: env.WORKER_CONCURRENCY }, () => pollLoop());

logger.info("worker started", { backend: "sqs", concurrency: env.WORKER_CONCURRENCY });

// Same grace-period shape as worker/index.ts: wait for in-flight jobs to
// finish, but don't hang forever if one is genuinely stuck.
const SHUTDOWN_GRACE_MS = 10_000;

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    if (shuttingDown) return; // Ctrl-C can deliver both SIGINT and SIGTERM at once
    shuttingDown = true;
    logger.info("worker shutting down", { signal });

    const forceExit = setTimeout(() => {
      logger.warn("graceful shutdown timed out — forcing exit", { graceMs: SHUTDOWN_GRACE_MS });
      process.exit(1);
    }, SHUTDOWN_GRACE_MS);

    await Promise.all(loops);
    clearTimeout(forceExit);
    await closeDb();
    process.exit(0);
  });
}
