import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { z } from "zod";
import type { McpServerConfig } from "./mcp-manager";
import { UserConfigOptionSchema } from "./schemas";
import type { TokenVault } from "./token-vault";
import {
  verifyEd25519Signature,
  verifySha256,
  verifySigstoreBundle,
  type VerifySigstoreBundleOptions,
} from "./trust-policy";

/** Error thrown when an archive entry, symlink, or manifest path escapes the bundle install root. */
export class ZipSlipError extends Error {
  readonly code = "ERR_ZIP_SLIP";
  readonly offendingPath: string;

  constructor(offendingPath: string, message?: string) {
    super(
      message ??
        `Zip-slip / path containment violation detected for '${offendingPath}'`,
    );
    this.name = "ZipSlipError";
    this.offendingPath = offendingPath;
  }
}

/** Manifest schema for `.mcpb` / `.dxt` MCP bundle archives (`manifest.json`). */
export const McpbManifestSchema = z.object({
  name: z.string().min(1),
  version: z.string().min(1),
  runtime: z.enum(["node", "bun", "python"]),
  entry: z.string().min(1),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  userConfig: z.record(z.string().min(1), UserConfigOptionSchema).optional(),
});
export type McpbManifest = z.infer<typeof McpbManifestSchema>;

/** Variable context used to interpolate `.mcpb`/`.dxt` runtime arguments and env vars. */
export interface PluginVarContext {
  pluginRoot: string;
  pluginData: string;
  userConfig: Record<string, string>;
}

/** Options for {@link McpbLoader.unpack}. */
export interface McpbUnpackOptions {
  pluginName?: string;
  serverName?: string;
  pluginDataDir?: string;
  userConfigValues?: Record<string, unknown>;
  tokenVault?: TokenVault;
  expectedSha256?: string;
  /** Optional Ed25519 signature (base64 or hex) over the bundle archive bytes. */
  signature?: string;
  /** PEM-encoded Ed25519/ECDSA public key used to verify `signature` or Sigstore bundle. */
  publicKeyPem?: string;
  /** Optional Sigstore bundle object (or JSON string) verifying the archive bytes. */
  sigstoreBundle?: unknown;
  /** Optional custom Sigstore verifier hook (e.g. Cosign/Fulcio/Rekor verifier). */
  sigstoreVerifier?: (archiveBytes: Uint8Array, bundle: unknown) => Promise<boolean> | boolean;
  /** Trusted Sigstore root CA PEM or custom root verifier for X.509 bundle verification. */
  trustedRoot?: VerifySigstoreBundleOptions["trustedRoot"];
  /** Explicitly opt in to trusting self-signed key material embedded inside an untrusted Sigstore bundle. */
  allowSelfSignedBundle?: boolean;
  /** When true, fail closed if no valid Ed25519 or Sigstore signature is present. */
  requireSignature?: boolean;
  extractor?: (archive: string, dest: string) => Promise<void>;
}

/** Result returned by {@link McpbLoader.unpack}. */
export interface McpbUnpackResult {
  manifest: McpbManifest;
  serverConfig: McpServerConfig;
  installDir: string;
}

const RUNTIME_COMMANDS: Record<McpbManifest["runtime"], string> = {
  node: "node",
  bun: "bun",
  python: "python3",
};

/**
 * Resolves `${PLUGIN_ROOT}`, `${PLUGIN_DATA}`, and `${user_config.KEY}` placeholders.
 */
export function interpolatePluginVars(
  value: string,
  vars: PluginVarContext,
): string {
  return value
    .replace(/\$\{PLUGIN_ROOT\}/g, vars.pluginRoot)
    .replace(/\$\{PLUGIN_DATA\}/g, vars.pluginData)
    .replace(/\$\{user_config\.([^}]+)\}/g, (_match, key: string) => {
      return vars.userConfig[key] ?? "";
    });
}

function isStrictlyInside(targetPath: string, rootDir: string): boolean {
  return targetPath.startsWith(rootDir + sep);
}

function assertSafeArchiveEntryName(entryName: string): void {
  if (entryName.includes("\0")) {
    throw new ZipSlipError(entryName);
  }
  const normalized = entryName.replace(/\\/g, "/");
  if (
    normalized.startsWith("/") ||
    /^[a-zA-Z]:/.test(normalized)
  ) {
    throw new ZipSlipError(entryName);
  }
  const segments = normalized.split("/");
  if (segments.some((seg) => seg === "..")) {
    throw new ZipSlipError(entryName);
  }
}

