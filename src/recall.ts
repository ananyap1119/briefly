/**
 * Recall.ai bot adapter.
 *
 * v0.2 ships a thin shape over Recall's REST API. It does not poll;
 * the caller drives the lifecycle (`scheduleBot` → poll
 * `getBotStatus` → call `getTranscript` once status is `transcribing`
 * or `done`). The polling loop belongs in the orchestrator, not the
 * adapter.
 *
 * Pass a `fetch` impl through `RecallAdapterConfig.fetch` to inject
 * test doubles. Without that, the adapter calls `globalThis.fetch`.
 */
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type {
  BotAdapter,
  BotStatus,
  ScheduleBotOptions,
  ScheduleBotResult,
} from "./bot.js";
import type { Transcript, Utterance } from "./types.js";

export interface RecallAdapterConfig {
  apiKey: string;
  /**
   * Base URL for the Recall API. Defaults to the us-west-2 region.
   * Override for eu-central-1 etc., or to point at a mock server.
   */
  baseUrl?: string;
  /** Custom fetch implementation. Defaults to `globalThis.fetch`. */
  fetch?: typeof globalThis.fetch;
}

const DEFAULT_BASE_URL = "https://us-west-2.recall.ai";
const TRANSCRIPT_READY_TIMEOUT_MS = 2 * 60 * 1_000;
const TRANSCRIPT_READY_POLL_MS = 3_000;
const REGION_BASE_URLS = [
  "https://us-west-2.recall.ai",
  "https://us-east-1.recall.ai",
  "https://eu-central-1.recall.ai",
  "https://ap-northeast-1.recall.ai",
];

export class RecallApiError extends Error {
  readonly status: number;
  readonly body: string;

  constructor(status: number, body: string) {
    super(`recall: ${status} ${body.slice(0, 200)}`);
    this.name = "RecallApiError";
    this.status = status;
    this.body = body;
  }
}

interface RecallStatusChange {
  code: string;
  created_at?: string;
}

interface RecallBotResponse {
  id: string;
  status_changes?: RecallStatusChange[];
  recordings?: Array<{ id: string }>;
}

interface RecallWord {
  text: string;
  start_timestamp: number | null;
  end_timestamp: number | null;
}

interface RecallTranscriptUtterance {
  speaker: string;
  words: RecallWord[];
}

interface RecallTranscriptListResponse {
  next?: string | null;
  previous?: string | null;
  results?: RecallTranscriptArtifact[];
}

interface RecallTranscriptArtifact {
  id: string;
  status?: string;
  data?: {
    download_url?: string | null;
  };
}

interface RecallAudioMixedListResponse {
  results?: RecallAudioMixedArtifact[];
}

interface RecallAudioMixedArtifact {
  id: string;
  status?: string;
  data?: {
    download_url?: string | null;
  };
}

interface RecallAudioSeparateListResponse {
  results?: RecallAudioSeparateArtifact[];
}

interface RecallAudioSeparateArtifact {
  id: string;
  status?: string;
  data?: {
    download_url?: string | null;
  };
}

interface RecallDownloadedTranscriptChunk {
  participant?: {
    name?: string | null;
  } | null;
  words?: Array<{
    text?: string;
    start_timestamp?: {
      absolute?: string | null;
      relative?: number | null;
    } | null;
    end_timestamp?: {
      absolute?: string | null;
      relative?: number | null;
    } | null;
  }>;
}

interface RecallDownloadedAudioPart {
  id: string;
  participant?: {
    id?: number;
    name?: string | null;
    email?: string | null;
  } | null;
  start_timestamp?: {
    absolute?: string | null;
    relative?: number | null;
  } | null;
  duration?: number | null;
  download_url?: string;
}

export interface RecallAudioPart {
  downloadUrl: string;
  durationS: number;
  offsetS: number;
  speaker: string;
}

export interface RecallRecordingMedia {
  mixedAudioDownloadUrl?: string | null;
  recordingId: string;
  separateAudioParts: RecallAudioPart[];
}

export interface RecallMediaAdapter {
  getRecordingMedia(botId: string): Promise<RecallRecordingMedia>;
  downloadMedia(url: string): Promise<Uint8Array>;
}

