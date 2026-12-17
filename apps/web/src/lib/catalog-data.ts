export const CATALOG_CATEGORIES = [
  "plugin",
  "agent",
  "skill",
  "mcp",
  "mcpb",
  "command",
  "bundle",
  "marketplace",
] as const;

export type CatalogCategory = (typeof CATALOG_CATEGORIES)[number];

export interface CatalogPermissions {
  egressDomains: string[];
  fsScopes: string[];
  tools: string[];
}

export interface CatalogEntry {
  id: string;
  name: string;
  marketplace: string;
  category: CatalogCategory;
  description: string;
  tags: string[];
  version: string;
  author: string;
  verified: boolean;
  sha256: string;
  installUri: string;
  cliCommand: string;
  permissions: CatalogPermissions;
}

export interface BuildInstallUriOptions {
  source?: string;
  scope?: "user" | "project" | "local" | "managed";
  paramName?: "kind" | "type";
}

export function buildInstallUri(
  category: CatalogCategory,
  id: string,
  options: BuildInstallUriOptions = {},
): string {
  const paramName = options.paramName ?? "kind";
  const params = new URLSearchParams();
  params.set(paramName, category);
  params.set("id", id);
  if (options.source) {
    params.set("source", options.source);
  }
  if (options.scope) {
    params.set("scope", options.scope);
  }
  return `harness://install?${params.toString()}`;
}

