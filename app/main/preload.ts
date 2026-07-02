/**
 * Preload bridge — exposes a typed `window.briefly` to the renderer.
 * Renderer cannot reach Node directly (contextIsolation = true);
 * everything goes through these named IPC channels.
 */
import { contextBridge, ipcRenderer } from "electron";

const api = {
  platform: process.platform,
  settings: {
    get: () => ipcRenderer.invoke("settings:get"),
    set: (patch: Record<string, unknown>) => ipcRenderer.invoke("settings:set", patch),
  },
  meetings: {
    list: () => ipcRenderer.invoke("meetings:list"),
    get: (id: string) => ipcRenderer.invoke("meetings:get", id),
    delete: (id: string) => ipcRenderer.invoke("meetings:delete", id),
    update: (id: string, patch: Record<string, unknown>) =>
      ipcRenderer.invoke("meetings:update", id, patch),
    resummarize: (id: string) => ipcRenderer.invoke("meetings:resummarize", id),
  },
  recording: {
    start: (opts?: { meetingUrl?: string }) => ipcRenderer.invoke("recording:start", opts),
    stop: (audio?: { micWav: Uint8Array; systemWav: Uint8Array }) =>
      ipcRenderer.invoke("recording:stop", audio),
    status: () => ipcRenderer.invoke("recording:status"),
    onStatus: (cb: (evt: unknown) => void) => {
      const listener = (_e: unknown, payload: unknown) => cb(payload);
      ipcRenderer.on("recording:status", listener);
      return () => ipcRenderer.removeListener("recording:status", listener);
    },
  },
};

contextBridge.exposeInMainWorld("briefly", api);

export type BrieflyApi = typeof api;
