import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadCloudAuthConfig, runCloudAuthCommand } from "../cloud-auth";

describe("CLI cloud auth commands", () => {
  test("login, whoami, and logout round-trip cleanly", async () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-cloud-auth-"));
    const authFile = join(dir, "cloud-auth.json");
    try {
      let out = "";
      let err = "";
      const deps = {
        stdout: { write: (s: string) => (out += s) },
        stderr: { write: (s: string) => (err += s) },
        authFilePath: authFile,
        fetchFn: (async () =>
          new Response(
            JSON.stringify({
              ok: true,
              managedBillingEnabled: true,
              summary: {
                entitlement: { userId: "uid-99", planId: "pro", status: "active" },
                limits: { monthlySpotVmMinutes: 1200 },
                usage: { spotVmMinutes: 45 },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          )) as unknown as typeof fetch,
      };

      const codeLogin = await runCloudAuthCommand(
        ["login", "--gateway", "https://cloud.novalo.in", "--token", "jwt-test-123"],
        deps,
      );
      expect(codeLogin).toBe(0);
      expect(out).toContain("https://cloud.novalo.in");
      expect(loadCloudAuthConfig(authFile)?.token).toBe("jwt-test-123");

      out = "";
      const codeWho = await runCloudAuthCommand(["whoami"], deps);
      expect(codeWho).toBe(0);
      expect(out).toContain("uid-99");
      expect(out).toContain("45 / 1200 min");

      out = "";
      const codeLogout = await runCloudAuthCommand(["logout"], deps);
      expect(codeLogout).toBe(0);
      expect(loadCloudAuthConfig(authFile)).toBeNull();
      expect(err).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
