/**
 * Per-user settings — STT keys, summary model, sidebar state, and
 * other desktop preferences. Stored in `<dataDir>/settings.json`.
 *
 * Library-level (no Electron). The Electron main process and the CLI
 * both read/write through this module, so a key entered in the GUI
 * Settings dialog is also picked up by `briefly list/get/summarize`
 * commands invoked via the Hermes plugin.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { dataDir } from "./storage.js";

export interface Settings {
  captureMode?: "local" | "recall";
  sttProvider?: "auto" | "whisper" | "smallest" | "sarvam" | "deepgram";
  recallApiKey?: string;
  recallRegionUrl?: string;
  smallestApiKey?: string;
  sarvamApiKey?: string;
  deepgramApiKey?: string;
  groqApiKey?: string;
  groqModel?: string;
  openrouterApiKey?: string;
  openrouterModel?: string;
  summaryProvider?: "auto" | "groq" | "openrouter";
  meLabel?: string;
  themLabel?: string;
  theme?: "hud";
  sidebarCollapsed?: boolean;
}

const DEFAULTS: Settings = {
  captureMode: "local",
  sttProvider: "auto",
  summaryProvider: "auto",
  groqModel: "llama-3.3-70b-versatile",
  openrouterModel: "anthropic/claude-haiku-4.5",
  meLabel: "Me",
  themLabel: "Meeting",
  theme: "hud",
};

export function settingsPath(): string {
  return join(dataDir(), "settings.json");
}

export async function loadSettings(): Promise<Settings> {
  if (!existsSync(settingsPath())) return { ...DEFAULTS };
  try {
    const raw = await readFile(settingsPath(), "utf8");
    return { ...DEFAULTS, ...(JSON.parse(raw) as Settings) };
  } catch {
    return { ...DEFAULTS };
  }
}

export async function saveSettings(patch: Partial<Settings>): Promise<Settings> {
  const current = await loadSettings();
  const next = { ...current, ...patch };
  await mkdir(dirname(settingsPath()), { recursive: true });
  await writeFile(settingsPath(), JSON.stringify(next, null, 2));
  return next;
}
