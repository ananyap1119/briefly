#!/usr/bin/env node
const { mkdir, copyFile, readdir } = require("node:fs/promises");
const { join } = require("node:path");

async function main() {
  const srcDir = join(process.cwd(), "app", "renderer");
  const destDir = join(process.cwd(), "dist-app", "app", "renderer");
  await mkdir(destDir, { recursive: true });

  const entries = await readdir(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!/\.(html|css|js)$/i.test(entry.name)) continue;
    await copyFile(join(srcDir, entry.name), join(destDir, entry.name));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
