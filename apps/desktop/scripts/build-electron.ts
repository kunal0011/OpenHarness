import { mkdirSync } from "node:fs";
import { resolve } from "node:path";

const desktopRoot = resolve(import.meta.dir, "..");
const outDir = resolve(desktopRoot, "dist-electron");
mkdirSync(outDir, { recursive: true });

const results = await Promise.all([
  Bun.build({
    entrypoints: [resolve(desktopRoot, "electron", "main.ts")],
    outdir: outDir,
    naming: "main.cjs",
    target: "node",
    format: "cjs",
    external: ["electron"],
    sourcemap: "external",
  }),
  Bun.build({
    entrypoints: [resolve(desktopRoot, "electron", "preload.ts")],
    outdir: outDir,
    naming: "preload.cjs",
    target: "node",
    format: "cjs",
    external: ["electron"],
    sourcemap: "external",
  }),
]);

for (const res of results) {
  if (!res.success) {
    for (const log of res.logs) {
      console.error(log);
    }
    process.exit(1);
  }
}

console.log("Built Electron main & preload into", outDir);
