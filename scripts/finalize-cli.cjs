#!/usr/bin/env node
const { chmod } = require("node:fs/promises");
const { join } = require("node:path");

async function main() {
  const cliPath = join(process.cwd(), "dist", "cli.js");
  try {
    await chmod(cliPath, 0o755);
  } catch {
    // Windows doesn't require executable mode bits for the generated CLI.
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
