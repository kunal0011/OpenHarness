export type PlatformTargetId =
  | "darwin-arm64"
  | "darwin-x64"
  | "darwin-universal"
  | "linux-x64"
  | "linux-arm64"
  | "windows-x64"
  | "windows-arm64";

export interface PlatformTarget {
  id: PlatformTargetId;
  label: string;
  os: "macOS" | "Linux" | "Windows";
  arch: string;
  desktopAsset: string;
  cliAsset: string;
  downloadUrl: string;
  cliDownloadUrl: string;
  brewCmd: string;
  shellCmd: string;
  wingetCmd: string;
}

const RELEASE_BASE = "https://github.com/kunal0011/harness/releases/latest/download";

export const PLATFORM_TARGETS: readonly PlatformTarget[] = [
  {
    id: "darwin-arm64",
    label: "macOS (Apple Silicon)",
    os: "macOS",
    arch: "arm64",
    desktopAsset: "Harness-darwin-arm64.dmg",
    cliAsset: "harness-darwin-arm64",
    downloadUrl: `${RELEASE_BASE}/Harness-darwin-arm64.dmg`,
    cliDownloadUrl: `${RELEASE_BASE}/harness-darwin-arm64`,
    brewCmd: "brew install harness-dev/tap/harness",
    shellCmd: "curl -fsSL https://harness.dev/install.sh | sh",
    wingetCmd: "winget install Harness.Harness",
  },
  {
    id: "darwin-x64",
    label: "macOS (Intel)",
    os: "macOS",
    arch: "x64",
    desktopAsset: "Harness-darwin-x64.dmg",
    cliAsset: "harness-darwin-x64",
    downloadUrl: `${RELEASE_BASE}/Harness-darwin-x64.dmg`,
    cliDownloadUrl: `${RELEASE_BASE}/harness-darwin-x64`,
    brewCmd: "brew install harness-dev/tap/harness",
    shellCmd: "curl -fsSL https://harness.dev/install.sh | sh",
    wingetCmd: "winget install Harness.Harness",
  },
  {
    id: "darwin-universal",
    label: "macOS (Universal)",
    os: "macOS",
    arch: "universal",
    desktopAsset: "Harness-darwin-universal.dmg",
    cliAsset: "harness-darwin-arm64",
    downloadUrl: `${RELEASE_BASE}/Harness-darwin-universal.dmg`,
    cliDownloadUrl: `${RELEASE_BASE}/harness-darwin-arm64`,
    brewCmd: "brew install harness-dev/tap/harness",
    shellCmd: "curl -fsSL https://harness.dev/install.sh | sh",
    wingetCmd: "winget install Harness.Harness",
  },
  {
    id: "linux-x64",
    label: "Linux (x64)",
    os: "Linux",
    arch: "x64",
    desktopAsset: "Harness-linux-x64.AppImage",
    cliAsset: "harness-linux-x64",
    downloadUrl: `${RELEASE_BASE}/Harness-linux-x64.AppImage`,
    cliDownloadUrl: `${RELEASE_BASE}/harness-linux-x64`,
    brewCmd: "brew install harness-dev/tap/harness",
    shellCmd: "curl -fsSL https://harness.dev/install.sh | sh",
    wingetCmd: "winget install Harness.Harness",
  },
  {
    id: "linux-arm64",
    label: "Linux (ARM64)",
    os: "Linux",
    arch: "arm64",
    desktopAsset: "Harness-linux-arm64.AppImage",
    cliAsset: "harness-linux-arm64",
    downloadUrl: `${RELEASE_BASE}/Harness-linux-arm64.AppImage`,
    cliDownloadUrl: `${RELEASE_BASE}/harness-linux-arm64`,
    brewCmd: "brew install harness-dev/tap/harness",
    shellCmd: "curl -fsSL https://harness.dev/install.sh | sh",
    wingetCmd: "winget install Harness.Harness",
  },
  {
    id: "windows-x64",
    label: "Windows (x64)",
    os: "Windows",
    arch: "x64",
    desktopAsset: "Harness-windows-x64.msi",
    cliAsset: "harness-windows-x64.exe",
    downloadUrl: `${RELEASE_BASE}/Harness-windows-x64.msi`,
    cliDownloadUrl: `${RELEASE_BASE}/harness-windows-x64.exe`,
    brewCmd: "brew install harness-dev/tap/harness",
    shellCmd: "irm https://harness.dev/install.ps1 | iex",
    wingetCmd: "winget install Harness.Harness",
  },
  {
    id: "windows-arm64",
    label: "Windows (ARM64)",
    os: "Windows",
    arch: "arm64",
    desktopAsset: "Harness-windows-arm64.msi",
    cliAsset: "harness-windows-arm64.exe",
    downloadUrl: `${RELEASE_BASE}/Harness-windows-arm64.msi`,
    cliDownloadUrl: `${RELEASE_BASE}/harness-windows-arm64.exe`,
    brewCmd: "brew install harness-dev/tap/harness",
    shellCmd: "irm https://harness.dev/install.ps1 | iex",
    wingetCmd: "winget install Harness.Harness",
  },
];

export function getPlatformTarget(id: PlatformTargetId): PlatformTarget {
  return (
    PLATFORM_TARGETS.find((target) => target.id === id) ?? PLATFORM_TARGETS[2]!
  );
}

export interface NavigatorUserAgentData {
  getHighEntropyValues?: (
    hints: string[],
  ) => Promise<{ platform?: string; architecture?: string }>;
}

