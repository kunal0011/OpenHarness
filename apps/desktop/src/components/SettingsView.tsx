import React, { useEffect, useState } from "react";
import { RotateCw, Server, Shield, Sliders } from "lucide-react";
import type { ApprovalMode, McpServerSummary } from "../lib/types";

export interface SettingsViewProps {
  daemonUrl: string;
  daemonManaged: boolean;
  mode: ApprovalMode;
  approvalModes: readonly ApprovalMode[];
  modelId: string;
  availableModels: readonly string[];
  mcpServers: readonly McpServerSummary[];
  onSwitchDaemonTarget: (url: string, token?: string) => void;
  onRestartManagedDaemon?: () => void;
  onModeChange: (mode: ApprovalMode) => void;
  onModelChange: (modelId: string) => void;
}

export function SettingsView({
  daemonUrl,
  daemonManaged,
  mode,
  approvalModes,
  modelId,
  availableModels,
  mcpServers,
  onSwitchDaemonTarget,
  onRestartManagedDaemon,
  onModeChange,
  onModelChange,
}: SettingsViewProps): React.JSX.Element {
  const [urlInput, setUrlInput] = useState(daemonUrl);
  useEffect(() => {
    setUrlInput(daemonUrl);
  }, [daemonUrl]);
  const [tokenInput, setTokenInput] = useState("");

  return (
    <div className="sidebar-panel" aria-label="Settings and Providers">
      <div className="sidebar-section-header">
        <div>
          <div className="sidebar-panel-title">Settings &amp; Providers</div>
          <div className="sidebar-panel-sub">
            Daemon supervisor, models, MCP &amp; security policy
          </div>
        </div>
      </div>

      <div className="panel-scroll">
        <div className="catalog-card">
          <div className="catalog-card-top">
            <div className="catalog-name">
              <Server size={13} />
              <span>Gateway Daemon</span>
            </div>
            <span className="version-tag">
              {daemonManaged ? "Managed Local" : "Remote"}
            </span>
          </div>
          <form
            className="mini-form-inline"
            onSubmit={(e) => {
              e.preventDefault();
              if (!urlInput.trim()) return;
              onSwitchDaemonTarget(
                urlInput.trim(),
                tokenInput.trim() || undefined,
              );
            }}
          >
            <label className="field-label">Daemon / Cloud URL</label>
            <input
              className="text-input text-input-sm"
              value={urlInput}
              onChange={(e) => setUrlInput(e.target.value)}
            />
            <label className="field-label">Bearer Token (optional)</label>
            <input
              type="password"
              className="text-input text-input-sm"
              value={tokenInput}
              onChange={(e) => setTokenInput(e.target.value)}
              placeholder="Auto-injected for managed sidecar"
            />
            <div className="catalog-actions">
              <button type="submit" className="btn btn-primary btn-sm">
                Connect
              </button>
              {onRestartManagedDaemon && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={onRestartManagedDaemon}
                >
                  <RotateCw size={12} />
                  <span>Restart Local</span>
                </button>
              )}
            </div>
          </form>
        </div>

        <div className="catalog-card">
          <div className="catalog-card-top">
            <div className="catalog-name">
              <Sliders size={13} />
              <span>Model &amp; Ollama Discovery</span>
            </div>
          </div>
          <select
            className="select-input"
            value={modelId}
            onChange={(e) => onModelChange(e.target.value)}
          >
            {availableModels.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
        </div>

        <div className="catalog-card">
          <div className="catalog-card-top">
            <div className="catalog-name">
              <Shield size={13} />
              <span>Approval Policy Mode</span>
            </div>
          </div>
          <select
            className="select-input"
            value={mode}
            onChange={(e) => onModeChange(e.target.value as ApprovalMode)}
          >
            {approvalModes.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
        </div>

        <div className="catalog-card">
          <div className="catalog-card-top">
            <div className="catalog-name">MCP Servers ({mcpServers.length})</div>
          </div>
          {mcpServers.length === 0 ? (
            <p className="catalog-desc">
              No external MCP servers attached to this runtime.
            </p>
          ) : (
            mcpServers.map((srv) => (
              <div key={srv.name} className="mcp-server-row">
                <span>{srv.name}</span>
                <span className="version-tag">{srv.tools.length} tools</span>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
