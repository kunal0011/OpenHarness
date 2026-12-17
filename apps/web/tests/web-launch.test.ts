import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
  PLATFORM_TARGETS,
  detectPlatform,
  type PlatformTargetId,
} from "../src/lib/platform-detect";
import {
  MARKETPLACE_CATALOG,
  filterMarketplaceCatalog,
  type CatalogCategory,
} from "../src/lib/catalog-data";
import { DownloadHero } from "../src/components/DownloadHero";
import { TraceShowcase } from "../src/components/TraceShowcase";
import { MarketplacePortal } from "../src/components/MarketplacePortal";
import { DOCS_INDEX, DocsHub, filterDocs } from "../src/components/DocsHub";
import { App } from "../src/App";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const WEB_ROOT = resolve(import.meta.dir, "..");

describe("3-Tier OS/CPU Auto-Detection (platform-detect.ts)", () => {
  test("PLATFORM_TARGETS covers all 7 expected desktop/CLI targets with complete metadata", () => {
    const expectedIds: PlatformTargetId[] = [
      "darwin-arm64",
      "darwin-x64",
      "darwin-universal",
      "linux-x64",
      "linux-arm64",
      "windows-x64",
      "windows-arm64",
    ];
    expect(PLATFORM_TARGETS.map((t) => t.id)).toEqual(expectedIds);
    for (const target of PLATFORM_TARGETS) {
      expect(target.label.length).toBeGreaterThan(0);
      expect(target.desktopAsset.length).toBeGreaterThan(0);
      expect(target.cliAsset.length).toBeGreaterThan(0);
      expect(target.brewCmd).toContain("brew install");
      expect(target.shellCmd.length).toBeGreaterThan(0);
      expect(target.wingetCmd).toContain("winget install");
    }
  });

  test("Tier 1 (UA-CH): detects macOS Apple Silicon via userAgentData", async () => {
    const res = await detectPlatform({
      userAgentData: {
        getHighEntropyValues: async () => ({
          platform: "macOS",
          architecture: "arm",
        }),
      },
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
    });
    expect(res.targetId).toBe("darwin-arm64");
    expect(res.tier).toBe(1);
    expect(res.source).toBe("ua-ch");
    expect(res.target.desktopAsset).toContain("arm64");
  });

  test("Tier 1 (UA-CH): maps macOS x86, Linux arm64/x86, and Windows arm64/x86", async () => {
    const cases: Array<{
      platform: string;
      architecture: string;
      expected: PlatformTargetId;
    }> = [
      { platform: "macOS", architecture: "x86", expected: "darwin-x64" },
      { platform: "Linux", architecture: "arm", expected: "linux-arm64" },
      { platform: "Linux", architecture: "x86", expected: "linux-x64" },
      { platform: "Windows", architecture: "arm", expected: "windows-arm64" },
      { platform: "Windows", architecture: "x86", expected: "windows-x64" },
    ];
    for (const item of cases) {
      const res = await detectPlatform({
        userAgentData: {
          getHighEntropyValues: async () => ({
            platform: item.platform,
            architecture: item.architecture,
          }),
        },
      });
      expect(res.targetId).toBe(item.expected);
      expect(res.tier).toBe(1);
    }
  });

  test("Tier 2 (WebGL Safari fallback): detects Apple Silicon GPU via /Apple\\s*(M\\d+|GPU)/i", async () => {
    const resM3 = await detectPlatform({
      userAgent:
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15",
      webglRenderer: "Apple M3 Max",
    });
    expect(resM3.targetId).toBe("darwin-arm64");
    expect(resM3.tier).toBe(2);
    expect(resM3.source).toBe("webgl");

    const resGenericAppleGpu = await detectPlatform({
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
      webglRenderer: "Apple GPU",
    });
    expect(resGenericAppleGpu.targetId).toBe("darwin-arm64");
    expect(resGenericAppleGpu.tier).toBe(2);
  });

  test("Tier 2 (WebGL): detects Intel/AMD Mac as darwin-x64", async () => {
    const intelRes = await detectPlatform({
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
      webglRenderer: "Intel(R) Iris(TM) Plus Graphics 655",
    });
    expect(intelRes.targetId).toBe("darwin-x64");
    expect(intelRes.tier).toBe(2);

    const amdRes = await detectPlatform({
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
      webglRenderer: "AMD Radeon Pro 5500M OpenGL Engine",
    });
    expect(amdRes.targetId).toBe("darwin-x64");
    expect(amdRes.tier).toBe(2);
  });

  test("Tier 2/3: unknown Mac renderer falls back to darwin-universal (.dmg)", async () => {
    const res = await detectPlatform({
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
      webglRenderer: "ANGLE (Unknown Renderer)",
    });
    expect(res.targetId).toBe("darwin-universal");
    expect(res.target.desktopAsset).toBe("Harness-darwin-arm64.dmg");
    const winArm = PLATFORM_TARGETS.find((t) => t.id === "windows-arm64");
    expect(winArm?.desktopAsset).toBe("Harness-windows-x64.msi");
  });

  test("Tier 3 (UA String Fallback): detects Linux ARM64, Linux x64, Windows x64, and defaults unknown to darwin-universal", async () => {
    const linuxArm = await detectPlatform({
      userAgent: "Mozilla/5.0 (X11; Linux aarch64) AppleWebKit/537.36",
    });
    expect(linuxArm.targetId).toBe("linux-arm64");
    expect(linuxArm.tier).toBe(3);

    const linuxX64 = await detectPlatform({
      userAgent: "Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:130.0)",
    });
    expect(linuxX64.targetId).toBe("linux-x64");
    expect(linuxX64.tier).toBe(3);

    const winX64 = await detectPlatform({
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
    });
    expect(winX64.targetId).toBe("windows-x64");
    expect(winX64.tier).toBe(3);

    const unknown = await detectPlatform({ userAgent: "CustomBot/1.0" });
    expect(unknown.targetId).toBe("darwin-universal");
    expect(unknown.tier).toBe(3);
  });
});

