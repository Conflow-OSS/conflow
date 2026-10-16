import { readFileSync } from "node:fs";
import { loadEnv } from "../config/load.js";
import { embedDocuments } from "../embeddings/voyage.js";
import type { ContentModel } from "../models/types.js";
import { listGoldenPosts } from "../store/golden-posts.js";
import { countByStatus, insertPost, listPostsByTopic } from "../store/posts.js";
import {
  claimRun,
  insertRun,
  isRunClaimedBy,
  renewRunClaim,
  setRunProgress,
  setRunSlots,
  setRunStatus,
} from "../store/runs.js";
import { insertTopic, listTopicsByRun, setTopicLessons } from "../store/topics.js";
import type { GoldenPostRow, RunRow, TopicRow } from "../store/types.js";
import { nearestLedgerMatch, upsertEmbedding } from "../store/vec.js";
import { newId } from "../util/ids.js";
import { logger } from "../util/logger.js";
import { type EmbeddedPost, findDuplicate, loadEmbeddingsForPosts } from "./dedup.js";
import { expandAngleIntoLessons, expandStoryIntoTopics, expandTopicIntoAngles } from "./expand.js";
import { type GeneratedPost, generatePost } from "./generate.js";
import { loadTopicList, parseTopicList } from "./inputs.js";
import { type PostSlot, planPostSlots } from "./plan.js";

/** Rebuilt from the DB rather than accumulated in memory, so it's correct
 *  whether this is a run's first attempt or a resumed one. */
async function summarizeRun(runId: string): Promise<MatrixRunResult> {
  const counts = await countByStatus(runId);
  const postsCreated = Object.values(counts).reduce((sum, n) => sum + n, 0);
  return {
    runId,
    postsCreated,
    flaggedForLength: counts.flag_length ?? 0,
    flaggedAsDuplicate: counts.flag_dup ?? 0,
  };
}

export interface MatrixRunResult {
  runId: string;
  postsCreated: number;
  flaggedForLength: number;
  flaggedAsDuplicate: number;
}

export interface RunProgress {
  phase: "expanding" | "generating" | "done";
  postsCreated: number;
  postsExpected: number;
}

export type ProgressReporter = (progress: RunProgress) => void | Promise<void>;

function runConfig(model: ContentModel) {
  const env = loadEnv();
  return { topicCount: env.GEN_X, anglesPerTopic: env.GEN_Y, postsPerAngle: env.GEN_Z, model: model.model };
}

export interface RunConfig {
  topicCount: number;
  anglesPerTopic: number;
  postsPerAngle: number;
}

/**
 * The run's own recorded config is the source of truth for how it executes —
 * not a fresh `loadEnv()` read at execution time, which could silently differ
 * from what was actually requested if the env changed between queuing and the
 * worker picking it up. The CLI's entrypoints below build this from env
 * directly (there's no per-invocation override there); the API lets a caller
 * override any of the three explicitly, falling back to env per-field.
 * Missing/malformed fields (e.g. a run row from before this existed) fall
 * back to env too, so old rows keep working unchanged.
 */
export function parseRunConfig(configJson: string): RunConfig {
  const env = loadEnv();
  let parsed: Partial<RunConfig> = {};
  try {
    parsed = JSON.parse(configJson) as Partial<RunConfig>;
  } catch {
    // leave parsed empty — every field below falls back to env
  }
  return {
    topicCount: parsed.topicCount ?? env.GEN_X,
    anglesPerTopic: parsed.anglesPerTopic ?? env.GEN_Y,
    postsPerAngle: parsed.postsPerAngle ?? env.GEN_Z,
  };
}

// ── CLI entrypoints — read the input file, create the run row, then execute ──

export async function runMatrixFlowFromTopicList(
  topicListPath: string,
  model: ContentModel,
): Promise<MatrixRunResult> {
  const baseTopics = loadTopicList(topicListPath);
  const run = await insertRun({
    flow: "matrix",
    config: runConfig(model),
    input_kind: "topic_list",
    input_text: baseTopics.join("\n"),
  });
  return runGenerationForRun(run, model);
}