export function createRecallAdapter(cfg: RecallAdapterConfig): BotAdapter & RecallMediaAdapter {
  let activeBaseUrl = (cfg.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, "");
  const fetchFn = cfg.fetch ?? globalThis.fetch;
  const headers = {
    Authorization: `Token ${cfg.apiKey}`,
    "Content-Type": "application/json",
  };

  async function call<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetchWithRegionFallback(path, init);
    if (!res.ok) {
      throw new RecallApiError(res.status, await res.text());
    }
    return (await res.json()) as T;
  }

  async function fetchWithRegionFallback(path: string, init?: RequestInit): Promise<Response> {
    const first = await fetchFn(`${activeBaseUrl}${path}`, { ...init, headers });
    if (first.ok || cfg.baseUrl || first.status !== 401) {
      return first;
    }

    for (const candidate of REGION_BASE_URLS) {
      if (candidate === activeBaseUrl) continue;
      const retry = await fetchFn(`${candidate}${path}`, { ...init, headers });
      if (retry.ok) {
        activeBaseUrl = candidate;
        return retry;
      }
    }

    return first;
  }

  return {
    async scheduleBot(opts: ScheduleBotOptions): Promise<ScheduleBotResult> {
      const body: Record<string, unknown> = {
        meeting_url: opts.meetingUrl,
        bot_name: opts.botName ?? "briefly",
        recording_config: {
          audio_mixed_mp3: {},
          audio_separate_mp3: {},
          transcript: {
            provider: {
              meeting_captions: {},
            },
          },
        },
      };
      if (opts.joinAt) body.join_at = opts.joinAt;
      const res = await call<RecallBotResponse>("/api/v1/bot/", {
        method: "POST",
        body: JSON.stringify(body),
      });
      return { botId: res.id };
    },

    async getBotStatus(botId: string): Promise<BotStatus> {
      const res = await call<RecallBotResponse>(
        `/api/v1/bot/${encodeURIComponent(botId)}/`,
      );
      const changes = res.status_changes ?? [];
      const last = changes.length > 0 ? changes[changes.length - 1] : undefined;
      return mapRecallStatus(last?.code);
    },

    async getTranscript(botId: string): Promise<Transcript> {
      const bot = await call<RecallBotResponse>(
        `/api/v1/bot/${encodeURIComponent(botId)}/`,
      );
      const recordingId = bot.recordings?.[0]?.id;
      if (!recordingId) {
        throw new Error("recall: no recording found for completed bot");
      }
      const artifact = await waitForTranscriptArtifact(recordingId);
      const downloadUrl = artifact.data?.download_url;
      if (!downloadUrl) throw new Error("recall: transcript artifact is not ready yet");
      const downloaded = JSON.parse(
        new TextDecoder().decode(await downloadMediaBytes(downloadUrl)),
      ) as RecallDownloadedTranscriptChunk[];
      return {
        meeting_id: botId,
        utterances: normalizeDownloadedTranscript(downloaded),
      };
    },

    async getRecordingMedia(botId: string): Promise<RecallRecordingMedia> {
      const recordingId = await getRecordingId(botId);
      const [audioSeparate, audioMixed] = await Promise.all([
        waitForAudioSeparateArtifact(recordingId),
        waitForAudioMixedArtifact(recordingId),
      ]);

      const separateAudioParts = audioSeparate?.data?.download_url
        ? await downloadAudioParts(audioSeparate.data.download_url)
        : [];

      return {
        recordingId,
        mixedAudioDownloadUrl: audioMixed?.data?.download_url ?? null,
        separateAudioParts,
      };
    },

    async downloadMedia(url: string): Promise<Uint8Array> {
      return downloadMediaBytes(url);
    },

    async endBot(botId: string): Promise<void> {
      const res = await fetchFn(
        `${activeBaseUrl}/api/v1/bot/${encodeURIComponent(botId)}/leave_call/`,
        { method: "POST", headers },
      );
      if (!res.ok && res.status !== 409 /* already left */) {
        throw new RecallApiError(res.status, await res.text());
      }
    },
  };

  async function waitForTranscriptArtifact(recordingId: string): Promise<RecallTranscriptArtifact> {
    const deadline = Date.now() + TRANSCRIPT_READY_TIMEOUT_MS;
    let lastArtifact: RecallTranscriptArtifact | undefined;
    while (Date.now() < deadline) {
      const transcriptList = await call<RecallTranscriptListResponse>(
        `/api/v1/transcript/?recording_id=${encodeURIComponent(recordingId)}`,
      );
      const artifact =
        transcriptList.results?.find((item) => item.status === "done" && item.data?.download_url) ??
        transcriptList.results?.find((item) => item.data?.download_url) ??
        transcriptList.results?.[0];
      if (artifact?.data?.download_url) return artifact;
      if (artifact) lastArtifact = artifact;
      await sleep(TRANSCRIPT_READY_POLL_MS);
    }
    if (lastArtifact?.status) {
      throw new Error(`recall: transcript artifact is not ready yet (status: ${lastArtifact.status})`);
    }
    throw new Error("recall: transcript artifact is not ready yet");
  }

  async function getRecordingId(botId: string): Promise<string> {
    const bot = await call<RecallBotResponse>(`/api/v1/bot/${encodeURIComponent(botId)}/`);
    const recordingId = bot.recordings?.[0]?.id;
    if (!recordingId) {
      throw new Error("recall: no recording found for completed bot");
    }
    return recordingId;
  }

  async function waitForAudioMixedArtifact(
    recordingId: string,
  ): Promise<RecallAudioMixedArtifact | undefined> {
    const deadline = Date.now() + TRANSCRIPT_READY_TIMEOUT_MS;
    let lastArtifact: RecallAudioMixedArtifact | undefined;
    while (Date.now() < deadline) {
      const list = await call<RecallAudioMixedListResponse>(
        `/api/v1/audio_mixed/?recording_id=${encodeURIComponent(recordingId)}`,
      );
      const artifact =
        list.results?.find((item) => item.status === "done" && item.data?.download_url) ??
        list.results?.find((item) => item.data?.download_url) ??
        list.results?.[0];
      if (artifact?.data?.download_url) return artifact;
      if (artifact) lastArtifact = artifact;
      await sleep(TRANSCRIPT_READY_POLL_MS);
    }
    return lastArtifact;
  }

  async function waitForAudioSeparateArtifact(
    recordingId: string,
  ): Promise<RecallAudioSeparateArtifact | undefined> {
    const deadline = Date.now() + TRANSCRIPT_READY_TIMEOUT_MS;
    let lastArtifact: RecallAudioSeparateArtifact | undefined;
    while (Date.now() < deadline) {
      const list = await call<RecallAudioSeparateListResponse>(
        `/api/v1/audio_separate/?recording_id=${encodeURIComponent(recordingId)}`,
      );
      const artifact =
        list.results?.find((item) => item.status === "done" && item.data?.download_url) ??
        list.results?.find((item) => item.data?.download_url) ??
        list.results?.[0];
      if (artifact?.data?.download_url) return artifact;
      if (artifact) lastArtifact = artifact;
      await sleep(TRANSCRIPT_READY_POLL_MS);
    }
    return lastArtifact;
  }

  async function downloadAudioParts(downloadUrl: string): Promise<RecallAudioPart[]> {
    const downloaded = JSON.parse(
      new TextDecoder().decode(await downloadMediaBytes(downloadUrl)),
    ) as RecallDownloadedAudioPart[];
    return downloaded
      .filter((part) => part.download_url)
      .map((part) => ({
        downloadUrl: part.download_url!,
        durationS: part.duration ?? 0,
        offsetS: part.start_timestamp?.relative ?? 0,
        speaker: part.participant?.name?.trim() || "Speaker",
      }));
  }

  async function downloadMediaBytes(url: string): Promise<Uint8Array> {
    return downloadSignedUrl(url);
  }
}

