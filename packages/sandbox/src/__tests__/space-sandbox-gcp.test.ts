import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  DockerBackend,
  GceSpotGvisorProvider,
  GcpCloudRunJobClient,
  GcpComputeSpotClient,
  SpaceSandboxSession,
  SpaceSandboxUnavailableError,
  buildTenantWorkspaceGcsPrefix,
  checkSpaceSandboxCapabilities,
  createEnvdWssExecClient,
  createGcpAccessTokenProvider,
  mintEphemeralEnvdToken,
  type GceSpotStartConfig,
} from "../index";

const REPO_ROOT = resolve(import.meta.dir, "../../../..");

function readRepoFile(relPath: string): string {
  return readFileSync(resolve(REPO_ROOT, relPath), "utf8");
}

/**
 * Lightweight HCL structural checker for offline environments (when `terraform validate`
 * lacks cached `hashicorp/google` provider binaries): validates balanced braces outside
 * heredocs/strings/comments and ensures resource/variable blocks are syntactically closed.
 */
function assertBalancedHclBraces(hcl: string, fileLabel: string): void {
  const lines = hcl.split(/\r?\n/);
  let depth = 0;
  let heredocEnd: string | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (heredocEnd !== null) {
      if (line.trim() === heredocEnd) {
        heredocEnd = null;
      }
      continue;
    }

    const heredocMatch = /<<-?\s*([A-Za-z0-9_]+)\s*$/.exec(line);
    if (heredocMatch) {
      heredocEnd = heredocMatch[1]!;
    }

    let inString = false;
    let escaped = false;
    for (let j = 0; j < line.length; j++) {
      const ch = line[j]!;
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\" && inString) {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inString = !inString;
        continue;
      }
      if (inString) continue;
      if (ch === "#") break;
      if (ch === "/" && line[j + 1] === "/") break;
      if (ch === "{") depth++;
      if (ch === "}") depth--;
      if (depth < 0) {
        throw new Error(`${fileLabel}:${i + 1}: unexpected closing brace '}'`);
      }
    }
  }

  expect(heredocEnd).toBeNull();
  expect(depth).toBe(0);
}