export async function runMatrixFlowFromStory(
  storyPath: string,
  model: ContentModel,
): Promise<MatrixRunResult> {
  const story = readFileSync(storyPath, "utf8").trim();
  if (story.length === 0) {
    throw new Error(`story file is empty: ${storyPath}`);
  }
  const run = await insertRun({
    flow: "matrix",
    config: runConfig(model),
    input_kind: "story",
    input_text: story,
  });
  return runGenerationForRun(run, model);
}

/**
 * Case-study flow: like the story flow, but the case study is Prince's own
 * project, so its full text is passed as source facts and the model writes
 * grounded, first-person posts instead of general advice.
 */
export async function runCaseStudyFlow(
  caseStudyPath: string,
  model: ContentModel,
): Promise<MatrixRunResult> {
  const caseStudy = readFileSync(caseStudyPath, "utf8").trim();
  if (caseStudy.length === 0) {
    throw new Error(`case study file is empty: ${caseStudyPath}`);
  }
  const run = await insertRun({
    flow: "casestudy",
    config: runConfig(model),
    input_kind: "story",
    input_text: caseStudy,
  });
  return runGenerationForRun(run, model);
}

/** How long a run's claim can go unrenewed before another attempt may treat
 *  it as abandoned and take over. Generous on purpose — the same reasoning
 *  as worker/index.ts's BullMQ lockDuration: a long-running process's own
 *  timers (including the heartbeat below) can fall behind for a while
 *  without the process actually being dead. */
const STALE_CLAIM_MS = 10 * 60 * 1000;

/** How often an active attempt refreshes its claim while processing. Comfortably
 *  more frequent than STALE_CLAIM_MS needs, so a single slow tick never causes
 *  a false reclaim. */
const CLAIM_HEARTBEAT_MS = 60 * 1000;

/**
 * Thrown when a checkpoint notices this attempt no longer owns the run's
 * claim — caught specially so the run is left alone (not marked "failed")
 * when this happens; another attempt already owns it. See
 * assertStillClaimed() and its call sites in runMatrixLoop /
 * generateAndPersistLessons.
 */
class ClaimLostError extends Error {
  constructor(runId: string) {
    super(`lost the claim on run ${runId} to another attempt`);
    this.name = "ClaimLostError";
  }
}

/**
 * The checkpoint itself: call before starting the next expensive step (an
 * angle-expansion call, a lesson-expansion call, generating one post). A
 * fresh, authoritative DB read rather than a cached flag — simpler (one
 * source of truth: the row itself) and gives a tight bound on wasted work,
 * since it catches a lost claim at the very next checkpoint rather than
 * waiting for the next heartbeat tick.
 */
async function assertStillClaimed(runId: string, claimToken: string): Promise<void> {
  if (!(await isRunClaimedBy(runId, claimToken))) {
    throw new ClaimLostError(runId);
  }
}

/**
 * Execute a generation run whose row already exists. Both the CLI (right after
 * creating the row) and the queue worker (picking up a queued row) call this.
 * Moves the run through running → completed / failed and reports progress.
 *
 * Safe to call more than once for the same run — a redelivered queue job (a
 * stalled BullMQ lock, an SQS redelivery, a Spot interruption) lands here too.
 * Two guards make that safe instead of wasteful:
 *   - if the run already reached "completed", this is a no-op — deliberately
 *     NOT true for "failed" too: a run can fail for a transient reason (a
 *     network blip that exhausted its retries, say), and failed runs aren't
 *     just inert history — see runs.ts's RunStatus / the CLI's lack of any
 *     "retry" command for why nothing currently re-invokes this on a failed
 *     run automatically, but if anything ever does (a future retry action, a
 *     human re-enqueueing it by hand), it must actually resume, not silently
 *     no-op forever.
 *   - claimRun() atomically marks the run "running" only if nothing else
 *     currently holds a live claim on it — a second attempt that arrives
 *     while the first is still working backs off immediately rather than
 *     racing it. Unlike a session-scoped advisory lock, this needs no held
 *     connection: it's a single UPDATE, safe under any connection pooler
 *     (RDS Proxy, PgBouncer) and identical regardless of which job queue
 *     (BullMQ or SQS) redelivered the message. A periodic heartbeat renews
 *     the claim for as long as this attempt is actually still working.
 *
 * If this attempt *does* lose its claim — the heartbeat couldn't renew it,
 * meaning another attempt's claimRun() won it back after this one looked
 * stale — it doesn't just keep going regardless. assertStillClaimed()
 * checkpoints inside runMatrixLoop/generateAndPersistLessons notice at the
 * next opportunity (before starting the next angle/lesson/post-generation
 * step) and throw ClaimLostError, caught here and treated as a clean stop:
 * logged, summarized, returned — never marked "failed". Marking it failed
 * would be wrong and actively harmful, since another attempt is legitimately
 * `running` it at that exact moment; stomping that would race the real
 * owner's own status writes.
 *
 * Within a single, claim-holding attempt, runMatrixLoop/generateAndPersistLessons
 * also resume from whatever's already in the DB (existing topics, lessons,
 * posts) rather than redoing it — see their own comments.
 */
