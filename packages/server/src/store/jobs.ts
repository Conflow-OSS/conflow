import { newId } from "../util/ids.js";
import { getDb } from "./db.js";

/**
 * Status tracking for the sqs queue backend — SQS itself has no
 * job-lookup-by-id API, so this table is the source of truth for
 * `readJob()` and `subscribeToJob()`'s initial state. Not used by the
 * bullmq backend, which tracks this inside BullMQ/Redis instead.
 */
export type JobState = "queued" | "active" | "completed" | "failed";

export interface JobRow {
  id: string;
  type: string;
  status: JobState;
  payload_json: string;
  progress_json: string | null;
  result_json: string | null;
  error: string | null;
  created_at: string;
  finished_at: string | null;
}

const COLUMN_NAMES = [
  "id",
  "type",
  "status",
  "payload_json",
  "progress_json",
  "result_json",
  "error",
  "created_at",
  "finished_at",
] as const;

export async function insertJob(type: string, payload: unknown): Promise<JobRow> {
  const row: JobRow = {
    id: newId(),
    type,
    status: "queued",
    payload_json: JSON.stringify(payload),
    progress_json: null,
    result_json: null,
    error: null,
    created_at: new Date().toISOString(),
    finished_at: null,
  };

  const sql = getDb();
  await sql`INSERT INTO jobs ${sql(row, ...COLUMN_NAMES)}`;
  return row;
}

export async function getJob(id: string): Promise<JobRow | undefined> {
  const sql = getDb();
  const [row] = await sql<JobRow[]>`SELECT * FROM jobs WHERE id = ${id}`;
  return row;
}

export async function setJobActive(id: string): Promise<void> {
  const sql = getDb();
  await sql`UPDATE jobs SET status = 'active' WHERE id = ${id}`;
}

export async function setJobProgress(id: string, progress: unknown): Promise<void> {
  const sql = getDb();
  await sql`UPDATE jobs SET progress_json = ${JSON.stringify(progress)} WHERE id = ${id}`;
}

export async function setJobCompleted(id: string, result: unknown): Promise<void> {
  const sql = getDb();
  await sql`
    UPDATE jobs
    SET status = 'completed', result_json = ${JSON.stringify(result ?? null)}, finished_at = ${new Date().toISOString()}
    WHERE id = ${id}
  `;
}

export async function setJobFailed(id: string, error: string): Promise<void> {
  const sql = getDb();
  await sql`
    UPDATE jobs SET status = 'failed', error = ${error}, finished_at = ${new Date().toISOString()}
    WHERE id = ${id}
  `;
}