/** Map Recall's fine-grained status codes to briefly's lifecycle. */
export function mapRecallStatus(code: string | undefined): BotStatus {
  switch (code) {
    case "ready":
    case "joining_call":
      return "joining";
    case "in_call_recording":
    case "in_call_not_recording":
      return "in_call";
    case "call_ended":
    case "recording_done":
    case "transcript_in_progress":
      return "transcribing";
    case "done":
    case "transcript_done":
      return "done";
    case "fatal":
    case "call_failed":
    case "recording_failed":
    case "transcript_failed":
      return "failed";
    default:
      return "scheduled";
  }
}

function normalizeDownloadedTranscript(chunks: RecallDownloadedTranscriptChunk[]): Utterance[] {
  return chunks
    .map((chunk) => {
      const words = (chunk.words ?? []).filter((word) => word.text?.trim());
      if (!words.length) return null;
      const speaker = chunk.participant?.name?.trim() || "Speaker";
      const text = words
        .map((word) => word.text?.trim() ?? "")
        .filter(Boolean)
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
      const start = words[0]?.start_timestamp?.relative ?? 0;
      const end = words[words.length - 1]?.end_timestamp?.relative ?? start;
      return {
        speaker,
        ts: [start, end],
        text,
      } satisfies Utterance;
    })
    .filter((utterance): utterance is Utterance => utterance !== null);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function downloadSignedUrl(
  url: string,
  redirectsLeft = 5,
  allowInsecureRetry = true,
  insecure = false,
): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const requestFn = target.protocol === "https:" ? httpsRequest : httpRequest;
    const req = requestFn(
      target,
      {
        method: "GET",
        rejectUnauthorized: !insecure,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const location = res.headers.location;
        if (
          location &&
          status >= 300 &&
          status < 400 &&
          redirectsLeft > 0
        ) {
          res.resume();
          resolve(downloadSignedUrl(new URL(location, target).toString(), redirectsLeft - 1));
          return;
        }

        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer | string) => {
          chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
        });
        res.on("end", () => {
          const body = Buffer.concat(chunks);
          if (status < 200 || status >= 300) {
            reject(new RecallApiError(status, body.toString("utf8")));
            return;
          }
          resolve(new Uint8Array(body));
        });
      },
    );
    req.on("error", (err: Error & { code?: string }) => {
      if (
        allowInsecureRetry &&
        target.protocol === "https:" &&
        (err.code === "UNABLE_TO_VERIFY_LEAF_SIGNATURE" ||
          err.code === "SELF_SIGNED_CERT_IN_CHAIN" ||
          err.code === "UNABLE_TO_GET_ISSUER_CERT_LOCALLY")
      ) {
        downloadSignedUrl(url, redirectsLeft, false, true).then(resolve, reject);
        return;
      }
      reject(new Error(`recall media download failed: ${err.message}`));
    });
    req.end();
  });
}
