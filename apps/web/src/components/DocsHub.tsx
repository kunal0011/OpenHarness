import React, { useEffect, useMemo, useState } from "react";

export type DocGroup =
  | "Overview"
  | "v2 Architecture"
  | "Engineering Roadmap"
  | "Research Blueprint"
  | "Harness Deep Dives"
  | "Category Deep Dives";

export interface DocIndexItem {
  path: string;
  title: string;
  group: DocGroup;
  summary: string;
  tags: string[];
}

export const DOCS_INDEX: readonly DocIndexItem[] = [
  {
    path: "docs/README.md",
    title: "Harness Documentation Hub",
    group: "Overview",
    summary:
      "Master reading guide, v1–v4 architecture evolution, and complete documentation index.",
    tags: ["index", "overview", "roadmap"],
  },
  {
    path: "docs/architecture/v1-codebase-gap-analysis.md",
    title: "v1 Codebase Gap Analysis",
    group: "v2 Architecture",
    summary:
      "File-level audit of all 9 v1 packages, cross-cutting wiring gaps, and v1 → v2 matrix.",
    tags: ["audit", "packages", "v1", "gaps"],
  },
  {
    path: "docs/architecture/approval-modes-model-selector-and-rewind.md",
    title: "Approval Modes, Model Selector & /rewind",
    group: "v2 Architecture",
    summary:
      "4-mode ApprovalMode state machine, 2-stage classifier, ModelRegistry, and CheckpointManager.",
    tags: ["approval", "manual", "classifier_auto", "rewind", "models"],
  },
  {
    path: "docs/architecture/marketplace-and-registries.md",
    title: "Marketplace & Registries",
    group: "v2 Architecture",
    summary:
      "Zod catalog/manifest schemas, MarketplaceReconciler, .agent.md, SKILL.md, and .mcpb.",
    tags: ["marketplace", "plugins", "skills", "mcpb", "zod"],
  },
  {
    path: "docs/architecture/desktop-canvas-diff-and-acp.md",
    title: "Desktop, SEP-1865 Canvases, Diffs & ACP/LSP",
    group: "v2 Architecture",
    summary:
      "Electron 35 shell + Bun sidecar, sandboxed MCP iframe host, @pierre/diffs, and ACP + LSP.",
    tags: ["electron", "desktop", "sep-1865", "pierre-diffs", "acp", "lsp"],
  },
  {
    path: "docs/architecture/remote-containers-and-multiplayer.md",
    title: "Remote Container Spaces & Multiplayer",
    group: "v2 Architecture",
    summary:
      "GCE Spot gVisor runtime, MITM TLS egress proxy, Room Actor + Yjs CRDTs, and AutoDream.",
    tags: ["gvisor", "remote-spaces", "multiplayer", "yjs", "mitm", "autodream"],
  },
  {
    path: "docs/architecture/gcp-production-and-launch-website.md",
    title: "GCP <$40/mo Production & Launch Website",
    group: "v2 Architecture",
    summary:
      "Cloud Run + Firestore + GCS + Spot VM budget, $25/$35/$40 circuit breakers, and 3-tier OS detect.",
    tags: ["gcp", "cloud-run", "firebase", "spot-vm", "budget", "releases"],
  },
  {
    path: "docs/roadmap/v2-epics-and-stories.md",
    title: "v2 Epics & Stories Backlog",
    group: "Engineering Roadmap",
    summary:
      "Complete v2 delivery backlog (Epics 6–10, 175 story points) with acceptance criteria.",
    tags: ["roadmap", "epics", "stories", "backlog"],
  },
  {
    path: "docs/research/master-comparison-and-blueprint.md",
    title: "Master Comparison & Universal Blueprint",
    group: "Research Blueprint",
    summary:
      "Cross-harness synthesis across 11 production harnesses and universal target architecture.",
    tags: ["blueprint", "synthesis", "comparison"],
  },
  {
    path: "docs/research/harnesses/claude-code.md",
    title: "Claude Code Deep Dive",
    group: "Harness Deep Dives",
    summary:
      "Plugins/marketplaces, auto-classifier, model routing, /rewind, swarms, and AutoDream.",
    tags: ["claude-code", "plugins", "swarms"],
  },
  {
    path: "docs/research/harnesses/codex-agy-copilot.md",
    title: "Codex, Google Antigravity & Copilot Agent",
    group: "Harness Deep Dives",
    summary:
      "codex app-server, AGY /swarm & MCP Apps, and Copilot .agent.md handoffs.",
    tags: ["codex", "antigravity", "copilot", "acp"],
  },
  {
    path: "docs/research/harnesses/opencode.md",
    title: "OpenCode Deep Dive",
    group: "Harness Deep Dives",
    summary:
      "Decoupled Hono HTTP/SSE runtime, SQLite WAL, ShadowGit /undo, FileTime locks, and ACP.",
    tags: ["opencode", "hono", "shadowgit", "sqlite"],
  },
  {
    path: "docs/research/harnesses/openclaw.md",
    title: "OpenClaw Deep Dive",
    group: "Harness Deep Dives",
    summary:
      "Always-on Gateway (:18789), 20+ messaging channels, lane-aware FIFO queues, and A2UI.",
    tags: ["openclaw", "gateway", "telegram", "channels"],
  },
  {
    path: "docs/research/harnesses/pi.md",
    title: "Pi Coding Agent Deep Dive",
    group: "Harness Deep Dives",
    summary:
      "Minimalist 4-tool core, JSONL tree sessions (/tree), and dual steer/followUp queues.",
    tags: ["pi", "jsonl", "tree"],
  },
  {
    path: "docs/research/harnesses/omp.md",
    title: "Oh My Pi (OMP) Deep Dive",
    group: "Harness Deep Dives",
    summary:
      "Bun + Rust N-API hybrid, hashline/ast-edit, LSP & DAP ops, and worktree subagent colony.",
    tags: ["omp", "lsp", "dap", "ast-edit"],
  },
  {
    path: "docs/research/harnesses/hermes.md",
    title: "Hermes Agent Deep Dive",
    group: "Harness Deep Dives",
    summary:
      "Python AIAgent, UDS RPC programmatic tool calling, async delegation, FTS5, and skills.",
    tags: ["hermes", "fts5", "skills"],
  },
  {
    path: "docs/research/harnesses/amp.md",
    title: "Amp Deep Dive",
    group: "Harness Deep Dives",
    summary:
      "Thread sync, @ampcode/sdk, AGENTS.md, SKILL.md, MCP integration, and model routing.",
    tags: ["amp", "agents.md", "sdk"],
  },
  {
    path: "docs/research/harnesses/fx.md",
    title: "fx (Zig Coding Agent) Deep Dive",
    group: "Harness Deep Dives",
    summary:
      "Apache-2.0 Zig native coding agent harness, libfx embeddable runtime, and AI SDK adapter.",
    tags: ["fx", "zig", "ai-sdk"],
  },
  {
    path: "docs/research/categories/architecture-and-runtime.md",
    title: "Architecture & Runtime Loops",
    group: "Category Deep Dives",
    summary:
      "Core runtime loops, persistence engines, context compaction, and memory management.",
    tags: ["runtime", "compaction", "memory"],
  },
  {
    path: "docs/research/categories/tool-calling-and-race-conditions.md",
    title: "Tool Calling & Race Conditions",
    group: "Category Deep Dives",
    summary:
      "Tool schemas, parallel vs. serial scheduling, file/session/abort race prevention, sandboxing.",
    tags: ["tools", "concurrency", "sandboxing"],
  },
  {
    path: "docs/research/categories/extensibility-mcp-skills-plugins.md",
    title: "Extensibility: MCP, Skills & Plugins",
    group: "Category Deep Dives",
    summary:
      "MCP transports/OAuth, SKILL.md progressive disclosure, plugin hooks, and credential vaults.",
    tags: ["mcp", "skills", "plugins", "oauth"],
  },
  {
    path: "docs/research/categories/subagents-and-orchestration.md",
    title: "Subagents & Multi-Agent Orchestration",
    group: "Category Deep Dives",
    summary:
      "Subagent spawning, context forking, worktree isolation, step budgets, and coordination.",
    tags: ["subagents", "orchestration", "worktrees"],
  },
  {
    path: "docs/research/categories/multi-channel-and-user-flows.md",
    title: "Multi-Channel & User Flows",
    group: "Category Deep Dives",
    summary:
      "TUI, Desktop, Web, IDE (ACP/LSP), and messaging gateway distribution and stream coalescing.",
    tags: ["tui", "desktop", "web", "telegram", "acp"],
  },
  {
    path: "docs/research/categories/research-papers-and-literature.md",
    title: "Research Papers & Open Protocols",
    group: "Category Deep Dives",
    summary:
      "Foundational academic papers, open protocols (MCP, ACP, A2A, SEP-1865), and literature.",
    tags: ["papers", "protocols", "sep-1865", "a2a"],
  },
];