describe("SpaceSandboxSession & Concrete GCP Compute/Cloud Run Clients (E14-S05 + E14-S07)", () => {
  test("fails closed with 503 CLOUD_SANDBOX_UNAVAILABLE when no cloud/Docker runtime is configured or reachable", async () => {
    const cap = await checkSpaceSandboxCapabilities({});
    expect(cap.available).toBe(false);
    expect(cap.backend).toBeNull();

    let caught: unknown;
    try {
      await SpaceSandboxSession.provision({
        spaceId: "space-1",
        sessionId: "sess-1",
        workspaceDir: "/workspace",
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(SpaceSandboxUnavailableError);
    expect((caught as SpaceSandboxUnavailableError).statusCode).toBe(503);
    expect((caught as SpaceSandboxUnavailableError).code).toBe(
      "CLOUD_SANDBOX_UNAVAILABLE",
    );

    // Unreachable Docker also fails closed
    const deadDocker = new DockerBackend({ which: () => null });
    await expect(
      SpaceSandboxSession.provision({
        spaceId: "space-1",
        sessionId: "sess-1",
        workspaceDir: "/workspace",
        dockerBackend: deadDocker,
      }),
    ).rejects.toBeInstanceOf(SpaceSandboxUnavailableError);
  });

  test("provisions DockerBackend SpaceSandboxSession, clones repo, and executes commands in container", async () => {
    const commands: string[][] = [];
    const docker = new DockerBackend({
      image: "node:22-alpine",
      which: () => "/usr/local/bin/docker",
      spawn: (argv) => {
        commands.push(argv);
        return {
          exitCode: 0,
          stdout: "docker-space-ok\n",
          stderr: "",
          timedOut: false,
        };
      },
    });

    const session = await SpaceSandboxSession.provision({
      spaceId: "space-dev",
      sessionId: "sess-dev",
      workspaceDir: "/workspace",
      repoUrl: "https://github.com/example/repo.git",
      branch: "main",
      dockerBackend: docker,
    });

    expect(session.backend).toBe("docker");
    expect(session.getStatus().ready).toBe(true);

    await session.ensureRepoCloned();
    expect(session.getStatus().repoCloned).toBe(true);
    expect(commands[0]!.join(" ")).toContain("git clone");

    const res = await session.exec("echo hi");
    expect(res.exitCode).toBe(0);
    expect(res.backend).toBe("docker");
    expect(res.stdout).toBe("docker-space-ok\n");
    await session.dispose();
  });

  test("provisions GCE Spot SpaceSandboxSession with concrete GcpComputeSpotClient REST calls & metadata auth", async () => {
    const requests: Array<{ url: string; method: string; auth?: string }> = [];
    const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const urlStr = String(url);
      const headers = new Headers(init?.headers);
      requests.push({
        url: urlStr,
        method: init?.method ?? "GET",
        auth: headers.get("authorization") ?? undefined,
      });

      if (urlStr.includes("metadata.google.internal")) {
        expect(headers.get("metadata-flavor")).toBe("Google");
        return new Response(
          JSON.stringify({ access_token: "ya29.mock-token", expires_in: 3600 }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ status: "RUNNING" }), { status: 200 });
    }) as unknown as typeof fetch;

    const gceClient = new GcpComputeSpotClient({
      projectId: "proj-1",
      zone: "us-central1-a",
      instanceName: "sandbox-1",
      fetchFn: mockFetch,
    });

    const gceProvider = new GceSpotGvisorProvider({
      projectId: "proj-1",
      zone: "us-central1-a",
      instanceName: "sandbox-1",
      gcsBucket: "harness-spaces",
      spaceId: "space-gcp",
      workspaceDir: "/workspace",
      gceClient,
      gcsSyncClient: {
        pullWorkspacePack: async () => {},
        pushWorkspacePack: async () => {},
      },
      envdExecClient: {
        exec: async (cmd) => ({
          exitCode: 0,
          stdout: `envd:${cmd}`,
          stderr: "",
          timedOut: false,
        }),
      },
    });

    const session = await SpaceSandboxSession.provision({
      spaceId: "space-gcp",
      sessionId: "sess-gcp",
      workspaceDir: "/workspace",
      gceSpotProvider: gceProvider,
    });

    expect(session.backend).toBe("gce-spot");
    const res = await session.exec("uname -a");
    expect(res.stdout).toBe("envd:uname -a");

    // Token was fetched once from metadata server and cached across GET + POST /start
    const metaCalls = requests.filter((r) =>
      r.url.includes("metadata.google.internal"),
    );
    expect(metaCalls).toHaveLength(1);
    expect(
      requests.some((r) => r.url.endsWith("/instances/sandbox-1/start") && r.method === "POST"),
    ).toBe(true);

    await gceProvider.handlePreemptionSignal();
    expect(
      requests.some((r) => r.url.endsWith("/instances/sandbox-1/stop") && r.method === "POST"),
    ).toBe(true);

    await session.dispose();
  });

  test("GcpCloudRunJobClient invokes Cloud Run v2 :run endpoint with sanitized env and timeout", async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    const client = new GcpCloudRunJobClient({
      projectId: "proj-1",
      region: "us-central1",
      jobName: "harness-batch",
      accessToken: "tok-static",
      fetchFn: (async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({
          url: String(url),
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
        });
        return new Response(
          JSON.stringify({ name: "operations/op-123", done: true }),
          { status: 200 },
        );
      }) as unknown as typeof fetch,
    });

    expect(await client.isReachable()).toBe(true);
    const res = await client.runJobExecution({
      projectId: "proj-1",
      region: "us-central1",
      jobName: "harness-batch",
      command: "bun test",
      env: { HARNESS_TOOL_SUBPROCESS: "1" },
      timeoutMs: 120_000,
      allowNetwork: false,
      maxOutputBytes: 65536,
    });

    expect(res.exitCode).toBe(0);
    expect(calls.some((c) => c.url.endsWith("/jobs/harness-batch:run"))).toBe(true);
    const tokenProvider = createGcpAccessTokenProvider({ accessToken: "direct-tok" });
    expect(await tokenProvider()).toBe("direct-tok");
  });

  test("GceSpotGvisorProvider emits hardened Spot VM flags, Secret Manager metadata, and metadata-block spec", async () => {
    let startConfig: GceSpotStartConfig | undefined;
    const provider = new GceSpotGvisorProvider({
      projectId: "proj-hardened",
      zone: "us-central1-a",
      instanceName: "harness-spot-hardened",
      gcsBucket: "proj-hardened-harness-state",
      spaceId: "space-hardened",
      workspaceDir: "/workspace",
      gceClient: {
        isReachable: async () => true,
        startInstance: async (cfg) => {
          startConfig = cfg;
        },
        stopInstance: async () => {},
      },
      gcsSyncClient: {
        pullWorkspacePack: async () => {},
        pushWorkspacePack: async () => {},
      },
      envdExecClient: {
        exec: async () => ({
          exitCode: 0,
          stdout: "ok",
          stderr: "",
          timedOut: false,
        }),
      },
    });

    await provider.ensureRunning();
    expect(startConfig).toBeDefined();
    expect(startConfig!.provisioningModel).toBe("SPOT");
    expect(startConfig!.dockerFlags).toEqual([
      "--runtime=runsc",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--read-only",
    ]);
    expect(startConfig!.netnsIsolation).toBe(true);
    expect(startConfig!.blockMetadataServer).toBe(true);
    expect(startConfig!.blockRfc1918).toBe(true);
    expect(startConfig!.envdTokenSource).toBe("secret-manager");
    expect(startConfig!.envdPort).toBe(49983);
    expect(startConfig!.metadata["netns-isolation"]).toBe("netns-ebpf");
    expect(startConfig!.metadata["metadata-blocked"]).toBe("169.254.169.254");
    expect(startConfig!.metadata["rfc1918-blocked"]).toBe("true");
    expect(startConfig!.metadata["envd-token-secret"]).toBe("harness-envd-token");
    expect(startConfig!.metadata["envd-token-source"]).toBe("secret-manager");
    expect(startConfig!.metadata["block-project-ssh-keys"]).toBe("true");
    expect(startConfig!.metadata["HARNESS_ENVD_TOKEN"]).toBeUndefined();
    provider.dispose();
  });

  test("createEnvdWssExecClient fails closed on empty token and strips secret/injection env vars", async () => {
    const emptyClient = createEnvdWssExecClient({
      url: "ws://127.0.0.1:49983",
      token: "   ",
    });
    await expect(emptyClient.exec("echo hi", {})).rejects.toThrow(
      /non-empty bearer token/i,
    );

    let receivedEnv: Record<string, string> | undefined;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, srv) {
        if (req.headers.get("authorization") !== "Bearer strong-envd-tok") {
          return new Response("Unauthorized", { status: 401 });
        }
        if (srv.upgrade(req)) return undefined;
        return new Response("Bad Request", { status: 400 });
      },
      websocket: {
        message(ws, raw) {
          const msg = JSON.parse(String(raw)) as {
            type: string;
            id: string;
            env?: Record<string, string>;
          };
          if (msg.type === "exec") {
            receivedEnv = msg.env;
            ws.send(JSON.stringify({ type: "pty.exit", id: msg.id, exitCode: 0 }));
          }
        },
      },
    });

    try {
      const client = createEnvdWssExecClient({
        url: `ws://127.0.0.1:${server.port}`,
        token: "strong-envd-tok",
      });
      const res = await client.exec("env", {
        env: {
          SAFE_VAR: "ok",
          HARNESS_ENVD_TOKEN: "must-strip",
          OPENAI_API_KEY: "must-strip",
          LD_PRELOAD: "/tmp/evil.so",
        },
      });
      expect(res.exitCode).toBe(0);
      expect(receivedEnv?.SAFE_VAR).toBe("ok");
      expect(receivedEnv?.HARNESS_ENVD_TOKEN).toBeUndefined();
      expect(receivedEnv?.OPENAI_API_KEY).toBeUndefined();
      expect(receivedEnv?.LD_PRELOAD).toBeUndefined();
    } finally {
      server.stop(true);
    }
  });
});