function inspectZipEntries(archiveBytes: Uint8Array): string[] | null {
  if (
    archiveBytes.length < 22 ||
    archiveBytes[0] !== 0x50 ||
    archiveBytes[1] !== 0x4b
  ) {
    return null;
  }

  const view = new DataView(
    archiveBytes.buffer,
    archiveBytes.byteOffset,
    archiveBytes.byteLength,
  );
  const minOffset = Math.max(0, archiveBytes.length - 65_557);
  let eocdOffset = -1;
  for (let i = archiveBytes.length - 22; i >= minOffset; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    return null;
  }

  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  const cdEnd = cdOffset + cdSize;
  if (cdEnd > eocdOffset) {
    return null;
  }

  const decoder = new TextDecoder();
  const names: string[] = [];
  let cursor = cdOffset;
  while (cursor + 46 <= cdEnd) {
    if (view.getUint32(cursor, true) !== 0x02014b50) {
      break;
    }
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const nameStart = cursor + 46;
    const nameEnd = nameStart + nameLen;
    if (nameEnd > cdEnd) {
      break;
    }
    names.push(decoder.decode(archiveBytes.subarray(nameStart, nameEnd)));
    cursor = nameEnd + extraLen + commentLen;
  }
  return names;
}

function isGzipArchive(archiveBytes: Uint8Array, archivePath: string): boolean {
  if (
    archiveBytes.length >= 2 &&
    archiveBytes[0] === 0x1f &&
    archiveBytes[1] === 0x8b
  ) {
    return true;
  }
  const lower = archivePath.toLowerCase();
  return lower.endsWith(".tar.gz") || lower.endsWith(".tgz") || lower.endsWith(".tar");
}

async function runCommand(cmd: string[]): Promise<{ exitCode: number; stderr: string }> {
  const proc = Bun.spawn(cmd, {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stderrText] = await Promise.all([
    proc.exited,
    proc.stderr ? new Response(proc.stderr).text() : Promise.resolve(""),
  ]);
  return { exitCode, stderr: stderrText.trim() };
}

async function defaultExtractArchive(
  archivePath: string,
  archiveBytes: Uint8Array,
  destDir: string,
): Promise<void> {
  const zipEntries = inspectZipEntries(archiveBytes);
  if (zipEntries !== null) {
    for (const entryName of zipEntries) {
      assertSafeArchiveEntryName(entryName);
    }
    const res = await runCommand(["unzip", "-q", "-o", archivePath, "-d", destDir]);
    if (res.exitCode !== 0) {
      throw new Error(
        `Failed to unpack ZIP bundle '${archivePath}': ${res.stderr || `exit code ${res.exitCode}`}`,
      );
    }
    return;
  }

  if (isGzipArchive(archiveBytes, archivePath)) {
    const listProc = Bun.spawn(["tar", "-tf", archivePath], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [listExit, listStdout, listStderr] = await Promise.all([
      listProc.exited,
      listProc.stdout ? new Response(listProc.stdout).text() : Promise.resolve(""),
      listProc.stderr ? new Response(listProc.stderr).text() : Promise.resolve(""),
    ]);
    if (listExit !== 0) {
      throw new Error(
        `Failed to inspect tar bundle '${archivePath}': ${listStderr.trim()}`,
      );
    }
    for (const line of listStdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed) {
        assertSafeArchiveEntryName(trimmed);
      }
    }
    const extractFlag = archivePath.toLowerCase().endsWith(".tar") ? "-xf" : "-xzf";
    const res = await runCommand(["tar", extractFlag, archivePath, "-C", destDir]);
    if (res.exitCode !== 0) {
      throw new Error(
        `Failed to unpack tar bundle '${archivePath}': ${res.stderr || `exit code ${res.exitCode}`}`,
      );
    }
    return;
  }

  throw new Error(`Unsupported MCP bundle archive format: '${archivePath}'`);
}

function validateExtractedContainment(dir: string, realRoot: string): void {
  const entries = readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const itemPath = join(dir, entry.name);
    const stats = lstatSync(itemPath);

    if (stats.isSymbolicLink()) {
      const rawTarget = readlinkSync(itemPath);
      const lexicalTarget = resolve(dirname(itemPath), rawTarget);
      if (!isStrictlyInside(lexicalTarget, realRoot)) {
        rmSync(itemPath, { force: true });
        throw new ZipSlipError(
          itemPath,
          `Symlink '${itemPath}' -> '${rawTarget}' escapes bundle root '${realRoot}'`,
        );
      }
      try {
        const realTarget = realpathSync(itemPath);
        if (!isStrictlyInside(realTarget, realRoot)) {
          rmSync(itemPath, { force: true });
          throw new ZipSlipError(
            itemPath,
            `Symlink '${itemPath}' resolves outside bundle root '${realRoot}'`,
          );
        }
      } catch (err) {
        if (err instanceof ZipSlipError) {
          throw err;
        }
        rmSync(itemPath, { force: true });
        throw new ZipSlipError(
          itemPath,
          `Symlink '${itemPath}' target is dangling or escapes bundle root '${realRoot}'`,
        );
      }
      continue;
    }

    const realItem = realpathSync(itemPath);
    if (!isStrictlyInside(realItem, realRoot)) {
      rmSync(itemPath, { recursive: true, force: true });
      throw new ZipSlipError(itemPath);
    }

    if (stats.isDirectory()) {
      validateExtractedContainment(itemPath, realRoot);
    }
  }
}

