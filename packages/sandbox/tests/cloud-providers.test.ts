import { afterEach, describe, expect, test } from "bun:test";
import {
  CloudRunJobProvider,
  GceSpotGvisorProvider,
  MicroVmBackend,
  createEnvdWssExecClient,
  type CloudRunJobClient,
  type EnvdExecClient,
  type GceSpotClient,
  type GcsSyncClient,
  type GcsSyncOptions,
} from "../src/index";

const providersToDispose: GceSpotGvisorProvider[] = [];

afterEach(() => {
  while (providersToDispose.length > 0) {
    providersToDispose.pop()!.dispose();
  }
});

describe("GceSpotGvisorProvider", () => {
  test("checks availability, boots Spot VM with --runtime=runsc, pulls posix-pack from GCS, and executes via envd", async () => {
    const events: string[] = [];
    let capturedStartConfig: Record<string, unknown> | undefined;
    let capturedPullArgs: Record<string, unknown> | undefined;
    let capturedExecEnv: Record<string, string> | undefined;

    const gceClient: GceSpotClient = {
      isReachable: async () => true,
      startInstance: async (config) => {
        events.push("gce.start");
        capturedStartConfig = config as unknown as Record<string, unknown>;
      },
      stopInstance: async () => {
        events.push("gce.stop");
      },
    };

    const gcsSyncClient: GcsSyncClient = {
      pullWorkspacePack: async (bucket, spaceId, workspaceDir, opts) => {
        events.push("gcs.pull");
        capturedPullArgs = { bucket, spaceId, workspaceDir, opts };
      },
      pushWorkspacePack: async () => {
        events.push("gcs.push");
      },
    };

    const envdExecClient: EnvdExecClient = {
      exec: async (cmd, opts) => {
        events.push(`envd.exec:${cmd}`);
        capturedExecEnv = opts.env;
        return {
          exitCode: 0,
          stdout: `ran:${cmd}`,
          stderr: "",
          timedOut: false,
        };
      },
    };

    const provider = new GceSpotGvisorProvider({
      projectId: "proj-1",
      zone: "us-central1-a",
      instanceName: "harness-spot-1",
      machineType: "e2-standard-2",
      gcsBucket: "harness-packs",
      spaceId: "space-abc",
      workspaceDir: "/workspace/space-abc",
      idleTimeoutMs: 15 * 60 * 1000,
      gceClient,
      gcsSyncClient,
      envdExecClient,
    });
    providersToDispose.push(provider);

    expect(await provider.isAvailable()).toBe(true);

    const backend = new MicroVmBackend(provider);
    const res = await backend.exec("bun test", {
      env: {
        SAFE_FLAG: "1",
        OPENAI_API_KEY: "sk-must-be-stripped",
        AUTH_TOKEN: "secret-must-be-stripped",
      },
    });

    expect(res.backend).toBe("microvm");
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toBe("ran:bun test");

    expect(events).toEqual(["gce.start", "gcs.pull", "envd.exec:bun test"]);
    expect(capturedStartConfig?.provisioningModel).toBe("SPOT");
    expect(capturedStartConfig?.machineType).toBe("e2-standard-2");
    expect(capturedStartConfig?.dockerFlags).toContain("--runtime=runsc");
    expect(capturedPullArgs?.opts).toEqual({ mountMode: "posix-pack" });
    expect(capturedExecEnv?.SAFE_FLAG).toBe("1");
    expect(capturedExecEnv?.OPENAI_API_KEY).toBeUndefined();
    expect(capturedExecEnv?.AUTH_TOKEN).toBeUndefined();

    // Second exec reuses running/hydrated VM without re-starting or re-pulling
    await backend.exec("git status");
    expect(events).toEqual([
      "gce.start",
      "gcs.pull",
      "envd.exec:bun test",
      "envd.exec:git status",
    ]);
  });

  test("returns isAvailable() = false when GCE client is unreachable or throws", async () => {
    const provider = new GceSpotGvisorProvider({
      projectId: "proj-1",
      zone: "us-central1-a",
      instanceName: "harness-spot-2",
      gcsBucket: "harness-packs",
      spaceId: "space-abc",
      workspaceDir: "/workspace/space-abc",
      gceClient: {
        isReachable: async () => {
          throw new Error("metadata unreachable");
        },
        startInstance: async () => {},
        stopInstance: async () => {},
      },
      gcsSyncClient: {
        pullWorkspacePack: async () => {},
        pushWorkspacePack: async () => {},
      },
      envdExecClient: {
        exec: async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }),
      },
    });
    providersToDispose.push(provider);

    expect(await provider.isAvailable()).toBe(false);
  });

  test("auto-stops after idleTimeoutMs by flushing GCS pack and stopping Spot VM", async () => {
    const events: string[] = [];
    const provider = new GceSpotGvisorProvider({
      projectId: "proj-1",
      zone: "us-central1-a",
      instanceName: "harness-spot-idle",
      gcsBucket: "harness-packs",
      spaceId: "space-idle",
      workspaceDir: "/workspace/space-idle",
      idleTimeoutMs: 40,
      gceClient: {
        isReachable: async () => true,
        startInstance: async () => {
          events.push("start");
        },
        stopInstance: async () => {
          events.push("stop");
        },
      },
      gcsSyncClient: {
        pullWorkspacePack: async () => {
          events.push("pull");
        },
        pushWorkspacePack: async (_b, _s, _w, opts) => {
          events.push(`push:${opts?.mountMode}`);
        },
      },
      envdExecClient: {
        exec: async () => {
          events.push("exec");
          return { exitCode: 0, stdout: "ok", stderr: "", timedOut: false };
        },
      },
    });
    providersToDispose.push(provider);

    await provider.exec("echo hi", {});
    expect(provider.state).toBe("running");

    await Bun.sleep(90);
    expect(events).toEqual(["start", "pull", "exec", "push:posix-pack", "stop"]);
    expect(provider.state).toBe("stopped");
  });

  test("handlePreemptionSignal flushes checkpoints + ShadowGit packs to GCS and stops VM", async () => {
    const pushCalls: Array<{ opts?: GcsSyncOptions }> = [];
    const stopCalls: string[] = [];

    const provider = new GceSpotGvisorProvider({
      projectId: "proj-1",
      zone: "us-central1-a",
      instanceName: "harness-spot-preempt",
      gcsBucket: "harness-packs",
      spaceId: "space-preempt",
      workspaceDir: "/workspace/space-preempt",
      idleTimeoutMs: 60_000,
      gceClient: {
        isReachable: async () => true,
        startInstance: async () => {},
        stopInstance: async ({ instanceName }) => {
          stopCalls.push(instanceName);
        },
      },
      gcsSyncClient: {
        pullWorkspacePack: async () => {},
        pushWorkspacePack: async (_b, _s, _w, opts) => {
          pushCalls.push({ opts });
        },
      },
      envdExecClient: {
        exec: async () => ({ exitCode: 0, stdout: "ok", stderr: "", timedOut: false }),
      },
    });
    providersToDispose.push(provider);

    await provider.ensureRunning();
    expect(provider.state).toBe("running");

    await provider.handlePreemptionSignal();
    expect(provider.state).toBe("stopped");
    expect(pushCalls).toHaveLength(1);
    expect(pushCalls[0]!.opts).toEqual({
      mountMode: "posix-pack",
      includeShadowGit: true,
    });
    expect(stopCalls).toEqual(["harness-spot-preempt"]);
  });

  test("createEnvdWssExecClient executes over authenticated WebSocket", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, srv) {
        if (req.headers.get("authorization") !== "Bearer wss-test-token") {
          return new Response("Unauthorized", { status: 401 });
        }
        if (srv.upgrade(req)) return undefined;
        return new Response("Bad Request", { status: 400 });
      },
      websocket: {
        message(ws, raw) {
          const msg = JSON.parse(String(raw)) as { type: string; id: string; cmd: string };
          if (msg.type === "exec") {
            ws.send(JSON.stringify({ type: "pty.output", id: msg.id, stream: "stdout", data: `out:${msg.cmd}` }));
            ws.send(JSON.stringify({ type: "pty.exit", id: msg.id, exitCode: 0 }));
          }
        },
      },
    });

    try {
      const client = createEnvdWssExecClient({
        url: `ws://127.0.0.1:${server.port}`,
        token: "wss-test-token",
      });
      const res = await client.exec("uname -a", {});
      expect(res).toEqual({
        exitCode: 0,
        stdout: "out:uname -a",
        stderr: "",
        timedOut: false,
      });
    } finally {
      server.stop(true);
    }
  });
});