describe("Marketplace Catalog Data (catalog-data.ts)", () => {
  test("contains entries across all 5 categories with valid harness://install URIs", () => {
    const categories: CatalogCategory[] = [
      "plugin",
      "agent",
      "skill",
      "mcp",
      "bundle",
    ];
    for (const cat of categories) {
      const matches = MARKETPLACE_CATALOG.filter((item) => item.category === cat);
      expect(matches.length).toBeGreaterThanOrEqual(1);
    }

    for (const item of MARKETPLACE_CATALOG) {
      expect(item.id.length).toBeGreaterThan(0);
      expect(item.name.length).toBeGreaterThan(0);
      expect(item.marketplace.length).toBeGreaterThan(0);
      expect(item.description.length).toBeGreaterThan(0);
      expect(item.tags.length).toBeGreaterThan(0);
      expect(item.version.length).toBeGreaterThan(0);
      expect(item.installUri).toMatch(
        new RegExp(`^harness://install\\?kind=${item.category}&id=`),
      );
    }
  });

  test("filterMarketplaceCatalog filters by category and search query", () => {
    const mcpItems = filterMarketplaceCatalog(MARKETPLACE_CATALOG, "mcp", "");
    expect(mcpItems.length).toBeGreaterThan(0);
    expect(mcpItems.every((i) => i.category === "mcp")).toBe(true);

    const queryItems = filterMarketplaceCatalog(
      MARKETPLACE_CATALOG,
      "all",
      "cloudflare",
    );
    expect(queryItems.length).toBeGreaterThan(0);
  });
});

describe("Launch Website React SSR Components", () => {
  test("DownloadHero renders detected OS/Arch CTA, manual switcher, and all CLI installer commands", () => {
    const html = renderToStaticMarkup(
      React.createElement(DownloadHero, { initialTargetId: "darwin-arm64" }),
    );
    expect(html).toContain("macOS (Apple Silicon)");
    expect(html).toContain("Harness-darwin-arm64.dmg");
    expect(html).toContain("curl -fsSL https://harness.dev/install.sh | sh");
    expect(html).toContain("irm https://harness.dev/install.ps1 | iex");
    expect(html).toContain("brew install harness-dev/tap/harness");
    expect(html).toContain("winget install Harness.Harness");
    for (const target of PLATFORM_TARGETS) {
      expect(html).toContain(target.label);
    }
  });

  test("TraceShowcase renders mode tabs, @pierre/diffs MultiFileDiff, and sandboxed SEP-1865 Canvas iframe without allow-same-origin", () => {
    const html = renderToStaticMarkup(React.createElement(TraceShowcase));
    expect(html).toContain("Diff Review");
    expect(html).toContain("SEP-1865 Canvas");
    expect(html).toContain("Multiplayer &amp; Telegram");
    expect(html).toContain("<diffs-container");
    expect(html).toContain('sandbox="allow-scripts"');
    expect(html).not.toContain("allow-same-origin");
    expect(html).toContain("Content-Security-Policy");
    expect(html).toContain("default-src &#x27;none&#x27;");
  });

  test("MarketplacePortal renders harness://install? deep links, CLI commands, and filters by category", () => {
    const allHtml = renderToStaticMarkup(
      React.createElement(MarketplacePortal),
    );
    expect(allHtml).toContain("harness://install?kind=");
    expect(allHtml).toContain("harness marketplace install ");

    const skillHtml = renderToStaticMarkup(
      React.createElement(MarketplacePortal, { initialCategory: "skill" }),
    );
    expect(skillHtml).toContain("harness://install?kind=skill");
    expect(skillHtml).not.toContain("harness://install?kind=bundle");
  });

  test("DocsHub indexes all 24 documentation guides and links to /llms.txt and /llms-full.txt", () => {
    expect(DOCS_INDEX.length).toBe(24);
    const html = renderToStaticMarkup(React.createElement(DocsHub));
    expect(html).toContain("/llms.txt");
    expect(html).toContain("/llms-full.txt");
    expect(html).toContain("v2-epics-and-stories.md");
    expect(html).toContain("gcp-production-and-launch-website.md");

    const filtered = filterDocs(DOCS_INDEX, "gvisor");
    expect(filtered.length).toBeGreaterThan(0);
  });

  test("App renders full responsive Launch Website including <$40/mo GCP Cloud highlight", () => {
    const html = renderToStaticMarkup(React.createElement(App));
    expect(html).toContain("Download");
    expect(html).toContain("Marketplace");
    expect(html).toContain("Docs");
    expect(html).toContain("$40/mo");
    expect(html).toContain("$5.69/mo");
    expect(html).toContain("$29.62/mo");
    expect(html).toContain("Cloud Run");
    expect(html).toContain("Firestore");
    expect(html).toContain("GCE Spot");
    expect(html).toContain("<diffs-container");
    expect(html).toContain('sandbox="allow-scripts"');
    expect(html).not.toContain("allow-same-origin");
    expect(html).toContain("harness://install?");
    expect(html).toContain("/llms.txt");
  });
});