export const MARKETPLACE_CATALOG: readonly CatalogEntry[] = [
  {
    id: "cloudflare-workers@harness-official",
    name: "Cloudflare Workers Toolkit",
    marketplace: "harness-official",
    category: "plugin",
    description:
      "Deploy, tail logs, manage Durable Objects, KV namespaces, and D1 migrations with built-in wrangler safety gates.",
    tags: ["cloudflare", "workers", "edge", "deploy"],
    version: "2.4.0",
    author: "Harness Core",
    verified: true,
    sha256: "8f3c2d9a1e4b7c0d5a6f8b2e1c3d4a5b6c7d8e9f0a1b2c3d4e5f6a7b8c9d0e1f",
    installUri: buildInstallUri("plugin", "cloudflare-workers@harness-official"),
    cliCommand: "harness marketplace install cloudflare-workers@harness-official",
    permissions: {
      egressDomains: ["api.cloudflare.com"],
      fsScopes: ["workspace:rw"],
      tools: ["bash", "read", "edit"],
    },
  },
  {
    id: "security-auditor@harness-official",
    name: "Security & Secrets Auditor",
    marketplace: "harness-official",
    category: "agent",
    description:
      "Read-only `.agent.md` subagent specialized in OWASP checks, secret scanning, IAM least-privilege review, and MITM egress audits.",
    tags: ["security", "audit", "owasp", "read-only"],
    version: "1.8.2",
    author: "Harness Security",
    verified: true,
    sha256: "2b4d6f8a0c1e3a5b7c9d1e3f5a7b9c0d2e4f6a8b0c2d4e6f8a0b2c4d6e8f0a1b",
    installUri: buildInstallUri("agent", "security-auditor@harness-official"),
    cliCommand: "harness marketplace install security-auditor@harness-official",
    permissions: {
      egressDomains: [],
      fsScopes: ["workspace:ro"],
      tools: ["read", "glob", "grep"],
    },
  },
  {
    id: "tdd-typescript@harness-community",
    name: "Strict TDD (Bun + TypeScript)",
    marketplace: "harness-community",
    category: "skill",
    description:
      "Progressive-disclosure SKILL.md enforcing RED → GREEN → REFACTOR test cycles with bun:test and strict TypeScript diagnostics.",
    tags: ["tdd", "bun", "typescript", "testing"],
    version: "1.3.0",
    author: "Harness Community",
    verified: true,
    sha256: "4e9a1c3b5d7f902468ace13579bdf02468ace13579bdf02468ace13579bdf012",
    installUri: buildInstallUri("skill", "tdd-typescript@harness-community"),
    cliCommand: "harness marketplace install tdd-typescript@harness-community",
    permissions: {
      egressDomains: [],
      fsScopes: ["workspace:rw"],
      tools: ["read", "edit", "bash"],
    },
  },
  {
    id: "github-sep1865@harness-official",
    name: "GitHub Issues & PR Canvas MCP",
    marketplace: "harness-official",
    category: "mcp",
    description:
      "OAuth-enabled MCP server with SEP-1865 sandboxed interactive PR diff & triage UI rendered inside the Desktop and Web Canvas.",
    tags: ["github", "mcp", "sep-1865", "canvas", "oauth"],
    version: "3.1.1",
    author: "Harness Core",
    verified: true,
    sha256: "7a1b2c3d4e5f60718293a4b5c6d7e8f90123456789abcdef0123456789abcdef",
    installUri: buildInstallUri("mcp", "github-sep1865@harness-official"),
    cliCommand: "harness marketplace install github-sep1865@harness-official",
    permissions: {
      egressDomains: ["api.github.com", "github.com"],
      fsScopes: ["workspace:ro"],
      tools: ["mcp.github.*"],
    },
  },
  {
    id: "gcp-spot-space@harness-official",
    name: "GCP <$40/mo Remote Space Bundle",
    marketplace: "harness-official",
    category: "bundle",
    description:
      "Pre-wired `.mcpb` + Terraform + gVisor Space Blueprint combining Cloud Run Gateway, Firestore rooms, GCS Litestream, and Spot VMs.",
    tags: ["gcp", "gvisor", "remote-space", "terraform", "bundle"],
    version: "2.0.0",
    author: "Harness Cloud",
    verified: true,
    sha256: "9c8d7e6f5a4b3c2d1e0f9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0b9c8d",
    installUri: buildInstallUri("bundle", "gcp-spot-space@harness-official"),
    cliCommand: "harness marketplace install gcp-spot-space@harness-official",
    permissions: {
      egressDomains: ["compute.googleapis.com", "storage.googleapis.com"],
      fsScopes: ["workspace:rw", "~/.harness:ro"],
      tools: ["bash", "read", "edit", "mcp.gcp.*"],
    },
  },
  {
    id: "postgres-inspector@harness-community",
    name: "Postgres Read-Only Schema MCP",
    marketplace: "harness-community",
    category: "mcp",
    description:
      "Zero-mutation SQL schema explorer and EXPLAIN ANALYZE visualizer rendered in an isolated SEP-1865 chart canvas.",
    tags: ["postgres", "sql", "database", "mcp"],
    version: "1.5.4",
    author: "Data Guild",
    verified: false,
    sha256: "1f2e3d4c5b6a79808192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f8",
    installUri: buildInstallUri("mcp", "postgres-inspector@harness-community"),
    cliCommand: "harness marketplace install postgres-inspector@harness-community",
    permissions: {
      egressDomains: ["localhost"],
      fsScopes: [],
      tools: ["mcp.postgres.query"],
    },
  },
  {
    id: "harness-official",
    name: "Harness Official Marketplace",
    marketplace: "harness-official",
    category: "marketplace",
    description:
      "Verified first-party registry shipping signed plugins, .agent.md specialists, SKILL.md workflows, and SEP-1865 MCP apps.",
    tags: ["marketplace", "official", "verified", "plugins"],
    version: "2.0.0",
    author: "Harness Core",
    verified: true,
    sha256: "3a5b7c9d1e3f5a7b9c0d2e4f6a8b0c2d4e6f8a0b2c4d6e8f0a1b2c3d4e5f6a7b",
    installUri: buildInstallUri("marketplace", "harness-official", {
      source: "github:kunal0011/harness",
    }),
    cliCommand: "harness marketplace add harness-official github:kunal0011/harness",
    permissions: {
      egressDomains: ["github.com", "raw.githubusercontent.com"],
      fsScopes: ["~/.harness:rw"],
      tools: [],
    },
  },
];

export function filterMarketplaceCatalog(
  entries: readonly CatalogEntry[],
  category: CatalogCategory | "all",
  query: string,
): CatalogEntry[] {
  const q = query.trim().toLowerCase();
  return entries.filter((entry) => {
    if (category !== "all" && entry.category !== category) {
      return false;
    }
    if (!q) return true;
    const haystack = [
      entry.id,
      entry.name,
      entry.marketplace,
      entry.category,
      entry.description,
      ...entry.tags,
    ]
      .join(" ")
      .toLowerCase();
    return haystack.includes(q);
  });
}
