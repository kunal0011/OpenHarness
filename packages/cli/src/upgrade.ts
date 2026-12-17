import {
  createHash,
  createPublicKey,
  randomBytes,
  timingSafeEqual,
  verify as cryptoVerify,
} from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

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

export class SignatureVerificationError extends Error {
  readonly assetName: string;

  constructor(message: string, assetName = "SHA256SUMS.txt") {
    super(message);
    this.name = "SignatureVerificationError";
    this.assetName = assetName;
  }
}

export class UncompiledSelfOverwriteError extends Error {
  readonly execPath: string;

  constructor(execPath: string, message?: string) {
    super(
      message ??
        `Refusing to overwrite uncompiled Bun runtime at "${execPath}". Self-upgrade is only supported for compiled standalone harness binaries.`,
    );
    this.name = "UncompiledSelfOverwriteError";
    this.execPath = execPath;
  }
}

export type SignatureFormat = "sigstore-bundle" | "cosign-sig" | "gpg-asc";

export interface SignatureVerificationInput {
  sumsText: string;
  sumsBytes: Uint8Array;
  signatureBytes: Uint8Array;
  signatureAssetName: string;
  format: SignatureFormat;
  certificateBytes?: Uint8Array;
  certificateAssetName?: string;
  releaseTag: string;
  repo: string;
  assetName: string;
}

export type UpgradeSignatureVerifier = (
  input: SignatureVerificationInput,
) => Promise<boolean> | boolean;

export type UpgradeCommandRunner = (
  argv: string[],
) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isBunRuntimeName(filePath: string): boolean {
  const base = basename(filePath).toLowerCase();
  return base === "bun" || base === "bun.exe";
}

/**
 * Returns `true` when the current process appears to be running as a compiled
 * standalone Bun binary rather than `bun run <script.ts>`.
 */
export function isCompiledStandaloneBinary(
  execPath: string = process.execPath,
  argv1: string | undefined = process.argv[1],
): boolean {
  if (isBunRuntimeName(execPath)) {
    return false;
  }
  try {
    if (existsSync(execPath) && isBunRuntimeName(realpathSync(execPath))) {
      return false;
    }
  } catch {
    // Ignore realpath errors on non-existent target paths
  }
  if (
    argv1 &&
    !argv1.startsWith("/$bunfs/") &&
    !/^[a-zA-Z]:\\~BUN\\/i.test(argv1) &&
    /\.(?:[cm]?[jt]s|tsx|jsx)$/i.test(argv1)
  ) {
    return false;
  }
  return true;
}

