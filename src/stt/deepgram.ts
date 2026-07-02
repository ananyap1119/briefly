import { mkdir, readFile, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import type { SttAdapter, TranscribeOptions } from "./index.js";
import type { Utterance } from "../types.js";
import { dataDir } from "../storage.js";

export interface DeepgramConfig {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  language?: string;
  fetch?: typeof globalThis.fetch;
}

const DEFAULT_BASE_URL = "https://api.deepgram.com";
const DEFAULT_MODEL = "nova-3";

export class DeepgramAuthError extends Error {
  constructor() {
    super("Deepgram STT requires an API key. Set DEEPGRAM_API_KEY or pass cfg.apiKey.");
    this.name = "DeepgramAuthError";
  }
}

export class DeepgramApiError extends Error {
  readonly status: number;
  readonly body: string;
  constructor(status: number, body: string) {
    super(`deepgram: ${status} ${body.slice(0, 400)}`);
    this.name = "DeepgramApiError";
    this.status = status;
    this.body = body;
  }
}

interface DeepgramWord {
  word?: string;
  start?: number;
  end?: number;
  confidence?: number;
  speaker?: number;
}

interface DeepgramUtterance {
  start?: number;
  end?: number;
  transcript?: string;
  speaker?: number;
  words?: DeepgramWord[];
}

interface DeepgramResponse {
  results?: {
    utterances?: DeepgramUtterance[];
    channels?: Array<{
      alternatives?: Array<{
        transcript?: string;
        words?: DeepgramWord[];
      }>;
    }>;
  };
}

function normalizeSpeakerLabel(prefix: string, speaker: number): string {
  return `${prefix} ${speaker + 1}`;
}

function audioMimeType(audioPath: string): string {
  switch (extname(audioPath).toLowerCase()) {
    case ".mp3":
      return "audio/mpeg";
    case ".ogg":
      return "audio/ogg";
    case ".wav":
      return "audio/wav";
    case ".m4a":
      return "audio/mp4";
    default:
      return "application/octet-stream";
  }
}

async function writeDebugResponse(payload: unknown): Promise<void> {
  try {
    const dir = join(dataDir(), "debug");
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "last-deepgram-response.json"),
      JSON.stringify(payload, null, 2),
      "utf8",
    );
  } catch {
    /* debug logging is best-effort only */
  }
}

function diarizedUtterancesFromWords(
  words: DeepgramWord[],
  offset: number,
  prefix: string,
): Utterance[] {
  const out: Utterance[] = [];
  let currentSpeaker: number | null = null;
  let currentWords: string[] = [];
  let start = 0;
  let end = 0;

  const flush = () => {
    if (currentSpeaker === null || currentWords.length === 0) return;
    out.push({
      speaker: normalizeSpeakerLabel(prefix, currentSpeaker),
      ts: [offset + start, offset + end] as [number, number],
      text: currentWords.join(" ").trim(),
    });
  };

  for (const word of words) {
    const token = (word.word ?? "").trim();
    if (!token) continue;
    const speaker = word.speaker ?? 0;
    const wordStart = word.start ?? end;
    const wordEnd = word.end ?? wordStart;
    if (currentSpeaker === null) {
      currentSpeaker = speaker;
      currentWords = [token];
      start = wordStart;
      end = wordEnd;
      continue;
    }
    if (speaker !== currentSpeaker) {
      flush();
      currentSpeaker = speaker;
      currentWords = [token];
      start = wordStart;
      end = wordEnd;
      continue;
    }
    currentWords.push(token);
    end = wordEnd;
  }
  flush();
  return out;
}

export function createDeepgramAdapter(cfg: DeepgramConfig = {}): SttAdapter {
  const apiKey = cfg.apiKey ?? process.env.DEEPGRAM_API_KEY;
  if (!apiKey) throw new DeepgramAuthError();
  const baseUrl = (cfg.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, "");
  const model = cfg.model ?? DEFAULT_MODEL;
  const language = cfg.language;
  const fetchFn = cfg.fetch ?? globalThis.fetch;

  async function callDeepgram(audioPath: string, opts: TranscribeOptions): Promise<DeepgramResponse> {
    const audio = await readFile(audioPath);
    const url = new URL(`${baseUrl}/v1/listen`);
    url.searchParams.set("model", model);
    url.searchParams.set("smart_format", "true");
    url.searchParams.set("punctuate", "true");
    url.searchParams.set("utterances", "true");
    if (language && language !== "auto" && language !== "multi") {
      url.searchParams.set("language", language);
    }
    if (opts.diarize) {
      url.searchParams.set("diarize_model", "latest");
    }

    const res = await fetchFn(url.toString(), {
      method: "POST",
      headers: {
        Authorization: `Token ${apiKey}`,
        "Content-Type": audioMimeType(audioPath),
      },
      body: audio as unknown as BodyInit,
    });
    if (!res.ok) {
      throw new DeepgramApiError(res.status, await res.text());
    }
    return (await res.json()) as DeepgramResponse;
  }

  return {
    async transcribe(audioPath: string, opts: TranscribeOptions = {}): Promise<Utterance[]> {
      if (opts.stereoSpeakers) {
        throw new Error(
          "deepgram adapter expects mono input here. Pass the separated meeting tracks " +
            "(mic.wav + system.wav) and use diarize=true on the mixed meeting track instead.",
        );
      }

      const offset = opts.offsetS ?? 0;
      const res = await callDeepgram(audioPath, opts);
      if (opts.diarize) {
        await writeDebugResponse({
          requested_diarization: true,
          speaker_prefix: opts.speakerPrefix ?? "Speaker",
          response: res,
        });
      }
      const utterances = res.results?.utterances ?? [];

      if (opts.diarize && utterances.length > 0) {
        const prefix = opts.speakerPrefix?.trim() || "Speaker";
        return utterances
          .filter((u) => (u.transcript ?? "").trim().length > 0)
          .map((u) => ({
            speaker: normalizeSpeakerLabel(prefix, u.speaker ?? 0),
            ts: [offset + (u.start ?? 0), offset + (u.end ?? u.start ?? 0)] as [number, number],
            text: (u.transcript ?? "").trim(),
          }));
      }

      if (opts.diarize) {
        const altWords = res.results?.channels?.[0]?.alternatives?.[0]?.words ?? [];
        const diarized = diarizedUtterancesFromWords(
          altWords.filter((w) => typeof w.speaker === "number"),
          offset,
          opts.speakerPrefix?.trim() || "Speaker",
        );
        if (diarized.length > 0) return diarized;
      }

      const alt = res.results?.channels?.[0]?.alternatives?.[0];
      const words = alt?.words ?? [];
      const transcript = (alt?.transcript ?? "").trim();
      if (!transcript) return [];

      const start = words[0]?.start ?? 0;
      const end = words[words.length - 1]?.end ?? start;
      return [
        {
          speaker: opts.speaker ?? "Speaker",
          ts: [offset + start, offset + end] as [number, number],
          text: transcript,
        },
      ];
    },
  };
}