export async function runGenerationForRun(
  run: RunRow,
  model: ContentModel,
  onProgress?: ProgressReporter,
): Promise<MatrixRunResult> {
  if (run.status === "completed") {
    logger.info("run already finished — a redelivered job has nothing to do", {
      runId: run.id,
      status: run.status,
    });
    return summarizeRun(run.id);
  }

  const claimToken = newId();
  const claimed = await claimRun(run.id, STALE_CLAIM_MS, claimToken);
  if (!claimed) {
    logger.warn("another attempt already holds a live claim — stepping aside", { runId: run.id });
    return summarizeRun(run.id);
  }

  const heartbeat = setInterval(() => {
    renewRunClaim(run.id, claimToken)
      .then((renewed) => {
        if (!renewed) {
          // Just a log here — the actual abort happens at the next
          // checkpoint's assertStillClaimed() call, not from this timer.
          logger.warn("lost the claim on this run — will abort at the next checkpoint", { runId: run.id });
        }
      })
      .catch((error) => {
        logger.warn("failed to renew run claim", { runId: run.id, error: String(error) });
      });
  }, CLAIM_HEARTBEAT_MS);

  try {
    return await runGenerationLocked(claimed, model, claimToken, onProgress);
  } catch (error) {
    if (error instanceof ClaimLostError) {
      logger.info("run aborted at a checkpoint — another attempt now owns it, not marking as failed", {
        runId: run.id,
      });
      return summarizeRun(run.id);
    }
    throw error;
  } finally {
    clearInterval(heartbeat);
  }
}

async function runGenerationLocked(
  run: RunRow,
  model: ContentModel,
  claimToken: string,
  onProgress?: ProgressReporter,
): Promise<MatrixRunResult> {
  const config = parseRunConfig(run.config_json);

  const report: ProgressReporter = async (progress) => {
    await setRunProgress(run.id, progress);
    if (onProgress) await onProgress(progress);
  };

  // No setRunStatus(run.id, "running") here — claimRun() already set it as
  // part of the atomic claim above.
  try {
    const story = run.input_text ?? "";
    let baseTopics: string[];

    if (run.input_kind === "topic_list") {
      baseTopics = parseTopicList(story);
    } else {
      await report({ phase: "expanding", postsCreated: 0, postsExpected: 0 });
      baseTopics = await expandStoryIntoTopics(story, config.topicCount, model);
      logger.info("story expanded into topics", { runId: run.id, count: baseTopics.length });
    }

    const sourceFacts = run.flow === "casestudy" ? story : undefined;
    await runMatrixLoop({
      run,
      baseTopics,
      sourceFacts,
      model,
      report,
      anglesPerTopic: config.anglesPerTopic,
      postsPerAngle: config.postsPerAngle,
      claimToken,
    });

    const result = await summarizeRun(run.id);
    await setRunStatus(run.id, "completed");
    await report({
      phase: "done",
      postsCreated: result.postsCreated,
      postsExpected: result.postsCreated,
    });
    return result;
  } catch (error) {
    if (error instanceof ClaimLostError) {
      // Deliberately not marked "failed" — propagate up to
      // runGenerationForRun, which treats this as a clean stop, not an error.
      throw error;
    }
    const message = error instanceof Error ? error.message : String(error);
    await setRunStatus(run.id, "failed", message);
    logger.error("generation run failed", { runId: run.id, error: message });
    throw error;
  }
}