function assertSafeUpgradeTarget(
  execPath: string,
  hasExplicitExecPath: boolean,
): void {
  if (isBunRuntimeName(execPath)) {
    throw new UncompiledSelfOverwriteError(execPath);
  }
  try {
    if (existsSync(execPath) && isBunRuntimeName(realpathSync(execPath))) {
      throw new UncompiledSelfOverwriteError(execPath);
    }
  } catch (err) {
    if (err instanceof UncompiledSelfOverwriteError) {
      throw err;
    }
  }
  if (!hasExplicitExecPath && !isCompiledStandaloneBinary(execPath)) {
    throw new UncompiledSelfOverwriteError(execPath);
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

/**
 * Verifies a detached cryptographic signature over `payloadBytes` using a
 * PEM-encoded public key (`Ed25519`, `ECDSA`, or `RSA-SHA256`). Accepts either
 * raw signature bytes or UTF-8 base64-encoded signature bytes (Cosign format).
 */
export function verifyDetachedSignatureWithPem(
  payloadBytes: Uint8Array,
  signatureBytes: Uint8Array,
  publicKeyPem: string,
): boolean {
  const key = createPublicKey(publicKeyPem);
  const algo = key.asymmetricKeyType === "ed25519" || key.asymmetricKeyType === "ed448"
    ? null
    : "sha256";

  try {
    if (cryptoVerify(algo, payloadBytes, key, signatureBytes)) {
      return true;
    }
  } catch {
    // Try base64-decoded form below
  }

  const trimmed = Buffer.from(signatureBytes).toString("utf8").trim();
  if (trimmed.length > 0 && /^[A-Za-z0-9+/=\r\n]+$/.test(trimmed)) {
    try {
      const decoded = Buffer.from(trimmed, "base64");
      if (decoded.length > 0 && cryptoVerify(algo, payloadBytes, key, decoded)) {
        return true;
      }
    } catch {
      return false;
    }
  }

  return false;
}

async function defaultCommandRunner(
  argv: string[],
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(argv, {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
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
  /** Optional custom/test cryptographic signature verifier over `SHA256SUMS.txt`. */
  verifySignature?: UpgradeSignatureVerifier;
  /** Optional PEM-encoded public key used to verify `SHA256SUMS.txt.sig` / Cosign bundles. */
  publicKeyPem?: string;
  /** Expected OIDC issuer for keyless Sigstore/Cosign verification (defaults to GitHub Actions). */
  cosignCertificateOidcIssuer?: string;
  /** Expected certificate identity regex for keyless Sigstore/Cosign verification. */
  cosignCertificateIdentityRegexp?: string;
  /** Pinned GPG keyring path used when verifying `SHA256SUMS.txt.asc`. */
  gpgKeyring?: string;
  /** Optional command runner override for invoking `cosign`/`gpg` in tests. */
  runVerifierCommand?: UpgradeCommandRunner;
}

export interface PerformUpgradeResult {
  upgraded: boolean;
  upToDate: boolean;
  currentVersion: string;
  latestVersion: string;
  assetName: string;
  execPath?: string;
}

function selectSignatureAsset(
  assets: readonly GitHubReleaseAsset[],
): { asset: GitHubReleaseAsset; format: SignatureFormat; certAsset?: GitHubReleaseAsset } | null {
  const sigstoreBundle = assets.find(
    (a) =>
      a.name === "SHA256SUMS.txt.sigstore.json" ||
      a.name === "SHA256SUMS.txt.bundle",
  );
  if (sigstoreBundle) {
    return { asset: sigstoreBundle, format: "sigstore-bundle" };
  }

  const cosignSig = assets.find((a) => a.name === "SHA256SUMS.txt.sig");
  if (cosignSig) {
    const certAsset = assets.find((a) => a.name === "SHA256SUMS.txt.pem");
    return { asset: cosignSig, format: "cosign-sig", certAsset };
  }

  const gpgAsc = assets.find((a) => a.name === "SHA256SUMS.txt.asc");
  if (gpgAsc) {
    return { asset: gpgAsc, format: "gpg-asc" };
  }

  return null;
}

async function verifySumsSignature(
  input: SignatureVerificationInput,
  options: PerformUpgradeOptions,
): Promise<void> {
  if (options.verifySignature) {
    let ok = false;
    try {
      ok = Boolean(await options.verifySignature(input));
    } catch (err) {
      throw new SignatureVerificationError(
        `Release signature verification failed: ${err instanceof Error ? err.message : String(err)}`,
        input.signatureAssetName,
      );
    }
    if (!ok) {
      throw new SignatureVerificationError(
        `Release signature verification rejected ${input.signatureAssetName} for ${input.releaseTag}`,
        input.signatureAssetName,
      );
    }
    return;
  }

  const publicKeyPem =
    options.publicKeyPem ?? process.env.HARNESS_UPGRADE_PUBLIC_KEY;

  if (input.format === "cosign-sig" && publicKeyPem) {
    const valid = verifyDetachedSignatureWithPem(
      input.sumsBytes,
      input.signatureBytes,
      publicKeyPem,
    );
    if (!valid) {
      throw new SignatureVerificationError(
        `Invalid detached signature in ${input.signatureAssetName} for ${input.releaseTag}`,
        input.signatureAssetName,
      );
    }
    return;
  }

  const runCmd = options.runVerifierCommand ?? defaultCommandRunner;
  const verifyDir = join(
    tmpdir(),
    `harness-verify-${process.pid}-${randomBytes(6).toString("hex")}`,
  );
  mkdirSync(verifyDir, { recursive: true, mode: 0o700 });

  try {
    const sumsPath = join(verifyDir, "SHA256SUMS.txt");
    const sigPath = join(verifyDir, input.signatureAssetName);
    writeFileSync(sumsPath, input.sumsBytes, { mode: 0o600 });
    writeFileSync(sigPath, input.signatureBytes, { mode: 0o600 });

    if (input.format === "sigstore-bundle" || input.format === "cosign-sig") {
      const args = ["cosign", "verify-blob"];
      if (publicKeyPem) {
        const keyPath = join(verifyDir, "cosign.pub");
        writeFileSync(keyPath, publicKeyPem, { encoding: "utf8", mode: 0o600 });
        args.push("--key", keyPath);
        if (input.format === "sigstore-bundle") {
          args.push("--bundle", sigPath);
        } else {
          args.push("--signature", sigPath);
        }
      } else {
        const oidcIssuer =
          options.cosignCertificateOidcIssuer ??
          "https://token.actions.githubusercontent.com";
        const identityRegexp =
          options.cosignCertificateIdentityRegexp ??
          `^https://github\\.com/${escapeRegExp(input.repo)}/\\.github/workflows/release\\.yml@refs/tags/${escapeRegExp(input.releaseTag)}$`;
        args.push(
          "--certificate-oidc-issuer",
          oidcIssuer,
          "--certificate-identity-regexp",
          identityRegexp,
        );
        if (input.format === "sigstore-bundle") {
          args.push("--bundle", sigPath);
        } else {
          if (!input.certificateBytes || !input.certificateAssetName) {
            throw new SignatureVerificationError(
              `Cosign verification for ${input.signatureAssetName} requires SHA256SUMS.txt.pem or publicKeyPem`,
              input.signatureAssetName,
            );
          }
          const certPath = join(verifyDir, input.certificateAssetName);
          writeFileSync(certPath, input.certificateBytes, { mode: 0o600 });
          args.push("--certificate", certPath, "--signature", sigPath);
        }
      }
      args.push(sumsPath);

      let res: { exitCode: number; stdout: string; stderr: string };
      try {
        res = await runCmd(args);
      } catch (err) {
        throw new SignatureVerificationError(
          `Cosign/Sigstore signature verification unavailable (fail-closed): ${err instanceof Error ? err.message : String(err)}`,
          input.signatureAssetName,
        );
      }
      if (res.exitCode !== 0) {
        throw new SignatureVerificationError(
          `Cosign/Sigstore verification failed (exit ${res.exitCode}): ${res.stderr.trim() || res.stdout.trim() || "invalid signature"}`,
          input.signatureAssetName,
        );
      }
      return;
    }

    if (input.format === "gpg-asc") {
      const keyring =
        options.gpgKeyring ?? process.env.HARNESS_UPGRADE_GPG_KEYRING;
      if (!keyring || keyring.trim().length === 0) {
        throw new SignatureVerificationError(
          `GPG verification for ${input.signatureAssetName} requires a pinned gpgKeyring (or HARNESS_UPGRADE_GPG_KEYRING)`,
          input.signatureAssetName,
        );
      }
      let res: { exitCode: number; stdout: string; stderr: string };
      try {
        res = await runCmd([
          "gpg",
          "--batch",
          "--no-default-keyring",
          "--keyring",
          keyring,
          "--verify",
          sigPath,
          sumsPath,
        ]);
      } catch (err) {
        throw new SignatureVerificationError(
          `GPG signature verification unavailable (fail-closed): ${err instanceof Error ? err.message : String(err)}`,
          input.signatureAssetName,
        );
      }
      if (res.exitCode !== 0) {
        throw new SignatureVerificationError(
          `GPG verification failed (exit ${res.exitCode}): ${res.stderr.trim() || res.stdout.trim() || "invalid signature"}`,
          input.signatureAssetName,
        );
      }
      return;
    }

    throw new SignatureVerificationError(
      `Unsupported signature format for ${input.signatureAssetName}`,
      input.signatureAssetName,
    );
  } finally {
    rmSync(verifyDir, { recursive: true, force: true });
  }
}

function replaceBinaryAtomically(
  execPath: string,
  binaryBytes: Uint8Array,
  platform: NodeJS.Platform,
): void {
  const dir = dirname(execPath);
  const suffix = `${process.pid}-${randomBytes(6).toString("hex")}`;
  const tmpPath = join(dir, `.harness-upgrade-${suffix}.tmp`);
  const backupPath = join(dir, `.harness-upgrade-${suffix}.old`);

  try {
    writeFileSync(tmpPath, binaryBytes, {
      mode: platform !== "win32" ? 0o755 : 0o600,
    });
    if (platform !== "win32") {
      chmodSync(tmpPath, 0o755);
    }

    try {
      renameSync(tmpPath, execPath);
    } catch (renameErr) {
      if (platform === "win32" && existsSync(execPath)) {
        // Windows locks running .exe files against direct overwrite, but allows renaming them aside.
        renameSync(execPath, backupPath);
        try {
          renameSync(tmpPath, execPath);
        } catch (secondErr) {
          try {
            renameSync(backupPath, execPath);
          } catch {
            // Best-effort rollback
          }
          throw secondErr;
        }
        try {
          rmSync(backupPath, { force: true });
        } catch {
          // Windows may retain the running .old handle until process exit
        }
      } else {
        throw renameErr;
      }
    }
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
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

  const hasExplicitExecPath =
    typeof options.execPath === "string" && options.execPath.trim().length > 0;
  const execPath = hasExplicitExecPath ? options.execPath! : process.execPath;
  assertSafeUpgradeTarget(execPath, hasExplicitExecPath);

  const checksumAsset = release.assets.find((a) => a.name === "SHA256SUMS.txt");
  if (!checksumAsset) {
    throw new Error(
      `Release ${release.tag_name} is missing SHA256SUMS.txt asset`,
    );
  }

  const sigSelection = selectSignatureAsset(release.assets);
  if (!sigSelection) {
    throw new SignatureVerificationError(
      `Release ${release.tag_name} is missing a cryptographic signature asset for SHA256SUMS.txt (expected .sigstore.json, .bundle, .sig, or .asc)`,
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
  const sumsBytes = new Uint8Array(await sumsRes.arrayBuffer());
  const sumsText = new TextDecoder("utf-8").decode(sumsBytes);

  const sigRes = await fetchFn(sigSelection.asset.browser_download_url, {
    headers: { "User-Agent": "harness-cli" },
  });
  if (!sigRes.ok) {
    throw new SignatureVerificationError(
      `Failed to download signature asset ${sigSelection.asset.name} (HTTP ${sigRes.status})`,
      sigSelection.asset.name,
    );
  }
  const signatureBytes = new Uint8Array(await sigRes.arrayBuffer());

  let certificateBytes: Uint8Array | undefined;
  if (sigSelection.certAsset) {
    const certRes = await fetchFn(sigSelection.certAsset.browser_download_url, {
      headers: { "User-Agent": "harness-cli" },
    });
    if (!certRes.ok) {
      throw new SignatureVerificationError(
        `Failed to download certificate asset ${sigSelection.certAsset.name} (HTTP ${certRes.status})`,
        sigSelection.certAsset.name,
      );
    }
    certificateBytes = new Uint8Array(await certRes.arrayBuffer());
  }

  await verifySumsSignature(
    {
      sumsText,
      sumsBytes,
      signatureBytes,
      signatureAssetName: sigSelection.asset.name,
      format: sigSelection.format,
      certificateBytes,
      certificateAssetName: sigSelection.certAsset?.name,
      releaseTag: release.tag_name,
      repo,
      assetName,
    },
    options,
  );

  const sumsMap = parseSha256Sums(sumsText);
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

  replaceBinaryAtomically(execPath, binaryBytes, platform);

  return {
    upgraded: true,
    upToDate: false,
    currentVersion: options.currentVersion,
    latestVersion,
    assetName,
    execPath,
  };
}
