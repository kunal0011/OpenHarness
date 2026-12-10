import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, readdirSync, chmodSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const TARGET_PLATFORMS = [
  "harness-darwin-arm64",
  "harness-darwin-x64",
  "harness-linux-x64",
  "harness-linux-x64-musl",
  "harness-linux-arm64",
  "harness-linux-arm64-musl",
  "harness-windows-x64.exe",
  "harness-windows-arm64.exe",
] as const;

export type TargetPlatformAsset = (typeof TARGET_PLATFORMS)[number];

export class ChecksumMismatchError extends Error {
  readonly assetName: string;
  readonly expected: string;
  readonly actual: string;

  constructor(assetName: string, expected: string, actual: string) {
    super(
      `SHA-256 checksum mismatch for ${assetName}: expected ${expected}, got ${actual}`,
    );
    this.name = "ChecksumMismatchError";
    this.assetName = assetName;
    this.expected = expected;
    this.actual = actual;
  }
}

export function detectIsMusl(): boolean {
  if (process.platform !== "linux") {
    return false;
  }
  try {
    const report = process.report?.getReport?.() as
      | { header?: { glibcVersionRuntime?: string } }
      | undefined;
    if (report?.header?.glibcVersionRuntime) {
      return false;
    }
  } catch {
    // Fall through to filesystem check
  }
  try {
    if (existsSync("/lib")) {
      const entries = readdirSync("/lib");
      if (entries.some((entry) => entry.startsWith("ld-musl-"))) {
        return true;
      }
    }
  } catch {
    // Ignore probe failures
  }
  return false;
}

export function resolveTargetAssetName(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  isMusl?: boolean,
): TargetPlatformAsset {
  if (platform === "darwin") {
    if (arch === "arm64") return "harness-darwin-arm64";
    if (arch === "x64") return "harness-darwin-x64";
    throw new Error(`Unsupported macOS architecture: ${arch}`);
  }

  if (platform === "linux") {
    const musl = isMusl ?? detectIsMusl();
    if (arch === "x64") {
      return musl ? "harness-linux-x64-musl" : "harness-linux-x64";
    }
    if (arch === "arm64") {
      return musl ? "harness-linux-arm64-musl" : "harness-linux-arm64";
    }
    throw new Error(`Unsupported Linux architecture: ${arch}`);
  }

  if (platform === "win32") {
    if (arch === "x64") return "harness-windows-x64.exe";
    if (arch === "arm64") return "harness-windows-arm64.exe";
    throw new Error(`Unsupported Windows architecture: ${arch}`);
  }

  throw new Error(`Unsupported platform/architecture: ${platform}/${arch}`);
}

export function parseSha256Sums(content: string): Map<string, string> {
  const checksums = new Map<string, string>();
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }
    const match = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line);
    if (!match) {
      continue;
    }
    const hex = match[1]!.toLowerCase();
    const rawPath = match[2]!.trim().replace(/^\.\//, "");
    const fileName = rawPath.split("/").pop() ?? rawPath;
    if (fileName) {
      checksums.set(fileName, hex);
    }
  }
  return checksums;
}

export function verifyBinaryChecksum(
  bytes: Uint8Array,
  expectedHex: string,
): boolean {
  const normalized = expectedHex.trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(normalized)) {
    return false;
  }
  const actualDigest = createHash("sha256").update(bytes).digest();
  const expectedDigest = Buffer.from(normalized, "hex");
  if (actualDigest.length !== expectedDigest.length) {
    return false;
  }
  return timingSafeEqual(actualDigest, expectedDigest);
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

function parseSemver(raw: string): ParsedSemver {
  const stripped = raw.trim().replace(/^v/i, "").split("+")[0] ?? "";
  const [corePart = "", ...preParts] = stripped.split("-");
  const [maj = "0", min = "0", pat = "0"] = corePart.split(".");
  const major = Number.parseInt(maj, 10);
  const minor = Number.parseInt(min, 10);
  const patch = Number.parseInt(pat, 10);
  if (
    !Number.isFinite(major) ||
    !Number.isFinite(minor) ||
    !Number.isFinite(patch)
  ) {
    throw new Error(`Invalid semver version: ${raw}`);
  }
  const preJoined = preParts.join("-");
  const prerelease = preJoined ? preJoined.split(".") : [];
  return { major, minor, patch, prerelease };
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);

  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;

  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1;
  if (pb.prerelease.length === 0) return -1;

  const len = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < len; i += 1) {
    const ia = pa.prerelease[i];
    const ib = pb.prerelease[i];
    if (ia === undefined) return -1;
    if (ib === undefined) return 1;
    const na = /^\d+$/.test(ia) ? Number.parseInt(ia, 10) : null;
    const nb = /^\d+$/.test(ib) ? Number.parseInt(ib, 10) : null;
    if (na !== null && nb !== null) {
      if (na !== nb) return na < nb ? -1 : 1;
    } else if (ia !== ib) {
      return ia < ib ? -1 : 1;
    }
  }
  return 0;
}