/**
 * The matrix loop: for each base topic, expand into GEN_Y angles, then generate
 * GEN_Z posts per angle, checking each for near-duplicates before it is stored.
 *
 * Resumable: everything it's about to do, it first checks the DB for.
 *   - the post-slot plan (format/hook/golden per position) is persisted once
 *     on the run and reused — planPostSlots shuffles randomly, so recomputing
 *     it on a resumed run would hand an already-generated post a different
 *     slot than it actually got, and a not-yet-generated one a different one
 *     than it was always going to get.
 *   - a base topic that already has topic rows skips re-asking the model for
 *     angles; it reuses the stored rows instead.
 *   - generateAndPersistLessons does the same one level deeper, for lessons
 *     and posts.
 */
async function runMatrixLoop(input: {
  run: RunRow;
  baseTopics: string[];
  sourceFacts?: string;
  model: ContentModel;
  report: ProgressReporter;
  anglesPerTopic: number;
  postsPerAngle: number;
  claimToken: string;
}): Promise<void> {
  const { run, baseTopics, model, sourceFacts, report, anglesPerTopic, postsPerAngle, claimToken } = input;

  const postsExpected = baseTopics.length * anglesPerTopic * postsPerAngle;

  logger.info("matrix run start", {
    runId: run.id,
    topics: baseTopics.length,
    anglesPerTopic,
    postsPerAngle,
    postsExpected,
  });

  // Fetched once, up front — fails fast (before any topic-expansion LLM
  // calls) if there's nothing to plan the format/hook/voice mix from.
  const goldenPosts = await listGoldenPosts();

  let postSlots: PostSlot[];
  if (run.slots_json) {
    postSlots = JSON.parse(run.slots_json) as PostSlot[];
  } else {
    postSlots = planPostSlots(postsExpected, goldenPosts);
    await setRunSlots(run.id, JSON.stringify(postSlots));
  }
  let nextSlotIndex = 0;

  const existingTopics = await listTopicsByRun(run.id);
  const topicsByBaseIndex = new Map<number, TopicRow[]>();
  for (const topic of existingTopics) {
    const forBase = topicsByBaseIndex.get(topic.base_index) ?? [];
    forBase.push(topic);
    topicsByBaseIndex.set(topic.base_index, forBase);
  }

  for (let baseIndex = 0; baseIndex < baseTopics.length; baseIndex++) {
    // Checkpoint: before the (possibly model-calling) angle expansion below.
    await assertStillClaimed(run.id, claimToken);

    const baseTopic = baseTopics[baseIndex]!;
    const existingForBase = (topicsByBaseIndex.get(baseIndex) ?? []).sort(
      (a, b) => a.angle_index - b.angle_index,
    );

    let angles: string[];
    if (existingForBase.length > 0) {
      angles = existingForBase.map((topic) => topic.angle_text);
      logger.info("topic's angles already stored — resuming", {
        runId: run.id,
        baseTopic,
        angleCount: angles.length,
      });
    } else {
      angles = await expandTopicIntoAngles(baseTopic, anglesPerTopic, model);
      logger.info("topic expanded", { baseTopic, angles });
    }

    for (let angleIndex = 0; angleIndex < angles.length; angleIndex++) {
      // Checkpoint: before the (possibly model-calling) lesson expansion below.
      await assertStillClaimed(run.id, claimToken);

      const angle = angles[angleIndex]!;
      const topicRow =
        existingForBase.find((topic) => topic.angle_index === angleIndex) ??
        (await insertTopic({
          run_id: run.id,
          base_text: baseTopic,
          base_index: baseIndex,
          angle_text: angle,
          angle_index: angleIndex,
        }));

      let lessons: string[];
      if (topicRow.lessons_json) {
        lessons = JSON.parse(topicRow.lessons_json) as string[];
      } else {
        lessons = await expandAngleIntoLessons(baseTopic, angle, postsPerAngle, model, sourceFacts);
        await setTopicLessons(topicRow.id, JSON.stringify(lessons));
        logger.info("angle expanded into lessons", { angle, lessons });
      }

      const slotsForThisAngle = postSlots.slice(nextSlotIndex, nextSlotIndex + postsPerAngle);
      nextSlotIndex += postsPerAngle;

      await generateAndPersistLessons({
        runId: run.id,
        topicId: topicRow.id,
        baseTopic,
        angle,
        lessons,
        slots: slotsForThisAngle,
        sourceFacts,
        model,
        goldenPosts,
        claimToken,
      });

      const progressSoFar = await summarizeRun(run.id);
      await report({
        phase: "generating",
        postsCreated: progressSoFar.postsCreated,
        postsExpected,
      });
    }
  }

  logger.info("matrix run done", { runId: run.id });
}