describe("CloudRunJobProvider", () => {
  test("sanitizes env vars, caps duration to maxDurationMs, and delegates to client.runJobExecution", async () => {
    let capturedRequest: Record<string, unknown> | undefined;

    const client: CloudRunJobClient = {
      isReachable: async () => true,
      runJobExecution: async (req) => {
        capturedRequest = req as unknown as Record<string, unknown>;
        return {
          exitCode: 0,
          stdout: "job-complete",
          stderr: "",
          timedOut: false,
        };
      },
    };

    const provider = new CloudRunJobProvider({
      projectId: "proj-run",
      region: "us-central1",
      jobName: "nightly-eval",
      maxDurationMs: 120_000,
      client,
    });

    expect(await provider.isAvailable()).toBe(true);

    const backend = new MicroVmBackend(provider);
    const res = await backend.exec("bun run eval.ts", {
      timeoutMs: 999_999,
      env: {
        EVAL_SUITE: "smoke",
        GEMINI_API_KEY: "secret-key",
        AWS_SECRET_ACCESS_KEY: "aws-secret",
      },
    });

    expect(res.backend).toBe("microvm");
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toBe("job-complete");

    expect(capturedRequest?.projectId).toBe("proj-run");
    expect(capturedRequest?.region).toBe("us-central1");
    expect(capturedRequest?.jobName).toBe("nightly-eval");
    expect(capturedRequest?.command).toBe("bun run eval.ts");
    expect(capturedRequest?.timeoutMs).toBe(120_000);

    const sentEnv = capturedRequest?.env as Record<string, string>;
    expect(sentEnv.EVAL_SUITE).toBe("smoke");
    expect(sentEnv.GEMINI_API_KEY).toBeUndefined();
    expect(sentEnv.AWS_SECRET_ACCESS_KEY).toBeUndefined();
  });
});
