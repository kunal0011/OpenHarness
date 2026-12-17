import React, { useState } from "react";
import { Bot, Download, Plus, RefreshCw, Sparkles, Store, Trash2 } from "lucide-react";
import type {
  MarketplaceCatalogItem,
  MarketplaceRegistryRecord,
  RegisteredAgentSummary,
  SkillSummary,
} from "../lib/types";

export interface MarketplaceViewProps {
  catalog: readonly MarketplaceCatalogItem[];
  registries: readonly MarketplaceRegistryRecord[];
  agents: readonly RegisteredAgentSummary[];
  skills: readonly SkillSummary[];
  onRefresh: () => void;
  onInstallPlugin: (pluginId: string) => void;
  onRemovePlugin: (pluginId: string) => void;
  onAddRegistry: (name: string, pathOrUrl: string) => void;
}

export function MarketplaceView({
  catalog,
  registries,
  agents,
  skills,
  onRefresh,
  onInstallPlugin,
  onRemovePlugin,
  onAddRegistry,
}: MarketplaceViewProps): React.JSX.Element {
  const [query, setQuery] = useState("");
  const [regName, setRegName] = useState("");
  const [regSource, setRegSource] = useState("");
  const [tab, setTab] = useState<"plugins" | "agents" | "skills" | "registries">(
    "plugins",
  );

  const q = query.trim().toLowerCase();
  const filteredCatalog = catalog.filter(
    (item) =>
      !q ||
      item.pluginId.toLowerCase().includes(q) ||
      (item.entry.description ?? "").toLowerCase().includes(q),
  );
  const filteredAgents = agents.filter(
    (a) =>
      !q ||
      a.name.toLowerCase().includes(q) ||
      (a.description ?? "").toLowerCase().includes(q),
  );
  const filteredSkills = skills.filter(
    (s) =>
      !q ||
      s.name.toLowerCase().includes(q) ||
      s.description.toLowerCase().includes(q),
  );

  return (
    <div className="sidebar-panel" aria-label="Marketplace & Skills">
      <div className="sidebar-section-header">
        <div>
          <div className="sidebar-panel-title">Marketplace &amp; Skills</div>
          <div className="sidebar-panel-sub">
            {catalog.length} plugins · {agents.length} agents · {skills.length} skills
          </div>
        </div>
        <button
          type="button"
          className="icon-toggle"
          onClick={onRefresh}
          title="Refresh Catalog"
        >
          <RefreshCw size={13} />
        </button>
      </div>

      <div className="explorer-filter-row">
        <input
          className="text-input text-input-sm"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search plugins, agents, skills…"
        />
      </div>

      <div className="mini-tabs">
        {(["plugins", "agents", "skills", "registries"] as const).map((t) => (
          <button
            key={t}
            type="button"
            className={`mini-tab ${tab === t ? "is-active" : ""}`}
            onClick={() => setTab(t)}
          >
            {t}
          </button>
        ))}
      </div>

      <div className="panel-scroll">
        {tab === "plugins" &&
          (filteredCatalog.length === 0 ? (
            <div className="empty-state-compact">
              No plugins registered yet. Add a custom registry under Registries.
            </div>
          ) : (
            filteredCatalog.map((item) => (
              <div key={item.pluginId} className="catalog-card">
                <div className="catalog-card-top">
                  <div className="catalog-name">
                    <Store size={13} />
                    <span>{item.entry.name || item.pluginId}</span>
                  </div>
                  <span className="version-tag">
                    {item.entry.version ?? item.marketplace}
                  </span>
                </div>
                {item.entry.description && (
                  <p className="catalog-desc">{item.entry.description}</p>
                )}
                <div className="catalog-actions">
                  {item.installed ? (
                    <button
                      type="button"
                      className="btn btn-danger btn-sm"
                      onClick={() => onRemovePlugin(item.pluginId)}
                    >
                      <Trash2 size={12} />
                      <span>Uninstall</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      onClick={() => onInstallPlugin(item.pluginId)}
                    >
                      <Download size={12} />
                      <span>Install</span>
                    </button>
                  )}
                </div>
              </div>
            ))
          ))}

        {tab === "agents" &&
          (filteredAgents.length === 0 ? (
            <div className="empty-state-compact">
              No registered custom agents found.
            </div>
          ) : (
            filteredAgents.map((agent) => (
              <div key={agent.id} className="catalog-card">
                <div className="catalog-card-top">
                  <div className="catalog-name">
                    <Bot size={13} />
                    <span>{agent.name}</span>
                  </div>
                  {agent.model && <span className="version-tag">{agent.model}</span>}
                </div>
                {agent.description && (
                  <p className="catalog-desc">{agent.description}</p>
                )}
              </div>
            ))
          ))}

        {tab === "skills" &&
          (filteredSkills.length === 0 ? (
            <div className="empty-state-compact">
              No SKILL.md modules loaded in current workspace or state dir.
            </div>
          ) : (
            filteredSkills.map((skill) => (
              <div key={skill.name} className="catalog-card">
                <div className="catalog-card-top">
                  <div className="catalog-name">
                    <Sparkles size={13} />
                    <span>{skill.name}</span>
                  </div>
                </div>
                <p className="catalog-desc">{skill.description}</p>
              </div>
            ))
          ))}

        {tab === "registries" && (
          <div className="registry-stack">
            <form
              className="mini-form"
              onSubmit={(e) => {
                e.preventDefault();
                if (!regName.trim() || !regSource.trim()) return;
                onAddRegistry(regName.trim(), regSource.trim());
                setRegName("");
                setRegSource("");
              }}
            >
              <label className="field-label">Add Marketplace Registry</label>
              <input
                className="text-input text-input-sm"
                value={regName}
                onChange={(e) => setRegName(e.target.value)}
                placeholder="Registry name (e.g. team-plugins)"
              />
              <input
                className="text-input text-input-sm"
                value={regSource}
                onChange={(e) => setRegSource(e.target.value)}
                placeholder="Git URL or local folder path"
              />
              <button type="submit" className="btn btn-primary btn-sm">
                <Plus size={12} />
                <span>Add Registry</span>
              </button>
            </form>

            {registries.map((reg) => (
              <div key={reg.name} className="catalog-card">
                <div className="catalog-card-top">
                  <span className="catalog-name">{reg.name}</span>
                  <span className="version-tag">{reg.pluginCount} plugins</span>
                </div>
                <div className="sidebar-panel-sub">
                  scope: {reg.scope || "user"}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