function collectReferencedUserConfigKeys(manifest: McpbManifest): Set<string> {
  const keys = new Set<string>();
  const pattern = /\$\{user_config\.([^}]+)\}/g;
  const inputs = [
    manifest.entry,
    ...(manifest.args ?? []),
    ...Object.values(manifest.env ?? {}),
  ];
  for (const input of inputs) {
    for (const match of input.matchAll(pattern)) {
      if (match[1]) {
        keys.add(match[1]);
      }
    }
  }
  return keys;
}

/**
 * Verifies, unpacks, and resolves `.mcpb` / `.dxt` MCP bundle archives into
 * ready-to-connect {@link McpServerConfig} definitions.
 */
export class McpbLoader {
  async unpack(
    archivePath: string,
    destDir: string,
    opts?: McpbUnpackOptions,
  ): Promise<McpbUnpackResult> {
    const archiveBytes = readFileSync(archivePath);

    if (opts?.expectedSha256 !== undefined) {
      if (!verifySha256(archiveBytes, opts.expectedSha256)) {
        throw new Error(
          `SHA-256 verification failed for MCP bundle '${archivePath}'`,
        );
      }
    }

    await this.verifyBundleSignature(archivePath, archiveBytes, opts);

    mkdirSync(destDir, { recursive: true });
    const realDest = realpathSync(destDir);

    if (opts?.extractor) {
      await opts.extractor(archivePath, realDest);
    } else {
      await defaultExtractArchive(archivePath, archiveBytes, realDest);
    }

    validateExtractedContainment(realDest, realDest);

    const manifestPath = join(realDest, "manifest.json");
    if (!existsSync(manifestPath)) {
      throw new Error(`MCP bundle missing manifest.json in '${realDest}'`);
    }
    if (!isStrictlyInside(realpathSync(manifestPath), realDest)) {
      throw new ZipSlipError(manifestPath);
    }

    const rawManifest: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
    const manifest = McpbManifestSchema.parse(rawManifest);

    if (isAbsolute(manifest.entry) || manifest.entry.includes("\0")) {
      throw new ZipSlipError(manifest.entry);
    }
    const rawEntryPath = resolve(realDest, manifest.entry);
    if (!isStrictlyInside(rawEntryPath, realDest)) {
      throw new ZipSlipError(manifest.entry);
    }
    if (existsSync(rawEntryPath) && !isStrictlyInside(realpathSync(rawEntryPath), realDest)) {
      throw new ZipSlipError(manifest.entry);
    }

    const pluginName = opts?.pluginName ?? manifest.name;
    const serverName = opts?.serverName ?? manifest.name;
    const pluginData = opts?.pluginDataDir ?? join(realDest, ".data");

    const userConfigMap: Record<string, string> = {};
    const connectorId = `plugin:${pluginName}`;

    for (const [key, option] of Object.entries(manifest.userConfig ?? {})) {
      let resolved: unknown;
      if (option.sensitive) {
        resolved =
          opts?.tokenVault?.getScopedToken(connectorId, key)?.accessToken ??
          opts?.userConfigValues?.[key];
      } else {
        resolved =
          opts?.userConfigValues?.[key] !== undefined
            ? opts.userConfigValues[key]
            : option.default;
      }

      if (resolved === undefined || resolved === null || resolved === "") {
        if (option.required) {
          throw new Error(
            `Missing required userConfig '${key}' for MCP bundle '${pluginName}'`,
          );
        }
        continue;
      }
      userConfigMap[key] = String(resolved);
    }

    for (const [key, val] of Object.entries(opts?.userConfigValues ?? {})) {
      if (!(key in userConfigMap) && val !== undefined && val !== null) {
        userConfigMap[key] = String(val);
      }
    }

    if (opts?.tokenVault) {
      for (const key of collectReferencedUserConfigKeys(manifest)) {
        if (!(key in userConfigMap)) {
          const token = opts.tokenVault.getScopedToken(connectorId, key);
          if (token) {
            userConfigMap[key] = token.accessToken;
          }
        }
      }
    }

    const varCtx: PluginVarContext = {
      pluginRoot: realDest,
      pluginData,
      userConfig: userConfigMap,
    };

    const interpolatedEntry = interpolatePluginVars(manifest.entry, varCtx);
    if (isAbsolute(interpolatedEntry) || interpolatedEntry.includes("\0")) {
      throw new ZipSlipError(interpolatedEntry);
    }
    const finalEntryPath = resolve(realDest, interpolatedEntry);
    if (!isStrictlyInside(finalEntryPath, realDest)) {
      throw new ZipSlipError(interpolatedEntry);
    }
    if (
      existsSync(finalEntryPath) &&
      !isStrictlyInside(realpathSync(finalEntryPath), realDest)
    ) {
      throw new ZipSlipError(interpolatedEntry);
    }

    const args = [
      finalEntryPath,
      ...(manifest.args ?? []).map((arg) => interpolatePluginVars(arg, varCtx)),
    ];

    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(manifest.env ?? {})) {
      env[key] = interpolatePluginVars(value, varCtx);
    }

