import { createPublicKey, createVerify } from "node:crypto";
import {
  UnauthorizedError,
  isValidAgentCapabilityRole,
  type VerifiedJwtClaims,
} from "./auth-middleware";

/** Official Google Identity Platform / Firebase Auth x509 public certificates endpoint. */
export const FIREBASE_X509_CERTS_URL =
  "https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com";

export interface FirebaseJwtVerifierOptions {
  /** Firebase / GCP project ID (used to enforce `aud` and `iss`). */
  projectId: string;
  /** Require `email_verified === true` on ID tokens (default: false for backwards compatibility, recommended true in prod). */
  requireEmailVerified?: boolean;
  /** Allowed clock skew in seconds (default: 60). */
  clockSkewSeconds?: number;
  /** Custom x509 cert URL (override for testing). */
  certsUrl?: string;
  /** Injectable fetch implementation for testing. */
  fetchFn?: typeof fetch;
  /** Injectable clock in ms for testing. */
  nowMs?: () => number;
}

interface CachedCerts {
  certs: Record<string, string>;
  expiresAtMs: number;
}

function parseMaxAgeMs(cacheControl: string | null): number {
  if (!cacheControl) return 5 * 60_000;
  const match = cacheControl.match(/max-age=(\d+)/i);
  if (!match?.[1]) return 5 * 60_000;
  const secs = Number.parseInt(match[1], 10);
  if (!Number.isFinite(secs) || secs <= 0) return 5 * 60_000;
  return Math.min(secs * 1000, 24 * 60 * 60_000);
}

/**
 * Creates a fail-closed RS256 Firebase / Identity Platform ID Token verifier.
 *
 * Enforces:
 * - Header `alg === "RS256"` and non-empty `kid`
 * - Signature verification against cached Google SecureToken x509 certificates (or PEM public keys)
 * - Strict `iss === "https://securetoken.google.com/<projectId>"`
 * - Strict `aud === "<projectId>"`
 * - Required `exp` (not expired), `iat` (not in future beyond skew), and non-empty `sub`
 * - Optional `email_verified === true`
 */
export function createFirebaseJwtVerifier(
  options: FirebaseJwtVerifierOptions,
): (token: string) => Promise<VerifiedJwtClaims> {
  const projectId = options.projectId.trim();
  if (!projectId) {
    throw new Error("createFirebaseJwtVerifier requires a non-empty projectId");
  }
  const expectedIssuer = `https://securetoken.google.com/${projectId}`;
  const certsUrl = options.certsUrl ?? FIREBASE_X509_CERTS_URL;
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const nowMs = options.nowMs ?? (() => Date.now());
  const skew = options.clockSkewSeconds ?? 60;
  const requireEmailVerified = options.requireEmailVerified ?? false;

  let cached: CachedCerts | null = null;
  let inflight: Promise<Record<string, string>> | null = null;

  async function getCerts(forceRefresh = false): Promise<Record<string, string>> {
    const now = nowMs();
    if (!forceRefresh && cached && now < cached.expiresAtMs) {
      return cached.certs;
    }
    if (inflight) return inflight;

    inflight = (async () => {
      try {
        const res = await fetchFn(certsUrl, {
          headers: { Accept: "application/json" },
        });
        if (!res.ok) {
          throw new UnauthorizedError(
            `Failed to fetch Firebase public keys (HTTP ${res.status})`,
          );
        }
        const parsed: unknown = await res.json();
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new UnauthorizedError("Invalid Firebase public keys payload");
        }
        const certs: Record<string, string> = {};
        for (const [kid, pem] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof pem === "string" && pem.includes("BEGIN")) {
            certs[kid] = pem;
          }
        }
        const ttlMs = parseMaxAgeMs(res.headers.get("cache-control"));
        cached = { certs, expiresAtMs: nowMs() + ttlMs };
        return certs;
      } finally {
        inflight = null;
      }
    })();

    return inflight;
  }

  return async (token: string): Promise<VerifiedJwtClaims> => {
    const parts = token.split(".");
    if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
      throw new UnauthorizedError("Malformed Firebase JWT");
    }
    const [headerB64, payloadB64, sigB64] = parts;

    let header: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(
        Buffer.from(headerB64, "base64url").toString("utf8"),
      );
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new UnauthorizedError("Invalid Firebase JWT header");
      }
      header = parsed as Record<string, unknown>;
    } catch (err) {
      if (err instanceof UnauthorizedError) throw err;
      throw new UnauthorizedError("Invalid Firebase JWT header encoding");
    }

    if (header.alg !== "RS256") {
      throw new UnauthorizedError("Unsupported Firebase JWT algorithm (expected RS256)");
    }
    const kid = typeof header.kid === "string" ? header.kid.trim() : "";
    if (!kid) {
      throw new UnauthorizedError("Firebase JWT missing kid header");
    }

    let certs = await getCerts(false);
    let certPem = certs[kid];
    if (!certPem) {
      // Key rotation fallback: refresh once on unknown kid
      certs = await getCerts(true);
      certPem = certs[kid];
    }
    if (!certPem) {
      throw new UnauthorizedError(`Unknown Firebase JWT signing key (${kid})`);
    }

    let signatureValid = false;
    try {
      const publicKey = createPublicKey(certPem);
      const verifier = createVerify("RSA-SHA256");
      verifier.update(`${headerB64}.${payloadB64}`);
      verifier.end();
      signatureValid = verifier.verify(publicKey, Buffer.from(sigB64, "base64url"));
    } catch {
      signatureValid = false;
    }

    if (!signatureValid) {
      throw new UnauthorizedError("Invalid Firebase JWT signature");
    }

    let payload: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(
        Buffer.from(payloadB64, "base64url").toString("utf8"),
      );
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new UnauthorizedError("Invalid Firebase JWT payload");
      }
      payload = parsed as Record<string, unknown>;
    } catch (err) {
      if (err instanceof UnauthorizedError) throw err;
      throw new UnauthorizedError("Invalid Firebase JWT payload encoding");
    }

    const nowSec = Math.floor(nowMs() / 1000);

    if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) {
      throw new UnauthorizedError("Firebase JWT missing exp claim");
    }
    if (payload.exp + skew <= nowSec) {
      throw new UnauthorizedError("Firebase JWT expired");
    }
    if (
      typeof payload.iat === "number" &&
      Number.isFinite(payload.iat) &&
      payload.iat - skew > nowSec
    ) {
      throw new UnauthorizedError("Firebase JWT issued in the future");
    }
    if (payload.iss !== expectedIssuer) {
      throw new UnauthorizedError("Firebase JWT issuer mismatch");
    }
    if (payload.aud !== projectId) {
      throw new UnauthorizedError("Firebase JWT audience mismatch");
    }

    const sub = typeof payload.sub === "string" ? payload.sub.trim() : "";
    if (!sub || sub.length > 128) {
      throw new UnauthorizedError("Firebase JWT missing valid sub claim");
    }

    if (requireEmailVerified && payload.email_verified !== true) {
      throw new UnauthorizedError("Firebase account email is not verified");
    }

    const agentRole = isValidAgentCapabilityRole(payload.agentRole)
      ? payload.agentRole
      : undefined;

    return {
      sub,
      email: typeof payload.email === "string" ? payload.email : undefined,
      aud: projectId,
      iss: expectedIssuer,
      exp: payload.exp,
      nbf: typeof payload.nbf === "number" ? payload.nbf : undefined,
      ...(agentRole ? { agentRole } : {}),
    };
  };
}