interface GitHubReleaseAsset {
  name: string;
  browser_download_url: string;
}

interface GitHubReleasePayload {
  tag_name: string;
  assets: GitHubReleaseAsset[];
}

export type UpgradeFetchFn = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface PerformUpgradeOptions {
  currentVersion: string;
  targetVersion?: string;
  checkOnly?: boolean;
  repo?: string;
  execPath?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  isMusl?: boolean;
  fetchFn?: UpgradeFetchFn;
}

export interface PerformUpgradeResult {
  upgraded: boolean;
  upToDate: boolean;
  currentVersion: string;
  latestVersion: string;
  assetName: string;
  execPath?: string;
}

export async function performUpgrade(
  options: PerformUpgradeOptions,
): Promise<PerformUpgradeResult> {
  const fetchFn = options.fetchFn ?? fetch;
  const repo =
    options.repo ?? process.env.HARNESS_RELEASE_REPO ?? "kunal0011/harness";
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const assetName = resolveTargetAssetName(platform, arch, options.isMusl);

  const normalizedTag = options.targetVersion
    ? options.targetVersion.startsWith("v")
      ? options.targetVersion
      : `v${options.targetVersion}`
    : undefined;

  const releaseUrl = normalizedTag
    ? `https://api.github.com/repos/${repo}/releases/tags/${encodeURIComponent(normalizedTag)}`
    : `https://api.github.com/repos/${repo}/releases/latest`;

  const releaseRes = await fetchFn(releaseUrl, {
    headers: {
      Accept: "application/vnd.github+json",
      "User-Agent": "harness-cli",
    },
  });
  if (!releaseRes.ok) {
    throw new Error(
      `Failed to fetch release metadata from ${releaseUrl} (HTTP ${releaseRes.status})`,
    );
  }

  const release = (await releaseRes.json()) as GitHubReleasePayload;
  if (!release?.tag_name || !Array.isArray(release.assets)) {
    throw new Error("Invalid release metadata returned from GitHub Releases");
  }

  const latestVersion = release.tag_name.replace(/^v/i, "");
  const upToDate = options.targetVersion
    ? compareSemver(options.currentVersion, latestVersion) === 0
    : compareSemver(options.currentVersion, latestVersion) >= 0;

  if (options.checkOnly || upToDate) {
    return {
      upgraded: false,
      upToDate,
      currentVersion: options.currentVersion,
      latestVersion,
      assetName,
    };
  }

  const checksumAsset = release.assets.find((a) => a.name === "SHA256SUMS.txt");
  if (!checksumAsset) {
    throw new Error(
      `Release ${release.tag_name} is missing SHA256SUMS.txt asset`,
    );
  }

  const targetAsset = release.assets.find((a) => a.name === assetName);
  if (!targetAsset) {
    throw new Error(
      `Release ${release.tag_name} does not contain asset ${assetName}`,
    );
  }

  const sumsRes = await fetchFn(checksumAsset.browser_download_url, {
    headers: { "User-Agent": "harness-cli" },
  });
  if (!sumsRes.ok) {
    throw new Error(
      `Failed to download SHA256SUMS.txt (HTTP ${sumsRes.status})`,
    );
  }
  const sumsMap = parseSha256Sums(await sumsRes.text());
  const expectedHash = sumsMap.get(assetName);
  if (!expectedHash) {
    throw new Error(
      `SHA256SUMS.txt for ${release.tag_name} has no entry for ${assetName}`,
    );
  }

  const binaryRes = await fetchFn(targetAsset.browser_download_url, {
    headers: { "User-Agent": "harness-cli" },
  });
  if (!binaryRes.ok) {
    throw new Error(
      `Failed to download ${assetName} (HTTP ${binaryRes.status})`,
    );
  }
  const binaryBytes = new Uint8Array(await binaryRes.arrayBuffer());

  if (!verifyBinaryChecksum(binaryBytes, expectedHash)) {
    const actualHash = createHash("sha256").update(binaryBytes).digest("hex");
    throw new ChecksumMismatchError(assetName, expectedHash, actualHash);
  }

  const execPath = options.execPath ?? process.execPath;
  const tmpPath = join(
    dirname(execPath),
    `.harness-upgrade-${process.pid}-${Date.now()}.tmp`,
  );

  try {
    writeFileSync(tmpPath, binaryBytes);
    if (platform !== "win32") {
      chmodSync(tmpPath, 0o755);
    }
    renameSync(tmpPath, execPath);
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }

  return {
    upgraded: true,
    upToDate: false,
    currentVersion: options.currentVersion,
    latestVersion,
    assetName,
    execPath,
  };
}