describe("Firebase Hosting, llms.txt, and untouched installers", () => {
  test("firebase.json configures apps/web/dist, SPA rewrites, security headers, and immutable asset cache", () => {
    const firebasePath = resolve(REPO_ROOT, "firebase.json");
    expect(existsSync(firebasePath)).toBe(true);
    const config = JSON.parse(readFileSync(firebasePath, "utf8")) as {
      hosting: {
        public: string;
        rewrites: Array<{ source: string; destination: string }>;
        headers: Array<{
          source: string;
          headers: Array<{ key: string; value: string }>;
        }>;
      };
    };

    expect(config.hosting.public).toBe("apps/web/dist");
    expect(
      config.hosting.rewrites.some(
        (r) => r.source === "**" && r.destination === "/index.html",
      ),
    ).toBe(true);

    const allHeaders = config.hosting.headers.flatMap((rule) => rule.headers);
    expect(
      allHeaders.some(
        (h) =>
          h.key.toLowerCase() === "x-content-type-options" &&
          h.value === "nosniff",
      ),
    ).toBe(true);
    expect(
      allHeaders.some(
        (h) => h.key.toLowerCase() === "x-frame-options" && h.value === "DENY",
      ),
    ).toBe(true);

    const assetRule = config.hosting.headers.find((rule) =>
      rule.source.includes("assets"),
    );
    expect(assetRule).toBeDefined();
    expect(
      assetRule?.headers.some(
        (h) =>
          h.key.toLowerCase() === "cache-control" &&
          h.value.includes("immutable"),
      ),
    ).toBe(true);
  });

  test("apps/web/public/llms.txt and llms-full.txt exist with required documentation & schema coverage", () => {
    const llmsPath = resolve(WEB_ROOT, "public/llms.txt");
    const llmsFullPath = resolve(WEB_ROOT, "public/llms-full.txt");
    expect(existsSync(llmsPath)).toBe(true);
    expect(existsSync(llmsFullPath)).toBe(true);

    const llms = readFileSync(llmsPath, "utf8");
    expect(llms).toContain("# Harness");
    expect(llms).toContain("llms-full.txt");
    expect(llms).toContain("/api/sessions");
    expect(llms).toContain("acp");
    expect(llms).toContain("rpc");

    const llmsFull = readFileSync(llmsFullPath, "utf8");
    expect(llmsFull).toContain("manual");
    expect(llmsFull).toContain("agent_auto");
    expect(llmsFull).toContain("classifier_auto");
    expect(llmsFull).toContain("full_auto");
    expect(llmsFull).toContain("/api/marketplace/catalog");
    expect(llmsFull).toContain("harness://install");
    expect(llmsFull).toContain("MarketplaceCatalog");
  });

  test("apps/web/public/install.sh and install.ps1 remain present", () => {
    expect(existsSync(resolve(WEB_ROOT, "public/install.sh"))).toBe(true);
    expect(existsSync(resolve(WEB_ROOT, "public/install.ps1"))).toBe(true);
  });
});
