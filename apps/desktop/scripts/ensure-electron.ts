import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";

async function main() {
  const electronDir = resolve(import.meta.dir, "..", "node_modules", "electron");
  if (!existsSync(electronDir)) {
    console.error("electron package not found at:", electronDir);
    process.exit(1);
  }

  const pkg = JSON.parse(readFileSync(join(electronDir, "package.json"), "utf8")) as {
    version: string;
  };
  const sums = JSON.parse(
    readFileSync(join(electronDir, "checksums.json"), "utf8"),
  ) as Record<string, string>;

  const platform = process.platform;
  const arch = process.arch;
  const binaryRel =
    platform === "darwin"
      ? "Electron.app/Contents/MacOS/Electron"
      : platform === "win32"
        ? "electron.exe"
        : "electron";

  const distDir = join(electronDir, "dist");
  const expectedBin = join(distDir, binaryRel);
  if (existsSync(expectedBin)) {
    console.log("Electron binary already ready:", expectedBin);
    return;
  }

  const zipName = `electron-v${pkg.version}-${platform}-${arch}.zip`;
  const expectedSha = sums[zipName];
  if (!expectedSha) {
    throw new Error(`No checksum entry for ${zipName}`);
  }

  const url = `https://github.com/electron/electron/releases/download/v${pkg.version}/${zipName}`;
  const tmpZip = join(electronDir, zipName);
  console.log("Downloading", url);
  const dl = Bun.spawnSync(["curl", "-fSL", url, "-o", tmpZip], {
    stdout: "inherit",
    stderr: "inherit",
  });
  if (dl.exitCode !== 0) {
    process.exit(dl.exitCode);
  }

  const actualSha = createHash("sha256").update(readFileSync(tmpZip)).digest("hex");
  if (actualSha !== expectedSha) {
    rmSync(tmpZip, { force: true });
    throw new Error(`SHA-256 mismatch for ${zipName}: ${actualSha}`);
  }

  rmSync(distDir, { recursive: true, force: true });
  mkdirSync(distDir, { recursive: true });
  if (platform === "darwin") {
    const ex = Bun.spawnSync(["ditto", "-xk", tmpZip, distDir], {
      stdout: "inherit",
      stderr: "inherit",
    });
    if (ex.exitCode !== 0) process.exit(ex.exitCode);
  } else {
    const extract = require("extract-zip") as (
      zip: string,
      opts: { dir: string },
    ) => Promise<void>;
    await extract(tmpZip, { dir: distDir });
  }
  rmSync(tmpZip, { force: true });
  if (existsSync(join(distDir, "electron.d.ts"))) {
    renameSync(join(distDir, "electron.d.ts"), join(electronDir, "electron.d.ts"));
  }
  writeFileSync(join(electronDir, "path.txt"), binaryRel, "utf8");
  console.log("Electron extracted to:", expectedBin);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