const GITHUB_DOCS_BASE =
  "https://github.com/kunal0011/harness/blob/main";

export function getDocSlug(docPath: string): string {
  return docPath
    .replace(/^docs\//, "")
    .replace(/\.md$/i, "")
    .replace(/[^a-zA-Z0-9/_-]+/g, "-");
}

export function getDocHref(docPath: string): string {
  return `#docs/${getDocSlug(docPath)}`;
}

export function getDocSourceUrl(docPath: string): string {
  return `${GITHUB_DOCS_BASE}/${docPath}`;
}

export function filterDocs(
  docs: readonly DocIndexItem[],
  query: string,
): DocIndexItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...docs];
  return docs.filter((doc) => {
    const haystack = [doc.path, doc.title, doc.group, doc.summary, ...doc.tags]
      .join(" ")
      .toLowerCase();
    return haystack.includes(q);
  });
}

export interface DocsHubProps {
  initialQuery?: string;
  initialDocPath?: string;
}

export function DocsHub({
  initialQuery = "",
  initialDocPath,
}: DocsHubProps): React.JSX.Element {
  const [query, setQuery] = useState<string>(initialQuery);
  const [selectedPath, setSelectedPath] = useState<string | null>(
    initialDocPath ?? null,
  );
  const filtered = useMemo(() => filterDocs(DOCS_INDEX, query), [query]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const syncFromHash = () => {
      const hash = window.location.hash;
      if (!hash.startsWith("#docs/")) return;
      const slug = hash.slice("#docs/".length);
      const match = DOCS_INDEX.find((d) => getDocSlug(d.path) === slug);
      if (match) {
        setSelectedPath(match.path);
      }
    };
    syncFromHash();
    window.addEventListener("hashchange", syncFromHash);
    return () => window.removeEventListener("hashchange", syncFromHash);
  }, []);

  const selectedDoc = useMemo(
    () =>
      selectedPath
        ? DOCS_INDEX.find((d) => d.path === selectedPath) ?? null
        : null,
    [selectedPath],
  );

  const handleOpenDoc = (
    event: React.MouseEvent<HTMLAnchorElement>,
    doc: DocIndexItem,
  ) => {
    event.preventDefault();
    setSelectedPath(doc.path);
    if (typeof window !== "undefined") {
      const nextHash = getDocHref(doc.path);
      if (window.location.hash !== nextHash) {
        window.history.replaceState(null, "", nextHash);
      }
    }
  };

  return (
    <section id="docs" className="section-block">
      <div className="section-header">
        <div>
          <span className="section-kicker">
            Documentation Hub ({DOCS_INDEX.length} Guides)
          </span>
          <h2 className="section-title">
            Architecture Specs, Research Synthesis &amp; Agent-Readable Docs
          </h2>
        </div>

        <div className="docs-actions">
          <input
            type="search"
            className="search-input"
            aria-label="Search documentation"
            placeholder="Filter 24 architecture & research guides..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <a className="btn btn-secondary btn-sm" href="/llms.txt">
            /llms.txt
          </a>
          <a className="btn btn-secondary btn-sm" href="/llms-full.txt">
            /llms-full.txt
          </a>
        </div>
      </div>

      {selectedDoc && (
        <aside
          className="trace-card"
          aria-label={`Selected guide: ${selectedDoc.title}`}
        >
          <div className="cloud-card-head">
            <div>
              <span className="doc-group">{selectedDoc.group}</span>
              <h3 className="doc-title">{selectedDoc.title}</h3>
            </div>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => {
                setSelectedPath(null);
                if (typeof window !== "undefined") {
                  window.history.replaceState(null, "", "#docs");
                }
              }}
            >
              Close
            </button>
          </div>
          <p className="doc-summary">{selectedDoc.summary}</p>
          <div className="tag-row">
            {selectedDoc.tags.map((tag) => (
              <span key={tag} className="tag-chip">
                #{tag}
              </span>
            ))}
          </div>
          <div className="catalog-actions">
            <code className="doc-path">{selectedDoc.path}</code>
            <a
              className="btn btn-primary btn-sm"
              href={getDocSourceUrl(selectedDoc.path)}
              target="_blank"
              rel="noreferrer"
            >
              Open Markdown Source
            </a>
            <a className="btn btn-secondary btn-sm" href="/llms-full.txt">
              Read /llms-full.txt
            </a>
          </div>
        </aside>
      )}

      <div className="docs-grid">
        {filtered.map((doc) => {
          const href = getDocHref(doc.path);
          const isSelected = selectedDoc?.path === doc.path;
          return (
            <a
              key={doc.path}
              href={href}
              className="doc-card"
              aria-current={isSelected ? "page" : undefined}
              onClick={(e) => handleOpenDoc(e, doc)}
            >
              <span className="doc-group">{doc.group}</span>
              <h3 className="doc-title">{doc.title}</h3>
              <p className="doc-summary">{doc.summary}</p>
              <div className="doc-footer">
                <code className="doc-path">{doc.path}</code>
              </div>
            </a>
          );
        })}
      </div>
    </section>
  );
}
