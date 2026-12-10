import type { SpaceManager, SpaceRole } from "@harness/core";

/** Agent capability roles whose permissions are intersected with a user's SpaceRole. */
export type AgentCapabilityRole =
  | "ResearchAgent"
  | "CoderAgent"
  | "ReviewerAgent"
  | "CoordinatorAgent";

/** Authenticated human or agent actor identity within a Space room. */
export interface ActorIdentity {
  actorId: string;
  actorType: "human" | "agent";
  userId: string;
  onBehalfOfUserId?: string;
  spaceRole: SpaceRole;
  agentRole?: AgentCapabilityRole | null;
}

/** Effective RBAC ∩ ReBAC permissions and ACL tags for an actor. */
export interface EffectivePermissions {
  read: boolean;
  write: boolean;
  approve: boolean;
  manage: boolean;
  aclTags: string[];
}

/** Verified JWT claims returned by a token verifier callback. */
export interface VerifiedJwtClaims {
  sub: string;
  email?: string;
  aud?: string;
  iss?: string;
  exp?: number;
}

/** Options for {@link AuthMiddleware}. */
export interface AuthMiddlewareOptions {
  verifyJwt: (token: string) => Promise<VerifiedJwtClaims>;
  spaceManager?: SpaceManager;
}

/** Error thrown when authentication credentials are missing, invalid, or expired (HTTP 401). */
export class UnauthorizedError extends Error {
  readonly status = 401;

  constructor(message = "Unauthorized") {
    super(message);
    this.name = "UnauthorizedError";
  }
}

/** Error thrown when an authenticated actor lacks required Space or RBAC permissions (HTTP 403). */
export class ForbiddenError extends Error {
  readonly status = 403;

  constructor(message = "Forbidden") {
    super(message);
    this.name = "ForbiddenError";
  }
}

const SPACE_ROLE_PERMISSIONS: Record<SpaceRole, EffectivePermissions> = {
  viewer: {
    read: true,
    write: false,
    approve: false,
    manage: false,
    aclTags: ["space:public", "space:viewer"],
  },
  approver: {
    read: true,
    write: false,
    approve: true,
    manage: false,
    aclTags: ["space:public", "space:viewer", "space:member", "space:approver"],
  },
  editor: {
    read: true,
    write: true,
    approve: true,
    manage: false,
    aclTags: ["space:public", "space:viewer", "space:member", "space:editor"],
  },
  owner: {
    read: true,
    write: true,
    approve: true,
    manage: true,
    aclTags: [
      "space:public",
      "space:viewer",
      "space:member",
      "space:editor",
      "space:owner",
    ],
  },
};

const AGENT_CAPABILITY_MATRIX: Record<
  AgentCapabilityRole,
  Omit<EffectivePermissions, "aclTags">
> = {
  ResearchAgent: {
    read: true,
    write: false,
    approve: false,
    manage: false,
  },
  CoderAgent: {
    read: true,
    write: true,
    approve: false,
    manage: false,
  },
  ReviewerAgent: {
    read: true,
    write: false,
    approve: true,
    manage: false,
  },
  CoordinatorAgent: {
    read: true,
    write: true,
    approve: true,
    manage: true,
  },
};

/**
 * Computes the strict RBAC ∩ ReBAC permission intersection between an optional
 * agent capability role and a user's Space membership role.
 */
export function evaluateEffectivePermissions(
  agentRole: AgentCapabilityRole | null,
  userSpaceRole: SpaceRole,
): EffectivePermissions {
  const spacePerms = SPACE_ROLE_PERMISSIONS[userSpaceRole];
  if (!agentRole) {
    return {
      ...spacePerms,
      aclTags: [...spacePerms.aclTags],
    };
  }

  const agentCaps = AGENT_CAPABILITY_MATRIX[agentRole];
  return {
    read: spacePerms.read && agentCaps.read,
    write: spacePerms.write && agentCaps.write,
    approve: spacePerms.approve && agentCaps.approve,
    manage: spacePerms.manage && agentCaps.manage,
    aclTags: [...spacePerms.aclTags],
  };
}

/**
 * Verifies Bearer JWT tokens and resolves Space membership roles.
 */
export class AuthMiddleware {
  private readonly verifyJwt: (token: string) => Promise<VerifiedJwtClaims>;
  private readonly spaceManager?: SpaceManager;

  constructor(options: AuthMiddlewareOptions) {
    this.verifyJwt = options.verifyJwt;
    this.spaceManager = options.spaceManager;
  }

  /**
   * Extracts and verifies a `Bearer <token>` header, checks expiration, and
   * optionally resolves the caller's role in `spaceId`.
   */
  async authenticateBearer(
    authHeader: string | null | undefined,
    spaceId?: string,
  ): Promise<ActorIdentity> {
    if (!authHeader || typeof authHeader !== "string") {
      throw new UnauthorizedError("Missing Authorization Bearer header");
    }
    const match = authHeader.trim().match(/^Bearer\s+(.+)$/i);
    const token = match?.[1]?.trim();
    if (!token) {
      throw new UnauthorizedError("Malformed Authorization Bearer header");
    }

    let claims: VerifiedJwtClaims;
    try {
      claims = await this.verifyJwt(token);
    } catch (err) {
      if (err instanceof UnauthorizedError) {
        throw err;
      }
      throw new UnauthorizedError(
        err instanceof Error ? err.message : "Invalid JWT token",
      );
    }

    if (!claims || typeof claims.sub !== "string" || !claims.sub.trim()) {
      throw new UnauthorizedError("JWT token missing valid 'sub' claim");
    }

    if (claims.exp !== undefined) {
      if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp)) {
        throw new UnauthorizedError("JWT token has invalid 'exp' claim");
      }
      const expiresAtMs = claims.exp < 1e12 ? claims.exp * 1000 : claims.exp;
      if (expiresAtMs <= Date.now()) {
        throw new UnauthorizedError("JWT token has expired");
      }
    }

    let spaceRole: SpaceRole = "viewer";
    if (spaceId !== undefined) {
      if (!this.spaceManager) {
        throw new ForbiddenError("SpaceManager is not configured");
      }
      const resolved = this.spaceManager.getMemberRole(spaceId, claims.sub);
      if (!resolved) {
        throw new ForbiddenError(
          `User '${claims.sub}' is not a member of space '${spaceId}'`,
        );
      }
      spaceRole = resolved;
    }

    return {
      actorId: claims.sub,
      actorType: "human",
      userId: claims.sub,
      spaceRole,
    };
  }
}
