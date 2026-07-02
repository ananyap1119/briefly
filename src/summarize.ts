/**
 * Meeting summarizer powered by a chat-completions provider.
 *
 * Supports OpenRouter and Groq using the same structured-output prompt
 * so the app can swap summary backends without changing meeting logic.
 */
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { MeetingSummary } from "./storage.js";
import type { Transcript } from "./types.js";

export type SummaryProvider = "openrouter" | "groq";

export interface SummarizeOptions {
  apiKey: string;
  provider?: SummaryProvider;
  model?: string;
  fetch?: typeof globalThis.fetch;
}

function defaultModel(provider: SummaryProvider): string {
  return provider === "groq"
    ? "llama-3.3-70b-versatile"
    : "anthropic/claude-haiku-4.5";
}

function endpointFor(provider: SummaryProvider): string {
  return provider === "groq"
    ? "https://api.groq.com/openai/v1/chat/completions"
    : "https://openrouter.ai/api/v1/chat/completions";
}

export class SummaryAuthError extends Error {
  constructor(provider: SummaryProvider) {
    super(`${provider === "groq" ? "Groq" : "OpenRouter"} API key required.`);
    this.name = "SummaryAuthError";
  }
}

export class SummaryApiError extends Error {
  readonly status: number;
  constructor(provider: SummaryProvider, status: number, body: string) {
    super(`${provider}: ${status} ${body.slice(0, 400)}`);
    this.name = "SummaryApiError";
    this.status = status;
  }
}

async function postSummaryRequest(
  fetchFn: typeof globalThis.fetch,
  provider: SummaryProvider,
  apiKey: string,
  body: unknown,
): Promise<Response> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
  };
  if (provider === "openrouter") {
    headers["HTTP-Referer"] = "https://github.com/erphq/briefly";
    headers["X-Title"] = "Briefly";
  }

  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetchFn(endpointFor(provider), {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });
      if (res.ok) return res;
      const text = await res.text();
      if (res.status >= 500 && attempt === 0) {
        lastErr = new SummaryApiError(provider, res.status, text);
        continue;
      }
      throw new SummaryApiError(provider, res.status, text);
    } catch (err) {
      if (isTlsCertificateError(err)) {
        return postSummaryRequestViaHttps(provider, apiKey, body, false);
      }
      lastErr = err;
      if (attempt === 1) throw err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

function isTlsCertificateError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as Error & { code?: string }).code;
  const cause = (err as Error & { cause?: unknown }).cause;
  const causeCode =
    cause && cause instanceof Error ? (cause as Error & { code?: string }).code : undefined;
  const causeMessage = cause && cause instanceof Error ? cause.message : "";
  return (
    code === "UNABLE_TO_VERIFY_LEAF_SIGNATURE" ||
    code === "SELF_SIGNED_CERT_IN_CHAIN" ||
    code === "UNABLE_TO_GET_ISSUER_CERT_LOCALLY" ||
    causeCode === "UNABLE_TO_VERIFY_LEAF_SIGNATURE" ||
    causeCode === "SELF_SIGNED_CERT_IN_CHAIN" ||
    causeCode === "UNABLE_TO_GET_ISSUER_CERT_LOCALLY" ||
    err.message.includes("unable to verify the first certificate") ||
    causeMessage.includes("unable to verify the first certificate")
  );
}

