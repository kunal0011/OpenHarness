import { describe, expect, test } from "bun:test";
import { createSign, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  budgetGuardHandler,
  createBudgetGuardFetchHandler,
  createGcpBudgetGuardActions,
  verifyGoogleOidcJwt,
} from "./server";

function encodePubSub(payload: Record<string, unknown>) {
  return {
    message: {
      data: Buffer.from(JSON.stringify(payload), "utf8").toString("base64"),
      messageId: "m-1",
    },
  };
}

function signRs256Jwt(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  privateKeyPem: string,
): string {
  const h = Buffer.from(JSON.stringify(header), "utf8").toString("base64url");
  const p = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signer = createSign("RSA-SHA256");
  signer.update(`${h}.${p}`);
  signer.end();
  const sig = signer.sign(privateKeyPem).toString("base64url");
  return `${h}.${p}.${sig}`;
}

function makeMockCloudRunService(env: Array<{ name: string; value?: string; valueSource?: unknown }> = []) {
  return {
    name: "projects/my-gcp-proj/locations/us-central1/services/harness-gateway",
    template: {
      containers: [
        {
          name: "gateway",
          image: "us-central1-docker.pkg.dev/my-gcp-proj/harness/gateway:abc123",
          ports: [{ containerPort: 18789 }],
          resources: { limits: { cpu: "1", memory: "512Mi" } },
          env: [
            { name: "HARNESS_PORT", value: "18789" },
            {
              name: "HARNESS_JWT_SECRET",
              valueSource: { secretKeyRef: { secret: "jwt-secret", version: "latest" } },
            },
            ...env,
          ],
        },
      ],
    },
  };
}

