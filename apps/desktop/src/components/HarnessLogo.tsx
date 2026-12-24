import React, { useId } from "react";

export interface HarnessLogoProps {
  size?: number;
  variant?: "app" | "badge" | "mark";
  asset?: "braid" | "harness";
  className?: string;
}

/**
 * Minimal woven Braid emblem — three-strand intertwined emerald-cyan ribbon,
 * paired with the rasterized macOS app icon when `variant="app"` is used.
 * Uses relative `./` paths so Electron `file://` builds and Vite dev both resolve assets.
 */
export function HarnessLogo({
  size = 18,
  variant = "mark",
  asset = "braid",
  className = "",
}: HarnessLogoProps): React.JSX.Element {
  const gradId = useId();

  if (variant === "app") {
    const src = asset === "harness" ? "./harness-logo.png" : "./braid-logo.png";
    return (
      <img
        src={src}
        width={size}
        height={size}
        alt="OpenHarness"
        className={`harness-logo-img ${className}`.trim()}
        draggable={false}
      />
    );
  }

  const svg = (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className={variant === "mark" ? className : undefined}
    >
      <defs>
        <linearGradient id={gradId} x1="4" y1="3" x2="20" y2="21" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#6EE7B7" />
          <stop offset="50%" stopColor="#2DD4BF" />
          <stop offset="100%" stopColor="#0D9488" />
        </linearGradient>
      </defs>
      <path
        d="M12 4.25C15.1 4.25 16.6 6.95 15.1 9.55L10.3 17.85C8.8 20.45 5.45 19.85 4.85 16.95C4.3 14.3 6.2 12.1 8.95 12.1H15.8"
        stroke={`url(#${gradId})`}
        strokeWidth="2.15"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M15.05 12.1C17.8 12.1 19.7 14.3 19.15 16.95C18.55 19.85 15.2 20.45 13.7 17.85L8.9 9.55C7.4 6.95 8.9 4.25 12 4.25"
        stroke={`url(#${gradId})`}
        strokeWidth="2.15"
        strokeLinecap="round"
        strokeLinejoin="round"
        opacity="0.88"
      />
    </svg>
  );

  if (variant === "badge") {
    return (
      <span
        className={`harness-logo-badge ${className}`.trim()}
        style={{ width: size + 6, height: size + 6 }}
        aria-hidden="true"
      >
        {svg}
      </span>
    );
  }

  return svg;
}

export const BraidLogo = HarnessLogo;