export interface PlatformDetectionEnv {
  userAgentData?: NavigatorUserAgentData;
  userAgent?: string;
  webglRenderer?: string;
}

export interface PlatformDetectionResult {
  targetId: PlatformTargetId;
  target: PlatformTarget;
  tier: 1 | 2 | 3;
  source: "ua-ch" | "webgl" | "ua-fallback";
  renderer?: string;
}

const APPLE_GPU_RE = /Apple\s*(M\d+|GPU)/i;
const INTEL_AMD_GPU_RE = /Intel|AMD|Radeon/i;

function mapUaChPlatformArch(
  platformRaw?: string,
  archRaw?: string,
): PlatformTargetId | undefined {
  const platform = (platformRaw ?? "").toLowerCase();
  const arch = (archRaw ?? "").toLowerCase();
  if (!platform || !arch) return undefined;

  const isArm = arch.includes("arm") || arch.includes("aarch64");
  const isX86 =
    arch.includes("x86") || arch.includes("x64") || arch.includes("amd64");

  if (platform.includes("mac") || platform.includes("darwin")) {
    if (isArm) return "darwin-arm64";
    if (isX86) return "darwin-x64";
  }
  if (platform.includes("linux")) {
    if (isArm) return "linux-arm64";
    if (isX86) return "linux-x64";
  }
  if (platform.includes("win")) {
    if (isArm) return "windows-arm64";
    if (isX86) return "windows-x64";
  }
  return undefined;
}

/**
 * Queries WebGL UNMASKED_RENDERER_WEBGL from an offscreen canvas when running
 * in a browser environment. Returns empty string in SSR or restricted hosts.
 */
export function readWebGlRenderer(): string {
  if (typeof document === "undefined") return "";
  try {
    const canvas = document.createElement("canvas");
    const gl =
      (canvas.getContext("webgl") as WebGLRenderingContext | null) ??
      (canvas.getContext("experimental-webgl") as WebGLRenderingContext | null);
    if (!gl) return "";
    const debugInfo = gl.getExtension("WEBGL_debug_renderer_info");
    if (!debugInfo) return "";
    const raw = gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL);
    return typeof raw === "string" ? raw : "";
  } catch {
    return "";
  }
}

/**
 * 3-tier OS & CPU auto-detection waterfall:
 * - Tier 1: UA Client Hints (`userAgentData.getHighEntropyValues`)
 * - Tier 2: WebGL GPU renderer regex for Safari / hidden UA-CH on macOS
 * - Tier 3: User-Agent string fallback defaulting ambiguities to `darwin-universal`
 */
export async function detectPlatform(
  env?: PlatformDetectionEnv,
): Promise<PlatformDetectionResult> {
  const nav =
    typeof navigator !== "undefined"
      ? (navigator as Navigator & { userAgentData?: NavigatorUserAgentData })
      : undefined;

  const uaData = env?.userAgentData ?? nav?.userAgentData;
  let uaChPlatform = "";

  if (uaData?.getHighEntropyValues) {
    try {
      const hints = await uaData.getHighEntropyValues([
        "architecture",
        "platform",
      ]);
      uaChPlatform = hints.platform ?? "";
      const mapped = mapUaChPlatformArch(hints.platform, hints.architecture);
      if (mapped) {
        return {
          targetId: mapped,
          target: getPlatformTarget(mapped),
          tier: 1,
          source: "ua-ch",
        };
      }
    } catch {
      // Fall through to Tier 2 / Tier 3 when UA-CH rejects or is blocked
    }
  }

  const ua = env?.userAgent ?? nav?.userAgent ?? "";
  const isMac =
    /macintosh|mac os x|mac_powerpc|darwin/i.test(ua) ||
    /mac|darwin/i.test(uaChPlatform);

  if (isMac) {
    const renderer = env?.webglRenderer ?? readWebGlRenderer();
    if (renderer) {
      if (APPLE_GPU_RE.test(renderer) && !INTEL_AMD_GPU_RE.test(renderer)) {
        return {
          targetId: "darwin-arm64",
          target: getPlatformTarget("darwin-arm64"),
          tier: 2,
          source: "webgl",
          renderer,
        };
      }
      if (INTEL_AMD_GPU_RE.test(renderer)) {
        return {
          targetId: "darwin-x64",
          target: getPlatformTarget("darwin-x64"),
          tier: 2,
          source: "webgl",
          renderer,
        };
      }
    }
    return {
      targetId: "darwin-universal",
      target: getPlatformTarget("darwin-universal"),
      tier: 3,
      source: "ua-fallback",
      renderer: renderer || undefined,
    };
  }

  if (/linux/i.test(ua)) {
    const targetId: PlatformTargetId = /aarch64|arm64/i.test(ua)
      ? "linux-arm64"
      : "linux-x64";
    return {
      targetId,
      target: getPlatformTarget(targetId),
      tier: 3,
      source: "ua-fallback",
    };
  }

  if (/win64|wow64|windows/i.test(ua)) {
    const targetId: PlatformTargetId = /arm64|aarch64/i.test(ua)
      ? "windows-arm64"
      : "windows-x64";
    return {
      targetId,
      target: getPlatformTarget(targetId),
      tier: 3,
      source: "ua-fallback",
    };
  }

  return {
    targetId: "darwin-universal",
    target: getPlatformTarget("darwin-universal"),
    tier: 3,
    source: "ua-fallback",
  };
}
