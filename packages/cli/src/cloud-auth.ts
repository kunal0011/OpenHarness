import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const DEFAULT_MANAGED_CLOUD_URL = "https://cloud.novalo.in";

export interface CloudAuthConfig {
  gatewayUrl: string;
  token: string;
  email?: string;
  savedAt: string;
}

export function getCloudAuthFilePath(homeDir = homedir()): string {
  return join(homeDir, ".harness", "cloud-auth.json");
}

export function saveCloudAuthConfig(
  config: CloudAuthConfig,
  filePath = getCloudAuthFilePath(),
): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(config, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // Windows ignores POSIX chmod
  }
}

export function loadCloudAuthConfig(
  filePath = getCloudAuthFilePath(),
): CloudAuthConfig | null {
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<CloudAuthConfig>;
    if (
      typeof parsed.gatewayUrl === "string" &&
      parsed.gatewayUrl.trim() &&
      typeof parsed.token === "string" &&
      parsed.token.trim()
    ) {
      return {
        gatewayUrl: parsed.gatewayUrl.replace(/\/+$/, ""),
        token: parsed.token.trim(),
        email: typeof parsed.email === "string" ? parsed.email : undefined,
        savedAt: typeof parsed.savedAt === "string" ? parsed.savedAt : "",
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function clearCloudAuthConfig(filePath = getCloudAuthFilePath()): boolean {
  if (!existsSync(filePath)) return false;
  unlinkSync(filePath);
  return true;
}

export interface CloudAuthCommandDeps {
  stdout: { write(chunk: string): unknown };
  stderr: { write(chunk: string): unknown };
  authFilePath?: string;
  fetchFn?: typeof fetch;
}

/**
 * Handles `openharness login`, `openharness logout`, and `openharness whoami` for
 * Managed Novalo Cloud (`cloud.novalo.in`) and self-hosted Cloud Run gateways.
 */
export async function runCloudAuthCommand(
  argv: readonly string[],
  deps: CloudAuthCommandDeps,
): Promise<number> {
  const cmd = argv[0];
  const filePath = deps.authFilePath ?? getCloudAuthFilePath();
  const fetchFn = deps.fetchFn ?? globalThis.fetch;

  if (cmd === "logout") {
    const removed = clearCloudAuthConfig(filePath);
    deps.stdout.write(
      removed
        ? "Signed out of OpenHarness Cloud (credentials removed).\n"
        : "Not currently signed in to OpenHarness Cloud.\n",
    );
    return 0;
  }

  if (cmd === "login") {
    let gatewayUrl = DEFAULT_MANAGED_CLOUD_URL;
    let token = process.env.HARNESS_CLOUD_TOKEN?.trim() || "";
    let email: string | undefined;

    for (let i = 1; i < argv.length; i += 1) {
      const arg = argv[i]!;
      if (arg === "--gateway" && argv[i + 1]) {
        gatewayUrl = argv[++i]!.trim();
      } else if (arg.startsWith("--gateway=")) {
        gatewayUrl = arg.slice("--gateway=".length).trim();
      } else if (arg === "--token" && argv[i + 1]) {
        token = argv[++i]!.trim();
      } else if (arg.startsWith("--token=")) {
        token = arg.slice("--token=".length).trim();
      } else if (arg === "--email" && argv[i + 1]) {
        email = argv[++i]!.trim();
      } else if (arg.startsWith("--email=")) {
        email = arg.slice("--email=".length).trim();
      } else if (arg === "--help" || arg === "-h") {
        deps.stdout.write(
          "Usage: openharness login [--gateway https://cloud.novalo.in] --token <jwt-or-bearer>\n",
        );
        return 0;
      }
    }

    if (!token) {
      deps.stderr.write(
        `To sign in via browser, visit ${gatewayUrl.replace(/\/+$/, "")}/auth/cli and pass the issued token with:\n` +
          `  openharness login --gateway ${gatewayUrl.replace(/\/+$/, "")} --token <TOKEN>\n`,
      );
      return 1;
    }

    const normalizedUrl = gatewayUrl.replace(/\/+$/, "");
    saveCloudAuthConfig(
      {
        gatewayUrl: normalizedUrl,
        token,
        email,
        savedAt: new Date().toISOString(),
      },
      filePath,
    );
    deps.stdout.write(`Signed in to AIHarness Cloud gateway: ${normalizedUrl}\n`);
    return 0;
  }

  if (cmd === "whoami") {
    const cfg = loadCloudAuthConfig(filePath);
    if (!cfg) {
      deps.stdout.write(
        "Not signed in to a remote cloud gateway. Run `aiharness login --token <TOKEN>`.\n",
      );
      return 1;
    }
    try {
      const res = await fetchFn(`${cfg.gatewayUrl}/api/billing/usage`, {
        headers: { Authorization: `Bearer ${cfg.token}` },
      });
      if (!res.ok) {
        deps.stderr.write(
          `Gateway ${cfg.gatewayUrl} rejected credentials (HTTP ${res.status}).\n`,
        );
        return 1;
      }
      const data = (await res.json()) as {
        managedBillingEnabled?: boolean;
        summary?: {
          entitlement?: { userId?: string; planId?: string; status?: string };
          limits?: { monthlySpotVmMinutes?: number };
          usage?: { spotVmMinutes?: number };
        };
      };
      const ent = data.summary?.entitlement;
      deps.stdout.write(`Gateway: ${cfg.gatewayUrl}\n`);
      if (ent?.userId) {
        deps.stdout.write(
          `Account: ${ent.userId} · Plan: ${ent.planId ?? "free"} (${ent.status ?? "active"})\n`,
        );
        if (data.summary?.usage && data.summary?.limits) {
          deps.stdout.write(
            `Cloud Compute: ${data.summary.usage.spotVmMinutes ?? 0} / ${data.summary.limits.monthlySpotVmMinutes ?? 0} min this month\n`,
          );
        }
      } else {
        deps.stdout.write("Status: Authenticated (self-hosted gateway)\n");
      }
      return 0;
    } catch (err) {
      deps.stderr.write(
        `Failed to reach ${cfg.gatewayUrl}: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      return 1;
    }
  }

  return 1;
}
