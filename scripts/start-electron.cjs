#!/usr/bin/env node
// Spawns Electron with ELECTRON_RUN_AS_NODE explicitly unset so the
// Electron API (app, BrowserWindow, etc.) is available in the main process.
// Without this, Claude Code's inherited ELECTRON_RUN_AS_NODE=1 makes the
// Electron binary behave as plain Node.js with no Electron APIs.
const electron = require("electron");
const { spawn } = require("child_process");

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

// Keep the Electron app insulated from the parent shell so it doesn't
// crash on console writes if the launching process exits early.
const child = spawn(electron, ["."], { env, stdio: "ignore" });
child.on("exit", (code) => process.exit(code ?? 0));
