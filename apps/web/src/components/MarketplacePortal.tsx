import React, { useMemo, useState } from "react";
import {
  MARKETPLACE_CATALOG,
  filterMarketplaceCatalog,
  type CatalogCategory,
} from "../lib/catalog-data";

const CATEGORIES: ReadonlyArray<{
  id: CatalogCategory | "all";
  label: string;
}> = [
  { id: "all", label: "All" },
  { id: "plugin", label: "Plugins" },
  { id: "agent", label: "Agents" },
  { id: "skill", label: "Skills" },
  { id: "mcp", label: "MCP Servers" },
  { id: "bundle", label: "Bundles" },
];

export interface MarketplacePortalProps {
  initialCategory?: CatalogCategory | "all";
  initialQuery?: string;
}

export function MarketplacePortal({
  initialCategory = "all",
  initialQuery = "",
}: MarketplacePortalProps): React.JSX.Element {
  const [category, setCategory] = useState<CatalogCategory | "all">(
    initialCategory,
  );
  const [query, setQuery] = useState<string>(initialQuery);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const filtered = useMemo(
    () => filterMarketplaceCatalog(MARKETPLACE_CATALOG, category, query),
    [category, query],
  );

  const handleCopyCli = async (id: string, cliCommand: string) => {
    try {
      await navigator.clipboard?.writeText(cliCommand);
      setCopiedId(id);
      setTimeout(() => setCopiedId(null), 1800);
    } catch {
      // Ignore clipboard failures in restricted contexts
    }
  };

  return (
    <section id="marketplace" className="section-block">
      <div className="section-header">
        <div>
          <span className="section-kicker">Marketplace Portal</span>
          <h2 className="section-title">
            Verified Plugins, Skills, Agents, MCPs &amp; Space Bundles
          </h2>
        </div>
        <div className="marketplace-controls">
          <input
            type="search"
            className="search-input"
            aria-label="Search marketplace catalog"
            placeholder="Search plugins, skills, agents, MCP servers..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
      </div>

      <div className="category-strip" role="group" aria-label="Catalog categories">
        {CATEGORIES.map((cat) => (
          <button
            key={cat.id}
            type="button"
            className={`platform-pill ${
              category === cat.id ? "is-active" : ""
            }`}
            onClick={() => setCategory(cat.id)}
          >
            {cat.label}
          </button>
        ))}
      </div>

      <div className="catalog-grid">
        {filtered.map((entry) => (
          <article key={entry.id} className="catalog-card">
            <div className="catalog-card-top">
              <span className="category-badge">{entry.category}</span>
              <span className="version-tag">v{entry.version}</span>
              {entry.verified && (
                <span className="verified-badge">Verified</span>
              )}
            </div>

            <h3 className="catalog-title">{entry.name}</h3>
            <p className="catalog-id">
              {entry.id} · {entry.author}
            </p>
            <p className="catalog-desc">{entry.description}</p>

            <div className="permission-summary">
              <span>
                <strong>Egress:</strong>{" "}
                {entry.permissions.egressDomains.length > 0
                  ? entry.permissions.egressDomains.join(", ")
                  : "none"}
              </span>
              <span>
                <strong>FS:</strong>{" "}
                {entry.permissions.fsScopes.length > 0
                  ? entry.permissions.fsScopes.join(", ")
                  : "none"}
              </span>
              <span>
                <strong>SHA-256:</strong> <code>{entry.sha256.slice(0, 12)}…</code>
              </span>
            </div>

            <div className="tag-row">
              {entry.tags.map((tag) => (
                <span key={tag} className="tag-chip">
                  #{tag}
                </span>
              ))}
            </div>

            <div className="catalog-actions">
              <a className="btn btn-primary btn-sm" href={entry.installUri}>
                Install in Desktop
              </a>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => handleCopyCli(entry.id, entry.cliCommand)}
              >
                {copiedId === entry.id ? "Copied CLI" : "Copy CLI"}
              </button>
            </div>
            <code className="cli-snippet">{entry.cliCommand}</code>
          </article>
        ))}
      </div>
    </section>
  );
}
