// "cards" is the only one of these three that's genuinely slow (many posts,
// throttled by CARD_RENDER_DELAY_MS) — editing a post and rendering one card
// are both fast enough to run synchronously in the API route instead.
export type JobType = "generate" | "regenerate" | "cards" | "seed";

export interface JobView {
  id: string;
  type: string;
  state: string;
  progress: unknown;
  result: unknown;
  error: string | null;
  createdAt: number | null;
  finishedAt: number | null;
}

export interface JobEventHandlers {
  onProgress?: (progress: unknown) => void;
  onCompleted?: (result: unknown) => void;
  onFailed?: (reason: string) => void;
}