/**
 * Resumable at the post level: a variant_index that already has a stored post
 * is left alone, so an interrupted-and-retried angle only generates whatever
 * was actually missing.
 *
 * Narrower residual gap than before, deliberately not closed further here:
 * the per-post assertStillClaimed() checkpoint below only runs *between*
 * iterations of the missingIndexes loop — it can't interrupt a generatePost()
 * call that's already in flight. So if this attempt loses its claim while
 * mid-flight on one specific model call, that one call's cost is sunk (wasted
 * — the LLM call completes, but its result may get discarded if the DB write
 * right after it also loses the race, see below), but no *further* calls
 * start once the next checkpoint notices. That's a real improvement over the
 * old all-or-nothing version of this gap (where the entire rest of the
 * angle — every remaining post — could run before anything noticed), not a
 * full close of it. Closing it completely would mean cancelling the in-flight
 * call itself via an AbortSignal (deliberately not done — see the
 * conversation this shipped from, "Level 2", left for later if it's ever
 * worth the extra plumbing into the model-calling layer).
 *
 * There's still no DB constraint on (topic_id, variant_index) as a second
 * line of defense against the single in-flight call racing a reclaim,
 * because posts' regenerate path legitimately reuses the same pair for a
 * replacement row — closing that fully means changing regenerate to free the
 * pair before writing the replacement, not after, a separate, riskier change
 * left for later.
 */