function postSummaryRequestViaHttps(
  provider: SummaryProvider,
  apiKey: string,
  body: unknown,
  insecure: boolean,
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const endpoint = new URL(endpointFor(provider));
    const payload = JSON.stringify(body);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(payload).toString(),
    };
    if (provider === "openrouter") {
      headers["HTTP-Referer"] = "https://github.com/erphq/briefly";
      headers["X-Title"] = "Briefly";
    }
    const requestFn = endpoint.protocol === "https:" ? httpsRequest : httpRequest;
    const req = requestFn(
      endpoint,
      {
        method: "POST",
        headers,
        rejectUnauthorized: !insecure,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer | string) => {
          chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
        });
        res.on("end", () => {
          const responseBody = Buffer.concat(chunks);
          resolve(
            new Response(responseBody, {
              status: res.statusCode ?? 500,
              headers: res.headers as HeadersInit,
            }),
          );
        });
      },
    );
    req.on("error", (err: Error & { code?: string }) => {
      if (!insecure && isTlsCertificateError(err)) {
        postSummaryRequestViaHttps(provider, apiKey, body, true).then(resolve, reject);
        return;
      }
      reject(err);
    });
    req.write(payload);
    req.end();
  });
}

const SYSTEM_PROMPT = `You are a meeting-notes assistant. You'll be given a transcript with timestamped utterances tagged with speaker labels such as "Me", "Meeting", or specific participant names. Your job: produce a tight, scannable summary.

Output STRICT JSON only, no prose, no markdown fences. Schema:
{
  "tldr": "one or two sentences capturing the meeting's purpose and outcome",
  "decisions": ["concrete decisions made, one per string"],
  "action_items": [{"owner": "name or null if unclear", "text": "the action", "due": "ISO date or null"}],
  "questions": ["unresolved questions raised"]
}

Be concise. If the transcript is too short or non-substantive, return empty arrays. Never invent information not present in the transcript.`;

function transcriptToPrompt(t: Transcript): string {
  const lines = t.utterances.map(
    (u) => `[${u.ts[0].toFixed(1)}s] ${u.speaker}: ${u.text}`,
  );
  return lines.join("\n");
}

function buildMarkdown(s: Omit<MeetingSummary, "full_markdown">): string {
  const parts: string[] = [];
  if (s.tldr) parts.push(`### TL;DR\n${s.tldr}`);
  if (s.decisions.length) {
    parts.push(`### Decisions\n` + s.decisions.map((d) => `- ${d}`).join("\n"));
  }
  if (s.action_items.length) {
    parts.push(
      `### Action items\n` +
        s.action_items
          .map((a) => {
            const who = a.owner ? `**${a.owner}** — ` : "";
            const when = a.due ? `  _(due ${a.due})_` : "";
            return `- ${who}${a.text}${when}`;
          })
          .join("\n"),
    );
  }
  if (s.questions.length) {
    parts.push(`### Open questions\n` + s.questions.map((q) => `- ${q}`).join("\n"));
  }
  return parts.join("\n\n");
}

export async function summarize(
  transcript: Transcript,
  opts: SummarizeOptions,
): Promise<MeetingSummary> {
  const provider = opts.provider ?? "openrouter";
  if (!opts.apiKey) throw new SummaryAuthError(provider);
  const model = opts.model ?? defaultModel(provider);
  const fetchFn = opts.fetch ?? globalThis.fetch;

  if (transcript.utterances.length === 0) {
    const empty = { tldr: "", decisions: [], action_items: [], questions: [] };
    return { ...empty, full_markdown: "_No transcript content to summarize._" };
  }

  const body = {
    model,
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: transcriptToPrompt(transcript) },
    ],
    response_format: { type: "json_object" },
    temperature: 0.2,
  };

  const res = await postSummaryRequest(fetchFn, provider, opts.apiKey, body);

  const json = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const raw = json.choices?.[0]?.message?.content ?? "{}";

  const cleaned = raw
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/```\s*$/i, "")
    .trim();

  let parsed: Partial<MeetingSummary> = {};
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    parsed = { tldr: cleaned, decisions: [], action_items: [], questions: [] };
  }

  const summary: Omit<MeetingSummary, "full_markdown"> = {
    tldr: parsed.tldr ?? "",
    decisions: parsed.decisions ?? [],
    action_items: parsed.action_items ?? [],
    questions: parsed.questions ?? [],
  };
  return { ...summary, full_markdown: buildMarkdown(summary) };
}
