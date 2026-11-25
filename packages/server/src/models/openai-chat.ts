import { HttpError } from "../util/http.js";
import { apiRetry, withRetry } from "../util/retry.js";
import type { Channel, GenerateResult } from "./types.js";

interface ChatResponse {
  choices?: Array<{
    message?: { content?: string; reasoning_content?: string };
    finish_reason?: string;
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
  error?: { message?: string } | string;
}

interface StreamDelta {
  choices?: Array<{
    delta?: { content?: string; reasoning_content?: string };
    finish_reason?: string | null;
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

export interface ChatCall {
  channel: Channel;
  model: string;
  url: string;
  /** resolved per attempt, so an auth token can be refreshed on retry */
  headers: () => Promise<Record<string, string>> | Record<string, string>;
  system: string;
  user: string;
  temperature: number;
  maxTokens: number;
  /** Channel-specific extras merged into the request body — e.g. Vertex's `thinking` toggle. */
  extraBody?: Record<string, unknown>;
}

async function collectStream(res: Response): Promise<ChatResponse> {
  const body = res.body;
  if (!body) throw new Error("streaming response has no body");

  const reader = body.getReader();
  const decoder = new TextDecoder();

  let content = "";
  let finishReason: string | undefined;
  let usage: ChatResponse["usage"];
  let buffer = "";

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";

    for (const line of lines) {
      if (!line.startsWith("data: ")) continue;
      const payload = line.slice(6);
      if (payload === "[DONE]") continue;
      try {
        const chunk = JSON.parse(payload) as StreamDelta;
        const delta = chunk.choices?.[0]?.delta;
        if (delta?.content) content += delta.content;
        const fr = chunk.choices?.[0]?.finish_reason;
        if (fr) finishReason = fr;
        if (chunk.usage) usage = chunk.usage;
      } catch {
        // skip malformed SSE lines
      }
    }
  }

  return {
    choices: [{ message: { content }, finish_reason: finishReason }],
    usage,
  };
}

/** POST an OpenAI-shaped /chat/completions request with the standard retry policy. */
export async function openaiChat(c: ChatCall): Promise<GenerateResult> {
  const body = JSON.stringify({
    model: c.model,
    messages: [
      { role: "system", content: c.system },
      { role: "user", content: c.user },
    ],
    temperature: c.temperature,
    max_tokens: c.maxTokens,
    stream: true,
    ...c.extraBody,
  });

  const json = await withRetry(async (signal) => {
    const headers = { "content-type": "application/json", ...(await c.headers()) };
    const res = await fetch(c.url, { method: "POST", signal, headers, body });
    if (!res.ok) throw new HttpError(res.status, await res.text().catch(() => ""));
    const ct = res.headers.get("content-type") ?? "";
    if (ct.includes("text/event-stream")) return collectStream(res);
    return (await res.json()) as ChatResponse;
  }, apiRetry(`${c.channel} chat`));

  const choice = json.choices?.[0];
  const text = choice?.message?.content?.trim();
  if (!text) {
    const detail = typeof json.error === "string" ? json.error : json.error?.message;
    const reason = choice?.finish_reason;
    const hint =
      reason === "length"
        ? " — hit max_tokens; raise LLM_MAX_TOKENS (thinking models spend most of the budget on reasoning)"
        : "";
    throw new Error(
      `${c.channel}: empty completion${reason ? ` (finish_reason=${reason})` : ""}${hint}` +
        `${detail ? ` ${detail}` : ""}`,
    );
  }

  return {
    text,
    channel: c.channel,
    model: c.model,
    finishReason: choice?.finish_reason,
    usage: {
      promptTokens: json.usage?.prompt_tokens,
      completionTokens: json.usage?.completion_tokens,
    },
  };
}