describe("deploy/budget-guard Cloud Run HTTP / Pub/Sub Server (E14-S07 & V4-E09-S04)", () => {
  test("fails closed (401) when neither pushAuthToken nor oidcAudience is configured", async () => {
    const actions = createGcpBudgetGuardActions({
      projectId: "proj-unconfigured",
      region: "us-central1",
      zone: "us-central1-a",
      cloudRunServiceName: "harness-gateway",
      accessToken: "tok",
      fetchFn: (async () => new Response("{}", { status: 200 })) as unknown as typeof fetch,
    });

    const handler = createBudgetGuardFetchHandler({
      actions,
      enableBillingKillswitch: true,
    });

    const resNoAuth = await handler(
      new Request("http://localhost/", {
        method: "POST",
        body: JSON.stringify(encodePubSub({ costAmount: 40, budgetAmount: 40 })),
      }),
    );
    expect(resNoAuth.status).toBe(401);

    const resWithBearer = await handler(
      new Request("http://localhost/", {
        method: "POST",
        headers: { Authorization: "Bearer anything" },
        body: JSON.stringify(encodePubSub({ costAmount: 40, budgetAmount: 40 })),
      }),
    );
    expect(resWithBearer.status).toBe(401);
  });

  test("verifies Google Pub/Sub OIDC RS256 JWTs against JWKS and rejects invalid alg/aud/iss/exp/sig", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
    });
    const publicJwk = publicKey.export({ format: "jwk" }) as Record<string, unknown>;
    const privatePem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

    const jwksFetch = (async () =>
      new Response(
        JSON.stringify({
          keys: [
            {
              ...publicJwk,
              kid: "google-key-1",
              use: "sig",
              alg: "RS256",
            },
          ],
        }),
        { status: 200, headers: { "cache-control": "public, max-age=300" } },
      )) as unknown as typeof fetch;

    const nowSec = 1_800_000_000;
    const audience = "https://budget-guard-xyz.a.run.app";

    const validJwt = signRs256Jwt(
      { alg: "RS256", kid: "google-key-1", typ: "JWT" },
      {
        iss: "https://accounts.google.com",
        aud: audience,
        exp: nowSec + 300,
        iat: nowSec - 10,
        email: "pubsub-invoker@proj.iam.gserviceaccount.com",
        email_verified: true,
      },
      privatePem,
    );

    expect(
      await verifyGoogleOidcJwt(validJwt, {
        oidcAudience: audience,
        oidcExpectedEmail: "pubsub-invoker@proj.iam.gserviceaccount.com",
        oidcFetchFn: jwksFetch,
        nowSeconds: () => nowSec,
      }),
    ).toBe(true);

    // Expired token -> false
    const expiredJwt = signRs256Jwt(
      { alg: "RS256", kid: "google-key-1" },
      { iss: "https://accounts.google.com", aud: audience, exp: nowSec - 1 },
      privatePem,
    );
    expect(
      await verifyGoogleOidcJwt(expiredJwt, {
        oidcAudience: audience,
        oidcFetchFn: jwksFetch,
        nowSeconds: () => nowSec,
      }),
    ).toBe(false);

    // Wrong audience -> false
    const wrongAudJwt = signRs256Jwt(
      { alg: "RS256", kid: "google-key-1" },
      { iss: "https://accounts.google.com", aud: "https://evil.example.com", exp: nowSec + 300 },
      privatePem,
    );
    expect(
      await verifyGoogleOidcJwt(wrongAudJwt, {
        oidcAudience: audience,
        oidcFetchFn: jwksFetch,
        nowSeconds: () => nowSec,
      }),
    ).toBe(false);

    // Wrong issuer -> false
    const wrongIssJwt = signRs256Jwt(
      { alg: "RS256", kid: "google-key-1" },
      { iss: "https://evil.example.com", aud: audience, exp: nowSec + 300 },
      privatePem,
    );
    expect(
      await verifyGoogleOidcJwt(wrongIssJwt, {
        oidcAudience: audience,
        oidcFetchFn: jwksFetch,
        nowSeconds: () => nowSec,
      }),
    ).toBe(false);

    // alg=none unsigned downgrade -> false
    const algNoneHeader = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
    const algNonePayload = Buffer.from(
      JSON.stringify({ iss: "https://accounts.google.com", aud: audience, exp: nowSec + 300 }),
    ).toString("base64url");
    expect(
      await verifyGoogleOidcJwt(`${algNoneHeader}.${algNonePayload}.sig`, {
        oidcAudience: audience,
        oidcFetchFn: jwksFetch,
        nowSeconds: () => nowSec,
      }),
    ).toBe(false);

    // End-to-end HTTP handler check with OIDC JWT
    const actions = createGcpBudgetGuardActions({
      projectId: "proj-oidc",
      region: "us-central1",
      zone: "us-central1-a",
      cloudRunServiceName: "harness-gateway",
      spotInstanceNames: ["spot-1"],
      accessToken: "gcp-tok",
      fetchFn: (async (url: string | URL | Request) => {
        if (String(url).endsWith("/services/harness-gateway")) {
          return new Response(JSON.stringify(makeMockCloudRunService()), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as unknown as typeof fetch,
    });

    const handler = createBudgetGuardFetchHandler({
      actions,
      oidcAudience: audience,
      oidcExpectedEmail: "pubsub-invoker@proj.iam.gserviceaccount.com",
      oidcFetchFn: jwksFetch,
      nowSeconds: () => nowSec,
    });

    const okRes = await handler(
      new Request("http://localhost/", {
        method: "POST",
        headers: { Authorization: `Bearer ${validJwt}` },
        body: JSON.stringify(encodePubSub({ costAmount: 35, budgetAmount: 40 })),
      }),
    );
    expect(okRes.status).toBe(200);

    const badRes = await handler(
      new Request("http://localhost/", {
        method: "POST",
        headers: { Authorization: `Bearer ${wrongAudJwt}` },
        body: JSON.stringify(encodePubSub({ costAmount: 35, budgetAmount: 40 })),
      }),
    );
    expect(badRes.status).toBe(401);
  });

  test("handles $35 Tier-2 Pub/Sub push by stopping Spot VMs, clamping Cloud Run max=1, and preserving container image/ports/resources on env PATCH", async () => {
    const calls: Array<{ url: string; method: string; body?: unknown }> = [];
    const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url: u, method, body });

      if (u.includes("/instances?filter=")) {
        return new Response(
          JSON.stringify({
            items: [
              { name: "spot-space-1", status: "RUNNING" },
              { name: "spot-space-2", status: "TERMINATED" },
            ],
          }),
          { status: 200 },
        );
      }
      if (u.endsWith("/services/harness-gateway") && method === "GET") {
        return new Response(
          JSON.stringify(
            makeMockCloudRunService([
              { name: "HARNESS_REMOTE_SPACES_ENABLED", value: "true" },
            ]),
          ),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch;

    const actions = createGcpBudgetGuardActions({
      projectId: "my-gcp-proj",
      region: "us-central1",
      zone: "us-central1-a",
      cloudRunServiceName: "harness-gateway",
      accessToken: "mock-gcp-tok",
      fetchFn: mockFetch,
    });

    const handler = createBudgetGuardFetchHandler({
      actions,
      pushAuthToken: "pubsub-secret",
    });

    // Health check passes
    const health = await handler(new Request("http://localhost/health"));
    expect(health.status).toBe(200);

    // Unauthorized push fails closed with 401
    const unauth = await handler(
      new Request("http://localhost/", {
        method: "POST",
        body: JSON.stringify(encodePubSub({ costAmount: 35, budgetAmount: 40 })),
      }),
    );
    expect(unauth.status).toBe(401);

    // Authorized $35 Pub/Sub push triggers GCE Spot stop + Cloud Run clamp max=1 + read-modify-write env PATCH
    const okRes = await handler(
      new Request("http://localhost/", {
        method: "POST",
        headers: {
          Authorization: "Bearer pubsub-secret",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(
          encodePubSub({
            costAmount: 35,
            budgetAmount: 40,
            alertThresholdExceeded: 0.875,
          }),
        ),
      }),
    );
    expect(okRes.status).toBe(200);
    const json = (await okRes.json()) as {
      ok: boolean;
      tier: string;
      actionsTaken: string[];
    };
    expect(json.ok).toBe(true);
    expect(json.tier).toBe("tier2_throttle");
    expect(json.actionsTaken).toContain("stopAllSpotVms");
    expect(json.actionsTaken).toContain("clampCloudRunMaxInstances:1");
    expect(json.actionsTaken).toContain("setRemoteSpacesEnabled:false");

    expect(
      calls.some(
        (c) =>
          c.url.endsWith("/instances/spot-space-1/stop") && c.method === "POST",
      ),
    ).toBe(true);
    expect(
      calls.some((c) => c.url.endsWith("/instances/spot-space-2/stop")),
    ).toBe(false);

    const clampCall = calls.find((c) =>
      c.url.includes("/services/harness-gateway?updateMask=template.scaling"),
    );
    expect(clampCall).toBeDefined();
    expect(clampCall?.body).toEqual({
      template: { scaling: { minInstanceCount: 0, maxInstanceCount: 1 } },
    });

    // Verify GET happened before PATCH and image/ports/resources/other env vars were preserved!
    const getIdx = calls.findIndex(
      (c) => c.url.endsWith("/services/harness-gateway") && c.method === "GET",
    );
    const patchIdx = calls.findIndex(
      (c) =>
        c.url.includes("/services/harness-gateway?updateMask=template.containers") &&
        c.method === "PATCH",
    );
    expect(getIdx).toBeGreaterThanOrEqual(0);
    expect(patchIdx).toBeGreaterThan(getIdx);

    const patchBody = calls[patchIdx]?.body as {
      template: {
        containers: Array<{
          name?: string;
          image?: string;
          ports?: unknown[];
          resources?: unknown;
          env?: Array<{ name: string; value?: string; valueSource?: unknown }>;
        }>;
      };
    };
    const c0 = patchBody.template.containers[0]!;
    expect(c0.image).toBe(
      "us-central1-docker.pkg.dev/my-gcp-proj/harness/gateway:abc123",
    );
    expect(c0.ports).toEqual([{ containerPort: 18789 }]);
    expect(c0.resources).toEqual({ limits: { cpu: "1", memory: "512Mi" } });
    expect(c0.env).toEqual([
      { name: "HARNESS_PORT", value: "18789" },
      {
        name: "HARNESS_JWT_SECRET",
        valueSource: { secretKeyRef: { secret: "jwt-secret", version: "latest" } },
      },
      { name: "HARNESS_REMOTE_SPACES_ENABLED", value: "false" },
    ]);
  });

  test("handles $25 Tier-1 warning (GET+PATCH idle timeout & pause Scheduler jobs) and $40 Tier-3 billing detach only when killswitch enabled", async () => {
    const calls: Array<{ url: string; method: string; body?: unknown }> = [];
    const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url: u, method, body });
      if (u.endsWith("/services/harness-gateway") && method === "GET") {
        return new Response(JSON.stringify(makeMockCloudRunService()), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch;

    const actions = createGcpBudgetGuardActions({
      projectId: "proj-x",
      region: "us-central1",
      zone: "us-central1-a",
      cloudRunServiceName: "harness-gateway",
      spotInstanceNames: ["spot-a"],
      nonCriticalSchedulerJobs: ["autodream-nightly"],
      accessToken: "tok",
      fetchFn: mockFetch,
    });

    const handler = createBudgetGuardFetchHandler({
      actions,
      pushAuthToken: "tier-secret",
      enableBillingKillswitch: true,
    });

    const t1 = await handler(
      new Request("http://localhost/", {
        method: "POST",
        headers: { Authorization: "Bearer tier-secret" },
        body: JSON.stringify(encodePubSub({ costAmount: 25, budgetAmount: 40 })),
      }),
    );
    expect(t1.status).toBe(200);
    expect(
      calls.some((c) => c.url.endsWith("/jobs/autodream-nightly:pause")),
    ).toBe(true);

    const idlePatch = calls.find(
      (c) =>
        c.url.includes("updateMask=template.containers") && c.method === "PATCH",
    );
    const patchedEnv = (
      idlePatch?.body as {
        template: {
          containers: Array<{
            image?: string;
            env?: Array<{ name: string; value?: string }>;
          }>;
        };
      }
    ).template.containers[0]!;
    expect(patchedEnv.image).toBe(
      "us-central1-docker.pkg.dev/my-gcp-proj/harness/gateway:abc123",
    );
    expect(
      patchedEnv.env?.find((e) => e.name === "HARNESS_ENVD_IDLE_TIMEOUT_MINUTES")
        ?.value,
    ).toBe("5");

    const t3 = await handler(
      new Request("http://localhost/", {
        method: "POST",
        headers: { Authorization: "Bearer tier-secret" },
        body: JSON.stringify(encodePubSub({ costAmount: 40, budgetAmount: 40 })),
      }),
    );
    expect(t3.status).toBe(200);
    expect(
      calls.some(
        (c) =>
          c.url.endsWith("/projects/proj-x/billingInfo") && c.method === "PUT",
      ),
    ).toBe(true);
  });

  test("budgetGuardHandler supports HTTP Functions Framework fail-closed auth and exports cleanly", async () => {
    expect(typeof budgetGuardHandler).toBe("function");

    const prevProj = process.env.GCP_PROJECT_ID;
    const prevTok = process.env.BUDGET_GUARD_PUSH_TOKEN;
    const prevAud = process.env.BUDGET_GUARD_OIDC_AUDIENCE;
    process.env.GCP_PROJECT_ID = "fn-proj";
    delete process.env.BUDGET_GUARD_PUSH_TOKEN;
    delete process.env.BUDGET_GUARD_OIDC_AUDIENCE;

    try {
      let capturedStatus = 0;
      let capturedBody: unknown;
      const mockRes = {
        status(code: number) {
          capturedStatus = code;
          return this;
        },
        json(body: unknown) {
          capturedBody = body;
        },
      };

      await budgetGuardHandler(
        {
          method: "POST",
          url: "/",
          headers: {},
          body: encodePubSub({ costAmount: 35, budgetAmount: 40 }),
        },
        mockRes,
      );

      expect(capturedStatus).toBe(401);
      expect(capturedBody).toEqual({ error: "Unauthorized" });
    } finally {
      if (prevProj === undefined) delete process.env.GCP_PROJECT_ID;
      else process.env.GCP_PROJECT_ID = prevProj;
      if (prevTok === undefined) delete process.env.BUDGET_GUARD_PUSH_TOKEN;
      else process.env.BUDGET_GUARD_PUSH_TOKEN = prevTok;
      if (prevAud === undefined) delete process.env.BUDGET_GUARD_OIDC_AUDIENCE;
      else process.env.BUDGET_GUARD_OIDC_AUDIENCE = prevAud;
    }
  });

  test("compiles to standalone Node 20 ESM bundle exporting budgetGuardHandler and firebase.json enforces CSP + HSTS", async () => {
    const outDir = mkdtempSync(join(tmpdir(), "bg-build-"));
    try {
      const outFile = join(outDir, "index.js");
      const result = await Bun.build({
        entrypoints: [resolve(import.meta.dir, "index.ts")],
        outdir: outDir,
        naming: "index.js",
        target: "node",
        format: "esm",
      });
      expect(result.success).toBe(true);

      const compiledCode = readFileSync(outFile, "utf8");
      expect(compiledCode).toContain("budgetGuardHandler");

      const mod = (await import(outFile)) as { budgetGuardHandler?: unknown };
      expect(typeof mod.budgetGuardHandler).toBe("function");
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }

    const firebasePath = resolve(import.meta.dir, "../../firebase.json");
    const firebaseCfg = JSON.parse(readFileSync(firebasePath, "utf8")) as {
      hosting?: {
        headers?: Array<{
          source: string;
          headers: Array<{ key: string; value: string }>;
        }>;
      };
    };
    const globalHeaders =
      firebaseCfg.hosting?.headers?.find((h) => h.source === "**")?.headers ?? [];
    const csp = globalHeaders.find((h) => h.key === "Content-Security-Policy")?.value;
    const hsts = globalHeaders.find(
      (h) => h.key === "Strict-Transport-Security",
    )?.value;

    expect(csp).toBeDefined();
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).not.toContain("'unsafe-inline'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(hsts).toBeDefined();
    expect(hsts).toContain("max-age=");
    expect(hsts).toContain("includeSubDomains");
  });
});