describe("Terraform HCL & Spot Sandbox Security Invariants (V4-E09-S03)", () => {
  test("all Terraform files have balanced HCL syntax and netns-ebpf.sh enforces metadata/RFC1918 drops", () => {
    const tfFiles = [
      "deploy/terraform/spot_sandbox.tf",
      "deploy/terraform/iam.tf",
      "deploy/terraform/cloud_run.tf",
      "deploy/terraform/e2_micro_solo.tf",
      "deploy/terraform/firestore_gcs.tf",
      "deploy/terraform/budget_guard.tf",
      "deploy/terraform/variables.tf",
      "deploy/terraform/versions.tf",
      "deploy/terraform/firebase_auth.tf",
    ];
    for (const file of tfFiles) {
      assertBalancedHclBraces(readRepoFile(file), file);
    }

    const netnsScript = readRepoFile("deploy/sandbox/netns-ebpf.sh");
    expect(netnsScript).toContain("container-guard)");
    expect(netnsScript).toContain("169.254.169.254/32");
    expect(netnsScript).toContain("169.254.0.0/16");
    expect(netnsScript).toContain("10.0.0.0/8");
    expect(netnsScript).toContain("172.16.0.0/12");
    expect(netnsScript).toContain("192.168.0.0/16");
    expect(netnsScript).toContain("DOCKER-USER");
  });

  test("spot_sandbox.tf and e2_micro_solo.tf pin+verify SHA-256 checksums, wire netns-ebpf.sh, use tmpfs secret envd token, and restrict envd firewall", () => {
    const spotTf = readRepoFile("deploy/terraform/spot_sandbox.tf");
    expect(spotTf).toContain('resource "google_secret_manager_secret" "envd_token"');
    expect(spotTf).toContain("gcloud secrets versions access latest");
    expect(spotTf).toContain("HARNESS_ENVD_TOKEN_FILE=/run/harness/token/envd-token");
    expect(spotTf).toContain("chmod 0600 /run/harness/token/envd-token");
    expect(spotTf).toContain("chmod 0600 /run/harness/secrets/envd.env");
    expect(spotTf).toContain("--env-file /run/harness/secrets/envd.env");
    expect(spotTf).not.toContain("-e HARNESS_ENVD_TOKEN=");
    expect(spotTf).toContain("sha256sum -c -");
    expect(spotTf).toContain("runsc_version");
    expect(spotTf).not.toContain("releases/release/latest");
    expect(spotTf).toContain("harness-netns-ebpf.sh container-guard --container harness-space");
    expect(spotTf).toContain('-p "$${INTERNAL_IP}:${local.envd_port}:${local.envd_port}"');
    expect(spotTf).toContain('resource "google_compute_firewall" "spot_sandbox_envd_ingress"');
    expect(spotTf).toContain('resource "google_compute_firewall" "spot_sandbox_envd_deny_external"');
    expect(spotTf).toContain('tags         = ["harness-spot-sandbox"]');

    const e2Tf = readRepoFile("deploy/terraform/e2_micro_solo.tf");
    expect(e2Tf).toContain("cloudflared_version");
    expect(e2Tf).toContain("sha256sum -c -");
    expect(e2Tf).not.toContain("releases/latest/download");
  });

  test("iam.tf, cloud_run.tf, firestore_gcs.tf, and budget_guard.tf enforce scoped IAM, restricted ingress, batch config secret, and Firestore indexes", () => {
    const iamTf = readRepoFile("deploy/terraform/iam.tf");
    expect(iamTf).toContain('resource "google_project_iam_custom_role" "spot_sandbox_self_stop"');
    expect(iamTf).toContain("compute.instances.stop");
    expect(iamTf).toContain('resource "google_project_iam_member" "spot_sandbox_self_stop"');
    expect(iamTf).toContain("resource.name.startsWith('projects/_/buckets/${google_storage_bucket.state.name}/objects/spaces/')");
    expect(iamTf).toContain('resource "google_secret_manager_secret_iam_member" "spot_sandbox_envd_token_secret"');
    expect(iamTf).toContain('resource "google_project_iam_custom_role" "budget_guard_compute_stopper"');
    expect(iamTf).toContain('resource "google_project_iam_custom_role" "budget_guard_run_scaler"');
    expect(iamTf).not.toContain('role    = "roles/run.admin"');

    const cloudRunTf = readRepoFile("deploy/terraform/cloud_run.tf");
    const variablesTf = readRepoFile("deploy/terraform/variables.tf");
    expect(cloudRunTf).toContain("ingress             = var.gateway_ingress");
    expect(variablesTf).toContain('default     = "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER"');
    expect(cloudRunTf).not.toContain("INGRESS_TRAFFIC_ALL");
    expect(cloudRunTf).toContain('egress = "PRIVATE_RANGES_ONLY"');
    expect(cloudRunTf).toContain('resource "google_cloud_run_v2_service_iam_member" "gateway_invoker_self"');
    expect(cloudRunTf).not.toMatch(/member\s*=\s*"all(Users|AuthenticatedUsers)"/);
    // headless_batch must pass HARNESS_APP_CONFIG_JSON
    const batchSection = cloudRunTf.slice(cloudRunTf.indexOf('resource "google_cloud_run_v2_job" "headless_batch"'));
    expect(batchSection).toContain('name = "HARNESS_APP_CONFIG_JSON"');

    const firestoreTf = readRepoFile("deploy/terraform/firestore_gcs.tf");
    for (const collection of [
      "event_replay_log",
      "shared_artifacts",
      "audit_log",
      "checkpoints",
      "space_members",
      "tasks",
      "permission_grants",
    ]) {
      expect(firestoreTf).toContain(`collection  = "${collection}"`);
    }

    const budgetTf = readRepoFile("deploy/terraform/budget_guard.tf");
    expect(budgetTf).toContain('runtime     = "nodejs22"');
    expect(budgetTf).toContain('entry_point = "budgetGuardHandler"');
  });

  test("mintEphemeralEnvdToken and buildTenantWorkspaceGcsPrefix enforce tenant isolation", () => {
    const t1 = mintEphemeralEnvdToken();
    const t2 = mintEphemeralEnvdToken();
    expect(t1.length).toBeGreaterThanOrEqual(40);
    expect(t1).not.toBe(t2);

    expect(buildTenantWorkspaceGcsPrefix("user-123", "space-abc")).toBe(
      "spaces/user-123/space-abc",
    );
    expect(() => buildTenantWorkspaceGcsPrefix("../other", "space-1")).toThrow();
    expect(() => buildTenantWorkspaceGcsPrefix("user-1", "a/b")).toThrow();
  });
});