    const serverConfig: McpServerConfig = {
      name: `${pluginName}_${serverName}`,
      transport: "stdio",
      command: RUNTIME_COMMANDS[manifest.runtime],
      args,
      cwd: realDest,
      ...(Object.keys(env).length > 0 ? { env } : {}),
    };

    return {
      manifest,
      serverConfig,
      installDir: realDest,
    };
  }

  private async verifyBundleSignature(
    archivePath: string,
    archiveBytes: Uint8Array,
    opts?: McpbUnpackOptions,
  ): Promise<void> {
    const sidecarSigPath = `${archivePath}.sig`;
    const sidecarPubPath = `${archivePath}.pub`;
    const sidecarSigstoreJsonPath = `${archivePath}.sigstore.json`;
    const sidecarSigstorePath = `${archivePath}.sigstore`;

    const hasInlineEd25519 = opts?.signature !== undefined;
    const hasSidecarEd25519 = existsSync(sidecarSigPath);
    const hasInlineSigstore = opts?.sigstoreBundle !== undefined;
    const hasSidecarSigstore =
      existsSync(sidecarSigstoreJsonPath) || existsSync(sidecarSigstorePath);

    const hasAnySignatureMetadata =
      hasInlineEd25519 ||
      hasSidecarEd25519 ||
      hasInlineSigstore ||
      hasSidecarSigstore;

    if (!hasAnySignatureMetadata) {
      if (opts?.requireSignature) {
        throw new Error(
          `Signature verification required for MCP bundle '${archivePath}', but no Ed25519 or Sigstore signature metadata was provided`,
        );
      }
      return;
    }

    if (hasInlineSigstore || hasSidecarSigstore) {
      let bundle: unknown = opts?.sigstoreBundle;
      if (bundle === undefined) {
        const bundleFile = existsSync(sidecarSigstoreJsonPath)
          ? sidecarSigstoreJsonPath
          : sidecarSigstorePath;
        try {
          bundle = JSON.parse(readFileSync(bundleFile, "utf8")) as unknown;
        } catch (err) {
          throw new Error(
            `Failed to parse Sigstore bundle for '${archivePath}': ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      } else if (typeof bundle === "string") {
        try {
          bundle = JSON.parse(bundle) as unknown;
        } catch (err) {
          throw new Error(
            `Invalid Sigstore bundle JSON for '${archivePath}': ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      const fallbackPub =
        opts?.publicKeyPem ??
        (existsSync(sidecarPubPath) ? readFileSync(sidecarPubPath, "utf8") : undefined);

      const ok = opts?.sigstoreVerifier
        ? await opts.sigstoreVerifier(archiveBytes, bundle)
        : verifySigstoreBundle(archiveBytes, bundle, {
            publicKeyPem: fallbackPub,
            trustedRoot: opts?.trustedRoot,
            allowSelfSignedBundle: opts?.allowSelfSignedBundle,
          });

      if (!ok) {
        throw new Error(
          `Sigstore signature verification failed for MCP bundle '${archivePath}'`,
        );
      }
      return;
    }

    // Ed25519 verification
    const signature =
      opts?.signature ?? readFileSync(sidecarSigPath, "utf8").trim();
    const publicKeyPem =
      opts?.publicKeyPem ??
      (existsSync(sidecarPubPath) ? readFileSync(sidecarPubPath, "utf8") : undefined);

    if (!publicKeyPem) {
      throw new Error(
        `Ed25519 signature verification failed for MCP bundle '${archivePath}': missing public key`,
      );
    }

    if (!verifyEd25519Signature(archiveBytes, signature, publicKeyPem)) {
      throw new Error(
        `Ed25519 signature verification failed for MCP bundle '${archivePath}'`,
      );
    }
  }
}
