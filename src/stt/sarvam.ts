/**
 * Sarvam AI "Saarika" STT adapter.
 *
 * Cloud STT — POSTs audio as multipart/form-data to
 * `https://api.sarvam.ai/speech-to-text` and maps the
 * `{ transcript }` response to canonical `Utterance[]`.
 *
 * Auth: `api-subscription-key: <key>`. Set via `SARVAM_API_KEY`
 * env var or pass explicitly via `cfg.apiKey`.
 *
 * Language: pass an Indian-locale code (`hi-IN`, `ta-IN`, `te-IN`,
 * `kn-IN`, `ml-IN`, `mr-IN`, `gu-IN`, `bn-IN`, `pa-IN`, `en-IN`)
 * or `unknown` for auto-detect. Defaults to `unknown`.
 *
 * Timestamps: Sarvam returns full-transcript text only (no
 * word/segment timestamps), so each call produces one Utterance
 * spanning the full audio duration estimated from the WAV header.
 */
import { readFile, stat } from "node:fs/promises";
import { extname } from "node:path";
import type { SttAdapter, TranscribeOptions } from "./index.js";
import type { Utterance } from "../types.js";

export interface SarvamConfig {
  /** Subscription key. Defaults to `process.env.SARVAM_API_KEY`. */
  apiKey?: string;
  /** API base URL. Override for testing. */
  baseUrl?: string;
  /**
   * BCP-47 locale code or `unknown` for auto-detect.
   * Supported: hi-IN, en-IN, ta-IN, te-IN, kn-IN, ml-IN, mr-IN,
   *            gu-IN, bn-IN, pa-IN, unknown.
   * Default: `unknown`.
   */
  languageCode?: string;
  /** Model variant. Default `saarika:v2.5`. */
  model?: string;
  /** Inject a fetch impl for tests. */
  fetch?: typeof globalThis.fetch;
}

const DEFAULT_BASE_URL = "https://api.sarvam.ai";

export class SarvamAuthError extends Error {
  constructor() {
    super(
      "Sarvam AI STT requires an API key. Set SARVAM_API_KEY or pass cfg.apiKey.",
    );
    this.name = "SarvamAuthError";
  }
}

export class SarvamApiError extends Error {
  readonly status: number;
  readonly body: string;
  constructor(status: number, body: string) {
    super(`sarvam: ${status} ${body.slice(0, 400)}`);
    this.name = "SarvamApiError";
    this.status = status;
    this.body = body;
  }
}

interface SarvamResponse {
  transcript?: string;
  language_code?: string;
  request_id?: string;
}

/** Estimate WAV duration in seconds from the file header. */
async function wavDurationS(audioPath: string): Promise<number> {
  try {
    const buf = await readFile(audioPath);
    // bytes 24-27: sample rate (little-endian uint32)
    // bytes 28-31: byte rate (little-endian uint32)
    const s = await stat(audioPath);
    const byteRate = buf.readUInt32LE(28);
    if (byteRate === 0) return 0;
    // data chunk starts at byte 44 for standard PCM WAV
    const audioBytes = Math.max(0, s.size - 44);
    return audioBytes / byteRate;
  } catch {
    return 0;
  }
}

function audioMimeType(audioPath: string): string {
  switch (extname(audioPath).toLowerCase()) {
    case ".mp3":
      return "audio/mpeg";
    case ".ogg":
      return "audio/ogg";
    case ".wav":
      return "audio/wav";
    default:
      return "application/octet-stream";
  }
}

export function createSarvamAdapter(cfg: SarvamConfig = {}): SttAdapter {
  const apiKey = cfg.apiKey ?? process.env.SARVAM_API_KEY;
  if (!apiKey) throw new SarvamAuthError();
  const baseUrl = (cfg.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, "");
  const languageCode = cfg.languageCode ?? "unknown";
  const model = cfg.model ?? "saarika:v2.5";
  const fetchFn = cfg.fetch ?? globalThis.fetch;

  async function callSaarika(audioPath: string): Promise<SarvamResponse> {
    const audio = await readFile(audioPath);
    const form = new FormData();
    form.append("file", new Blob([audio], { type: audioMimeType(audioPath) }), `audio${extname(audioPath) || ".bin"}`);
    form.append("language_code", languageCode);
    form.append("model", model);

    let res: Response;
    try {
      res = await fetchFn(`${baseUrl}/speech-to-text`, {
        method: "POST",
        headers: { "api-subscription-key": apiKey! },
        body: form,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`sarvam fetch failed: ${message}`);
    }
    if (!res.ok) {
      throw new SarvamApiError(res.status, await res.text());
    }
    return (await res.json()) as SarvamResponse;
  }

  return {
    async transcribe(audioPath: string, opts: TranscribeOptions = {}): Promise<Utterance[]> {
      if (opts.stereoSpeakers) {
        throw new Error(
          "sarvam adapter does not split stereo. Pass mono WAVs from the recorder " +
            "(mic.wav + system.wav) and tag with `speaker` instead.",
        );
      }

      const [res, inferredDurationS] = await Promise.all([
        callSaarika(audioPath),
        wavDurationS(audioPath),
      ]);

      const text = (res.transcript ?? "").trim();
      if (!text) return [];

      const offset = opts.offsetS ?? 0;
      const durationS = opts.durationSHint ?? inferredDurationS;
      const speaker = opts.speaker ?? "Speaker";

      return [
        {
          speaker,
          ts: [offset, offset + durationS] as [number, number],
          text,
        },
      ];
    },
  };
}
