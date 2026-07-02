/**
 * Electron main process. One window, IPC handlers for the renderer.
 *
 * Pipeline on "stop recording":
 *   sidecar SIGINT → wait for clean exit
 *   → Smallest STT on mic.wav + system.wav
 *   → merge utterances
 *   → run briefly `extractSpec`
 *   → call OpenRouter for `summary`
 *   → save to disk + push to renderer
 *
 * Recording state is held on this process (single-recording at a
 * time — we throw if the user tries to start two).
 */
import { app, BrowserWindow, desktopCapturer, ipcMain, session, shell } from "electron";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import type { BotAdapter, BotStatus } from "../../src/bot.js";
import {
  createRecallAdapter,
  type RecallMediaAdapter,
} from "../../src/recall.js";
import { Recorder } from "../../src/recorder.js";
import {
  createDeepgramAdapter,
  createSmallestAdapter,
  createWhisperCppAdapter,
  createSarvamAdapter,
  type SttAdapter,
  type TranscribeOptions,
} from "../../src/stt/index.js";
import { extractSpec } from "../../src/extract.js";
import { loadSettings, saveSettings, type Settings } from "../../src/settings.js";
import {
  deleteMeeting,
  dataDir,
  listMeetings,
  loadMeeting,
  saveMeeting,
  updateMeeting,
  type Meeting,
} from "../../src/storage.js";
import { summarize, type SummaryProvider } from "../../src/summarize.js";
import type { Transcript, Utterance } from "../../src/types.js";

let win: BrowserWindow | null = null;
let recorder: Recorder | null = null;
let browserRecording = false;
let recordingStartedAt: number | null = null;
let recallSession: RecallSession | null = null;

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

function hasRecallMediaAdapter(
  adapter: BotAdapter & Partial<RecallMediaAdapter>,
): adapter is BotAdapter & RecallMediaAdapter {
  return typeof adapter.getRecordingMedia === "function" && typeof adapter.downloadMedia === "function";
}

const HERE = __dirname;

function resolveCapturePath(): string {
  const isWin = process.platform === "win32";
  const binaryName = isWin ? "briefly-capture.exe" : "briefly-capture";
  const candidates = app.isPackaged
    ? [join(process.resourcesPath, binaryName)]
    : isWin
      ? [
          resolve(HERE, "..", "..", "..", "native", "windows", "bin", "briefly-capture.exe"),
          resolve(HERE, "..", "..", "native", "windows", "bin", "briefly-capture.exe"),
        ]
      : [
          resolve(HERE, "..", "..", "..", "native", "macos", "briefly-capture"),
          resolve(HERE, "..", "..", "native", "macos", "briefly-capture"),
        ];
  for (const p of candidates) if (existsSync(p)) return p;
  throw new Error(`briefly-capture binary not found. Searched:\n  ${candidates.join("\n  ")}`);
}