async function generateAndPersistLessons(input: {
  runId: string;
  topicId: string;
  baseTopic: string;
  angle: string;
  lessons: string[];
  slots: PostSlot[];
  sourceFacts?: string;
  model: ContentModel;
  goldenPosts: GoldenPostRow[];
  claimToken: string;
}): Promise<void> {
  const env = loadEnv();

  const existingPosts = await listPostsByTopic(input.topicId);
  const existingVariantIndexes = new Set(existingPosts.map((post) => post.variant_index));
  const missingIndexes = input.lessons
    .map((_lesson, index) => index)
    .filter((index) => !existingVariantIndexes.has(index));

  if (missingIndexes.length === 0) {
    logger.info("angle already fully generated — resuming", {
      angle: input.angle,
      topicId: input.topicId,
    });
    return;
  }

  // Phase 1 — one post per missing lesson. Every lesson under this angle is
  // still passed as context (not just the missing ones), so a post generated
  // now still stays off a sibling that was written in an earlier attempt.
  //
  // A lost claim is caught HERE, not let through directly — breaking out of
  // the loop while remembering to re-throw after Phase 2, rather than
  // propagating immediately. Letting it propagate immediately would skip
  // Phase 2 entirely, discarding any posts already generated earlier in
  // this very batch — exactly the already-sunk-cost work Phase 2's own
  // comment below says is worth keeping.
  const generatedVariants: Array<{ variant: GeneratedPost; slot: PostSlot; lesson: string; variantIndex: number }> =
    [];
  let claimLostDuringGeneration = false;
  for (const variantIndex of missingIndexes) {
    // Checkpoint: before each individual (model-calling) post generation —
    // the most frequent and expensive step, so this is where most of the
    // benefit of checking at all comes from.
    try {
      await assertStillClaimed(input.runId, input.claimToken);
    } catch (error) {
      if (!(error instanceof ClaimLostError)) throw error;
      claimLostDuringGeneration = true;
      break;
    }

    const lesson = input.lessons[variantIndex]!;
    const slot = input.slots[variantIndex]!;
    const otherLessons = input.lessons.filter((_, index) => index !== variantIndex);

    const variant = await generatePost(
      {
        mode: "generate",
        topic: input.baseTopic,
        angle: input.angle,
        lesson,
        otherLessons,
        format: slot.format,
        hookStyle: slot.hookStyle,
        variantNumber: variantIndex + 1,
        variantCount: input.lessons.length,
        summaryMaxChars: env.SUMMARY_MAX_CHARS,
        sourceFacts: input.sourceFacts,
      },
      input.model,
      input.goldenPosts,
    );
    generatedVariants.push({ variant, slot, lesson, variantIndex });
  }

  // Phase 2 — embed the newly generated ones, seed sibling context with
  // whatever this topic already had stored (from an earlier, interrupted
  // attempt), then dedup-check and store each new variant in order.
  //
  // Deliberately NOT checked at each iteration here, unlike Phase 1: these
  // posts are already generated — the expensive, abortable work is done.
  // Storing them is strictly useful even if the claim was lost partway
  // through this batch, since it saves whoever takes over next from
  // redoing this exact LLM work (the variant_index check at the top of this
  // function would otherwise treat it as still missing).
  //
  // Runs even if claimLostDuringGeneration — generatedVariants may just be
  // empty (if the claim was lost before even the first post), in which case
  // this is a cheap no-op. embedDocuments([]) specifically needs to tolerate
  // an empty batch for that case.
  const embeddings = await embedDocuments(generatedVariants.map((g) => g.variant.parsed.body));
  const storedSiblingEmbeddings: EmbeddedPost[] = await loadEmbeddingsForPosts(
    existingPosts.map((post) => post.id),
  );

  for (let i = 0; i < generatedVariants.length; i++) {
    const { variant, slot, lesson, variantIndex } = generatedVariants[i]!;
    const embedding = embeddings[i]!;

    let status = variant.status;
    let flagReason = variant.flagReason;
    let duplicateOfPostId: string | null = null;
    let duplicateScore: number | null = null;

    if (status === "ok") {
      const ledgerMatch = await nearestLedgerMatch(embedding, {
        excludeTopicId: input.topicId,
        windowDays: env.DEDUP_LEDGER_WINDOW_DAYS,
      });
      const match = findDuplicate({
        postEmbedding: embedding,
        siblingEmbeddings: storedSiblingEmbeddings,
        siblingThreshold: env.DEDUP_SIBLING_THRESHOLD,
        ledgerMatch,
        ledgerThreshold: env.DEDUP_LEDGER_THRESHOLD,
      });
      if (match) {
        status = "flag_dup";
        flagReason = match.reason;
        duplicateOfPostId = match.duplicateOfPostId;
        duplicateScore = match.similarity;
      }
    }

    const post = await insertPost({
      kind: "generated",
      run_id: input.runId,
      topic_id: input.topicId,
      variant_index: variantIndex,
      format: slot.format,
      hook_style: slot.hookStyle,
      golden_post_id: slot.goldenPostId,
      topic_angle: variant.parsed.topicAngle,
      lesson_text: lesson,
      body: variant.parsed.body,
      summary: variant.parsed.summary,
      status,
      flag_reason: flagReason,
      dup_of_id: duplicateOfPostId,
      dup_score: duplicateScore,
      model_channel: input.model.channel,
      model_id: input.model.model,
    });
    await upsertEmbedding(post.id, embedding);
    storedSiblingEmbeddings.push({ postId: post.id, embedding });

    logger.info("post stored", {
      baseTopic: input.baseTopic,
      angle: input.angle,
      variantIndex,
      format: slot.format,
      status,
    });
  }

  // Only now, after whatever was already generated has been safely
  // persisted, propagate the abort — runMatrixLoop's checkpoint on its next
  // loop iteration would also catch this, but there is no next iteration to
  // reach otherwise: this throw is what actually stops the angle/topic loop
  // from moving on to work that was never going to be checked again before
  // this function returned.
  if (claimLostDuringGeneration) {
    throw new ClaimLostError(input.runId);
  }
}
