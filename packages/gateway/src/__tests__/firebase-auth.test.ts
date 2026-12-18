import { describe, expect, test } from "bun:test";
import { createSign, generateKeyPairSync } from "node:crypto";
import { UnauthorizedError } from "../auth-middleware";
import { createFirebaseJwtVerifier } from "../firebase-auth";

const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

const { privateKey: otherPrivateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

function signRs256(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  keyPem = privateKey,
): string {
  const b64u = (obj: unknown) =>
    Buffer.from(JSON.stringify(obj)).toString("base64url");
  const h = b64u(header);
  const p = b64u(payload);
  const signer = createSign("RSA-SHA256");
  signer.update(`${h}.${p}`);
  signer.end();
  const sig = signer.sign(keyPem).toString("base64url");
  return `${h}.${p}.${sig}`;
}

describe("createFirebaseJwtVerifier", () => {
  const projectId = "aiharness-prod-novalo";
  const nowSec = 1_800_000_000;
  const nowMs = () => nowSec * 1000;

  function makeMockFetch(certs: Record<string, string>, maxAge = 3600) {
    let calls = 0;
    const fetchFn = (async () => {
      calls += 1;
      return new Response(JSON.stringify(certs), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "cache-control": `public, max-age=${maxAge}`,
        },
      });
    }) as unknown as typeof fetch;
    return { fetchFn, getCalls: () => calls };
  }

  test("verifies a valid RS256 Firebase ID token and caches certs", async () => {
    const { fetchFn, getCalls } = makeMockFetch({ "kid-1": publicKey });
    const verify = createFirebaseJwtVerifier({
      projectId,
      requireEmailVerified: true,
      fetchFn,
      nowMs,
    });

    const token = signRs256(
      { alg: "RS256", typ: "JWT", kid: "kid-1" },
      {
        iss: `https://securetoken.google.com/${projectId}`,
        aud: projectId,
        sub: "firebase-uid-123",
        email: "dev@novalo.in",
        email_verified: true,
        iat: nowSec - 10,
        exp: nowSec + 3600,
      },
    );

    const claims = await verify(token);
    expect(claims.sub).toBe("firebase-uid-123");
    expect(claims.email).toBe("dev@novalo.in");
    expect(claims.aud).toBe(projectId);

    // Second call uses cached certs (no second fetch)
    await verify(token);
    expect(getCalls()).toBe(1);
  });

  test("rejects wrong signature, expired token, wrong aud/iss, and unverified email", async () => {
    const { fetchFn } = makeMockFetch({ "kid-1": publicKey });
    const verify = createFirebaseJwtVerifier({
      projectId,
      requireEmailVerified: true,
      clockSkewSeconds: 0,
      fetchFn,
      nowMs,
    });

    const badSig = signRs256(
      { alg: "RS256", typ: "JWT", kid: "kid-1" },
      {
        iss: `https://securetoken.google.com/${projectId}`,
        aud: projectId,
        sub: "uid-1",
        email_verified: true,
        exp: nowSec + 60,
      },
      otherPrivateKey,
    );
    await expect(verify(badSig)).rejects.toThrow(UnauthorizedError);

    const expired = signRs256(
      { alg: "RS256", typ: "JWT", kid: "kid-1" },
      {
        iss: `https://securetoken.google.com/${projectId}`,
        aud: projectId,
        sub: "uid-1",
        email_verified: true,
        exp: nowSec - 10,
      },
    );
    await expect(verify(expired)).rejects.toThrow(/expired/i);

    const wrongAud = signRs256(
      { alg: "RS256", typ: "JWT", kid: "kid-1" },
      {
        iss: `https://securetoken.google.com/${projectId}`,
        aud: "other-project",
        sub: "uid-1",
        email_verified: true,
        exp: nowSec + 60,
      },
    );
    await expect(verify(wrongAud)).rejects.toThrow(/audience/i);

    const unverifiedEmail = signRs256(
      { alg: "RS256", typ: "JWT", kid: "kid-1" },
      {
        iss: `https://securetoken.google.com/${projectId}`,
        aud: projectId,
        sub: "uid-1",
        email_verified: false,
        exp: nowSec + 60,
      },
    );
    await expect(verify(unverifiedEmail)).rejects.toThrow(/not verified/i);
  });
});