function createWindow() {
  win = new BrowserWindow({
    width: 1100,
    height: 720,
    minWidth: 800,
    minHeight: 500,
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "hidden",
    backgroundColor: "#0f0f10",
    webPreferences: {
      preload: join(HERE, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  const indexPath = app.isPackaged
    ? join(process.resourcesPath, "renderer", "index.html")
    : resolve(HERE, "..", "renderer", "index.html");
  win.loadFile(indexPath);

  win.webContents.setWindowOpenHandler(({ url }: { url: string }) => {
    shell.openExternal(url);
    return { action: "deny" };
  });
}

app.whenReady().then(() => {
  if (process.platform === "win32") configureWindowsAudioCapture();
  registerIpc();
  createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

function configureWindowsAudioCapture() {
  session.defaultSession.setDisplayMediaRequestHandler((_request, callback) => {
    desktopCapturer
      .getSources({ types: ["screen"], thumbnailSize: { width: 0, height: 0 } })
      .then((sources) => {
        callback({ video: sources[0], audio: "loopback" });
      })
      .catch(() => callback({}));
  });
  session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => {
    callback(permission === "media");
  });
}

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

function registerIpc() {
  ipcMain.handle("settings:get", async () => loadSettings());
  ipcMain.handle("settings:set", async (_e, patch) => saveSettings(patch));

  ipcMain.handle("meetings:list", async () => listMeetings());
  ipcMain.handle("meetings:get", async (_e, id: string) => loadMeeting(id));
  ipcMain.handle("meetings:delete", async (_e, id: string) => deleteMeeting(id));
  ipcMain.handle("meetings:update", async (_e, id: string, patch: Partial<Meeting>) =>
    updateMeeting(id, patch),
  );

  ipcMain.handle("recording:start", async (_e, opts?: RecordingStartOptions) => {
    if (recorder || browserRecording || recallSession) {
      throw new Error("recording already in progress");
    }
    const settings = await loadSettings();

    if (settings.captureMode === "recall") {
      const meetingUrl = opts?.meetingUrl?.trim();
      if (!settings.recallApiKey) throw new Error("Recall API key not set in Settings");
      if (!meetingUrl) throw new Error("Meeting URL is required for Recall mode");

      const adapter = createRecallAdapter({
        apiKey: settings.recallApiKey,
        baseUrl: settings.recallRegionUrl,
        fetch: cloudFetch(),
      });
      recordingStartedAt = Date.now();
      const { botId } = await adapter.scheduleBot({
        meetingUrl,
        botName: "briefly",
      });
      emitRecordingStatus("joining");
      recallSession = {
        botId,
        adapter,
        completion: runRecallMeeting(adapter, botId, recordingStartedAt),
      };
      return {
        captureMode: "recall",
        botId,
        startedAt: new Date(recordingStartedAt).toISOString(),
      };
    }

    if (process.platform === "win32") {
      browserRecording = true;
      recordingStartedAt = Date.now();
      return {
        captureMode: "browser",
        startedAt: new Date(recordingStartedAt).toISOString(),
      };
    }
    const stt = buildStt(settings);
    const nextRecorder = new Recorder({
      stt: stt.micAdapter,
      meetingStt: stt.meetingAdapter,
      meLabel: settings.meLabel ?? "Me",
      themLabel: settings.themLabel ?? "Meeting",
      diarizeMeetingSpeakers: stt.diarizeMeetingSpeakers,
      capturePath: resolveCapturePath(),
      onStatus: (evt) => {
        win?.webContents.send("recording:status", evt);
      },
    });
    try {
      await nextRecorder.start();
    } catch (err) {
      await nextRecorder.cleanup().catch(() => {});
      throw err;
    }
    recorder = nextRecorder;
    recordingStartedAt = Date.now();
    return { startedAt: new Date(recordingStartedAt).toISOString() };
  });

  ipcMain.handle("recording:stop", async (_e, audio?: BrowserAudioPayload) => {
    if (recallSession) {
      const current = recallSession;
      recallSession = null;
      emitRecordingStatus("stopping");
      try {
        await current.adapter.endBot(current.botId);
      } catch {
        // Best-effort leave; polling will still surface the primary failure.
      }
      try {
        return await current.completion;
      } finally {
        recordingStartedAt = null;
      }
    }

    if (!recorder && !browserRecording) throw new Error("no recording in progress");
    emitRecordingStatus("transcribing");
    let result: RecordingResult;
    try {
      result = browserRecording
        ? await transcribeBrowserAudio(audio)
        : await stopNativeRecorder();
    } catch (err) {
      recordingStartedAt = null;
      emitRecordingStatus("transcription_error", { message: (err as Error).message });
      throw err;
    }
    try {
      return await finalizeRecordingResult(result, recordingStartedAt ?? Date.now());
    } finally {
      await result.cleanup();
      recordingStartedAt = null;
    }
  });

  ipcMain.handle("recording:status", async () => ({
    inProgress: recorder !== null || browserRecording || recallSession !== null,
    startedAt: recordingStartedAt ? new Date(recordingStartedAt).toISOString() : null,
  }));

  ipcMain.handle("meetings:resummarize", async (_e, id: string) => {
    const m = await loadMeeting(id);
    if (!m) throw new Error("meeting not found");
    const settings = await loadSettings();
    const summaryCfg = summaryConfigFromSettings(settings);
    if (!summaryCfg) throw new Error("No summary API key set");
    const summary = await summarize(m.transcript, {
      provider: summaryCfg.provider,
      apiKey: summaryCfg.apiKey,
      model: summaryCfg.model,
      fetch: cloudFetch(),
    });
    const updated = await updateMeeting(id, { summary });
    return updated;
  });
}

function summaryConfigFromSettings(
  settings: Settings,
): { provider: SummaryProvider; apiKey: string; model?: string } | null {
  if (settings.summaryProvider === "groq") {
    return settings.groqApiKey
      ? { provider: "groq", apiKey: settings.groqApiKey, model: settings.groqModel }
      : null;
  }
  if (settings.summaryProvider === "openrouter") {
    return settings.openrouterApiKey
      ? {
          provider: "openrouter",
          apiKey: settings.openrouterApiKey,
          model: settings.openrouterModel,
        }
      : null;
  }
  if (settings.groqApiKey) {
    return { provider: "groq", apiKey: settings.groqApiKey, model: settings.groqModel };
  }
  if (settings.openrouterApiKey) {
    return {
      provider: "openrouter",
      apiKey: settings.openrouterApiKey,
      model: settings.openrouterModel,
    };
  }
  return null;
}

function emitRecordingStatus(event: string, extra?: Record<string, unknown>): void {
  win?.webContents.send("recording:status", extra ? { event, ...extra } : { event });
}

function mapBotStatusToEvent(status: BotStatus): string {
  switch (status) {
    case "joining":
      return "joining";
    case "in_call":
      return "in_call";
    case "transcribing":
      return "transcribing";
    case "done":
      return "transcribed";
    case "failed":
      return "transcription_error";
    default:
      return "started";
  }
}

async function runRecallMeeting(
  adapter: BotAdapter & Partial<RecallMediaAdapter>,
  botId: string,
  startedAtMs: number,
): Promise<Meeting> {
  try {
    await waitForRecallDone(adapter, botId);
    const settings = await loadSettings();
    const transcript =
      settings.sarvamApiKey && hasRecallMediaAdapter(adapter)
        ? await transcribeRecallMediaWithSarvam(adapter, settings, botId, startedAtMs)
        : await adapter.getTranscript(botId);
    const durationS =
      transcript.duration_s && transcript.duration_s > 0
        ? transcript.duration_s
        : Math.max(1, (Date.now() - startedAtMs) / 1000);
    return await finalizeMeetingTranscript(transcript, durationS, startedAtMs);
  } catch (err) {
    emitRecordingStatus("transcription_error", { message: (err as Error).message });
    throw err;
  }
}

async function waitForRecallDone(adapter: BotAdapter, botId: string): Promise<void> {
  const deadline = Date.now() + 60 * 60 * 1_000;
  while (Date.now() < deadline) {
    const status = await adapter.getBotStatus(botId);
    emitRecordingStatus(mapBotStatusToEvent(status));
    if (status === "done") return;
    if (status === "failed") throw new Error("recall: bot failed before transcript was ready");
    await sleep(5_000);
  }
  throw new Error("recall: timed out waiting for bot completion");
}

async function transcribeRecallMediaWithSarvam(
  adapter: BotAdapter & RecallMediaAdapter,
  settings: Settings,
  botId: string,
  startedAtMs: number,
): Promise<Transcript> {
  if (!settings.sarvamApiKey) {
    return adapter.getTranscript(botId);
  }

  const sarvam = createSarvamAdapter({
    apiKey: settings.sarvamApiKey,
    fetch: cloudFetch(),
  });
  const workDir = await mkdtemp(join(tmpdir(), "briefly-recall-"));
  try {
    const media = await adapter.getRecordingMedia(botId);
    const utterances: Utterance[] = [];
    let mixedAudioPath: string | null = null;

    for (const [index, part] of media.separateAudioParts.entries()) {
      try {
        const ext = guessAudioExtension(part.downloadUrl);
        const audioPath = join(workDir, `speaker-${index + 1}${ext}`);
        const bytes = await adapter.downloadMedia(part.downloadUrl);
        await writeFile(audioPath, Buffer.from(bytes));
        const segmentUtterances = await sarvam.transcribe(audioPath, {
          speaker: part.speaker,
          offsetS: part.offsetS,
          durationSHint: part.durationS,
        });
        utterances.push(...segmentUtterances);
      } catch {
        // Best-effort per-speaker processing; mixed audio fallback below handles gaps.
      }
    }

    if (media.mixedAudioDownloadUrl) {
      const ext = guessAudioExtension(media.mixedAudioDownloadUrl);
      mixedAudioPath = join(workDir, `meeting-mixed${ext}`);
      const bytes = await adapter.downloadMedia(media.mixedAudioDownloadUrl);
      await writeFile(mixedAudioPath, Buffer.from(bytes));
    }

    if (utterances.length === 0 && mixedAudioPath) {
      utterances.push(
        ...(await sarvam.transcribe(mixedAudioPath, {
          speaker: settings.themLabel ?? "Meeting",
          durationSHint: Math.max(1, (Date.now() - startedAtMs) / 1000),
        })),
      );
    }

    const uniqueSpeakers = new Set(utterances.map((utterance) => utterance.speaker));
    if (settings.deepgramApiKey && mixedAudioPath && uniqueSpeakers.size < 2) {
      try {
        const deepgram = createDeepgramAdapter({
          apiKey: settings.deepgramApiKey,
          fetch: cloudFetch(),
        });
        const diarizedUtterances = await deepgram.transcribe(mixedAudioPath, {
          diarize: true,
          speakerPrefix:
            !settings.themLabel || settings.themLabel === "Meeting"
              ? "Speaker"
              : settings.themLabel,
        });
        const diarizedSpeakerCount = new Set(
          diarizedUtterances.map((utterance) => utterance.speaker),
        ).size;
        if (diarizedUtterances.length > 0 && diarizedSpeakerCount >= uniqueSpeakers.size) {
          utterances.splice(0, utterances.length, ...diarizedUtterances);
        }
      } catch {
        // Best-effort fallback only; keep Sarvam output if Deepgram diarization fails.
      }
    }

    if (utterances.length === 0) {
      return adapter.getTranscript(botId);
    }

    utterances.sort((a, b) => a.ts[0] - b.ts[0]);
    const durationS = Math.max(
      1,
      utterances.reduce((max, utterance) => Math.max(max, utterance.ts[1]), 0),
    );
    return {
      meeting_id: botId,
      started_at: new Date(startedAtMs).toISOString(),
      duration_s: Math.round(durationS),
      utterances,
      participants: Array.from(new Set(utterances.map((utterance) => utterance.speaker))).map(
        (name) => ({ name }),
      ),
    };
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

function guessAudioExtension(downloadUrl: string): string {
  try {
    const pathname = new URL(downloadUrl).pathname;
    const ext = extname(pathname);
    return ext || ".bin";
  } catch {
    return ".bin";
  }
}

async function finalizeRecordingResult(
  result: RecordingResult,
  startedAtMs: number,
): Promise<Meeting> {
  return finalizeMeetingTranscript(result.transcript, result.durationS, startedAtMs);
}

async function finalizeMeetingTranscript(
  transcript: Transcript,
  durationS: number,
  startedAtMs: number,
): Promise<Meeting> {
  emitRecordingStatus("transcribed");
  const spec = extractSpec(transcript);

  let summary;
  try {
    const settings = await loadSettings();
    const summaryCfg = summaryConfigFromSettings(settings);
    if (summaryCfg) {
      emitRecordingStatus("summarizing");
      summary = await summarize(transcript, {
        provider: summaryCfg.provider,
        apiKey: summaryCfg.apiKey,
        model: summaryCfg.model,
        fetch: cloudFetch(),
      });
    }
  } catch (err) {
    emitRecordingStatus("summary_error", { message: (err as Error).message });
  }

  const id = transcript.meeting_id || `meeting-${startedAtMs}`;
  const meeting: Meeting = {
    id,
    title: defaultTitle(transcript),
    created_at: new Date(startedAtMs).toISOString(),
    duration_s: Math.round(durationS),
    transcript,
    spec,
    summary,
    notes: "",
  };
  await saveMeeting(meeting);
  emitRecordingStatus("saved", { id });
  return meeting;
}

interface BrowserAudioPayload {
  micWav: Uint8Array;
  systemWav: Uint8Array;
}

interface RecordingStartOptions {
  meetingUrl?: string;
}

interface RecordingResult {
  transcript: Transcript;
  durationS: number;
  cleanup: () => Promise<void>;
}

interface RecallSession {
  botId: string;
  adapter: BotAdapter & Partial<RecallMediaAdapter>;
  completion: Promise<Meeting>;
}

function cloudFetch(): typeof globalThis.fetch {
  if (process.platform === "win32") {
    return session.defaultSession.fetch.bind(session.defaultSession) as typeof globalThis.fetch;
  }
  return globalThis.fetch.bind(globalThis);
}

function buildStt(
  settings: Settings,
): { micAdapter: SttAdapter; meetingAdapter: SttAdapter; diarizeMeetingSpeakers: boolean } {
  const provider = settings.sttProvider ?? "auto";
  const fetch = cloudFetch();
  const deepgramMeetingAdapter = settings.deepgramApiKey
    ? createDeepgramAdapter({ apiKey: settings.deepgramApiKey, fetch })
    : null;

  if (provider === "deepgram") {
    if (!settings.deepgramApiKey) throw new Error("Deepgram key not set in Settings");
    return {
      micAdapter: createDeepgramAdapter({ apiKey: settings.deepgramApiKey, fetch }),
      meetingAdapter: createDeepgramAdapter({ apiKey: settings.deepgramApiKey, fetch }),
      diarizeMeetingSpeakers: true,
    };
  }

  if (provider === "sarvam") {
    if (!settings.sarvamApiKey) throw new Error("Sarvam AI key not set in Settings");
    const sarvam = createSarvamAdapter({ apiKey: settings.sarvamApiKey, fetch });
    return {
      micAdapter: sarvam,
      meetingAdapter: deepgramMeetingAdapter ?? sarvam,
      diarizeMeetingSpeakers: Boolean(deepgramMeetingAdapter),
    };
  }

  if (provider === "smallest") {
    if (!settings.smallestApiKey) throw new Error("Smallest AI key not set in Settings");
    const smallest = createSmallestAdapter({ apiKey: settings.smallestApiKey, fetch });
    return {
      micAdapter: smallest,
      meetingAdapter: deepgramMeetingAdapter ?? smallest,
      diarizeMeetingSpeakers: Boolean(deepgramMeetingAdapter),
    };
  }

  if (provider === "whisper") {
    const whisper = createWhisperCppAdapter({});
    return {
      micAdapter: whisper,
      meetingAdapter: deepgramMeetingAdapter ?? whisper,
      diarizeMeetingSpeakers: Boolean(deepgramMeetingAdapter),
    };
  }

  if (settings.deepgramApiKey) {
    return {
      micAdapter: createDeepgramAdapter({ apiKey: settings.deepgramApiKey, fetch }),
      meetingAdapter: createDeepgramAdapter({ apiKey: settings.deepgramApiKey, fetch }),
      diarizeMeetingSpeakers: true,
    };
  }
  if (settings.smallestApiKey) {
    const smallest = createSmallestAdapter({ apiKey: settings.smallestApiKey, fetch });
    return {
      micAdapter: smallest,
      meetingAdapter: deepgramMeetingAdapter ?? smallest,
      diarizeMeetingSpeakers: Boolean(deepgramMeetingAdapter),
    };
  }
  if (settings.sarvamApiKey) {
    const sarvam = createSarvamAdapter({ apiKey: settings.sarvamApiKey, fetch });
    return {
      micAdapter: sarvam,
      meetingAdapter: deepgramMeetingAdapter ?? sarvam,
      diarizeMeetingSpeakers: Boolean(deepgramMeetingAdapter),
    };
  }
  const whisper = createWhisperCppAdapter({});
  return {
    micAdapter: whisper,
    meetingAdapter: deepgramMeetingAdapter ?? whisper,
    diarizeMeetingSpeakers: Boolean(deepgramMeetingAdapter),
  };
}

async function stopNativeRecorder(): Promise<RecordingResult> {
  const current = recorder;
  if (!current) throw new Error("no native recording in progress");
  recorder = null;
  const result = await current.stopAndTranscribe();
  return {
    transcript: result.transcript,
    durationS: result.durationS,
    cleanup: () => current.cleanup(),
  };
}

async function transcribeBrowserAudio(audio?: BrowserAudioPayload): Promise<RecordingResult> {
  browserRecording = false;
  if (!audio?.micWav || !audio.systemWav) {
    throw new Error("Windows audio data was not provided");
  }

  const workDir = await mkdtemp(join(tmpdir(), "briefly-rec-"));
  const micWav = join(workDir, "mic.wav");
  const systemWav = join(workDir, "system.wav");
  try {
    await Promise.all([
      writeFile(micWav, Buffer.from(audio.micWav)),
      writeFile(systemWav, Buffer.from(audio.systemWav)),
    ]);
    const settings = await loadSettings();
    const stt = buildStt(settings);
    await writeCaptureDebug(micWav, systemWav);
    const [micUtts, sysUtts] = await Promise.all([
      transcribeIfNonEmpty(stt.micAdapter, micWav, { speaker: settings.meLabel ?? "Me" }),
      transcribeIfNonEmpty(
        stt.meetingAdapter,
        systemWav,
        stt.diarizeMeetingSpeakers
          ? {
              diarize: true,
              speakerPrefix:
                !settings.themLabel || settings.themLabel === "Meeting"
                  ? "Speaker"
                  : settings.themLabel,
            }
          : { speaker: settings.themLabel ?? "Meeting" },
      ),
    ]);
    const utterances = [...micUtts, ...sysUtts].sort((a, b) => a.ts[0] - b.ts[0]);
    const startedAtMs = recordingStartedAt ?? Date.now();
    const durationS = Math.max(1, (Date.now() - startedAtMs) / 1000);
    return {
      transcript: {
        meeting_id: `meeting-${startedAtMs}`,
        started_at: new Date(startedAtMs).toISOString(),
        duration_s: Math.round(durationS),
        utterances,
      },
      durationS,
      cleanup: () => rm(workDir, { recursive: true, force: true }),
    };
  } catch (err) {
    throw new Error(`${(err as Error).message}. Recording audio kept at ${workDir}`);
  }
}

async function writeCaptureDebug(micWav: string, systemWav: string): Promise<void> {
  try {
    const debugDir = join(dataDir(), "debug");
    await mkdir(debugDir, { recursive: true });
    const [micStat, systemStat] = await Promise.all([stat(micWav), stat(systemWav)]);
    await Promise.all([
      copyFile(micWav, join(debugDir, "last-mic.wav")),
      copyFile(systemWav, join(debugDir, "last-system.wav")),
      writeFile(
        join(debugDir, "last-capture-stats.json"),
        JSON.stringify(
          {
            mic_bytes: micStat.size,
            system_bytes: systemStat.size,
            captured_at: new Date().toISOString(),
          },
          null,
          2,
        ),
        "utf8",
      ),
    ]);
  } catch {
    /* best-effort debug only */
  }
}

async function transcribeIfNonEmpty(
  stt: SttAdapter,
  wavPath: string,
  opts: TranscribeOptions,
): Promise<Utterance[]> {
  const fileStat = await stat(wavPath);
  if (fileStat.size <= 44) return [];
  return stt.transcribe(wavPath, opts);
}

function defaultTitle(t: Transcript): string {
  const date = new Date(t.started_at ?? Date.now());
  const time = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const day = date.toLocaleDateString([], {
    weekday: "short",
    month: "short",
    day: "numeric",
  });
  return `Meeting · ${day} ${time}`;
}
