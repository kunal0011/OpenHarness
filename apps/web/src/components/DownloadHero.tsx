import React, { useEffect, useState } from "react";
import {
  PLATFORM_TARGETS,
  detectPlatform,
  getPlatformTarget,
  type PlatformDetectionResult,
  type PlatformTargetId,
} from "../lib/platform-detect";

export type InstallerTabId = "shell" | "powershell" | "brew" | "winget";

const INSTALLER_TABS: ReadonlyArray<{
  id: InstallerTabId;
  label: string;
  command: string;
  note: string;
}> = [
  {
    id: "shell",
    label: "macOS / Linux (sh)",
    command: "curl -fsSL https://harness.dev/install.sh | sh",
    note: "Verifies SHA256SUMS.txt and installs to ~/.local/bin/harness",
  },
  {
    id: "powershell",
    label: "Windows (PowerShell)",
    command: "irm https://harness.dev/install.ps1 | iex",
    note: "Verifies SHA-256 via Get-FileHash and updates User PATH",
  },
  {
    id: "brew",
    label: "Homebrew",
    command: "brew install harness-dev/tap/harness",
    note: "Supports macOS Apple Silicon, Intel, and Linuxbrew",
  },
  {
    id: "winget",
    label: "WinGet",
    command: "winget install Harness.Harness",
    note: "Installs signed Windows x64 / ARM64 CLI & Desktop bundle",
  },
];

export interface DownloadHeroProps {
  initialTargetId?: PlatformTargetId;
}

export function DownloadHero({
  initialTargetId = "darwin-universal",
}: DownloadHeroProps): React.JSX.Element {
  const [selectedId, setSelectedId] =
    useState<PlatformTargetId>(initialTargetId);
  const [detection, setDetection] = useState<PlatformDetectionResult | null>(
    null,
  );
  const [activeTab, setActiveTab] = useState<InstallerTabId>(() =>
    initialTargetId.startsWith("windows") ? "powershell" : "shell",
  );
  const [copiedId, setCopiedId] = useState<InstallerTabId | null>(null);

  useEffect(() => {
    let cancelled = false;
    void detectPlatform().then((result) => {
      if (cancelled) return;
      setDetection(result);
      setSelectedId(result.targetId);
      setActiveTab(
        result.targetId.startsWith("windows") ? "powershell" : "shell",
      );
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const activeTarget = getPlatformTarget(selectedId);

  const handleCopy = async (tabId: InstallerTabId, cmd: string) => {
    try {
      await navigator.clipboard?.writeText(cmd);
      setCopiedId(tabId);
      setTimeout(() => setCopiedId(null), 1800);
    } catch {
      // Clipboard API may be unavailable in headless contexts
    }
  };

  const detectionBadge = detection
    ? `Auto-detected (Tier ${detection.tier} · ${detection.source}): ${detection.target.label}`
    : `Target selected: ${activeTarget.label}`;

  return (
    <section id="download" className="hero-section">
      <div className="hero-grid">
        <div className="hero-copy">
          <div className="eyebrow-pill">
            Universal Multi-Channel AI Agent Harness v2
          </div>
          <h1 className="hero-title">
            Code, review diffs, and run isolated agent Spaces from CLI, Desktop,
            Web, or Telegram.
          </h1>
          <p className="hero-subtitle">
            Single compiled Bun daemon + Electron 35 Desktop workbench with 4-mode
            approval policies, atomic <code>/rewind</code> checkpoints, SEP-1865
            MCP App canvases, and on-demand gVisor Spaces under{" "}
            <strong>$40/mo on GCP</strong>.
          </p>

          <div className="detection-banner" data-testid="platform-detection">
            <span className="status-dot" />
            <span>{detectionBadge}</span>
          </div>

          <div className="hero-cta-row">
            <a
              className="btn btn-primary btn-lg"
              href={activeTarget.downloadUrl}
            >
              Download {activeTarget.label} — {activeTarget.desktopAsset}
            </a>
            <a
              className="btn btn-secondary btn-lg"
              href={activeTarget.cliDownloadUrl}
            >
              CLI Binary ({activeTarget.cliAsset})
            </a>
          </div>

          <div className="platform-switcher">
            <span className="switcher-label">Switch OS / CPU:</span>
            <div className="platform-pill-group" role="group" aria-label="Platform selector">
              {PLATFORM_TARGETS.map((target) => (
                <button
                  key={target.id}
                  type="button"
                  className={`platform-pill ${
                    target.id === selectedId ? "is-active" : ""
                  }`}
                  onClick={() => {
                    setSelectedId(target.id);
                    setActiveTab(
                      target.os === "Windows" ? "powershell" : "shell",
                    );
                  }}
                >
                  {target.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="installer-card">
          <div className="installer-card-header">
            <span className="card-kicker">One-Line Verified Install</span>
            <span className="checksum-pill">SHA-256 + SLSA Provenance</span>
          </div>

          <div className="tab-strip" role="tablist" aria-label="CLI installers">
            {INSTALLER_TABS.map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={activeTab === tab.id}
                className={`tab-btn ${activeTab === tab.id ? "is-active" : ""}`}
                onClick={() => setActiveTab(tab.id)}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <div className="installer-panels">
            {INSTALLER_TABS.map((tab) => (
              <div
                key={tab.id}
                role="tabpanel"
                hidden={activeTab !== tab.id}
                className={`installer-panel ${
                  activeTab === tab.id ? "" : "is-hidden"
                }`}
              >
                <div className="cmd-box">
                  <code className="cmd-text">{tab.command}</code>
                  <button
                    type="button"
                    className="btn btn-sm btn-secondary"
                    onClick={() => handleCopy(tab.id, tab.command)}
                  >
                    {copiedId === tab.id ? "Copied" : "Copy"}
                  </button>
                </div>
                <p className="cmd-note">{tab.note}</p>
              </div>
            ))}
          </div>

          <div className="installer-meta-grid">
            <div className="meta-stat">
              <span className="meta-value">8 Targets</span>
              <span className="meta-label">darwin / linux / musl / win</span>
            </div>
            <div className="meta-stat">
              <span className="meta-value">Electron 35</span>
              <span className="meta-label">Native Desktop workbench</span>
            </div>
            <div className="meta-stat">
              <span className="meta-value">$0 Egress</span>
              <span className="meta-label">GitHub Releases CDN</span>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
