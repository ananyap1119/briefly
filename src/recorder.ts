/**
 * Recorder orchestrator. Manages the platform sidecar (`briefly-capture`)
 * lifecycle, then transcribes the two captured WAVs (mic + system) and
 * merges the result into a canonical `Transcript`.
 *
 * Flow:
 *   1. spawn the sidecar with --output <tmpdir>
 *   2. wait for the user to stop
 *      - macOS: SIGINT to sidecar
 *      - Windows: write <workDir>/.briefly-stop (C# sidecar polls for it)
 *   3. sidecar finalizes mic.wav + system.wav and exits cleanly
 *   4. transcribe both WAVs in parallel via the SttAdapter
 *   5. merge utterances (sorted by start ts), tag speakers
 *   6. return / write the Transcript JSON
 *
 * The sidecar emits one JSON status line per state transition on
 * stderr; we forward them via the `onStatus` callback so the CLI can
 * surface progress.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { SttAdapter, TranscribeOptions } from "./stt/index.js";
import type { Transcript, Utterance } from "./types.js";

export interface RecorderConfig {
  /** Path to the compiled `briefly-capture` binary. Auto-detected if omitted. */
  capturePath?: string;
  /** Directory to write `mic.wav` + `system.wav`. Defaults to a tmpdir. */
  workDir?: string;
  /** STT implementation. */
  stt: SttAdapter;
  /** Optional override for the mixed meeting/system track. */
  meetingStt?: SttAdapter;
  /** Speaker label for mic-channel utterances. */
  meLabel?: string;
  /** Speaker label for system-channel utterances. */
  themLabel?: string;
  /** Enable per-speaker diarization on the mixed meeting/system track. */
  diarizeMeetingSpeakers?: boolean;
  /** Called once per status event from the sidecar. */
  onStatus?: (event: SidecarEvent) => void;
}

export interface SidecarEvent {
  event: string;
  [key: string]: unknown;
}

export interface RecorderResult {
  transcript: Transcript;
  workDir: string;
  micWav: string;
  systemWav: string;
  durationS: number;
}


export class Recorder {
  private cfg: Required<Omit<RecorderConfig, "capturePath" | "workDir" | "onStatus">> &
    Pick<RecorderConfig, "capturePath" | "workDir" | "onStatus">;
  private child: ChildProcess | null = null;
  private workDir: string | null = null;
  private startedAt: number | null = null;
  private exitPromise: Promise<void> | null = null;

  constructor(cfg: RecorderConfig) {
    this.cfg = {
      stt: cfg.stt,
      meetingStt: cfg.meetingStt ?? cfg.stt,
      meLabel: cfg.meLabel ?? "Me",
      themLabel: cfg.themLabel ?? "Meeting",
      diarizeMeetingSpeakers: cfg.diarizeMeetingSpeakers ?? false,
      capturePath: cfg.capturePath,
      workDir: cfg.workDir,
      onStatus: cfg.onStatus,
    };
  }

  /**
   * Start the sidecar and resolve once it has emitted `started`.
   * Throws if the sidecar exits before it reaches that state.
   */
  async start(): Promise<void> {
    if (this.child) throw new Error("recorder already started");
    if (!this.cfg.capturePath) throw new Error("capturePath is required — pass it in RecorderConfig or use resolveCapturePath() from the CLI/app.");
    const capturePath = this.cfg.capturePath;
    const workDir = this.cfg.workDir ?? (await mkdtemp(join(tmpdir(), "briefly-rec-")));
    this.workDir = workDir;

    const child = spawn(capturePath, ["--output", workDir], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.child = child;
    this.startedAt = Date.now();

    let stderrBuf = "";
    let started = false;
    let startErr: Error | null = null;
    const startedPromise = new Promise<void>((resolve, reject) => {
      child.stderr.on("data", (chunk: Buffer) => {
        stderrBuf += chunk.toString();
        let nl;
        while ((nl = stderrBuf.indexOf("\n")) !== -1) {
          const line = stderrBuf.slice(0, nl).trim();
          stderrBuf = stderrBuf.slice(nl + 1);
          if (!line) continue;
          let evt: SidecarEvent;
          try {
            evt = JSON.parse(line) as SidecarEvent;
          } catch {
            continue;
          }
          this.cfg.onStatus?.(evt);
          if (evt.event === "started" && !started) {
            started = true;
            resolve();
          }
          if (evt.event === "start_error") {
            startErr = new Error(`sidecar start failed: ${evt.message ?? "unknown"}`);
            reject(startErr);
          }
        }
      });
      child.on("exit", (code) => {
        if (!started) {
          reject(startErr ?? new Error(`sidecar exited ${code} before starting`));
        }
      });
    });

    this.exitPromise = new Promise<void>((resolve) => {
      child.on("exit", () => resolve());
    });

    await startedPromise;
  }

  /**
   * Signal the sidecar to stop, wait for clean shutdown, transcribe, return result.
   * On macOS: sends SIGINT. On Windows: writes a stop-file the C# sidecar polls for.
   */
  async stopAndTranscribe(): Promise<RecorderResult> {
    if (!this.child || !this.workDir) throw new Error("recorder not started");
    if (process.platform === "win32") {
      await writeFile(join(this.workDir, ".briefly-stop"), "");
    } else {
      if (!this.child.killed) this.child.kill("SIGINT");
    }
    await this.exitPromise;

    const micWav = join(this.workDir, "mic.wav");
    const systemWav = join(this.workDir, "system.wav");

    const [micUtts, sysUtts] = await Promise.all([
      transcribeIfNonEmpty(this.cfg.stt, micWav, { speaker: this.cfg.meLabel }),
      transcribeIfNonEmpty(
        this.cfg.meetingStt,
        systemWav,
        this.cfg.diarizeMeetingSpeakers
          ? {
              diarize: true,
              speakerPrefix: this.cfg.themLabel === "Meeting" ? "Speaker" : this.cfg.themLabel,
            }
          : { speaker: this.cfg.themLabel },
      ),
    ]);

    const merged: Utterance[] = [...micUtts, ...sysUtts].sort(
      (a, b) => a.ts[0] - b.ts[0],
    );
    const startedAt = new Date(this.startedAt!).toISOString();
    const durationS = (Date.now() - this.startedAt!) / 1000;

    const transcript: Transcript = {
      meeting_id: `meeting-${this.startedAt}`,
      started_at: startedAt,
      duration_s: Math.round(durationS),
      utterances: merged,
    };

    return {
      transcript,
      workDir: this.workDir,
      micWav,
      systemWav,
      durationS,
    };
  }

  /** Best-effort cleanup of the work directory. */
  async cleanup(): Promise<void> {
    if (this.workDir) {
      await rm(this.workDir, { recursive: true, force: true });
    }
  }
}

async function transcribeIfNonEmpty(
  stt: SttAdapter,
  wavPath: string,
  opts: TranscribeOptions,
): Promise<Utterance[]> {
  try {
    const s = await stat(wavPath);
    // 44 bytes is just the WAV header — no audio captured.
    if (s.size <= 44) return [];
  } catch {
    return [];
  }
  return stt.transcribe(wavPath, opts);
}
