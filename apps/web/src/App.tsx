import React from "react";
import { DownloadHero } from "./components/DownloadHero";
import { TraceShowcase } from "./components/TraceShowcase";
import { MarketplacePortal } from "./components/MarketplacePortal";
import { DocsHub } from "./components/DocsHub";

const GCP_ARCH_LAYERS: ReadonlyArray<{
  title: string;
  cost: string;
  detail: string;
}> = [
  {
    title: "Cloud Run Gateway",
    cost: "$2.59–$12.96/mo",
    detail:
      "Hono HTTP/SSE/WS control plane (1 vCPU, 512 MiB, min=0, max=3, concurrency=80) with ?lastEventId replay.",
  },
  {
    title: "Firestore + GCS Litestream",
    cost: "$0.10–$1.29/mo",
    detail:
      "Always Free Firestore rooms, presence, approvals & registries paired with GCS Standard WAL + ShadowGit snapshots.",
  },
  {
    title: "GCE Spot + gVisor Spaces",
    cost: "$2.40–$10.42/mo",
    detail:
      "On-demand e2-medium/e2-standard-2 Spot VMs running runsc + MITM TLS egress proxy with 15-min idle auto-stop.",
  },
  {
    title: "$25 / $35 / $40 Circuit Breaker",
    cost: "$0.00/mo",
    detail:
      "Cloud Billing Pub/Sub guardrails shrink idle timeouts at $25, stop Spot VMs at $35, and cap spend at $40/mo.",
  },
];

export function App(): React.JSX.Element {
  return (
    <div className="launch-shell">
      <header className="top-nav">
        <div className="nav-inner">
          <a href="#download" className="brand-link">
            <span className="brand-mark">H</span>
            <span className="brand-name">Harness</span>
            <span className="brand-version">v2</span>
          </a>

          <nav className="nav-links" aria-label="Primary navigation">
            <a href="#download">Download</a>
            <a href="#showcase">Trace Showcase</a>
            <a href="#cloud">GCP &lt;$40/mo</a>
            <a href="#marketplace">Marketplace</a>
            <a href="#docs">Docs</a>
            <a href="/llms.txt" className="nav-pill">
              llms.txt
            </a>
          </nav>
        </div>
      </header>

      <main className="page-main">
        <DownloadHero />

        <TraceShowcase />

        <section id="cloud" className="section-block">
          <div className="section-header">
            <div>
              <span className="section-kicker">
                Production Cloud Architecture
              </span>
              <h2 className="section-title">
                Always-On Control Plane &amp; Ephemeral gVisor Spaces Strictly
                Under $40/mo on GCP
              </h2>
            </div>
            <div className="budget-summary-pills">
              <span className="budget-pill">Solo: $5.69/mo</span>
              <span className="budget-pill">Team (5–15): $29.62/mo</span>
              <span className="budget-pill is-cap">Hard Cap: $40/mo</span>
            </div>
          </div>

          <div className="cloud-grid">
            {GCP_ARCH_LAYERS.map((layer) => (
              <article key={layer.title} className="cloud-card">
                <div className="cloud-card-head">
                  <h3>{layer.title}</h3>
                  <span className="cost-badge">{layer.cost}</span>
                </div>
                <p>{layer.detail}</p>
              </article>
            ))}
          </div>
        </section>

        <MarketplacePortal />

        <DocsHub />
      </main>

      <footer className="site-footer">
        <div className="footer-inner">
          <span>
            Harness — Universal Multi-Channel AI Agent Harness · Hosted on
            Firebase Hosting ($0/mo)
          </span>
          <div className="footer-links">
            <a href="/llms.txt">/llms.txt</a>
            <a href="/llms-full.txt">/llms-full.txt</a>
            <a href="/install.sh">install.sh</a>
            <a href="/install.ps1">install.ps1</a>
          </div>
        </div>
      </footer>
    </div>
  );
}
