import { newId } from "../util/ids.js";
import { getDb } from "./db.js";
import type { Flow, InputKind, RunRow, RunStatus } from "./types.js";

export interface NewRun {
  flow: Flow;
  config: unknown;
  input_kind: InputKind;
  input_text?: string | null;
  status?: RunStatus;
}

const COLUMN_NAMES = [
  "id",
  "flow",
  "created_at",
  "config_json",
  "input_kind",
  "input_text",
  "status",
  "job_id",
  "error",
  "progress_json",
  "slots_json",
  "claimed_at",
  "claimed_by",
] as const;

export async function insertRun(r: NewRun): Promise<RunRow> {
  const row: RunRow = {
    id: newId(),
    flow: r.flow,
    created_at: new Date().toISOString(),
    config_json: JSON.stringify(r.config),
    input_kind: r.input_kind,
    input_text: r.input_text ?? null,
    status: r.status ?? "queued",
    job_id: null,
    error: null,
    progress_json: null,
    slots_json: null,
    claimed_at: null,
    claimed_by: null,
  };

  const sql = getDb();
  await sql`INSERT INTO runs ${sql(row, ...COLUMN_NAMES)}`;
  return row;
}

export async function getRun(id: string): Promise<RunRow | undefined> {
  const sql = getDb();
  const [row] = await sql<RunRow[]>`SELECT * FROM runs WHERE id = ${id}`;
  return row;
}

export async function latestRun(): Promise<RunRow | undefined> {
  const sql = getDb();
  const [row] = await sql<RunRow[]>`SELECT * FROM runs ORDER BY created_at DESC LIMIT 1`;
  return row;
}

/** Runs newest first, for the API's run list. */
export async function listRuns(limit: number, offset: number): Promise<RunRow[]> {
  const sql = getDb();
  return sql<RunRow[]>`SELECT * FROM runs ORDER BY created_at DESC LIMIT ${limit} OFFSET ${offset}`;
}

export async function setRunStatus(id: string, status: RunStatus, error?: string | null): Promise<void> {
  const sql = getDb();
  await sql`UPDATE runs SET status = ${status}, error = ${error ?? null} WHERE id = ${id}`;
}

export async function setRunJobId(id: string, jobId: string): Promise<void> {
  const sql = getDb();
  await sql`UPDATE runs SET job_id = ${jobId} WHERE id = ${id}`;
}

export async function setRunProgress(id: string, progress: unknown): Promise<void> {
  const sql = getDb();
  await sql`UPDATE runs SET progress_json = ${JSON.stringify(progress)} WHERE id = ${id}`;
}

/** Persisted once, the first time a run's post slots are planned — planPostSlots
 *  shuffles randomly, so a resumed run reuses this instead of reshuffling. */
export async function setRunSlots(id: string, slotsJson: string): Promise<void> {
  const sql = getDb();
  await sql`UPDATE runs SET slots_json = ${slotsJson} WHERE id = ${id}`;
}

/**
 * Atomically claims a run for processing — no held connection, no session-scoped
 * lock. A run is claimable if it's queued/failed, or if it's "running" but its
 * claim has gone stale (the previous attempt presumably died without finishing).
 * `claimToken` is a random value unique to this attempt (see pipeline/run.ts) —
 * stamped onto the row so a later stray renewal from an attempt that's since
 * lost the claim can tell it's no longer the owner. Returns the freshly-claimed
 * row, or undefined if another attempt already owns it.
 */
export async function claimRun(id: string, staleMs: number, claimToken: string): Promise<RunRow | undefined> {
  const sql = getDb();
  const now = new Date().toISOString();
  const staleCutoff = new Date(Date.now() - staleMs).toISOString();

  const [row] = await sql<RunRow[]>`
    UPDATE runs SET status = 'running', claimed_at = ${now}, claimed_by = ${claimToken}
    WHERE id = ${id}
      AND (status IN ('queued', 'failed')
           OR (status = 'running' AND (claimed_at IS NULL OR claimed_at < ${staleCutoff})))
    RETURNING *
  `;
  return row;
}

/**
 * Refreshes a held claim's lease — call periodically while a run is actively
 * being processed, or another attempt may treat it as abandoned and reclaim
 * it once the staleness window passes. Only renews if `claimToken` still
 * matches the row's `claimed_by` — returns false (and renews nothing) if
 * someone else has since claimed the run out from under this attempt, so the
 * caller can tell renewal genuinely failed rather than just erroring.
 */
export async function renewRunClaim(id: string, claimToken: string): Promise<boolean> {
  const sql = getDb();
  const result = await sql`
    UPDATE runs SET claimed_at = ${new Date().toISOString()}
    WHERE id = ${id} AND claimed_by = ${claimToken}
  `;
  return result.count > 0;
}

/** A fresh, authoritative check — does `claimToken` still own this run right
 *  now? Used at checkpoints before starting the next expensive step, so an
 *  attempt that's lost its claim stops promptly instead of continuing to
 *  burn model calls on a run another attempt now owns. */
export async function isRunClaimedBy(id: string, claimToken: string): Promise<boolean> {
  const sql = getDb();
  const [row] = await sql<[{ claimed_by: string | null }]>`SELECT claimed_by FROM runs WHERE id = ${id}`;
  return row?.claimed_by === claimToken;
}
