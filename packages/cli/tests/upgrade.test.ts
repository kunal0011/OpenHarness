import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { runCli, parseCliArgs, formatHelpText } from "../src/index";
import {
  ChecksumMismatchError,
  SignatureVerificationError,
  TARGET_PLATFORMS,
  UncompiledSelfOverwriteError,
  compareSemver,
  parseSha256Sums,
  performUpgrade,
  resolveTargetAssetName,
  verifyBinaryChecksum,
  type UpgradeFetchFn,
} from "../src/upgrade";

function sha256Hex(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

class MemoryWritable extends PassThrough {
  private chunks: string[] = [];

  constructor() {
    super();
    this.on("data", (chunk: Buffer | string) => {
      this.chunks.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
    });
  }

  getText(): string {
    return this.chunks.join("");
  }
}

describe("harness upgrade (E10-S3)", () => {
  test("TARGET_PLATFORMS lists all 8 supported cross-compile assets", () => {
    expect(TARGET_PLATFORMS).toEqual([
      "harness-darwin-arm64",
      "harness-darwin-x64",
      "harness-linux-x64",
      "harness-linux-x64-musl",
      "harness-linux-arm64",
      "harness-linux-arm64-musl",
      "harness-windows-x64.exe",
      "harness-windows-arm64.exe",
    ]);
  });

  test("resolveTargetAssetName maps all 8 platform/arch/musl combinations and rejects unsupported targets", () => {
    expect(resolveTargetAssetName("darwin", "arm64")).toBe("harness-darwin-arm64");
    expect(resolveTargetAssetName("darwin", "x64")).toBe("harness-darwin-x64");
    expect(resolveTargetAssetName("linux", "x64", false)).toBe("harness-linux-x64");
    expect(resolveTargetAssetName("linux", "x64", true)).toBe("harness-linux-x64-musl");
    expect(resolveTargetAssetName("linux", "arm64", false)).toBe("harness-linux-arm64");
    expect(resolveTargetAssetName("linux", "arm64", true)).toBe("harness-linux-arm64-musl");
    expect(resolveTargetAssetName("win32", "x64")).toBe("harness-windows-x64.exe");
    expect(resolveTargetAssetName("win32", "arm64")).toBe("harness-windows-arm64.exe");

    expect(() => resolveTargetAssetName("freebsd" as NodeJS.Platform, "x64")).toThrow(
      /unsupported/i,
    );
    expect(() => resolveTargetAssetName("linux", "ia32", false)).toThrow(
      /unsupported/i,
    );
    expect(() => resolveTargetAssetName("darwin", "arm")).toThrow(
      /unsupported/i,
    );
  });

  test("parseSha256Sums parses space-delimited and binary-star lines", () => {
    const hashA = "a".repeat(64);
    const hashB = "B".repeat(64);
    const hashC = "c".repeat(64);
    const content = [
      `# comment line`,
      ``,
      `${hashA}  harness-darwin-arm64`,
      `${hashB} *harness-windows-x64.exe`,
      `${hashC}  ./dist/harness-linux-x64-musl`,
    ].join("\n");

    const map = parseSha256Sums(content);
    expect(map.get("harness-darwin-arm64")).toBe(hashA);
    expect(map.get("harness-windows-x64.exe")).toBe(hashB.toLowerCase());
    expect(map.get("harness-linux-x64-musl")).toBe(hashC);
    expect(map.size).toBe(3);
  });

  test("compareSemver compares versions with or without leading v", () => {
    expect(compareSemver("0.1.0", "0.2.0")).toBe(-1);
    expect(compareSemver("v0.2.0", "0.1.9")).toBe(1);
    expect(compareSemver("v1.2.3", "1.2.3")).toBe(0);
    expect(compareSemver("1.10.0", "1.2.0")).toBe(1);
    expect(compareSemver("2.0.0", "1.99.99")).toBe(1);
  });

  test("verifyBinaryChecksum validates matching bytes and rejects tampered bytes or malformed hex", () => {
    const payload = new TextEncoder().encode("harness-binary-v0.2.0");
    const validHex = sha256Hex(payload);
    expect(verifyBinaryChecksum(payload, validHex)).toBe(true);
    expect(verifyBinaryChecksum(payload, validHex.toUpperCase())).toBe(true);

    const tampered = new TextEncoder().encode("harness-binary-v0.2.0-tampered");
    expect(verifyBinaryChecksum(tampered, validHex)).toBe(false);
    expect(verifyBinaryChecksum(payload, "not-a-sha256")).toBe(false);
  });

  test("performUpgrade in checkOnly mode reports latest version without downloading binary", async () => {
    const requestedUrls: string[] = [];
    const mockFetch: UpgradeFetchFn = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      requestedUrls.push(url);
      return new Response(
        JSON.stringify({
          tag_name: "v0.2.0",
          assets: [
            {
              name: "harness-darwin-arm64",
              browser_download_url: "https://example.test/harness-darwin-arm64",
            },
            {
              name: "SHA256SUMS.txt",
              browser_download_url: "https://example.test/SHA256SUMS.txt",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const res = await performUpgrade({
      currentVersion: "0.1.0",
      checkOnly: true,
      repo: "harness/harness",
      platform: "darwin",
      arch: "arm64",
      fetchFn: mockFetch,
    });

    expect(res).toEqual({
      upgraded: false,
      upToDate: false,
      currentVersion: "0.1.0",
      latestVersion: "0.2.0",
      assetName: "harness-darwin-arm64",
    });
    expect(requestedUrls).toEqual([
      "https://api.github.com/repos/harness/harness/releases/latest",
    ]);
  });

  test("performUpgrade replaces target binary atomically with 0o755 permissions when checksum matches", async () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-upgrade-ok-"));
    try {
      const execPath = join(dir, "harness");
      writeFileSync(execPath, "old-binary-content", "utf8");
      chmodSync(execPath, 0o644);

      const newBinary = new TextEncoder().encode("#!/bin/sh\necho upgraded-v0.2.0\n");
      const validHash = sha256Hex(newBinary);

      const mockFetch: UpgradeFetchFn = async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.endsWith("/releases/tags/v0.2.0")) {
          return new Response(
            JSON.stringify({
              tag_name: "v0.2.0",
              assets: [
                {
                  name: "harness-linux-x64",
                  browser_download_url: "https://example.test/dl/harness-linux-x64",
                },
                {
                  name: "SHA256SUMS.txt",
                  browser_download_url: "https://example.test/dl/SHA256SUMS.txt",
                },
                {
                  name: "SHA256SUMS.txt.sig",
                  browser_download_url: "https://example.test/dl/SHA256SUMS.txt.sig",
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.endsWith("/SHA256SUMS.txt")) {
          return new Response(`${validHash}  harness-linux-x64\n`, { status: 200 });
        }
        if (url.endsWith("/SHA256SUMS.txt.sig")) {
          return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
        }
        if (url.endsWith("/harness-linux-x64")) {
          return new Response(newBinary, { status: 200 });
        }
        return new Response("Not Found", { status: 404 });
      };

      const res = await performUpgrade({
        currentVersion: "0.1.0",
        targetVersion: "0.2.0",
        repo: "harness/harness",
        execPath,
        platform: "linux",
        arch: "x64",
        isMusl: false,
        fetchFn: mockFetch,
        verifySignature: async () => true,
      });

      expect(res.upgraded).toBe(true);
      expect(res.upToDate).toBe(false);
      expect(res.latestVersion).toBe("0.2.0");
      expect(res.assetName).toBe("harness-linux-x64");
      expect(readFileSync(execPath)).toEqual(Buffer.from(newBinary));
      const mode = statSync(execPath).mode & 0o777;
      expect(mode).toBe(0o755);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("performUpgrade fails closed on checksum mismatch without touching original binary", async () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-upgrade-bad-"));
    try {
      const execPath = join(dir, "harness");
      const originalBytes = Buffer.from("original-intact-binary");
      writeFileSync(execPath, originalBytes);
      chmodSync(execPath, 0o755);

      const tamperedBinary = new TextEncoder().encode("malicious-binary-bytes");
      const expectedGoodHash = sha256Hex("legitimate-binary-bytes");

      const mockFetch: UpgradeFetchFn = async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.endsWith("/releases/latest")) {
          return new Response(
            JSON.stringify({
              tag_name: "v0.3.0",
              assets: [
                {
                  name: "harness-darwin-arm64",
                  browser_download_url: "https://example.test/dl/harness-darwin-arm64",
                },
                {
                  name: "SHA256SUMS.txt",
                  browser_download_url: "https://example.test/dl/SHA256SUMS.txt",
                },
                {
                  name: "SHA256SUMS.txt.sig",
                  browser_download_url: "https://example.test/dl/SHA256SUMS.txt.sig",
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.endsWith("/SHA256SUMS.txt")) {
          return new Response(`${expectedGoodHash}  harness-darwin-arm64\n`, {
            status: 200,
          });
        }
        if (url.endsWith("/SHA256SUMS.txt.sig")) {
          return new Response(new Uint8Array([9, 9, 9]), { status: 200 });
        }
        if (url.endsWith("/harness-darwin-arm64")) {
          return new Response(tamperedBinary, { status: 200 });
        }
        return new Response("Not Found", { status: 404 });
      };

      await expect(
        performUpgrade({
          currentVersion: "0.1.0",
          execPath,
          platform: "darwin",
          arch: "arm64",
          fetchFn: mockFetch,
          verifySignature: async () => true,
        }),
      ).rejects.toBeInstanceOf(ChecksumMismatchError);

      expect(readFileSync(execPath)).toEqual(originalBytes);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("performUpgrade rejects uncompiled bun self-overwrite and missing/invalid signatures", async () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-upgrade-sec-"));
    try {
      // 1. Uncompiled bun runtime self-overwrite rejected before network/disk mutations
      const mockFetchForBun: UpgradeFetchFn = async () =>
        new Response(
          JSON.stringify({
            tag_name: "v0.9.0",
            assets: [
              {
                name: "harness-darwin-arm64",
                browser_download_url: "https://example.test/dl/harness-darwin-arm64",
              },
              {
                name: "SHA256SUMS.txt",
                browser_download_url: "https://example.test/dl/SHA256SUMS.txt",
              },
            ],
          }),
          { status: 200 },
        );

      await expect(
        performUpgrade({
          currentVersion: "0.1.0",
          platform: "darwin",
          arch: "arm64",
          fetchFn: mockFetchForBun,
        }),
      ).rejects.toBeInstanceOf(UncompiledSelfOverwriteError);

      // 2. Missing signature asset rejected with SignatureVerificationError
      const execPath = join(dir, "harness");
      const orig = Buffer.from("orig-bin");
      writeFileSync(execPath, orig);

      await expect(
        performUpgrade({
          currentVersion: "0.1.0",
          execPath,
          platform: "darwin",
          arch: "arm64",
          fetchFn: mockFetchForBun,
        }),
      ).rejects.toBeInstanceOf(SignatureVerificationError);

      // 3. Invalid signature (verifySignature returns false) rejected without touching binary
      const mockFetchInvalidSig: UpgradeFetchFn = async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.endsWith("/releases/latest")) {
          return new Response(
            JSON.stringify({
              tag_name: "v0.9.0",
              assets: [
                {
                  name: "harness-darwin-arm64",
                  browser_download_url: "https://example.test/dl/harness-darwin-arm64",
                },
                {
                  name: "SHA256SUMS.txt",
                  browser_download_url: "https://example.test/dl/SHA256SUMS.txt",
                },
                {
                  name: "SHA256SUMS.txt.sig",
                  browser_download_url: "https://example.test/dl/SHA256SUMS.txt.sig",
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.endsWith("/SHA256SUMS.txt")) {
          return new Response(`${sha256Hex("x")}  harness-darwin-arm64\n`, { status: 200 });
        }
        if (url.endsWith("/SHA256SUMS.txt.sig")) {
          return new Response("bad-sig", { status: 200 });
        }
        return new Response("Not Found", { status: 404 });
      };

      await expect(
        performUpgrade({
          currentVersion: "0.1.0",
          execPath,
          platform: "darwin",
          arch: "arm64",
          fetchFn: mockFetchInvalidSig,
          verifySignature: async () => false,
        }),
      ).rejects.toBeInstanceOf(SignatureVerificationError);
      expect(readFileSync(execPath)).toEqual(orig);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("parseCliArgs parses upgrade subcommand flags and formatHelpText documents upgrade", () => {
    const parsed = parseCliArgs([
      "upgrade",
      "--version",
      "v0.2.5",
      "--check",
      "--json",
    ]);
    expect(parsed.error).toBeUndefined();
    expect(parsed.command).toBe("upgrade");
    expect(parsed.targetVersion).toBe("v0.2.5");
    expect(parsed.check).toBe(true);
    expect(parsed.json).toBe(true);

    // Top-level --version continues to map to version command
    expect(parseCliArgs(["--version"]).command).toBe("version");
    expect(formatHelpText()).toContain("harness upgrade");
  });

  test("runCli(['upgrade', '--check', '--json']) executes end-to-end", async () => {
    const stdout = new MemoryWritable();
    const stderr = new MemoryWritable();

    const mockFetch: UpgradeFetchFn = async () =>
      new Response(
        JSON.stringify({
          tag_name: "v0.9.0",
          assets: [
            {
              name: "harness-darwin-arm64",
              browser_download_url: "https://example.test/harness-darwin-arm64",
            },
            {
              name: "SHA256SUMS.txt",
              browser_download_url: "https://example.test/SHA256SUMS.txt",
            },
          ],
        }),
        { status: 200 },
      );

    const exitCode = await runCli(["upgrade", "--check", "--json"], {
      stdout,
      stderr,
      upgrade: {
        platform: "darwin",
        arch: "arm64",
        fetchFn: mockFetch,
      },
    });

    expect(exitCode).toBe(0);
    expect(stderr.getText()).toBe("");
    const output = JSON.parse(stdout.getText().trim()) as Record<string, unknown>;
    expect(output).toMatchObject({
      ok: true,
      upgraded: false,
      upToDate: false,
      currentVersion: "0.2.0",
      latestVersion: "0.9.0",
      assetName: "harness-darwin-arm64",
    });
  });
});
